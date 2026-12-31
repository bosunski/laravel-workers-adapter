import assert from 'node:assert/strict';
import { maintain } from '../../../scripts/d1/placements.mjs';
import {
    bucket, enableCoordinated, hashKey, planCoordinated, planMove, planTransition,
    prepareDeployment, resumeCoordinated, resumeMove, resumeTransition,
} from './buckets.mjs';

const rows = Array.from({ length: 30_000 }, (_, i) => ({
    id: String(i).padStart(6, '0'),
    title: i % 4 === 0 ? null : 'report-' + i % 17,
    priority: 2 + i % 11,
}));
const columns = [
    'ALTER TABLE incidents ADD COLUMN title TEXT',
    'ALTER TABLE incidents ADD COLUMN priority INTEGER NOT NULL DEFAULT 0',
    'CREATE INDEX by_priority ON incidents(priority DESC, id ASC)',
];

async function seed(db, records) {
    const insert = db.prepare(`INSERT INTO incidents
        SELECT value ->> '$.id', value ->> '$.title', value ->> '$.priority' FROM json_each(?)`);
    const statements = columns.map(sql => db.prepare(sql));
    for (let start = 0; start < records.length; start += 400) {
        statements.push(insert.bind(JSON.stringify(records.slice(start, start + 400))));
    }
    await db.batch(statements);
}

async function seedShards(env, hash) {
    const groups = Object.groupBy(rows, row => hash(row.id) % env.D1_TABLE_SHARDS.bindings.length);
    for (const [index, binding] of env.D1_TABLE_SHARDS.bindings.entries()) {
        await seed(env[binding], groups[index]);
    }
}

async function allocation(env) {
    const sizes = [];
    for (const binding of ['DIRECTORY', ...env.D1_TABLE_SHARDS.bindings]) {
        const result = await env[binding].prepare('SELECT 1').all();
        assert.ok(result.meta.size_after > 0);
        sizes.push(result.meta.size_after);
    }
    return { directory: sizes[0], first: sizes[1], bytes: sizes.reduce((sum, size) => sum + size, 0) };
}

function measuredAccess(access) {
    const counts = { all: 0, batch: 0, statements: 0 };
    return {
        counts,
        query(...args) {
            counts.all++;
            counts.statements++;
            return access.query(...args);
        },
        batch(binding, statements) {
            counts.batch++;
            counts.statements += statements.length;
            return access.batch(binding, statements);
        },
    };
}

// Operator queries run outside the Worker. Keep each .all() result until
// its metadata has been accounted for, including each member of a batch.
function moveMeter(env) {
    const rows = { read: 0, written: 0, covered: 0 };
    function observe(result) {
        assert.equal(result.success, true);
        assert.ok(Number.isSafeInteger(result.meta.rows_read));
        assert.ok(Number.isSafeInteger(result.meta.rows_written));
        rows.read += result.meta.rows_read;
        rows.written += result.meta.rows_written;
        rows.covered++;
        return result.results;
    }
    const meter = measuredAccess({
        async query(binding, sql, ...args) {
            return observe(await env[binding].prepare(sql).bind(...args).all());
        },
        async batch(binding, statements) {
            const results = await env[binding].batch(statements.map(([sql, ...args]) =>
                env[binding].prepare(sql).bind(...args)));
            results.forEach(observe);
        },
    });
    return { ...meter, rows };
}

function reportMove(t, label, meter, plan) {
    assert.equal(meter.counts.statements, meter.rows.covered);
    t.diagnostic(label + ' ' + JSON.stringify({
        ...meter.counts, ...meter.rows, planBytes: Buffer.byteLength(JSON.stringify(plan)),
    }));
}

function calls(stats) {
    return Object.values(stats.calls).reduce((sum, number) => sum + number, 0);
}

async function measure(t, label, request, status = 200, uncovered = 0) {
    const response = await request;
    assert.equal(response.status, status, label + ' ' + response.status);
    const stats = await response.json();
    assert.equal(stats.rows.covered + uncovered, stats.statements, label + ' metadata coverage');
    assert.ok(calls(stats) > 0 && stats.statements >= calls(stats), label);
    t.diagnostic(label + ' ' + JSON.stringify({ ...stats.calls, ...stats.rows, total: calls(stats), statements: stats.statements }));
    return stats;
}

