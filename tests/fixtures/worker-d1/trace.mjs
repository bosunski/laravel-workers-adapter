import { AsyncLocalStorage } from 'node:async_hooks';
import { serveDuringMove } from './admission.mjs';
import FixtureWorker from './build/worker/shim.mjs';

// Keep binding identities stable for warm requests. Only the active fetch
// owns counters, including when another request runs on the same isolate.
const databases = new WeakMap();
const measurements = new AsyncLocalStorage();
const acknowledgements = new Map([
    ['placement', 'INSERT INTO _laravel_d1_record_placements'],
    ['witness', 'INSERT INTO _laravel_d1_witnesses'],
    ['single', 'insert into `incidents`'],
    ['physical', 'insert or abort into `incidents`'],
]);

// Local comparison only. Miniflare discards metadata when returning first()
// and raw(). Inspect the underlying response once per statement, including
// batch entries, without issuing a second query or changing the payload.
const observed = new WeakSet();

function observeRows(db) {
    const prototype = Object.getPrototypeOf(db.withSession());
    if (observed.has(prototype)) {
        return;
    }
    const send = prototype._send;
    if (typeof send !== 'function') {
        throw new Error('Unsupported local D1 client');
    }
    prototype._send = async function (...args) {
        const response = await send.apply(this, args);
        const stats = measurements.getStore();
        if (stats?.rows) {
            for (const result of [response].flat()) {
                const meta = result.meta;
                if (Number.isSafeInteger(meta?.rows_read) && Number.isSafeInteger(meta.rows_written)) {
                    stats.rows.read += meta.rows_read;
                    stats.rows.written += meta.rows_written;
                    stats.rows.covered++;
                }
            }
        }
        return response;
    };
    observed.add(prototype);
}

function record(method, statements = 1) {
    const stats = measurements.getStore();
    if (!stats) {
        throw new Error('D1 operation outside the measured request');
    }
    stats.calls[method] += 1;
    stats.statements += statements;
    return stats;
}

function member(target, property) {
    const value = Reflect.get(target, property);
    if (property !== 'constructor' && typeof value === 'function') {
        return value.bind(target);
    }
    return value;
}

function statementProxy(statement, sql, binding, params = []) {
    return new Proxy(statement, {
        get(target, property) {
            if (property === 'bind') {
                return (...values) => statementProxy(target.bind(...values), sql, binding, values);
            }
            if (['first', 'all', 'raw', 'run'].includes(property)) {
                return async (...args) => {
                    const stats = record(property);
                    if (stats.unavailable === binding) {
                        stats.failed = binding;
                        throw new Error('Simulated unavailable D1 shard');
                    }
                    if (stats.writes && /^\s*(insert|update|delete|replace)\b/i.test(sql)) {
                        stats.writes.push({ binding, sql, params });
                    }
                    if (stats.pauseLookup && property === 'raw' && sql.includes(' from `incidents`')) {
                        await stats.pauseLookup(binding);
                    }
                    const result = await target[property](...args);
                    if (stats.interrupt && sql.startsWith(stats.interrupt)) {
                        stats.interrupted = true;
                        throw new Error('Simulated lost D1 acknowledgement');
                    }
                    if (stats.queries && property === 'raw' && sql.includes(' from `incidents`')) {
                        const rows = result.length - Number(Boolean(args[0]?.columnNames));
                        const payload = sql.match(/FROM \((select .*?)\) AS data\) AS payload/s);
                        stats.queries.push({ binding, sql: payload?.[1] ?? sql, statement: sql, rows });
                    }
                    return result;
                };
            }
            return member(target, property);
        },
    });
}

