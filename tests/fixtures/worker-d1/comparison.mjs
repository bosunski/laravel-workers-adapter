import assert from 'node:assert/strict';
import {
    bucket, enableCoordinated, planCoordinated,
    prepareDeployment, resumeCoordinated,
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