async function audit(t, env, access, action, generation) {
    const topology = env.D1_TABLE_SHARDS;
    const preflight = measuredAccess(access);
    const compatible = await maintain(preflight.query, topology, 'preflight', 10000);
    assert.equal(compatible.phase, 'compatible');
    const meter = measuredAccess(access);
    const ready = await maintain(meter.query, topology, action, 10000, generation);
    assert.equal(ready.phase, 'ready');
    t.diagnostic(action + ' ' + JSON.stringify({ preflight: preflight.counts, audit: meter.counts }));
    return ready.generation;
}

async function expandLayouts(t, directory, buckets, moveAccess, generation) {
    await directory.expand();
    // Boot and migrate without running a model query before recovery.
    await measure(t, 'directory boot 101', directory.get('/api/no-such-route'), 404);
    const env = await directory.env();
    await env.DB_101.batch(columns.map(sql => env.DB_101.prepare(sql)));
    await audit(t, env, moveAccess(env), 'recover', generation);
    assert.deepEqual(await env.DB_101.prepare('SELECT count(*) FROM incidents').raw(), [[0]]);

    const access = moveMeter(await buckets.env());
    const plan = await planMove(access.query, 'DB_101');
    assert.equal(await resumeMove(access, plan), 'active');
    reportMove(t, 'bucket move', access, plan);
    await buckets.expand();
    await measure(t, 'bucket boot 101', buckets.get('/api/no-such-route'), 404);
    const current = await buckets.env();
    const moved = rows.filter(row => bucket(row.id) >= 16_384 - Math.floor(16_384 / 101));
    assert.deepEqual(await current.DB_101.prepare('SELECT id FROM incidents ORDER BY id').raw(),
        moved.map(row => [row.id]));
    t.diagnostic('moved ' + moved.length + ' records');
    return moved[0].id;
}