function measuredDatabase(database, binding) {
    const existing = databases.get(database);
    if (existing) {
        return existing;
    }
    const proxy = new Proxy(database, {
        get(target, property) {
            if (property === 'prepare') {
                return sql => statementProxy(target.prepare(sql), sql, binding);
            }
            if (property === 'batch') {
                return statements => {
                    record('batch', statements.length);
                    return target.batch(statements);
                };
            }
            if (property === 'exec') {
                return async sql => {
                    const stats = record('exec', 0);
                    const result = await target.exec(sql);
                    stats.statements += result.count;
                    return result;
                };
            }
            if (property === 'withSession' || property === 'dump') {
                throw new Error('Unmeasured D1 method ' + property);
            }
            return member(target, property);
        },
    });
    databases.set(database, proxy);
    return proxy;
}

export default {
    fetch(request, env, ctx) {
        const stats = {
            calls: { first: 0, all: 0, raw: 0, run: 0, batch: 0, exec: 0 },
            statements: 0,
        };
        if (env.TEST_ROW_STATS) {
            observeRows(env.DB);
            stats.rows = { read: 0, written: 0, covered: 0 };
        }
        const unavailable = request.headers.get('x-test-unavailable');
        if (unavailable) {
            stats.unavailable = unavailable;
        }
        const interruption = request.headers.get('x-test-interrupt');
        if (interruption) {
            stats.interrupt = acknowledgements.get(interruption);
        }
        if (env.TEST_PAUSE_LOOKUP && request.headers.has('x-test-pause-lookup')) {
            stats.pauseLookup = async binding => {
                await env.DB.prepare('INSERT INTO paused VALUES (?)').bind(binding).run();
                const deadline = Date.now() + 10000;
                const fence = env[binding].prepare('SELECT generation FROM _laravel_d1_buckets');
                while (await fence.first('generation') !== 3) {
                    if (Date.now() > deadline) {
                        throw new Error('Lookup did not resume');
                    }
                    await scheduler.wait(10);
                }
                stats.resumed = true;
            };
        }
        if (env.TEST_TRACE_WRITES) {
            stats.writes = [];
        }
        if (env.TEST_TRACE_SQL) {
            stats.queries = [];
        }

        return measurements.run(stats, async () => {
            const bindings = { ...env };
            for (const [name, value] of Object.entries(env)) {
                if (typeof value?.prepare === 'function' && typeof value?.batch === 'function') {
                    bindings[name] = measuredDatabase(value, name);
                }
            }

            if (new URL(request.url).pathname === '/test/counters') {
                await bindings.DB.prepare('SELECT 1').first();
                await bindings.DIRECTORY.prepare('SELECT 1').all();
                await bindings.DB_01.prepare('SELECT ?').bind(1).raw();
                await bindings.DB_02.prepare('SELECT 1').run();
                await bindings.DB.batch([bindings.DB.prepare('SELECT 1'), bindings.DB.prepare('SELECT 2')]);
                await bindings.DB.exec('SELECT 1');
                return Response.json(stats);
            }

            const dispatch = () => new FixtureWorker(ctx, bindings).fetch(request);
            let response;
            if (env.TEST_BUCKET_MOVE) {
                response = await serveDuringMove(bindings, stats, dispatch, admissionObserver(request, bindings));
            } else {
                response = await dispatch();
            }
            if (!response.ok) {
                return Response.json(stats, { status: response.status });
            }
            return Response.json({ data: await response.json(), ...stats });
        });
    },
};

// Synchronize overlapping test requests without adding maintenance routes.
function admissionObserver(request, env) {
    const label = request.headers.get('x-test-admission');
    if (!env.TEST_ADMISSION_EVENTS || !label) {
        return;
    }
    return async event => {
        await env.DB.prepare('INSERT INTO events VALUES (?, ?)').bind(label, event).run();
        if (label === 'hold' && event === 'admitted') {
            const deadline = Date.now() + 10000;
            const state = env.DIRECTORY.prepare('SELECT phase FROM _fixture_move');
            while (await state.first('phase') !== 'closed') {
                if (Date.now() > deadline) {
                    throw new Error('Expected admission to close');
                }
                await scheduler.wait(25);
            }
        }
    };
}
