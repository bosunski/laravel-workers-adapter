import { AsyncLocalStorage } from 'node:async_hooks';
import FixtureWorker from './build/worker/shim.mjs';

// Keep binding identities stable for warm requests. Only the active fetch
// owns counters, including when another request runs on the same isolate.
const databases = new WeakMap();
const measurements = new AsyncLocalStorage();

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

function statementProxy(statement, sql, binding) {
    return new Proxy(statement, {
        get(target, property) {
            if (property === 'bind') {
                return (...values) => statementProxy(target.bind(...values), sql, binding);
            }
            if (['first', 'all', 'raw', 'run'].includes(property)) {
                return async (...args) => {
                    const stats = record(property);
                    const result = await target[property](...args);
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

            const response = await new FixtureWorker(ctx, bindings).fetch(request);
            if (!response.ok) {
                return response;
            }
            return Response.json({ data: await response.json(), ...stats });
        });
    },
};