export async function compareLayouts(t, single, directory, buckets, moveAccess) {
    const apps = { single, directory, buckets };
    async function compare(label, request, status = 200, uncovered = 0) {
        const results = {};
        for (const [name, app] of Object.entries(apps)) {
            results[name] = await measure(t, label + ' ' + name, request(app), status, uncovered);
        }
        assert.deepEqual(results.directory.data, results.single.data, label);
        assert.deepEqual(results.buckets.data, results.single.data, label);
        return results;
    }

    await compare('fresh setup', app => app.get('/api/incidents'));
    const ordinary = await single.env();
    const verified = await directory.env();
    const fixed = await buckets.env();
    await seed(ordinary.DB, rows);
    await seedShards(verified, hashKey);
    await seedShards(fixed, bucket);

    const before = await allocation(verified);
    const generation = await audit(t, verified, moveAccess(verified), 'verify');
    const singleSize = await ordinary.DB.prepare('SELECT 1').all();
    t.diagnostic('allocated ' + JSON.stringify({
        single: singleSize.meta.size_after,
        before,
        verified: await allocation(verified),
        buckets: await allocation(fixed),
    }));
    assert.deepEqual(await verified.DIRECTORY.prepare('SELECT count(*) FROM _laravel_d1_record_placements').raw(), [[30000]]);
    assert.deepEqual(await verified.DB_01.prepare('SELECT count(*) FROM _laravel_d1_witnesses').raw(), [[30000]]);
    assert.deepEqual(await fixed.DIRECTORY.prepare('SELECT count(*) FROM _laravel_d1_record_placements').raw(), [[0]]);

    for (const app of Object.values(apps)) {
        await app.restart();
    }
    const cold = await compare('restart create', app => app.insert('cold'));
    assert.deepEqual(cold.single.data, { id: 'cold' });
    assert.ok(calls(cold.buckets) <= 525);
    assert.ok(cold.buckets.rows.read < 4800);
    assert.equal(cold.buckets.rows.written, 3);
    const warm = await compare('warm create', app => app.insert('warm'));
    assert.deepEqual(warm.single.data, { id: 'warm' });
    assert.ok(calls(warm.buckets) <= 10);
    assert.equal(warm.buckets.calls.batch + warm.buckets.calls.exec, 0);
    assert.deepEqual(warm.buckets.writes.map(write => write.binding), ['DB_85']);
    await compare('duplicate', app => app.insert('warm'), 500, 1);
    const find = await compare('find', app => app.find('warm'));
    assert.deepEqual(find.single.data, { id: 'warm' });
    const missing = await compare('absent', app => app.find('absent'));
    assert.equal(missing.single.data, null);

    const changed = await compare('keyed update', app => app.post('/api/reports/update-table/warm'));
    assert.equal(changed.single.data, 1);
    assert.ok(calls(changed.buckets) <= 11);
    const model = await compare('model update', app => app.post('/api/reports/update/cold'));
    assert.deepEqual(model.single.data, { id: 'cold', title: 'resolved', priority: 7 });

    const unavailable = { headers: { 'x-test-unavailable': 'DB_99' } };
    const path = '/api/reports/update-table/warm';
    const unaffected = await measure(t, 'outage single', single.post(path, unavailable));
    assert.equal(unaffected.data, 1);
    const failed = await measure(t, 'outage directory', directory.post(path, unavailable), 500, 1);
    assert.equal(failed.failed, 'DB_99');
    const local = await measure(t, 'outage buckets', buckets.post(path, unavailable));
    assert.equal(local.data, 1);

    const deleted = await compare('keyed delete', app => app.post('/api/reports/delete-table/warm'));
    assert.equal(deleted.single.data, 1);
    assert.ok(calls(deleted.buckets) <= 11);
    const repeated = await compare('delete retry', app => app.post('/api/reports/delete-table/warm'));
    assert.equal(repeated.single.data, 0);
    const removed = await compare('model delete', app => app.post('/api/reports/delete/cold'));
    assert.equal(removed.single.data, null);

    for (const [name, stage] of [['single', 'single'], ['directory', 'physical'], ['buckets', 'physical']]) {
        const request = apps[name].post('/api/incidents/ack', { headers: { 'x-test-interrupt': stage } });
        const lost = await measure(t, 'lost acknowledgement ' + name, request, 500);
        assert.equal(lost.interrupted, true);
    }
    await compare('create retry', app => app.insert('ack'), 500, 1);
    const recovered = await compare('read after retry', app => app.find('ack'));
    assert.deepEqual(recovered.single.data, { id: 'ack' });
    await compare('cleanup', app => app.post('/api/reports/delete-table/ack'));

    const all = await compare('ordered 30k', app => app.get('/api/reports/ordered'));
    assert.equal(all.single.data.length, 30000);
    for (const [name, app] of Object.entries(apps)) {
        const result = await measure(t, 'all ' + name, app.get('/api/incidents'));
        assert.deepEqual(result.data.map(row => row.id).sort(), rows.map(row => row.id));
    }
    async function checkRead(query, budget) {
        const results = await compare(query, app => app.get('/api/reports/' + query));
        for (const stats of [results.directory, results.buckets]) {
            assert.equal(stats.rows.written, 0);
            assert.ok(stats.rows.read > 0 && stats.rows.read <= budget, query + ' read ' + stats.rows.read);
        }
    }

    await checkRead('counts', 81000);
    await checkRead('table-page', 4000);
    await checkRead('simple', 4000);
    await checkRead('cursor', 4000);
    await checkRead('page-20', 42000);
    await checkRead('page-20?page=1301', 140000);
    await checkRead('page-20?page=1500', 140000);

    // A single tie spans every shard. Keep this setup outside request meters.
    const databases = [(await single.env()).DB];
    for (const app of [directory, buckets]) {
        const env = await app.env();
        databases.push(...env.D1_TABLE_SHARDS.bindings.map(binding => env[binding]));
    }
    for (const db of databases) {
        await db.prepare('UPDATE incidents SET priority = 2').run();
    }
    const tied = await compare('tied offset 26000', app => app.get('/api/reports/page-20?page=1301'));
    for (const stats of [tied.directory, tied.buckets]) {
        assert.equal(stats.rows.written, 0);
        assert.ok(stats.rows.read > 0 && stats.rows.read <= 140000);
    }
    for (const db of databases) {
        await db.prepare('UPDATE incidents SET priority = 2 + CAST(id AS INTEGER) % 11').run();
    }

    const moved = await expandLayouts(t, directory, buckets, moveAccess, generation);
    const found = await compare('expanded find', app => app.find(moved));
    assert.deepEqual(found.single.data, { id: moved });
    const updated = await compare('expanded update', app => app.post('/api/reports/update-table/' + moved));
    assert.equal(updated.single.data, 1);
    await compare('expanded 30k', app => app.get('/api/reports/ordered'));
    await compare('expanded page', app => app.get('/api/reports/page-20'));
}

export async function compareTransition(t, single, buckets) {
    async function compare(label, request, captured) {
        const ordinary = await measure(t, label + ' single', request(single));
        const fixed = await measure(t, label + ' buckets', captured ?? request(buckets));
        assert.deepEqual(fixed.data, ordinary.data, label);
        return fixed.data;
    }

    await compare('setup', app => app.get('/api/incidents'));
    const env = await buckets.env();
    await seed((await single.env()).DB, rows);
    await seedShards(env, bucket);
    const moved = rows.filter(row => bucket(row.id) >= 16_384 - Math.floor(16_384 / 101));
    assert.equal(moved.length, 306);
    const moving = moved[0].id;
    const stable = rows.find(row => bucket(row.id) < 16_384 - Math.floor(16_384 / 101)).id;
    const deep = app => app.get('/api/reports/page-20?page=1301');
    const lookup = app => app.find(moving);
    const update = app => app.post('/api/reports/update-table/' + stable);
    const access = moveMeter(env);
    const plan = await planTransition(access.query, 'DB_101');
    const captured = [];
    const duringCopy = {
        ...access,
        async batch(binding, statements) {
            await access.batch(binding, statements);
            if (captured.length === 0 && statements[0][0].startsWith('INSERT INTO incidents')) {
                captured.push(await lookup(buckets), await deep(buckets), await update(buckets));
            }
        },
    };

    assert.equal(await resumeTransition(duringCopy, plan), 'active');
    assert.equal(captured.length, 3);
    assert.deepEqual(await compare('copy find', lookup, captured[0]), { id: moving });
    await compare('copy deep', deep, captured[1]);
    assert.equal(await compare('copy update', update, captured[2]), 1);
    reportMove(t, 'transition', access, plan);
    assert.deepEqual(await env.DB_101.prepare('SELECT id FROM incidents ORDER BY id').raw(),
        moved.map(row => [row.id]));

    await buckets.expand();
    await measure(t, 'transition boot 101', buckets.get('/api/no-such-route'), 404);
    assert.deepEqual(await compare('active find', lookup), { id: moving });
    assert.equal(await compare('active update', update), 1);
    await compare('active deep', deep);
    const all = await compare('active ordered', app => app.get('/api/reports/ordered'));
    assert.equal(all.length, 30000);
}

async function seedBuckets(t, single, buckets) {
    await measure(t, 'setup single', single.get('/api/incidents'));
    await measure(t, 'setup buckets', buckets.get('/api/incidents'));
    await seed((await single.env()).DB, rows);
    await seedShards(await buckets.env(), bucket);
}

export async function compareTotals(t, single, buckets, install, active) {
    await seedBuckets(t, single, buckets);
    const page = app => app.get('/api/reports/page-20');
    const counts = app => app.get('/api/reports/window-counts');
    const mixed = app => app.get('/api/reports/counts');
    const create = app => app.insert('warm');
    const update = app => app.post('/api/reports/update-table/warm');
    const remove = app => app.post('/api/reports/delete-table/warm');
    const deep = app => app.get('/api/reports/page-20?page=1301');
    const cases = { page, deep, counts, mixed, create, update, remove };
    const baseline = {};
    for (const [label, request] of Object.entries(cases)) {
        const ordinary = await measure(t, label + ' single', request(single));
        baseline[label] = await measure(t, label + ' before', request(buckets));
        assert.deepEqual(baseline[label].data, ordinary.data);
    }

    await buckets.update(install);
    await measure(t, 'install totals', buckets.get('/api/no-such-route'), 404);
    await buckets.update(active);
    await measure(t, 'restart totals', buckets.get('/api/no-such-route'), 404);
    const results = {};
    for (const [label, request] of Object.entries(cases)) {
        results[label] = await measure(t, label + ' after', request(buckets));
        assert.deepEqual(results[label].data, baseline[label].data);
        assert.equal(calls(results[label]), calls(baseline[label]));
    }
    assert.equal(results.page.data.total, 30000);
    assert.ok(results.page.rows.read < baseline.page.rows.read - 20000);
    assert.ok(results.counts.rows.read < baseline.counts.rows.read - 60000);
    for (const label of ['create', 'update', 'remove']) {
        assert.equal(results[label].rows.written, baseline[label].rows.written + 1);
    }

    const env = await buckets.env();
    for (const name of env.D1_TABLE_SHARDS.bindings) {
        await env[name].prepare('DELETE FROM incidents').run();
    }
    const empty = await measure(t, 'empty counts', counts(buckets));
    assert.deepEqual(empty.data, [0, 0, 0]);
    assert.equal(empty.rows.read, results.counts.rows.read);
}

export async function comparePrepared(t, single, buckets, config, install) {
    await seedBuckets(t, single, buckets);
    await buckets.update(install);
    await measure(t, 'provision', buckets.get('/api/no-such-route'), 404);
    await buckets.update(config);
    const id = 'incident-41';
    const remove = '/api/reports/delete-table/' + id;
    const before = await measure(t, 'cold before', buckets.insert(id));
    assert.deepEqual(before.data, { id });
    assert.equal((await measure(t, 'reset', buckets.post(remove))).data, 1);

    const next = structuredClone(config);
    const topology = next.vars.D1_TABLE_SHARDS;
    const audit = moveMeter(await buckets.env());
    const { manifest, guard } = await prepareDeployment(buckets, audit.query, topology);
    await measure(t, 'audit guard', guard);
    reportMove(t, 'audit', audit, manifest);
    topology.prepared = manifest;
    await buckets.update(next);
    const after = await measure(t, 'cold after', buckets.insert(id));
    assert.deepEqual(after.data, (await measure(t, 'create single', single.insert(id))).data);
    assert.ok(calls(after) <= 20);
    assert.ok(after.rows.read <= 200);
    assert.equal(after.rows.written, before.rows.written);

    const warm = await measure(t, 'warm prepared', buckets.find(id));
    assert.deepEqual(warm.data, { id });
    assert.equal(warm.rows.written, 0);
    const page = '/api/reports/page-20';
    const result = await measure(t, 'prepared page', buckets.get(page));
    assert.deepEqual(result.data, (await measure(t, 'page single', single.get(page))).data);
    assert.equal(result.data.total, 30000);
    assert.equal((await measure(t, 'prepared delete', buckets.post(remove))).data, 1);
}

export async function compareCoordinated(t, single, buckets, config, spare) {
    await seedBuckets(t, single, buckets);
    const setup = moveMeter(await buckets.env());
    const audit = {
        ...buckets,
        async get(path) {
            const response = await buckets.get(path);
            await measure(t, 'coordination audit', response.clone());
            return response;
        },
    };
    const plan = await planCoordinated(audit, setup, spare);
    await enableCoordinated(setup, plan);
    reportMove(t, 'coordination plan', setup, plan);
    const [changed, removed] = plan.prefill;
    const cutoff = 16_384 - Math.floor(16_384 / (plan.base + 1));
    const [added, queued] = Array.from({ length: 10000 }, (_, i) => 'add-' + i)
        .filter(id => bucket(id) >= cutoff);
    assert.ok(added && queued);

    const lookup = app => app.find(changed.id);
    const update = app => app.post('/api/reports/update/' + changed.id);
    const remove = app => app.post('/api/reports/delete-table/' + removed.id);
    const insert = app => app.insert(added);
    const deep = app => app.get('/api/reports/page-20?page=1301');
    const page = app => app.get('/api/reports/page-20');
    const before = await measure(t, 'lookup before gate', lookup(buckets));
    config.vars.TEST_BUCKET_MOVE = plan.admission;
    await buckets.update(config);
    await measure(t, 'stable boot', buckets.get('/api/no-such-route'), 404);
    const admitted = await measure(t, 'lookup with gate', lookup(buckets));
    assert.deepEqual(admitted.data, before.data);
    assert.equal(calls(admitted), calls(before) + 2);
    assert.equal(admitted.rows.written, before.rows.written + 2);

    const env = await buckets.env();
    const meter = moveMeter(env);
    const copy = [];
    const waiting = [];
    // Consume streaming workerd responses as they arrive, even while the
    // operator is still copying the remaining batches.
    async function capture(request) {
        const response = await request;
        return new Response(await response.arrayBuffer(), { status: response.status });
    }
    const during = {
        async batch(binding, statements) {
            await meter.batch(binding, statements);
            if (copy.length === 0 && statements[0][0].startsWith('INSERT INTO incidents')) {
                for (const request of [update, remove, insert, deep]) {
                    copy.push(await capture(request(buckets)));
                }
            }
        },
        async query(binding, sql, ...args) {
            const result = await meter.query(binding, sql, ...args);
            if (sql.startsWith("UPDATE _fixture_move SET phase = 'closed'")) {
                waiting.push(capture(buckets.insert(queued)), capture(page(buckets)));
            }
            return result;
        },
    };

    assert.equal(await resumeCoordinated(during, plan), 'active');
    reportMove(t, 'coordinated move', meter, plan);
    assert.equal(copy.length, 4);
    assert.equal(waiting.length, 2);
    const [created, global] = await Promise.all(waiting);
    for (const [label, response, request] of [
        ['copy update', copy[0], update],
        ['copy delete', copy[1], remove],
        ['copy insert', copy[2], insert],
        ['copy deep', copy[3], deep],
    ]) {
        const result = await measure(t, label, response);
        const ordinary = await measure(t, label + ' single', request(single));
        assert.deepEqual(result.data, ordinary.data);
        assert.equal(result.waits, 0);
    }
    const write = await measure(t, 'queued insert', created);
    const read = await measure(t, 'queued page', global);
    assert.ok(write.waits > 0 && read.waits > 0);
    assert.deepEqual(write.data, (await measure(t, 'insert single', single.insert(queued))).data);
    assert.deepEqual(read.data, (await measure(t, 'page single', page(single))).data);

    const ordered = '/api/reports/ordered';
    const result = await measure(t, 'final ordered', buckets.get(ordered));
    assert.deepEqual(result.data, (await measure(t, 'final single', single.get(ordered))).data);
    assert.equal(result.data.length, 29999);

    // New keys default to priority zero and are absent from the filtered
    // order above. Include every field and every row in the final check.
    const all = await measure(t, 'all priorities', buckets.get('/api/reports/priorities'));
    const ordinary = await measure(t, 'all single', single.get('/api/reports/priorities'));
    const byId = (a, b) => a.id.localeCompare(b.id, 'en');
    assert.equal(all.data.length, 30001);
    assert.deepEqual(all.data.sort(byId), ordinary.data.sort(byId));
    const expected = plan.prefill.map(row => row.id).filter(id => id !== removed.id);
    expected.push(added, queued);
    assert.deepEqual(await env[spare].prepare('SELECT id FROM incidents ORDER BY id').raw(),
        expected.sort().map(id => [id]));
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _fixture_requests').raw(), []);
    t.diagnostic('admission ' + JSON.stringify({
        moved: expected.length, writeWaits: write.waits, readWaits: read.waits,
        writeMs: write.admissionMs, readMs: read.admissionMs,
    }));
}
