import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { localQueries, remoteQueries } from '../../../scripts/d1-placements.mjs';
import { maintain } from '../../../scripts/d1/placements.mjs';
import {
    enableCoordinated, planCoordinated, planMove, planTransition, prepareDeployment, resumeCoordinated,
    resumeMove, resumeTransition, retireCoordinated, retirePrepared,
} from './buckets.mjs';
import { compareCoordinated, compareLayouts, comparePrepared, compareTotals, compareTransition } from './comparison.mjs';

const { createTestHarness, getPlatformProxy } = createRequire(realpathSync(process.argv[2]))('wrangler');
const origin = 'https://shards.example';
const initial = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
initial.vars.D1_TABLE_SHARDS = {
    connection: 'incident_store',
    table: 'incidents',
    key: 'id',
    directory: 'DIRECTORY',
    bindings: ['DB_01', 'DB_02'],
};
const expanded = structuredClone(initial);
expanded.d1_databases.push({
    binding: 'DB_03',
    database_name: 'local-test-shard-03',
    database_id: '00000000-0000-4000-8000-000000000005',
});
expanded.vars.D1_TABLE_SHARDS.bindings.push('DB_03');

function withEmptyDirectory() {
    const replacement = structuredClone(expanded);
    replacement.d1_databases.find(db => db.binding === 'DIRECTORY').database_id = crypto.randomUUID();
    return replacement;
}

function options(t, config) {
    const configPath = './.logical-' + crypto.randomUUID() + '.json';
    writeFileSync(configPath, JSON.stringify(config), { flag: 'wx' });
    t.after(() => unlinkSync(configPath));
    return { workers: [{ configPath }] };
}

async function start(t, config = initial) {
    const server = createTestHarness(options(t, config));
    t.after(() => server.close());
    await server.listen();
    return {
        update: config => server.update(options(t, config)),
        env: () => server.getWorker(initial.name).getEnv(),
        get: (path, options) => server.fetch(origin + path, options),
        post: (path, options = {}) => server.fetch(origin + path, { ...options, method: 'POST' }),
        insert: id => server.fetch(origin + '/api/incidents/' + id, { method: 'POST' }),
        find: id => server.fetch(origin + '/api/incidents/' + id),
    };
}

async function ids(database) {
    return database.prepare('SELECT id FROM incidents ORDER BY id').raw();
}

async function allIncidents(app, path = '/api/incidents') {
    const response = await app.get(path);
    assert.equal(response.status, 200, await response.clone().text());
    const rows = await response.json();
    return rows.toSorted((left, right) => left.id.localeCompare(right.id, 'en'));
}

test('Incident::all reads every physical row across expansion without relying on placements', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);

    assert.equal((await app.insert('incident-41')).status, 200);
    assert.deepEqual(await allIncidents(app), [{ id: 'incident-41' }]);

    assert.equal((await app.insert('incident-40')).status, 200);
    await app.update(expanded);
    assert.equal((await app.insert('incident-45')).status, 200);
    const env = await app.env();
    await env.DIRECTORY.prepare("DELETE FROM _laravel_d1_record_placements WHERE record_key = 'incident-40'").run();

    assert.deepEqual(await allIncidents(app), [
        { id: 'incident-40' },
        { id: 'incident-41' },
        { id: 'incident-45' },
    ]);
    const placements = await env.DIRECTORY.prepare(
        'SELECT record_key FROM _laravel_d1_record_placements ORDER BY record_key',
    ).raw();
    assert.deepEqual(placements, [['incident-41'], ['incident-45']]);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
});

test('model reads hydrate nullable fields and compare non-leading keys byte for byte', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const env = await app.env();
    for (const db of [env.DB_01, env.DB_02]) {
        await db.prepare('ALTER TABLE incidents ADD COLUMN title TEXT').run();
    }
    await env.DB_01.prepare("INSERT INTO incidents VALUES ('A', 'One')").run();
    await env.DB_02.prepare("INSERT INTO incidents VALUES ('a', NULL)").run();

    assert.deepEqual(await allIncidents(app, '/api/incident-details'), [
        { title: null, id: 'a' },
        { title: 'One', id: 'A' },
    ]);
});

test('a query error on the second shard discards models read from the first', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const env = await app.env();
    await env.DB_01.prepare('INSERT INTO incidents VALUES (?)').bind('{"title":"First"}').run();
    await env.DB_02.prepare("INSERT INTO incidents VALUES ('invalid-json')").run();
    for (const db of [env.DB_01, env.DB_02]) {
        await db.prepare("ALTER TABLE incidents ADD COLUMN title TEXT AS (json_extract(id, '$.title'))").run();
    }
    assert.deepEqual(await env.DB_01.prepare('SELECT title FROM incidents').raw(), [['First']]);
    await assert.rejects(env.DB_02.prepare('SELECT title FROM incidents').raw(), /malformed JSON/);

    const response = await app.get('/api/incident-details');

    assert.equal(response.status, 500);
});

const reports = [
    { id: 'incident-40', title: '50% down', priority: 2 },
    { id: 'incident-41', title: '500 errors', priority: 10 },
    { id: 'incident-45', title: null, priority: 4 },
    { id: 'incident-46', title: '50% down', priority: 10 },
    { id: 'incident-47', title: null, priority: 11 },
    { id: 'incident-48', title: 'retry', priority: 1 },
];

// Run the same routes with just the Laravel connection binding changed.
async function reportApps(t) {
    const single = partitionsOnly();
    single.vars.TEST_SINGLE_DATABASE = '1';
    const ordinary = await start(t, single);
    const sharded = await start(t);
    for (const app of [ordinary, sharded]) {
        assert.equal((await app.insert('incident-40')).status, 200);
        assert.equal((await app.insert('incident-41')).status, 200);
    }

    await sharded.update(expanded);
    for (const app of [ordinary, sharded]) {
        for (const report of reports.slice(2)) {
            assert.equal((await app.insert(report.id)).status, 200);
        }
    }

    const { DB } = await ordinary.env();
    const { DB_01, DB_02, DB_03 } = await sharded.env();
    for (const db of [DB, DB_01, DB_02, DB_03]) {
        await db.batch([
            db.prepare('ALTER TABLE incidents ADD COLUMN title TEXT'),
            db.prepare('ALTER TABLE incidents ADD COLUMN priority INTEGER NOT NULL DEFAULT 0'),
            ...reports.map(({ id, title, priority }) =>
                db.prepare('UPDATE incidents SET title = ?, priority = ? WHERE id = ?').bind(title, priority, id)),
        ]);
    }
    return { ordinary, sharded };
}

test('grouped model filters, ranges, nullable fields and IN match one database after expansion', async t => {
    const { ordinary, sharded } = await reportApps(t);
    for (const app of [ordinary, sharded]) {
        const filtered = await allIncidents(app, '/api/reports/filtered');
        const selected = await allIncidents(app, '/api/reports/selected');

        assert.deepEqual(filtered, [reports[0], reports[2], reports[3]]);
        assert.deepEqual(selected, [reports[0], reports[1]]);
    }
});

test('the ordinary table builder returns the same filtered models', async t => {
    const { ordinary, sharded } = await reportApps(t);
    for (const app of [ordinary, sharded]) {
        const rows = await allIncidents(app, '/api/reports/table');

        assert.deepEqual(rows, [reports[1], reports[3], reports[4]]);
    }
});

test('text searches bind SQL punctuation and escape LIKE wildcards', async t => {
    const { ordinary, sharded } = await reportApps(t);
    for (const app of [ordinary, sharded]) {
        const response = await app.post('/api/reports/search', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify("%' OR 1 = 1 --"),
        });

        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), []);
    }
});

async function reportResponse(app, path) {
    const response = await app.get('/api/reports/' + path);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
}

test('global ordering matches a single database for mixed directions, ties and nulls', async t => {
    const { ordinary, sharded } = await reportApps(t);
    for (const app of [ordinary, sharded]) {
        const rows = await reportResponse(app, 'ordered');

        assert.deepEqual(rows, [reports[4], reports[2], reports[3], reports[0], reports[1]]);
    }
});

test('sorting by a numeric model column compares numbers and breaks ties by ID', async t => {
    const { sharded } = await reportApps(t);

    const rows = await reportResponse(sharded, 'priorities');

    assert.deepEqual(rows, [reports[4], reports[1], reports[3], reports[2], reports[0], reports[5]]);
});

test('concurrent ordered reads return the complete global order after restart', async t => {
    const { sharded } = await reportApps(t);
    await sharded.update(revision(expanded, 1));

    const results = await coldBurst(() => sharded.get('/api/reports/ordered'));

    assert.deepEqual(results, Array(16).fill([reports[4], reports[2], reports[3], reports[0], reports[1]]));
});

test('ordering fails on explicit collations instead of silently changing text order', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const { DB_01, DB_02 } = await app.env();
    for (const db of [DB_01, DB_02]) {
        await db.prepare('ALTER TABLE incidents ADD COLUMN title TEXT COLLATE NOCASE').run();
        await db.prepare('ALTER TABLE incidents ADD COLUMN priority INTEGER').run();
    }

    assert.equal((await app.get('/api/reports/ordered')).status, 500);
});

test('model and table counts match one database including filtered and empty sets', async t => {
    const { ordinary, sharded } = await reportApps(t);
    const { DIRECTORY } = await sharded.env();
    await DIRECTORY.prepare('DELETE FROM _laravel_d1_record_placements').run();

    for (const app of [ordinary, sharded]) {
        const counts = await reportResponse(app, 'counts');

        assert.deepEqual(counts, [6, 4, 0, 3]);
    }
});

function measuredConfig(config) {
    return { ...config, main: 'trace.mjs', compatibility_flags: ['nodejs_als'] };
}

function traceSql() {
    const config = measuredConfig(structuredClone(expanded));
    config.vars.TEST_TRACE_SQL = '1';
    return config;
}

test('D1 counters cover every execution method and isolate concurrent requests', async t => {
    const app = await start(t, measuredConfig(initial));
    const responses = await Promise.all([app.get('/test/counters'), app.get('/test/counters')]);

    for (const response of responses) {
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            calls: { first: 1, all: 1, raw: 1, run: 1, batch: 1, exec: 1 },
            statements: 7,
        });
    }
});

function largeLayout(size = 100) {
    const config = measuredConfig(structuredClone(expanded));
    for (let n = 4; n <= size; n++) {
        const binding = 'DB_' + String(n).padStart(2, '0');
        config.d1_databases.push({ binding, database_name: 'fixture-' + n, database_id: crypto.randomUUID() });
        config.vars.D1_TABLE_SHARDS.bindings.push(binding);
    }
    return config;
}

async function hundredShards(t) {
    const config = largeLayout();
    const single = partitionsOnly();
    single.vars.TEST_SINGLE_DATABASE = '1';
    const ordinary = await start(t, single);
    const sharded = await start(t, config);
    assert.deepEqual(await allIncidents(ordinary), []);
    const setup = await sharded.get('/api/incidents');
    assert.equal(setup.status, 200, await setup.clone().text());
    assert.deepEqual((await setup.json()).data, []);

    const { DB } = await ordinary.env();
    const env = await sharded.env();
    const bindings = config.vars.D1_TABLE_SHARDS.bindings;
    const insert = `
        WITH RECURSIVE seq(n) AS (
            SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n + 1 < ?1
        )
        INSERT INTO incidents SELECT printf('%06d', n * ?2 + ?3), NULL, 5 FROM seq
    `;
    async function seed(db, size, stride, index) {
        await db.batch([
            db.prepare('ALTER TABLE incidents ADD COLUMN title TEXT'),
            db.prepare('ALTER TABLE incidents ADD COLUMN priority INTEGER NOT NULL DEFAULT 0'),
            db.prepare(insert).bind(size, stride, index),
            db.prepare('CREATE INDEX by_priority ON incidents(priority DESC, id ASC)'),
        ]);
    }

    await seed(DB, 30000, 1, 0);
    for (const [index, binding] of bindings.entries()) {
        await seed(env[binding], 300, 100, index);
    }
    await sharded.update(revision(config, 1));
    return { ordinary, sharded };
}

function callCount(stats) {
    return Object.values(stats.calls).reduce((sum, count) => sum + count, 0);
}

function assertBudget(result, label, maxCalls, maxStatements) {
    const calls = callCount(result);
    const message = label + ' used ' + calls + ' D1 calls and ' + result.statements + ' statements';
    assert.ok(calls > 0 && calls <= maxCalls, message);
    assert.ok(result.statements >= calls && result.statements <= maxStatements, message);
}

test('100-shard pagination matches single D1 within cold and warm budgets', { timeout: 90000 }, async t => {
    const { ordinary, sharded } = await hundredShards(t);
    const expected = await reportResponse(ordinary, 'page-20');
    assert.equal(expected.total, 30000);

    const cold = await reportResponse(sharded, 'page-20');

    assert.deepEqual(cold.data, expected);
    assert.ok(cold.calls.batch > 0);
    assert.ok(cold.statements > callCount(cold));
    assertBudget(cold, 'restart', 950, 1350);

    const warm = await reportResponse(sharded, 'page-20');

    assert.deepEqual(warm.data, expected);
    assert.ok(warm.calls.raw > 0);
    assert.ok(warm.calls.first > 0);
    assertBudget(warm, 'first page', 211, 211);

    const pages = [
        ['page-20?page=2', 311],
        ['page-20?page=5', 311],
        ['page-20?page=1301', 1250],
        ['page-20?page=1500', 1350],
        ['page-20?page=1501', 106],
        ['simple', 106],
        ['cursor', 106],
        ['slice/9223372036854775807', 206],
    ];
    for (const [path, budget] of pages) {
        const baseline = await reportResponse(ordinary, path);
        const page = await reportResponse(sharded, path);

        assert.deepEqual(page.data, baseline);
        assertBudget(page, path, budget, budget);
    }
});

test('ordinary and limited counts return one scalar row per shard', async t => {
    const { sharded } = await reportApps(t);
    await sharded.update(traceSql());

    const counts = await reportResponse(sharded, 'counts');
    const window = await reportResponse(sharded, 'window');

    assert.deepEqual(counts.data, [6, 4, 0, 3]);
    assert.equal(window.data[0], 2);
    assert.equal(counts.queries.length, 12);
    const limited = window.queries.filter(query => query.sql.startsWith('select count(*)'));
    assert.equal(limited.length, 3);
    for (const query of [...counts.queries, ...limited]) {
        assert.match(query.sql, /^select count\(\*\) as `aggregate`, /);
        assert.doesNotMatch(query.sql, / limit | offset | order by /);
        assert.match(query.statement, /pragma_table_info/);
        assert.equal(query.rows, 1);
    }
    assert.deepEqual(limited.map(query => query.binding), expanded.vars.D1_TABLE_SHARDS.bindings);
    assert.ok(limited.every(query => query.sql.includes(' where ')));
});

test('count limits cap the global total and large offsets never wrap', async t => {
    const { ordinary, sharded } = await reportApps(t);

    const counts = await reportResponse(sharded, 'window-counts');

    assert.deepEqual(counts, await reportResponse(ordinary, 'window-counts'));
    assert.deepEqual(counts, [2, 0, 2]);
});

test('counts reject non-text keys even beyond a limited window', async t => {
    const { sharded } = await reportApps(t);
    const { DB_03 } = await sharded.env();
    await DB_03.prepare("INSERT INTO incidents (id, priority) VALUES (x'ABCD', 99)").run();

    assert.equal((await sharded.get('/api/reports/counts')).status, 500);
    assert.equal((await sharded.get('/api/reports/window')).status, 500);
});

test('counts reflect physical matches while full reads reject duplicate keys', async t => {
    const { sharded } = await reportApps(t);
    const { DB_03 } = await sharded.env();
    await DB_03.prepare("INSERT INTO incidents (id) VALUES ('incident-40')").run();

    assert.deepEqual(await reportResponse(sharded, 'counts'), [7, 4, 0, 3]);
    assert.equal((await sharded.get('/api/incidents')).status, 500);

    await DB_03.prepare("DELETE FROM incidents WHERE id = 'incident-40'").run();
    assert.deepEqual(await reportResponse(sharded, 'counts'), [6, 4, 0, 3]);
});

test('counts reject incomplete deployments', async t => {
    const { sharded } = await reportApps(t);
    await sharded.update(initial);

    assert.equal((await sharded.get('/api/reports/counts')).status, 500);
});

async function seedReports({ ordinary, sharded }, sizes) {
    const { DB } = await ordinary.env();
    const env = await sharded.env();
    await DB.prepare('DELETE FROM incidents').run();
    const insert = `
        WITH RECURSIVE seq(n) AS (
            SELECT 1 WHERE ?1 > 0 UNION ALL SELECT n + 1 FROM seq WHERE n < ?1
        )
        INSERT INTO incidents (id, title, priority)
        SELECT printf('%06d-%d', n, ?2), nullif(n % 5, 0), 2 + n % 7 FROM seq
    `;
    for (const [index, binding] of expanded.vars.D1_TABLE_SHARDS.bindings.entries()) {
        const db = env[binding];
        await db.prepare('DELETE FROM incidents').run();
        await db.prepare(insert).bind(sizes[index], index).run();
        await DB.prepare(insert).bind(sizes[index], index).run();
    }
}

function pageReads(queries, limit) {
    const reads = queries.filter(query => query.sql.startsWith('select `incidents`.`id`, `incidents`.`title`'));
    const bindings = expanded.vars.D1_TABLE_SHARDS.bindings;
    assert.deepEqual(reads.map(query => query.binding).sort(), bindings);
    for (const read of reads) {
        assert.match(read.sql, / order by /);
        assert.ok(read.sql.includes(' limit ' + limit + ' offset '));
        assert.ok(read.rows <= limit);
    }
    return reads;
}

test('paginate(20) and deep filtered pages transfer bounded rows on 30,000 records', async t => {
    const apps = await reportApps(t);
    const { ordinary, sharded } = apps;
    await seedReports(apps, [10000, 10000, 10000]);
    await sharded.update(traceSql());

    const first = await reportResponse(sharded, 'page-20');

    assert.deepEqual(first.data, await reportResponse(ordinary, 'page-20'));
    assert.equal(first.data.total, 30000);
    assert.equal(first.queries.length, 6);
    assert.ok(first.queries.every(query => !query.sql.startsWith('select 1 from')));
    for (const read of pageReads(first.queries, 20)) {
        assert.equal(read.rows, 20);
        assert.match(read.statement, /pragma_index_xinfo/);
        assert.match(read.sql, /where `incidents`\.`priority` >= \? order by `incidents`\.`priority` desc, `incidents`\.`id` asc limit 20 offset 0$/);
    }

    const deep = await reportResponse(sharded, 'page?page=13001');

    assert.deepEqual(deep.data, await reportResponse(ordinary, 'page?page=13001'));
    assert.equal(deep.data.data.length, 2);
    pageReads(deep.queries, 2);
    const boundaries = deep.queries.filter(query => query.sql.startsWith('select `incidents`.`priority`, `incidents`.`id` from'));
    assert.ok(boundaries.length > 0);
    for (const read of boundaries) {
        assert.match(read.sql, / limit [1-3] offset [0-9]+$/);
        assert.ok(read.rows <= 3);
    }
    assert.ok(deep.queries.length <= 90);
    assert.ok(deep.queries.reduce((sum, query) => sum + query.rows, 0) <= 90);
});

test('deep offset refills just the consumed shard across tied and empty partitions', async t => {
    const apps = await reportApps(t);
    const { ordinary, sharded } = apps;
    await seedReports(apps, [0, 29999, 1]);
    await sharded.update(traceSql());

    for (const offset of [1, 80, 26000, 29998, 30000, 30001, '9223372036854775807']) {
        const path = 'slice/' + offset;
        const { data, queries } = await reportResponse(sharded, path);

        assert.deepEqual(data, await reportResponse(ordinary, path));
        assert.ok(queries.length <= 90, 'too many data calls at offset ' + offset);
        assert.ok(queries.every(query => query.rows <= 3));
    }
});

test('small offsets reuse a shard’s sorted tuples until its buffer empties', async t => {
    const apps = await reportApps(t);
    const { ordinary, sharded } = apps;
    await seedReports(apps, [0, 80, 0]);
    await sharded.update(traceSql());

    const page = await reportResponse(sharded, 'page-20?page=2');

    assert.deepEqual(page.data, await reportResponse(ordinary, 'page-20?page=2'));
    const probes = page.queries.filter(query => query.sql.startsWith('select `incidents`.`priority`, `incidents`.`id` from'));
    const perShard = Object.groupBy(probes, query => query.binding);
    assert.ok(perShard.DB_02.length > perShard.DB_01.length);
    assert.equal(perShard.DB_01.length, perShard.DB_03.length);
    assert.ok(probes.length < 20);
});

test('simple and cursor pages push lookahead and cursor comparisons to every shard', async t => {
    const apps = await reportApps(t);
    const { ordinary, sharded } = apps;
    await seedReports(apps, [30, 30, 30]);
    await sharded.update(traceSql());

    const simple = await reportResponse(sharded, 'simple');
    const first = await reportResponse(sharded, 'cursor');

    assert.deepEqual(simple.data, await reportResponse(ordinary, 'simple'));
    assert.deepEqual(first.data, await reportResponse(ordinary, 'cursor'));
    for (const page of [simple, first]) {
        assert.equal(page.queries.length, 3);
        for (const read of pageReads(page.queries, 3)) {
            assert.equal(read.rows, 3);
            assert.ok(read.sql.endsWith('limit 3 offset 0'));
        }
    }

    const path = 'cursor?cursor=' + encodeURIComponent(first.data.next_cursor);
    const next = await reportResponse(sharded, path);

    assert.deepEqual(next.data, await reportResponse(ordinary, path));
    assert.equal(next.queries.length, 3);
    for (const read of pageReads(next.queries, 3)) {
        assert.match(read.sql, /priority` < \? or .*priority` = \? and .*id` COLLATE BINARY > \?/);
    }
});

test('mixed ordering with nulls and ties survives skew, empty shards and offsets past the end', async t => {
    const apps = await reportApps(t);
    const { ordinary, sharded } = apps;
    await seedReports(apps, [0, 503, 7]);

    for (const offset of [1, 50, 100, 103, 210, 505, 509, 510, 999, 4294967296]) {
        const path = 'slice/' + offset;
        const rows = await reportResponse(sharded, path);

        assert.deepEqual(rows, await reportResponse(ordinary, path));
    }
});

test('a page checks only the merged candidates while a full read detects hidden duplicates', async t => {
    const apps = await reportApps(t);
    const { sharded } = apps;
    await seedReports(apps, [30, 30, 30]);
    const { DB_03 } = await sharded.env();
    await DB_03.prepare("INSERT INTO incidents (id, priority) VALUES ('000006-0', 2)").run();

    const page = await reportResponse(sharded, 'page');

    assert.equal(page.total, 91);
    assert.deepEqual(page.data.map(row => row.id), ['000006-0', '000006-1']);
    assert.equal((await sharded.get('/api/incidents')).status, 500);
});

test('a duplicate within the merged candidates fails the page', async t => {
    const { sharded } = await reportApps(t);
    const { DB_03 } = await sharded.env();
    await DB_03.prepare("INSERT INTO incidents (id, priority) VALUES ('incident-40', 2)").run();

    assert.equal((await sharded.get('/api/reports/page-20')).status, 500);
});

test('an insert checks for an existing key outside its hash destinations before reserving it', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const { DB_01, DB_02, DIRECTORY } = await app.env();
    await DB_02.prepare("INSERT INTO incidents VALUES ('incident-40')").run();

    assert.equal((await app.insert('incident-40')).status, 500);

    assert.deepEqual(await ids(DB_01), []);
    assert.deepEqual(await ids(DB_02), [['incident-40']]);
    assert.deepEqual(await DIRECTORY.prepare('SELECT * FROM _laravel_d1_record_placements').raw(), []);
});

test('a retained placement cannot duplicate a key on a different shard', async t => {
    const { sharded } = await reportApps(t);
    const { DB_01, DB_03 } = await sharded.env();
    await DB_01.prepare("DELETE FROM incidents WHERE id = 'incident-40'").run();
    await DB_03.prepare("INSERT INTO incidents (id) VALUES ('incident-40')").run();

    assert.equal((await sharded.insert('incident-40')).status, 500);

    assert.equal(await DB_01.prepare("SELECT id FROM incidents WHERE id = 'incident-40'").first(), null);
    assert.equal(await DB_03.prepare("SELECT id FROM incidents WHERE id = 'incident-40'").first('id'), 'incident-40');
});

test('an incomplete deployment cannot insert even with a retained placement', async t => {
    const { sharded } = await reportApps(t);
    const { DB_01 } = await sharded.env();
    await DB_01.prepare("DELETE FROM incidents WHERE id = 'incident-40'").run();
    await sharded.update(initial);

    assert.equal((await sharded.insert('incident-40')).status, 500);

    const env = await sharded.env();
    assert.equal(await env.DB_01.prepare("SELECT id FROM incidents WHERE id = 'incident-40'").first(), null);
});

test('schema checks preserve positional projections, binary values and empty headers', async t => {
    const { ordinary, sharded } = await reportApps(t);
    const { DB } = await ordinary.env();
    const { DB_01, DB_02, DB_03 } = await sharded.env();
    for (const db of [DB, DB_01, DB_02, DB_03]) {
        await db.batch([
            db.prepare('ALTER TABLE incidents ADD COLUMN present TEXT'),
            db.prepare('ALTER TABLE incidents ADD COLUMN definition BLOB'),
            db.prepare('ALTER TABLE incidents ADD COLUMN "42" INTEGER'),
            db.prepare('ALTER TABLE incidents ADD COLUMN __proto__ TEXT'),
        ]);
    }

    assert.deepEqual(await reportResponse(sharded, 'projected'), []);

    for (const db of [DB, DB_01]) {
        await db.prepare(`UPDATE incidents SET definition = x'00FF', "42" = 4,
            __proto__ = 'value' WHERE id = 'incident-40'`).run();
    }
    const rows = await reportResponse(sharded, 'projected');

    assert.deepEqual(rows, await reportResponse(ordinary, 'projected'));
    assert.deepEqual(rows, [[null, 'incident-40', [0, 255], 4, 'value']]);
});

test('a 100-column wildcard page validates separately to stay within the D1 column limit', async t => {
    const { ordinary, sharded } = await reportApps(t);
    const { DB } = await ordinary.env();
    const { DB_01, DB_02, DB_03 } = await sharded.env();
    const extra = Array.from({ length: 97 }, (_, index) => 'extra_' + index + ' TEXT');
    for (const db of [DB, DB_01, DB_02, DB_03]) {
        await db.batch([
            db.prepare('ALTER TABLE incidents RENAME TO previous'),
            db.prepare('CREATE TABLE incidents (id TEXT PRIMARY KEY, title TEXT, priority INTEGER, ' + extra.join(', ') + ')'),
            db.prepare('INSERT INTO incidents (id, title, priority) SELECT * FROM previous'),
        ]);
    }
    await sharded.update(traceSql());

    const page = await reportResponse(sharded, 'table-page');

    assert.deepEqual(page.data, await reportResponse(ordinary, 'table-page'));
    assert.deepEqual(page.data, reports.slice(0, 2));
    assert.equal(page.queries.length, 3);
    for (const query of page.queries) {
        assert.match(query.statement, /^select \* from `incidents`/);
    }
});

for (const [label, change] of [
    ['wrong binding', "UPDATE _laravel_d1_identity SET binding = 'DB_03'"],
    ['wrong physical identity', "UPDATE _laravel_d1_identity SET identity = 'other'"],
    ['changed owner', "UPDATE _laravel_d1_owner SET owner = 'other'"],
    ['missing owner', 'DELETE FROM _laravel_d1_owner'],
    ['partition claim', "UPDATE _laravel_d1_identity SET partition_key = 'other'"],
]) {
    test('a warm guarded page rejects ' + label + ' on an empty shard', async t => {
        const apps = await reportApps(t);
        const { sharded } = apps;
        await seedReports(apps, [20, 0, 20]);
        assert.equal((await reportResponse(sharded, 'page-20')).total, 40);
        const { DB_02 } = await sharded.env();

        await DB_02.prepare(change).run();

        assert.equal((await sharded.get('/api/reports/page-20')).status, 500);
        assert.equal((await sharded.get('/api/reports/simple')).status, 500);
    });
}

for (const [label, binding, change] of [
    ['changed directory owner', 'DIRECTORY', "UPDATE _laravel_d1_owners SET owner = 'other'"],
    ['missing publication', 'DIRECTORY', 'DELETE FROM _laravel_d1_table_topologies'],
    ['missing recorded layout', 'DB_01', 'DELETE FROM _laravel_d1_layout'],
    ['mismatched recorded size', 'DB_01', 'UPDATE _laravel_d1_layout SET shard_count = 2'],
    ['wrong first binding', 'DB_01', "UPDATE _laravel_d1_identity SET binding = 'DB_02'"],
]) {
    test('a warm guarded read rejects ' + label, async t => {
        const { sharded } = await reportApps(t);
        assert.equal((await reportResponse(sharded, 'page-20')).total, 5);
        const env = await sharded.env();

        await env[binding].prepare(change).run();

        assert.equal((await sharded.get('/api/reports/counts')).status, 500);
        assert.equal((await sharded.get('/api/reports/simple')).status, 500);
    });
}

test('a deep page rejects schema drift on an empty shard', async t => {
    const apps = await reportApps(t);
    const { sharded } = apps;
    await seedReports(apps, [40, 40, 0]);
    assert.equal((await reportResponse(sharded, 'slice/60')).length, 3);

    const { DB_03 } = await sharded.env();
    await DB_03.prepare('ALTER TABLE incidents ADD COLUMN detail TEXT').run();

    assert.equal((await sharded.get('/api/reports/slice/60')).status, 500);
});

test('an invalid key in a boundary probe aborts the page', async t => {
    const apps = await reportApps(t);
    const { sharded } = apps;
    await seedReports(apps, [0, 0, 0]);
    const { DB_02 } = await sharded.env();
    await DB_02.prepare("INSERT INTO incidents (id) VALUES (x'ABCD')").run();

    assert.equal((await sharded.get('/api/reports/slice/1')).status, 500);
});

test('an unsafe numeric order value in a boundary probe aborts the page', async t => {
    const { sharded } = await reportApps(t);
    const { DB_02 } = await sharded.env();
    await DB_02.prepare("INSERT INTO incidents (id, priority) VALUES ('unsafe', 9007199254740992)").run();

    assert.equal((await sharded.get('/api/reports/slice/1')).status, 500);
});

test('filtered global pagination matches all Laravel page metadata and splits ties across pages', async t => {
    const { ordinary, sharded } = await reportApps(t);
    const expected = [[reports[4], reports[1]], [reports[3], reports[2]], [reports[0]], []];
    for (const [index, rows] of expected.entries()) {
        const path = 'page?page=' + (index + 1);
        const baseline = await reportResponse(ordinary, path);
        const page = await reportResponse(sharded, path);

        assert.deepEqual(page, baseline);
        assert.equal(page.total, 5);
        assert.equal(page.last_page, 3);
        assert.equal(page.current_page, index + 1);
        assert.deepEqual(page.data, rows);
    }
});

test('simple pagination fetches its extra row globally and stops at the last page', async t => {
    const { ordinary, sharded } = await reportApps(t);
    for (const number of [1, 2, 3]) {
        const path = 'simple?page=' + number;
        const baseline = await reportResponse(ordinary, path);
        const page = await reportResponse(sharded, path);

        assert.deepEqual(page, baseline);
        assert.equal(page.next_page_url !== null, number < 3);
    }
});

test('Laravel cursors round-trip across shards and keep tied priorities on adjacent pages', async t => {
    const { ordinary, sharded } = await reportApps(t);
    const first = await reportResponse(sharded, 'cursor');
    assert.deepEqual(first, await reportResponse(ordinary, 'cursor'));
    assert.deepEqual(first.data, [reports[4], reports[1]]);
    assert.equal(typeof first.next_cursor, 'string');

    const next = 'cursor?cursor=' + encodeURIComponent(first.next_cursor);
    const second = await reportResponse(sharded, next);
    assert.deepEqual(second, await reportResponse(ordinary, next));
    assert.deepEqual(second.data, [reports[3], reports[2]]);
    assert.equal(typeof second.prev_cursor, 'string');

    const previous = 'cursor?cursor=' + encodeURIComponent(second.prev_cursor);
    const back = await reportResponse(sharded, previous);
    assert.deepEqual(back, await reportResponse(ordinary, previous));
    assert.deepEqual(back.data, first.data);
});

test('pagination without an explicit order uses a stable text key across shards', async t => {
    const { sharded } = await reportApps(t);
    const rows = [];
    for (const number of [1, 2, 3]) {
        const page = await reportResponse(sharded, 'default-page?page=' + number);
        rows.push(...page.data);
    }

    assert.deepEqual(rows, reports);
});

test('limit and offset apply once across all shards for both count and get', async t => {
    const { ordinary, sharded } = await reportApps(t);
    for (const app of [ordinary, sharded]) {
        const result = await reportResponse(app, 'window');

        assert.deepEqual(result, [2, [reports[2], reports[0]]]);
    }
});

async function reportWrite(app, path) {
    const response = await app.post('/api/reports/' + path);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
}

test('ordinary model updates return the changed model and persist on its original shard', async t => {
    const { ordinary, sharded } = await reportApps(t);
    const { DIRECTORY, DB_01, DB_03 } = await sharded.env();
    await DIRECTORY.prepare("DELETE FROM _laravel_d1_record_placements WHERE record_key = 'incident-40'").run();

    for (const app of [ordinary, sharded]) {
        const updated = await reportWrite(app, 'update/incident-40');

        assert.deepEqual(updated, { id: 'incident-40', title: 'resolved', priority: 7 });
        assert.deepEqual(await reportResponse(app, 'priorities'), [
            reports[4], reports[1], reports[3], updated, reports[2], reports[5],
        ]);
    }
    assert.deepEqual(await ids(DB_01), [['incident-40']]);
    assert.deepEqual(await ids(DB_03), [['incident-45'], ['incident-46']]);
});

test('model and table builders return exact affected counts for keyed updates', async t => {
    const { ordinary, sharded } = await reportApps(t);
    for (const app of [ordinary, sharded]) {
        assert.equal(await reportWrite(app, 'update-selected/incident-45'), 1);
        assert.equal(await reportWrite(app, 'update-table/incident-45'), 1);
        assert.equal(await reportWrite(app, 'update-table/absent'), 0);

        const rows = await allIncidents(app, '/api/reports/priorities');
        assert.deepEqual(rows[2], { id: 'incident-45', title: 'reviewed', priority: 8 });
    }
});

for (const path of ['move-key', 'broad-update']) {
    test('rejects ' + path + ' before changing any rows', async t => {
        const { sharded } = await reportApps(t);

        const response = await sharded.post('/api/reports/' + path);

        assert.equal(response.status, 500);
        assert.deepEqual(await allIncidents(sharded, '/api/reports/priorities'), reports);
    });
}

test('a duplicate on a later shard prevents even a mapped update', async t => {
    const { sharded } = await reportApps(t);
    const { DB_01, DB_03 } = await sharded.env();
    await DB_03.prepare("INSERT INTO incidents (id) VALUES ('incident-40')").run();

    const response = await sharded.post('/api/reports/update-selected/incident-40');

    assert.equal(response.status, 500);
    assert.deepEqual(await DB_01.prepare("SELECT priority FROM incidents WHERE id = 'incident-40'").raw(), [[2]]);
    assert.deepEqual(await DB_03.prepare("SELECT priority FROM incidents WHERE id = 'incident-40'").raw(), [[0]]);
});

test('a self-referencing update cannot cascade into a second primary key', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const { DB_01, DB_02 } = await app.env();
    for (const db of [DB_01, DB_02]) {
        await db.batch([
            db.prepare('DROP TABLE incidents'),
            db.prepare('CREATE TABLE incidents (id TEXT PRIMARY KEY REFERENCES incidents(title) ON UPDATE CASCADE, title TEXT UNIQUE)'),
        ]);
    }
    await DB_01.prepare("INSERT INTO incidents VALUES ('incident-40', 'incident-42'), ('incident-42', 'incident-40')").run();

    const response = await app.post('/api/reports/update-table/incident-40');

    assert.equal(response.status, 500);
    assert.deepEqual(await DB_01.prepare('SELECT * FROM incidents ORDER BY id').raw(), [
        ['incident-40', 'incident-42'],
        ['incident-42', 'incident-40'],
    ]);
});

test('updates reject an inbound action on another table before it can cascade back', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const { DB_01, DB_02 } = await app.env();
    for (const db of [DB_01, DB_02]) {
        await db.batch([
            db.prepare('DROP TABLE incidents'),
            db.prepare('CREATE TABLE incidents (id TEXT PRIMARY KEY REFERENCES links(name) ON UPDATE CASCADE, title TEXT UNIQUE)'),
            db.prepare('CREATE TABLE links (name TEXT PRIMARY KEY REFERENCES incidents(title) ON UPDATE CASCADE)'),
        ]);
    }
    await DB_01.batch([
        DB_01.prepare('PRAGMA defer_foreign_keys = ON'),
        DB_01.prepare("INSERT INTO incidents VALUES ('incident-40', 'incident-42'), ('incident-42', 'incident-40')"),
        DB_01.prepare("INSERT INTO links VALUES ('incident-40'), ('incident-42')"),
    ]);

    const response = await app.post('/api/reports/update-table/incident-40');

    assert.equal(response.status, 500);
    assert.deepEqual(await ids(DB_01), [['incident-40'], ['incident-42']]);
    assert.deepEqual(await DB_01.prepare('SELECT name FROM links ORDER BY name').raw(), [['incident-40'], ['incident-42']]);
});

test('a keyed update cannot replace another row on a unique conflict', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const { DB_01, DB_02 } = await app.env();
    for (const db of [DB_01, DB_02]) {
        await db.batch([
            db.prepare('DROP TABLE incidents'),
            db.prepare('CREATE TABLE incidents (id TEXT PRIMARY KEY, title TEXT UNIQUE ON CONFLICT REPLACE)'),
        ]);
    }
    await DB_01.prepare("INSERT INTO incidents VALUES ('incident-40', 'first'), ('incident-42', 'reviewed')").run();

    const response = await app.post('/api/reports/update-table/incident-40');

    assert.equal(response.status, 500);
    assert.deepEqual(await DB_01.prepare('SELECT * FROM incidents ORDER BY id').raw(), [
        ['incident-40', 'first'],
        ['incident-42', 'reviewed'],
    ]);
});

test('a partial deployment refuses a keyed update even for a visible record', async t => {
    const { sharded } = await reportApps(t);
    await sharded.update(initial);

    const response = await sharded.post('/api/reports/update-selected/incident-40');

    assert.equal(response.status, 500);
    const { DB_01 } = await sharded.env();
    assert.deepEqual(await DB_01.prepare('SELECT priority FROM incidents').raw(), [[2]]);
});

test('model deletion removes only the requested row and preserves routing on reinsertion', async t => {
    const { ordinary, sharded } = await reportApps(t);
    for (const app of [ordinary, sharded]) {
        assert.equal(await reportWrite(app, 'delete/incident-40'), null);
        assert.deepEqual(await allIncidents(app, '/api/reports/priorities'), reports.slice(1));

        assert.equal((await app.insert('incident-40')).status, 200);
        assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    }
    const { DB_01, DB_03 } = await sharded.env();
    assert.deepEqual(await ids(DB_01), [['incident-40']]);
    assert.deepEqual(await ids(DB_03), [['incident-45'], ['incident-46']]);
});

test('keyed model and table deletes return the affected count, including after a retry', async t => {
    const { ordinary, sharded } = await reportApps(t);
    const { DIRECTORY } = await sharded.env();
    await DIRECTORY.prepare('DELETE FROM _laravel_d1_record_placements').run();

    for (const app of [ordinary, sharded]) {
        assert.equal(await reportWrite(app, 'delete-selected/incident-40'), 1);
        assert.equal(await reportWrite(app, 'delete-selected/incident-40'), 0);
        assert.equal(await reportWrite(app, 'delete-table/incident-45'), 1);
        assert.equal(await reportWrite(app, 'delete-table/incident-45'), 0);

        assert.deepEqual(await allIncidents(app, '/api/reports/priorities'), [
            reports[1], reports[3], reports[4], reports[5],
        ]);
    }
});

for (const path of ['broad-delete', 'multiple-delete']) {
    test('rejects ' + path + ' without deleting from any shard', async t => {
        const { sharded } = await reportApps(t);

        const response = await sharded.post('/api/reports/' + path);

        assert.equal(response.status, 500);
        assert.deepEqual(await allIncidents(sharded, '/api/reports/priorities'), reports);
    });
}

test('ambiguous deletes leave both copies intact', async t => {
    const { sharded } = await reportApps(t);
    const { DB_01, DB_03 } = await sharded.env();
    await DB_03.prepare("INSERT INTO incidents (id) VALUES ('incident-40')").run();

    const response = await sharded.post('/api/reports/delete/incident-40');

    assert.equal(response.status, 500);
    assert.deepEqual(await ids(DB_01), [['incident-40']]);
    assert.deepEqual(await ids(DB_03), [['incident-40'], ['incident-45'], ['incident-46']]);
});

for (const action of ['CASCADE', 'SET NULL', 'SET DEFAULT']) {
    test('a delete rejects an inbound ON DELETE ' + action + ' before touching the parent', async t => {
        const { sharded } = await reportApps(t);
        const { DB_01 } = await sharded.env();
        await DB_01.batch([
            DB_01.prepare('CREATE TABLE links (parent TEXT REFERENCES incidents(id) ON DELETE ' + action + ')'),
            DB_01.prepare("INSERT INTO links VALUES ('incident-40')"),
        ]);

        const response = await sharded.post('/api/reports/delete-table/incident-40');

        assert.equal(response.status, 500);
        assert.deepEqual(await ids(DB_01), [['incident-40']]);
        assert.deepEqual(await DB_01.prepare('SELECT parent FROM links').raw(), [['incident-40']]);
    });
}

test('delete compares text keys byte for byte even if the column defaults to NOCASE', async t => {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const { DB_01, DB_02 } = await app.env();
    for (const db of [DB_01, DB_02]) {
        await db.batch([
            db.prepare('DROP TABLE incidents'),
            db.prepare('CREATE TABLE incidents (id TEXT COLLATE NOCASE, PRIMARY KEY (id COLLATE BINARY))'),
        ]);
    }
    await DB_01.prepare("INSERT INTO incidents VALUES ('incident-40'), ('INCIDENT-40')").run();

    assert.equal(await reportWrite(app, 'delete-table/incident-40'), 1);
    assert.deepEqual(await ids(DB_01), [['INCIDENT-40']]);
});

test('deleting an unmapped legacy row permits exactly one reinsertion after expansion', async t => {
    const { sharded } = await reportApps(t);
    const { DIRECTORY, DB_01, DB_03 } = await sharded.env();
    await DIRECTORY.prepare("DELETE FROM _laravel_d1_record_placements WHERE record_key = 'incident-40'").run();

    assert.equal(await reportWrite(sharded, 'delete-selected/incident-40'), 1);
    assert.deepEqual(await ids(DB_01), []);
    assert.equal(await (await sharded.find('incident-40')).json(), null);

    assert.equal((await sharded.insert('incident-40')).status, 200);
    assert.equal((await sharded.insert('incident-40')).status, 500);
    assert.deepEqual(await ids(DB_01), []);
    assert.deepEqual(await ids(DB_03), [['incident-40'], ['incident-45'], ['incident-46']]);
    assert.deepEqual(await (await sharded.find('incident-40')).json(), { id: 'incident-40' });
});

for (const [problem, sql] of [
    ['duplicate ID', "INSERT INTO incidents VALUES ('incident-40')"],
    ['inconsistent schema on an empty shard', 'ALTER TABLE incidents ADD COLUMN extra TEXT'],
    ['missing table', 'DROP TABLE incidents'],
    ['changed owner', "UPDATE _laravel_d1_owner SET owner = 'replacement'"],
    ['non-text ID', "INSERT INTO incidents VALUES (x'ABCD')"],
    ['changed physical identity', "UPDATE _laravel_d1_identity SET identity = 'replacement'"],
]) {
    test('a warm model read fails on ' + problem, async t => {
        const app = await start(t);
        assert.equal((await app.insert('incident-40')).status, 200);
        assert.deepEqual(await allIncidents(app), [{ id: 'incident-40' }]);
        const env = await app.env();
        await env.DB_02.prepare(sql).run();

        const response = await app.get('/api/incidents');

        assert.equal(response.status, 500);
    });
}

test('a warm read notices a new directory publication before the first shard records it', async t => {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    const env = await app.env();
    const layout = JSON.parse(await env.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards'));
    layout.shards.push({ binding: 'DB_03', identity: 'other', partition_key: null });
    layout.published_sizes.push(3);
    await env.DIRECTORY.prepare('UPDATE _laravel_d1_table_topologies SET shards = ?').bind(JSON.stringify(layout)).run();

    const response = await app.get('/api/incidents');

    assert.equal(response.status, 500);
});

test('a deployment missing the appended binding can still find a mapped ID but cannot list a prefix', async t => {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    await app.update(expanded);
    assert.equal((await app.insert('incident-45')).status, 200);

    await app.update(initial);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    assert.equal((await app.get('/api/incidents')).status, 500);

    await app.update(expanded);
    assert.deepEqual(await allIncidents(app), [{ id: 'incident-40' }, { id: 'incident-45' }]);
});

test('expansion preserves existing IDs and concurrent inserts create one physical row', async t => {
    const app = await start(t);
    for (const id of ['incident-40', 'incident-41']) {
        const response = await app.insert(id);
        assert.equal(response.status, 200, await response.clone().text());
        assert.deepEqual(await response.json(), { id });
    }

    await app.update(expanded);
    for (const id of ['incident-40', 'incident-41']) {
        const response = await app.find(id);
        assert.equal(response.status, 200, await response.clone().text());
        assert.deepEqual(await response.json(), { id });
    }
    assert.equal((await app.insert('incident-40')).status, 500);

    const creates = await Promise.all([app.insert('incident-45'), app.insert('incident-45')]);
    assert.deepEqual(creates.map(response => response.status).sort(), [200, 500]);
    assert.deepEqual(await (await app.find('incident-45')).json(), { id: 'incident-45' });

    const env = await app.env();
    assert.deepEqual(await ids(env.DB_01), [['incident-40']]);
    assert.deepEqual(await ids(env.DB_02), [['incident-41']]);
    assert.deepEqual(await ids(env.DB_03), [['incident-45']]);
});

test('replacing the directory blocks reads and writes until the original is restored', async t => {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    await app.update(expanded);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });

    await app.update(withEmptyDirectory());
    assert.equal((await app.find('incident-40')).status, 500);
    assert.equal((await app.insert('incident-40')).status, 500);
    const env = await app.env();
    assert.deepEqual(await ids(env.DB_01), [['incident-40']]);
    assert.deepEqual(await ids(env.DB_03), []);
    assert.deepEqual(await env.DIRECTORY.prepare("SELECT name FROM sqlite_schema WHERE name GLOB '_laravel_*'").raw(), []);

    await app.update(expanded);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
});

test('fresh setup detects a directory alias before claiming any shard', async t => {
    const app = await start(t, directoryOnShard(expanded, 'DB_03'));
    assert.equal((await app.insert('incident-45')).status, 500);
    const rejected = await app.env();
    for (const db of [rejected.DB_01, rejected.DB_02, rejected.DB_03]) {
        assert.deepEqual(await db.prepare("SELECT name FROM sqlite_schema WHERE name != '_cf_KV'").raw(), []);
    }

    await app.update(expanded);
    assert.equal((await app.insert('incident-45')).status, 200);
    const corrected = await app.env();
    assert.deepEqual(await ids(corrected.DB_03), [['incident-45']]);
});

test('a rejected directory leaves the third shard empty for a corrected expansion', async t => {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);

    await app.update(directoryOnShard(expanded, 'DB_03'));
    assert.equal((await app.insert('incident-45')).status, 500);
    const rejected = await app.env();
    assert.deepEqual(await rejected.DB_03.prepare("SELECT name FROM sqlite_schema WHERE name != '_cf_KV'").raw(), []);

    await app.update(expanded);
    assert.equal((await app.insert('incident-45')).status, 200);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    const corrected = await app.env();
    assert.deepEqual(await ids(corrected.DB_03), [['incident-45']]);
});

test('partition registration cannot claim a populated logical database', async t => {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);

    const response = await app.post('/test/register/DB_01');
    assert.equal(response.status, 409);
    assert.equal(await response.text(), 'The D1 shard identity does not match the directory.');
    assert.equal((await app.post('/test/create/acme')).status, 409);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
});

test('a registered but unassigned partition database cannot become a logical shard', async t => {
    const app = await start(t);
    assert.equal((await app.post('/test/register/DB_01')).status, 204);

    assert.equal((await app.insert('incident-40')).status, 500);
    const env = await app.env();
    assert.deepEqual(await env.DB_01.prepare("SELECT name FROM sqlite_schema WHERE name = 'incidents'").raw(), []);
    assert.equal((await app.post('/test/create/acme')).status, 204);
});

test('case variants of an insert column cannot route a different value than SQLite stores', async t => {
    const app = await start(t);
    const response = await app.post('/api/duplicate-columns');

    assert.equal(response.status, 200);
    assert.match(await response.text(), /Sharded D1 supports single-row inserts/);
    const env = await app.env();
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _laravel_d1_record_placements').raw(), []);
    assert.deepEqual(await ids(env.DB_01), []);
    assert.deepEqual(await ids(env.DB_02), []);
});

for (const definition of [
    'id TEXT PRIMARY KEY COLLATE NOCASE',
    'id INTEGER PRIMARY KEY',
    'id TEXT, workspace TEXT, PRIMARY KEY (id, workspace)',
]) {
    test('expansion rejects an incompatible key before publishing the new layout: ' + definition, async t => {
        const app = await start(t);
        assert.equal((await app.find('missing')).status, 200);
        const original = await app.env();
        await original.DB_02.batch([
            original.DB_02.prepare('DROP TABLE incidents'),
            original.DB_02.prepare('CREATE TABLE incidents (' + definition + ')'),
        ]);

        await app.update(expanded);
        assert.equal((await app.insert('incident-45')).status, 500);
        const env = await app.env();
        const layout = await env.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
        assert.equal(JSON.parse(layout).shards.length, 2);
        assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _laravel_d1_record_placements').raw(), []);

        await env.DB_02.batch([
            env.DB_02.prepare('DROP TABLE incidents'),
            env.DB_02.prepare('CREATE TABLE incidents (id TEXT PRIMARY KEY)'),
        ]);
        assert.equal((await app.insert('incident-45')).status, 200);
        assert.deepEqual(await ids(env.DB_03), [['incident-45']]);
    });
}

async function fixedLayout(t) {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    const original = await app.env();

    // Recreate the old layout, before per-record placements and ownership markers.
    const topology = await original.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
    await original.DIRECTORY.batch([
        original.DIRECTORY.prepare('UPDATE _laravel_d1_table_topologies SET shards = ?')
            .bind(JSON.stringify(JSON.parse(topology).shards)),
        original.DIRECTORY.prepare('DROP TABLE _laravel_d1_record_placements'),
        original.DIRECTORY.prepare('DROP TABLE _laravel_d1_owners'),
    ]);
    await original.DB_01.prepare('DROP TABLE _laravel_d1_owner').run();
    await original.DB_02.prepare('DROP TABLE _laravel_d1_owner').run();
    return app;
}

test('rejected partition registration does not prevent fixed-layout adoption', async t => {
    const app = await fixedLayout(t);
    assert.equal((await app.post('/test/register/DB_01')).status, 409);

    await app.update(expanded);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    assert.equal((await app.insert('incident-45')).status, 200);
});

test('only the original directory can adopt shards from the fixed-layout prototype', async t => {
    const app = await fixedLayout(t);

    await app.update(withEmptyDirectory());
    assert.equal((await app.insert('incident-40')).status, 500);

    await app.update(expanded);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    assert.equal((await app.insert('incident-40')).status, 500);
    const env = await app.env();
    assert.deepEqual(await ids(env.DB_01), [['incident-40']]);
    assert.deepEqual(await ids(env.DB_03), []);
});

test('changing the connection name cannot claim the same physical shards', async t => {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);

    const renamed = structuredClone(initial);
    renamed.vars.D1_TABLE_SHARDS.connection = 'other_store';
    await app.update(renamed);
    assert.equal((await app.find('incident-40')).status, 500);
    const env = await app.env();
    const connections = await env.DIRECTORY.prepare('SELECT connection FROM _laravel_d1_table_topologies').raw();
    assert.deepEqual(connections, [['incident_store']]);
});

test('lookups and legacy placement compare IDs byte for byte even on a NOCASE column', async t => {
    const app = await start(t);
    assert.equal((await app.find('missing')).status, 200);
    const original = await app.env();
    for (const db of [original.DB_01, original.DB_02]) {
        await db.batch([
            db.prepare('DROP TABLE incidents'),
            db.prepare('CREATE TABLE incidents (id TEXT COLLATE NOCASE, PRIMARY KEY (id COLLATE BINARY))'),
        ]);
    }
    await original.DB_01.prepare("INSERT INTO incidents VALUES ('incident-40')").run();
    await original.DB_02.prepare("INSERT INTO incidents VALUES ('incident-41')").run();

    await app.update(expanded);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    const missing = await app.find('INCIDENT-40');
    assert.equal(missing.status, 200);
    assert.equal(await missing.json(), null);

    // This ID hashes to DB_03 after expansion. Its lowercase variant stays on DB_02.
    assert.equal((await app.insert('INCIDENT-41')).status, 200);
    const env = await app.env();
    assert.deepEqual(await ids(env.DB_02), [['incident-41']]);
    assert.deepEqual(await ids(env.DB_03), [['INCIDENT-41']]);
});

for (const [field, invalid] of [['key', 'idd'], ['table', 'incdents']]) {
    test('correcting an unpublished ' + field + ' keeps ownership and permits a retry', async t => {
        const typo = structuredClone(initial);
        typo.vars.D1_TABLE_SHARDS[field] = invalid;
        const app = await start(t, typo);
        assert.equal((await app.insert('incident-40')).status, 500);
        const original = await app.env();
        assert.deepEqual(await original.DIRECTORY.prepare('SELECT * FROM _laravel_d1_table_topologies').raw(), []);
        const identity = await original.DB_01.prepare('SELECT identity FROM _laravel_d1_identity').first('identity');
        assert.equal(typeof identity, 'string');

        assert.equal((await app.post('/test/register/DB_01')).status, 409);
        await app.update(withEmptyDirectory());
        assert.equal((await app.insert('incident-40')).status, 500);

        const foreign = structuredClone(initial);
        foreign.vars.D1_TABLE_SHARDS.connection = 'other_store';
        await app.update(foreign);
        assert.equal((await app.insert('incident-40')).status, 500);

        await app.update(initial);
        assert.equal((await app.insert('incident-40')).status, 200);
        const env = await app.env();
        assert.equal(await env.DB_01.prepare('SELECT identity FROM _laravel_d1_identity').first('identity'), identity);
        const published = await env.DIRECTORY.prepare(
            'SELECT connection, table_name, key_column FROM _laravel_d1_table_topologies',
        ).raw();
        assert.deepEqual(published, [['incident_store', 'incidents', 'id']]);
        assert.deepEqual(await ids(env.DB_01), [['incident-40']]);

        await app.update(typo);
        assert.equal((await app.find('incident-40')).status, 500);
    });
}

for (const [field, invalid, claimed, unused] of [
    ['key', 'idd', 'table:incident_store:incidents:idd', 'table:incident_store:incidents:id'],
    ['table', 'incdents', 'table:incident_store:incdents', 'table:incident_store:incidents'],
]) {
    test('a retry from the ' + field + '-scoped prototype keeps the original shard owner', async t => {
        const typo = structuredClone(initial);
        typo.vars.D1_TABLE_SHARDS[field] = invalid;
        const app = await start(t, typo);
        assert.equal((await app.insert('incident-40')).status, 500);
        const original = await app.env();

        // The old retry recorded another owner but could not take over either shard.
        await original.DIRECTORY.batch([
            original.DIRECTORY.prepare('UPDATE _laravel_d1_owners SET scope = ?').bind(claimed),
            original.DIRECTORY.prepare("INSERT INTO _laravel_d1_owners (rowid, scope, owner) VALUES (-1, ?, 'unused')")
                .bind(unused),
        ]);

        await app.update(initial);
        assert.equal((await app.insert('incident-40')).status, 200);
        const env = await app.env();
        assert.deepEqual(await ids(env.DB_01), [['incident-40']]);
    });
}

function aliasDefault() {
    const config = structuredClone(initial);
    const primary = config.d1_databases.find(db => db.binding === 'DB');
    config.d1_databases.find(db => db.binding === 'DB_01').database_id = primary.database_id;
    return config;
}

test('logical setup rejects a physical alias of an empty default database', async t => {
    const app = await start(t, aliasDefault());
    assert.equal((await app.insert('incident-40')).status, 500);
    const env = await app.env();
    assert.deepEqual(await env.DB.prepare("SELECT name FROM sqlite_schema WHERE name = 'incidents'").raw(), []);
});

test('partition registration rejects a default alias before default migrations', async t => {
    const app = await start(t, aliasDefault());
    const response = await app.post('/test/register/DB_01');
    assert.equal(response.status, 409);
    assert.equal((await app.post('/test/create/acme')).status, 409);
    const env = await app.env();
    assert.deepEqual(await env.DB.prepare("SELECT name FROM sqlite_schema WHERE name = 'labels'").raw(), []);
});

test('a populated sqliteData table is not an internal SQLite table', async t => {
    const app = await start(t);
    const env = await app.env();
    await env.DB_01.batch([
        env.DB_01.prepare('CREATE TABLE sqliteData (id INTEGER PRIMARY KEY)'),
        env.DB_01.prepare('INSERT INTO sqliteData VALUES (42)'),
    ]);
    assert.equal((await app.post('/test/register/DB_01')).status, 409);
    assert.equal((await app.post('/test/create/acme')).status, 409);
    assert.deepEqual(await env.DB_01.prepare('SELECT id FROM sqliteData').raw(), [[42]]);
    assert.deepEqual(await env.DB_01.prepare("SELECT name FROM sqlite_schema WHERE name GLOB '_laravel_*'").raw(), []);
});

test('a missing migration catalog leaves fresh shards available for the corrected connection', async t => {
    const typo = structuredClone(initial);
    typo.vars.D1_TABLE_SHARDS.connection = 'incident_stroe';
    const app = await start(t, typo);
    assert.equal((await app.insert('incident-40')).status, 500);
    const before = await app.env();
    for (const db of [before.DB_01, before.DB_02]) {
        assert.deepEqual(await db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB '_laravel_d1_*'").raw(), []);
    }

    await app.update(initial);
    assert.equal((await app.insert('incident-40')).status, 200);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
});

test('a trigger that rewrites the ID prevents admission of a routed table', async t => {
    const app = await start(t);
    assert.equal((await app.find('missing')).status, 200);
    const before = await app.env();
    await before.DB_01.prepare(
        'CREATE TRIGGER normalize AFTER INSERT ON incidents BEGIN UPDATE incidents SET id = lower(new.id) WHERE id = new.id; END',
    ).run();

    await app.update(expanded);
    assert.equal((await app.insert('A')).status, 500);
    const env = await app.env();
    assert.deepEqual(await ids(env.DB_01), []);
    const layout = await env.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
    assert.equal(JSON.parse(layout).shards.length, 2);
});

test('a lost placement cannot hide or duplicate an incident after another expansion', async t => {
    const app = await start(t);
    assert.equal((await app.find('missing')).status, 200);
    await app.update(expanded);
    assert.equal((await app.insert('incident-45')).status, 200);
    const before = await app.env();
    assert.deepEqual(await ids(before.DB_03), [['incident-45']]);
    await before.DIRECTORY.prepare("DELETE FROM _laravel_d1_record_placements WHERE record_key = 'incident-45'").run();

    await app.update(fourShards());
    assert.deepEqual(await (await app.find('incident-45')).json(), { id: 'incident-45' });
    assert.equal((await app.insert('incident-45')).status, 500);

    const env = await app.env();
    assert.deepEqual(await ids(env.DB_01), []);
    assert.deepEqual(await ids(env.DB_02), []);
    assert.deepEqual(await ids(env.DB_03), [['incident-45']]);
    assert.deepEqual(await ids(env.DB_04), []);
});

async function restoreTwoShardDirectory(t) {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    const original = await app.env();
    const previous = await original.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
    await app.update(expanded);
    assert.equal((await app.insert('incident-45')).status, 200);
    const before = await app.env();
    await before.DIRECTORY.batch([
        before.DIRECTORY.prepare("DELETE FROM _laravel_d1_record_placements WHERE record_key = 'incident-45'"),
        before.DIRECTORY.prepare('UPDATE _laravel_d1_table_topologies SET shards = ?').bind(previous),
    ]);
    return { app, previous };
}

test('a partial deployment cannot write an ID missing from a restored directory', async t => {
    const { app } = await restoreTwoShardDirectory(t);
    await app.update(initial);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    assert.equal((await app.get('/api/incidents')).status, 500);
    assert.equal((await app.find('incident-45')).status, 500);
    assert.equal((await app.insert('incident-45')).status, 500);

    await app.update(expanded);
    assert.deepEqual(await (await app.find('incident-45')).json(), { id: 'incident-45' });
    const env = await app.env();
    assert.deepEqual(await ids(env.DB_02), []);
    assert.deepEqual(await ids(env.DB_03), [['incident-45']]);
});

test('ambiguous records block lookup and reinsertion without reserving a destination', async t => {
    const app = await start(t);
    assert.equal((await app.find('missing')).status, 200);
    await app.update(expanded);
    assert.equal((await app.find('missing')).status, 200);
    const env = await app.env();
    for (const db of [env.DB_02, env.DB_03]) {
        await db.prepare("INSERT INTO incidents VALUES ('incident-45')").run();
    }

    assert.equal((await app.find('incident-45')).status, 500);
    assert.equal((await app.insert('incident-45')).status, 500);
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _laravel_d1_record_placements').raw(), []);
});

test('a restored directory cannot substitute a different third database', async t => {
    const { app, previous } = await restoreTwoShardDirectory(t);
    const replacement = structuredClone(expanded);
    replacement.d1_databases.find(db => db.binding === 'DB_03').database_id = crypto.randomUUID();
    await app.update(replacement);
    assert.equal((await app.insert('incident-45')).status, 500);
    const blocked = await app.env();
    assert.equal(await blocked.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards'), previous);

    await app.update(expanded);
    assert.deepEqual(await (await app.find('incident-45')).json(), { id: 'incident-45' });
});

test('a warm Worker rejects a trigger added after admission', async t => {
    const app = await start(t);
    assert.equal((await app.find('missing')).status, 200);
    const env = await app.env();
    await env.DB_01.prepare(
        'CREATE TRIGGER normalize AFTER INSERT ON incidents BEGIN UPDATE incidents SET id = upper(new.id) WHERE id = new.id; END',
    ).run();

    assert.equal((await app.insert('incident-40')).status, 500);
    assert.deepEqual(await ids(env.DB_01), []);
    await env.DB_01.prepare('DROP TRIGGER normalize').run();
    assert.equal((await app.insert('incident-40')).status, 200);
    assert.deepEqual(await ids(env.DB_01), [['incident-40']]);
});

function partitionsOnly() {
    const config = structuredClone(initial);
    delete config.vars.D1_TABLE_SHARDS;
    return config;
}

async function assignedPartition(t, config = partitionsOnly()) {
    const app = await start(t, config);
    assert.equal((await app.post('/test/register/DB_01')).status, 204);
    assert.equal((await app.post('/test/create/acme')).status, 204);
    const write = await app.post('/api/shards/expanded/acme', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify('private'),
    });
    assert.equal(write.status, 200);
    return app;
}

test('the default starter refuses an existing partition before booting the default app', async t => {
    const app = await assignedPartition(t);
    const rebound = partitionsOnly();
    rebound.d1_databases.find(db => db.binding === 'DB').database_id =
        rebound.d1_databases.find(db => db.binding === 'DB_01').database_id;
    await app.update(rebound);

    assert.equal((await app.get('/api/labels')).status, 500);
    const env = await app.env();
    assert.deepEqual(await env.DB_01.prepare('SELECT key, value FROM labels').raw(), [['shared-id', 'private']]);

    const read = await app.get('/api/shards/expanded/acme');
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { key: 'shared-id', value: 'private' });
});

async function failedRetry(app) {
    const result = await app.post('/test/register-broken/DB_01');
    assert.equal(result.status, 500);
    assert.match(await result.text(), /Deliberately failed shard migration/);
}

async function verifyRecovery(app) {
    const env = await app.env();
    const state = () => env.DIRECTORY.prepare("SELECT state FROM _laravel_d1_shards WHERE binding = 'DB_01'").first('state');
    assert.equal(await state(), 1);
    assert.equal((await app.post('/test/create/acme')).status, 409);

    assert.equal((await app.post('/test/register/DB_01')).status, 204);
    assert.equal(await state(), 2);
    assert.equal((await app.post('/test/create/acme')).status, 204);
}

test('warm registration checks the requested catalog and quarantines a failed retry', async t => {
    const app = await start(t, partitionsOnly());
    assert.equal((await app.post('/test/register/DB_01')).status, 204);
    await failedRetry(app);
    await verifyRecovery(app);
});

test('a failed retry after restart blocks allocation until registration succeeds', async t => {
    const app = await start(t, partitionsOnly());
    assert.equal((await app.post('/test/register/DB_01')).status, 204);
    const restarted = partitionsOnly();
    restarted.vars.REVISION = 'next';
    await app.update(restarted);
    await failedRetry(app);
    await verifyRecovery(app);
});

test('retrying migrations preserves a live partition and its data', async t => {
    const app = await assignedPartition(t);
    await failedRetry(app);
    const read = await app.get('/api/shards/expanded/acme');
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { key: 'shared-id', value: 'private' });
    assert.equal((await app.post('/test/create/other')).status, 409);
});

function fourShards() {
    const config = structuredClone(expanded);
    config.vars.D1_TABLE_SHARDS.bindings.push('DB_04');
    config.d1_databases.push({ binding: 'DB_04', database_name: 'local-test-shard-04', database_id: crypto.randomUUID() });
    return config;
}

test('recovery skips unpublished shard counts on a direct expansion', async t => {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    await app.update(fourShards());
    assert.equal((await app.find('missing')).status, 200);
    const env = await app.env();
    const layout = await env.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
    assert.deepEqual(JSON.parse(layout).published_sizes, [2, 4]);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
});

test('a directory rollback retains all shard counts published before recovery', async t => {
    const { app } = await restoreTwoShardDirectory(t);
    await app.update(fourShards());
    assert.deepEqual(await (await app.find('incident-45')).json(), { id: 'incident-45' });
    const env = await app.env();
    const layout = await env.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
    assert.deepEqual(JSON.parse(layout).published_sizes, [2, 3, 4]);
    assert.equal((await app.insert('incident-45')).status, 500);
    assert.deepEqual(await ids(env.DB_03), [['incident-45']]);
});

test('a directory rollback cannot move a partition to an earlier available shard', async t => {
    const app = await start(t, partitionsOnly());
    assert.equal((await app.post('/test/register/DB_02')).status, 204);
    assert.equal((await app.post('/test/create/acme')).status, 204);
    const write = await app.post('/api/shards/expanded/acme', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify('private'),
    });
    assert.equal(write.status, 200);
    assert.equal((await app.post('/test/register/DB_01')).status, 204);
    const original = await app.env();
    await original.DIRECTORY.prepare("DELETE FROM _laravel_d1_placements WHERE partition_key = 'acme'").run();

    const restarted = partitionsOnly();
    restarted.vars.REVISION = 'restored';
    await app.update(restarted);
    const retry = await app.post('/test/create/acme');
    assert.equal(retry.status, 409);
    assert.equal(await retry.text(), 'The D1 shard owner does not match the directory.');

    const env = await app.env();
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _laravel_d1_placements').raw(), []);
    assert.deepEqual(await env.DB_01.prepare('SELECT partition_key FROM _laravel_d1_identity').raw(), [[null]]);
    assert.deepEqual(await env.DB_02.prepare('SELECT partition_key FROM _laravel_d1_identity').raw(), [['acme']]);
    assert.deepEqual(await env.DB_02.prepare('SELECT key, value FROM labels').raw(), [['shared-id', 'private']]);
});

test('a rollback before registration still detects an owner on a configured database', async t => {
    const app = await assignedPartition(t);
    assert.equal((await app.post('/test/register/DB_02')).status, 204);
    const env = await app.env();
    await env.DIRECTORY.batch([
        env.DIRECTORY.prepare("DELETE FROM _laravel_d1_placements WHERE partition_key = 'acme'"),
        env.DIRECTORY.prepare("DELETE FROM _laravel_d1_registrations WHERE binding = 'DB_01'"),
        env.DIRECTORY.prepare("DELETE FROM _laravel_d1_shards WHERE binding = 'DB_01'"),
    ]);

    const retry = await app.post('/test/create/acme');
    assert.equal(retry.status, 409);
    assert.equal(await retry.text(), 'The D1 shard owner does not match the directory.');
    assert.deepEqual(await env.DB_02.prepare('SELECT partition_key FROM _laravel_d1_identity').raw(), [[null]]);
    assert.deepEqual(await env.DB_01.prepare('SELECT key, value FROM labels').raw(), [['shared-id', 'private']]);
});

async function coldBurst(request) {
    // Consume each workerd response while its request is live, even when
    // other requests in the burst are still initializing their connections.
    return Promise.all(Array.from({ length: 16 }, async (_, index) => {
        const response = await request(index);
        assert.equal(response.status, 200);
        return response.json();
    }));
}

function revision(config, number) {
    const next = structuredClone(config);
    next.vars.REVISION = String(number);
    return next;
}

test('concurrent cold logical reads complete after every restart', { timeout: 60000 }, async t => {
    const app = await start(t);
    for (let run = 0; run < 8; run++) {
        await app.update(revision(initial, run));
        const rows = await coldBurst(() => app.find('missing'));
        assert.deepEqual(rows, Array(16).fill(null));
    }
});

test('concurrent cold logical inserts apply fresh migrations once', { timeout: 30000 }, async t => {
    const app = await start(t);
    const rows = await coldBurst(index => app.insert('cold-' + index));
    assert.deepEqual(rows, Array.from({ length: 16 }, (_, index) => ({ id: 'cold-' + index })));
    const env = await app.env();
    for (const db of [env.DB_01, env.DB_02]) {
        assert.deepEqual(await db.prepare('SELECT count(*) FROM migrations').raw(), [[1]]);
    }
});

test('concurrent cold partition opens return the assigned row after every restart', { timeout: 60000 }, async t => {
    const app = await assignedPartition(t);
    for (let run = 0; run < 8; run++) {
        await app.update(revision(partitionsOnly(), run));
        const rows = await coldBurst(() => app.get('/api/shards/expanded/acme'));
        assert.deepEqual(rows, Array(16).fill({ key: 'shared-id', value: 'private' }));
    }
});

function directoryOnShard(config, binding) {
    const rebound = structuredClone(config);
    rebound.d1_databases.find(db => db.binding === 'DIRECTORY').database_id =
        rebound.d1_databases.find(db => db.binding === binding).database_id;
    return rebound;
}

async function tenantSnapshot(app, binding = 'DIRECTORY') {
    const db = (await app.env())[binding];
    return {
        schema: await db.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').raw(),
        labels: await db.prepare('SELECT key, value FROM labels').raw(),
    };
}

for (const [operation, request, status, message] of [
    ['read', app => app.get('/api/shards/expanded/acme'), 404, 'The D1 partition does not exist.'],
    ['read before expansion', app => app.get('/api/shards/initial/acme'), 404, 'The D1 partition does not exist.'],
    ['allocation', app => app.post('/test/create/beta'), 409, 'No registered D1 shard is available.'],
    ['registration', app => app.post('/test/register/DB_02'), 409, 'The D1 shard identity does not match the directory.'],
]) {
    test('a misdirected partition ' + operation + ' leaves the same shard available after correction', async t => {
        const app = await assignedPartition(t);
        await app.update(directoryOnShard(partitionsOnly(), 'DB_02'));

        const rejected = await request(app);
        assert.equal(rejected.status, status);
        assert.equal(await rejected.text(), message);
        const mistaken = await app.env();
        assert.deepEqual(await mistaken.DB_02.prepare("SELECT name FROM sqlite_schema WHERE name != '_cf_KV'").raw(), []);

        await app.update(partitionsOnly());
        assert.equal((await app.post('/test/register/DB_02')).status, 204);
        assert.equal((await app.post('/test/create/beta')).status, 204);

        const corrected = await app.env();
        assert.deepEqual(await corrected.DB_02.prepare('SELECT partition_key FROM _laravel_d1_identity').raw(), [['beta']]);
        assert.deepEqual(await (await app.get('/api/shards/expanded/acme')).json(), { key: 'shared-id', value: 'private' });
    });
}

test('partition routing rejects an owned directory before any directory writes', async t => {
    const app = await assignedPartition(t);
    await app.update(directoryOnShard(partitionsOnly(), 'DB_01'));
    const before = await tenantSnapshot(app);
    assert.deepEqual(before.labels, [['shared-id', 'private']]);

    assert.equal((await app.get('/api/shards/expanded/acme')).status, 409);
    assert.equal((await app.post('/test/register/DB_02')).status, 409);
    assert.deepEqual(await tenantSnapshot(app), before);
});

test('logical routing rejects an owned directory with unrelated fresh data bindings', async t => {
    const app = await assignedPartition(t);
    const next = directoryOnShard(expanded, 'DB_01');
    next.vars.D1_TABLE_SHARDS.bindings = ['DB_02', 'DB_03'];
    await app.update(next);
    const before = await tenantSnapshot(app);
    assert.deepEqual(before.labels, [['shared-id', 'private']]);

    assert.equal((await app.insert('incident-40')).status, 500);
    assert.deepEqual(await tenantSnapshot(app), before);
});

function warmLogicalApp(t) {
    return start(t, { ...expanded, main: 'rebind.mjs', vars: initial.vars });
}

test('warm expansion publishes and migrates a third binding before routing writes', async t => {
    const app = await warmLogicalApp(t);
    assert.equal((await app.insert('incident-40')).status, 200);

    const headers = { 'x-test-topology': JSON.stringify(expanded.vars.D1_TABLE_SHARDS) };
    assert.equal((await app.post('/api/incidents/incident-45', { headers })).status, 200);

    const env = await app.env();
    const layout = await env.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
    assert.deepEqual(JSON.parse(layout).published_sizes, [2, 3]);
    assert.deepEqual(await ids(env.DB_03), [['incident-45']]);
    assert.deepEqual(await (await app.get('/api/incidents/incident-40', { headers })).json(), { id: 'incident-40' });
});

test('warm logical routing rejects a replacement directory under the same name', async t => {
    const app = await warmLogicalApp(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    const env = await app.env();
    await env.DB_03.prepare('CREATE TABLE _laravel_d1_record_placements (connection TEXT, record_key TEXT, binding TEXT, PRIMARY KEY(connection, record_key))').run();

    const headers = { 'x-test-directory': 'DB_03' };
    assert.equal((await app.get('/api/incidents/incident-40', { headers })).status, 500);
    assert.deepEqual(await env.DB_03.prepare('SELECT * FROM _laravel_d1_record_placements').raw(), []);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
});

test('warm logical routing rejects a replacement data binding under the same name', async t => {
    const app = await warmLogicalApp(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    assert.equal((await app.insert('incident-41')).status, 200);

    const headers = { 'x-test-db_01': 'DB_03' };
    assert.equal((await app.get('/api/incidents', { headers })).status, 500);
    assert.equal((await app.get('/api/incidents/incident-41', { headers })).status, 500);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
});

test('warm registration checks a changed directory before writing tenant metadata', async t => {
    const app = await assignedPartition(t, { ...partitionsOnly(), main: 'rebind.mjs' });
    const before = await tenantSnapshot(app, 'DB_01');

    const headers = { 'x-test-directory': 'DB_01' };
    assert.equal((await app.post('/test/register/DB_02', { headers })).status, 409);
    assert.deepEqual(await tenantSnapshot(app, 'DB_01'), before);
});

test('warm starter migrates a replacement default database before serving it', async t => {
    const app = await warmLogicalApp(t);
    assert.equal((await app.get('/api/labels')).status, 200);

    const response = await app.get('/api/labels', { headers: { 'x-test-db': 'DB_03' } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { batch_rejected: true, labels: 1, migrations: 1 });

    const env = await app.env();
    assert.deepEqual(await env.DB_03.prepare('SELECT count(*) FROM migrations').raw(), [[1]]);
    assert.equal((await app.get('/api/labels')).status, 200);
});

async function verificationFixture(t) {
    const app = await start(t);
    assert.deepEqual(await allIncidents(app), []);
    const env = await app.env();
    const query = localQueries(env);
    const run = (...args) => maintain(query, env.D1_TABLE_SHARDS, ...args);
    return { app, env, query, run };
}

test('verification repairs missing placements and keeps both records across retries', async t => {
    const { app, env, query, run } = await verificationFixture(t);
    await query('DB_02', "INSERT INTO incidents VALUES ('legacy')");
    assert.deepEqual(await run('status'), { phase: 'unverified' });

    const started = await run('verify', 2);
    assert.equal(started.phase, 'scan');
    assert.equal((await app.insert('blocked')).status, 500);
    assert.deepEqual(await run('status'), started);

    const finished = await run('verify');
    assert.equal(finished.phase, 'ready');
    assert.equal(finished.generation, started.generation);
    assert.deepEqual(await run('verify'), finished);
    assert.deepEqual(await (await app.find('legacy')).json(), { id: 'legacy' });
    assert.equal((await app.insert('new')).status, 200);

    const mappings = await env.DIRECTORY.prepare('SELECT record_key, binding FROM _laravel_d1_record_placements ORDER BY 1').raw();
    assert.equal(mappings.length, 2);
    assert.deepEqual(mappings[0], ['legacy', 'DB_02']);
    assert.deepEqual(await env.DB_01.prepare('SELECT record_key, binding FROM _laravel_d1_witnesses ORDER BY 1').raw(), mappings);
});

test('verification cannot publish after restoring a partially staged first shard', async t => {
    const { app, query, run } = await verificationFixture(t);
    await query('DB_01', "INSERT INTO incidents VALUES ('legacy')");
    await run('verify', 2);

    await query('DB_01', 'DELETE FROM _laravel_d1_witnesses');
    await assert.rejects(run('verify'), /Physical key missing/);

    assert.equal((await run('status')).phase, 'audit');
    assert.equal((await app.insert('legacy')).status, 500);
});

test('verification rejects duplicate physical IDs before copying any placement', async t => {
    const { query, run } = await verificationFixture(t);
    for (const binding of ['DB_01', 'DB_02']) {
        await query(binding, "INSERT INTO incidents VALUES ('duplicate')");
    }

    await assert.rejects(run('verify'), /Duplicate key/);
    assert.deepEqual(await query('DIRECTORY', 'SELECT * FROM _laravel_d1_record_placements'), []);
    assert.equal((await run('status')).phase, 'scan');
});

test('verification validates the last database before writing metadata', async t => {
    const { query, run } = await verificationFixture(t);
    await query('DB_02', "UPDATE _laravel_d1_identity SET identity = 'other'");

    await assert.rejects(run('verify'), /Invalid shard identity/);
    assert.deepEqual(await query('DB_01', "SELECT name FROM sqlite_schema WHERE name = '_laravel_d1_witnesses'"), []);
    assert.deepEqual(await query('DIRECTORY', 'SELECT * FROM _laravel_d1_verification'), []);
});

test('verification CLI resumes outside the checkout with an exact binary key cursor', async t => {
    const { query } = await verificationFixture(t);
    const cwd = mkdtempSync(join(tmpdir(), 'd1-verify-'));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    const configPath = join(cwd, 'local.json');
    const config = structuredClone(initial);
    delete config.main;
    writeFileSync(configPath, JSON.stringify(config));
    const path = join(cwd, 'state');
    const proxy = await getPlatformProxy({ configPath, persist: { path }, remoteBindings: false });
    t.after(() => proxy.dispose());
    const seed = localQueries(proxy.env);
    for (const binding of ['DB_01', 'DB_02', 'DIRECTORY']) {
        const tables = await query(binding, "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND (name GLOB '_laravel_d1_*' OR name = 'incidents')");
        for (const { name, sql } of tables) {
            await seed(binding, sql);
            for (const row of await query(binding, `SELECT * FROM "${name}"`)) {
                const values = Object.values(row);
                await seed(binding, `INSERT INTO "${name}" VALUES (${values.map(() => '?')})`, ...values);
            }
        }
    }

    await seed('DB_01', `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 1021)
        INSERT INTO incidents SELECT printf('%04d', n) FROM seq`);
    await seed('DB_01', 'INSERT INTO incidents VALUES (?), (?), (?), (?), (?)', '', '  \t', 'a\0b', 'a\0c', '漁\n" ');
    const args = [resolve('../../../scripts/d1-placements.mjs'), '--config', configPath,
        '--local', '--wrangler', realpathSync(process.argv[2]), '--persist-to', path];
    async function cli(...options) {
        const result = await promisify(execFile)(process.execPath, [...args, ...options], { cwd });
        return JSON.parse(result.stdout.trim().split('\n').at(-1));
    }

    const started = await cli('verify', '--steps', '2');
    assert.equal(started.phase, 'scan');
    assert.deepEqual(await cli('status'), started);
    assert.deepEqual(await seed('DIRECTORY', 'SELECT cursor FROM _laravel_d1_verification'), [{ cursor: '610062' }]);

    const finished = await cli('verify');
    assert.equal(finished.phase, 'ready');
    assert.equal(finished.generation, started.generation);
    assert.deepEqual(await seed('DIRECTORY', 'SELECT hex(record_key) AS key FROM _laravel_d1_record_placements ORDER BY key'),
        await seed('DB_01', 'SELECT hex(id) AS key FROM incidents ORDER BY key'));

    await seed('DIRECTORY', "UPDATE _laravel_d1_record_placements SET binding = 'DB_02' WHERE record_key = ''");
    const restarting = await cli('recover', '--generation', finished.generation, '--steps', '2');
    assert.equal(restarting.phase, 'rescan');
    assert.notEqual(restarting.generation, finished.generation);
    assert.equal((await cli('verify')).phase, 'ready');
    assert.deepEqual(await seed('DIRECTORY', "SELECT binding FROM _laravel_d1_record_placements WHERE record_key = ''"),
        [{ binding: 'DB_01' }]);
});

function remoteFixture() {
    const config = structuredClone(initial);
    config.account_id = 'a'.repeat(32);
    config.d1_databases = config.d1_databases.filter(item => item.binding !== 'ALIAS');
    for (const binding of config.d1_databases) {
        binding.remote = true;
    }
    const query = remoteQueries(config, config.account_id, 'offline-test');
    return { config, query };
}

test('remote verification retries a lost acknowledgement with the same generation', async t => {
    const { query: local } = await verificationFixture(t);
    const { config, query } = remoteFixture();
    const topology = config.vars.D1_TABLE_SHARDS;
    const bindings = new Map(config.d1_databases.map(row => [row.database_id, row.binding]));
    await local('DB_01', 'INSERT INTO incidents VALUES (?)', 'a\0b');
    let interrupt = true;
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const id = new URL(url).pathname.split('/').at(-2);
        const binding = bindings.get(id);
        assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${config.account_id}/d1/database/${id}/query`);
        assert.equal(options.headers.authorization, 'Bearer offline-test');
        assert.equal(options.redirect, 'error');
        assert.equal(options.method, 'POST');
        assert.ok([topology.directory, ...topology.bindings].includes(binding));
        const { sql, params } = JSON.parse(options.body);
        assert.ok(params.every(value => typeof value === 'string'));
        const results = await local(binding, sql, ...params);
        if (sql.includes('INSERT INTO _laravel_d1_witnesses')) {
            requests.push(params);
            if (interrupt) {
                interrupt = false;
                return new Response(null, { status: 429, headers: { 'Retry-After': '37' } });
            }
        }
        return Response.json({ success: true, errors: [], result: [{ success: true, results }] });
    });

    await assert.rejects(maintain(query, topology, 'verify'), /Wait 37 seconds/);
    const partial = await maintain(query, topology, 'status');
    assert.equal(partial.phase, 'scan');
    const finished = await maintain(query, topology, 'verify');

    assert.equal(finished.phase, 'ready');
    assert.equal(finished.generation, partial.generation);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[0], requests[1]);
    assert.deepEqual(await local('DIRECTORY', 'SELECT hex(record_key) AS key FROM _laravel_d1_record_placements'),
        [{ key: '610062' }]);
});

for (const [label, body, message] of [
    ['account failure', { success: false, errors: [], result: [] }, /API rejected/],
    ['API errors', { success: true, errors: [{}], result: [{ success: true, results: [] }] }, /API rejected/],
    ['statement failure', { success: true, errors: [], result: [{ success: false, results: [] }] }, /statement failed/],
]) {
    test('remote verification rejects ' + label, async t => {
        const { config, query } = remoteFixture();
        const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(body));

        await assert.rejects(maintain(query, config.vars.D1_TABLE_SHARDS, 'verify'), message);
        assert.equal(mock.mock.callCount(), 1);
    });
}

test('100-shard verification fills 30000 placements within a bounded API budget', { timeout: 90000 }, async t => {
    const { ordinary, sharded } = await hundredShards(t);
    const env = await sharded.env();
    const query = localQueries(env);
    let calls = 0;
    const measured = (...args) => {
        calls++;
        return query(...args);
    };

    const result = await maintain(measured, env.D1_TABLE_SHARDS, 'verify');

    assert.equal(result.phase, 'ready');
    t.diagnostic('verification used ' + calls + ' queries');
    assert.ok(calls <= 1150, 'verification used ' + calls + ' queries');
    assert.deepEqual(await query('DIRECTORY', 'SELECT count(*) AS total FROM _laravel_d1_record_placements'), [{ total: 30000 }]);
    assert.deepEqual(await query('DB_01', 'SELECT count(*) AS total FROM _laravel_d1_witnesses'), [{ total: 30000 }]);

    const before = await sharded.get('/api/reports/counts');
    assert.equal(before.status, 200);
    assert.deepEqual((await before.json()).data, await reportResponse(ordinary, 'counts'));
    await measuredInsert(sharded, '000001', 500);
    const fresh = await measuredInsert(sharded, 'new-key', 200);
    assert.deepEqual(fresh.data, await (await ordinary.insert('new-key')).json());

    const after = await sharded.get('/api/reports/counts');
    assert.equal(after.status, 200);
    const counts = (await after.json()).data;
    assert.equal(counts[0], 30001);
    assert.deepEqual(counts, await reportResponse(ordinary, 'counts'));
});

test('verification preflight reports unsupported key sizes without blocking legacy writes', async t => {
    const { app, query, run } = await verificationFixture(t);
    assert.equal((await run('preflight')).phase, 'compatible');
    await query('DB_02', 'INSERT INTO incidents VALUES (?)', 'x'.repeat(131073));

    await assert.rejects(run('preflight'), /128 KiB/);

    assert.equal((await run('status')).phase, 'unverified');
    assert.equal((await app.insert('still-open')).status, 200);
});

test('verified creates enforce the maintenance key size before reserving an ID', async t => {
    const { app, query, run } = await verificationFixture(t);
    await run('verify');
    const insert = key => app.post('/api/incidents', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(key),
    });

    assert.equal((await insert('é'.repeat(65536))).status, 200);
    assert.equal((await insert('é'.repeat(65536) + 'x')).status, 500);

    assert.deepEqual(await query('DIRECTORY', 'SELECT length(CAST(record_key AS BLOB)) AS bytes FROM _laravel_d1_record_placements'),
        [{ bytes: 131072 }]);
    assert.equal((await run('preflight')).phase, 'compatible');
});

test('recovery restarts a failed generation and repairs a misplaced key without moving data', async t => {
    const { app, env, query, run } = await verificationFixture(t);
    await query('DB_02', "INSERT INTO incidents VALUES ('legacy')");
    await query('DIRECTORY', "INSERT INTO _laravel_d1_record_placements VALUES ('incident_store', 'legacy', 'DB_01')");
    await assert.rejects(run('verify'), /Duplicate key/);
    const failed = await run('status');
    assert.equal(failed.phase, 'retain');

    const restart = await run('recover', 1, failed.generation);
    assert.notEqual(restart.generation, failed.generation);
    assert.equal((await app.insert('blocked')).status, 500);
    await assert.rejects(run('recover', 1, failed.generation), /generation changed/);
    assert.deepEqual(await run('status'), restart);

    const finished = await run('verify');
    assert.equal(finished.phase, 'ready');
    assert.equal(finished.generation, restart.generation);
    assert.deepEqual(await (await app.find('legacy')).json(), { id: 'legacy' });
    assert.deepEqual(await ids(env.DB_01), []);
    assert.deepEqual(await ids(env.DB_02), [['legacy']]);
    assert.deepEqual(await query('DIRECTORY', 'SELECT binding FROM _laravel_d1_record_placements'), [{ binding: 'DB_02' }]);
});

test('recovery rebuilds lost placements and preserves retained reservations after expansion', async t => {
    const { app, query, run } = await verificationFixture(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    assert.equal((await app.insert('incident-41')).status, 200);
    await query('DB_02', "DELETE FROM incidents WHERE id = 'incident-41'");
    const old = await run('verify');
    await query('DIRECTORY', 'DELETE FROM _laravel_d1_record_placements');
    assert.equal((await app.insert('incident-41')).status, 500);

    await app.update(expanded);
    assert.deepEqual(await allIncidents(app), [{ id: 'incident-40' }]);
    assert.equal((await app.insert('fresh')).status, 500);
    const env = await app.env();
    const local = localQueries(env);
    const topology = env.D1_TABLE_SHARDS;
    assert.deepEqual(await maintain(local, topology, 'status'), { phase: 'stale', generation: old.generation });

    const next = await maintain(local, topology, 'recover', 500, old.generation);
    assert.equal(next.phase, 'ready');
    assert.equal((await app.insert('incident-41')).status, 200);
    assert.equal((await app.insert('incident-40')).status, 500);
    assert.deepEqual(await ids(env.DB_01), [['incident-40']]);
    assert.deepEqual(await ids(env.DB_02), [['incident-41']]);
    assert.deepEqual(await ids(env.DB_03), []);

    const repeated = await maintain(local, topology, 'recover', 500, next.generation);
    assert.equal(repeated.phase, 'ready');
    assert.notEqual(repeated.generation, next.generation);
    assert.deepEqual(await local('DB_01', 'SELECT generation, count(*) AS total FROM _laravel_d1_witnesses GROUP BY generation'),
        [{ generation: repeated.generation, total: 2 }]);
});

test('recovery from an independent directory restore rejects competing physical owners', async t => {
    const { app, query, run } = await verificationFixture(t);
    await run('verify');
    await query('DIRECTORY', 'DELETE FROM _laravel_d1_verification');
    for (const binding of ['DB_01', 'DB_02']) {
        await query(binding, "INSERT INTO incidents VALUES ('duplicate')");
    }

    assert.equal((await app.insert('fresh')).status, 500);
    await assert.rejects(run('recover', 500, 'unverified'), /Duplicate key/);
    assert.equal((await run('status')).phase, 'rescan');
    assert.equal((await app.insert('fresh')).status, 500);

    await query('DB_01', "DELETE FROM incidents WHERE id = 'duplicate'");
    const broken = await run('status');
    const repaired = await run('recover', 500, broken.generation);
    assert.equal(repaired.phase, 'ready');
    assert.deepEqual(await (await app.find('duplicate')).json(), { id: 'duplicate' });
});

test('recovery reconstructs an independently lost witness store and rejects a stale seal', async t => {
    const { app, query, run } = await verificationFixture(t);
    await query('DB_02', "INSERT INTO incidents VALUES ('legacy')");
    const original = await run('verify');

    await query('DB_01', 'DROP TABLE _laravel_d1_witnesses');
    assert.deepEqual(await run('status'), { phase: 'stale', generation: original.generation });
    assert.equal((await app.insert('fresh')).status, 500);
    const repaired = await run('recover', 500, original.generation);
    assert.equal(repaired.phase, 'ready');
    assert.deepEqual(await query('DB_01', 'SELECT record_key, binding FROM _laravel_d1_witnesses'),
        [{ record_key: 'legacy', binding: 'DB_02' }]);

    await query('DB_01', 'UPDATE _laravel_d1_placement_seal SET generation = ?', original.generation);
    assert.equal((await run('status')).phase, 'stale');
    await assert.rejects(run('verify'), /Missing verification seal/);
    assert.equal((await app.insert('fresh')).status, 500);
});

test('recovery resumes after losing a repair acknowledgement without reviving an old reservation', async t => {
    const { app, env, query, run } = await verificationFixture(t);
    await query('DIRECTORY', "INSERT INTO _laravel_d1_record_placements VALUES ('incident_store', 'reserved', 'DB_01')");
    const old = await run('verify');
    await query('DB_02', "INSERT INTO incidents VALUES ('reserved')");
    const interrupted = async (binding, sql, ...params) => {
        const result = await query(binding, sql, ...params);
        if (sql.includes('INSERT INTO _laravel_d1_record_placements')) {
            throw new Error('Lost repair acknowledgement');
        }
        return result;
    };

    await assert.rejects(maintain(interrupted, env.D1_TABLE_SHARDS, 'recover', 500, old.generation),
        /Lost repair acknowledgement/);
    const partial = await run('status');
    assert.equal(partial.phase, 'repair');
    assert.notEqual(partial.generation, old.generation);
    assert.equal((await app.insert('reserved')).status, 500);

    const finished = await run('verify');
    assert.equal(finished.phase, 'ready');
    assert.equal(finished.generation, partial.generation);
    assert.deepEqual(await query('DIRECTORY', 'SELECT binding FROM _laravel_d1_record_placements'), [{ binding: 'DB_02' }]);
    assert.deepEqual(await (await app.find('reserved')).json(), { id: 'reserved' });
});

test('verified point reads use a surviving non-hash witness but reject conflicting copies', async t => {
    const { app, query, run } = await verificationFixture(t);
    await query('DB_02', "INSERT INTO incidents VALUES ('incident-40')");
    await run('verify');
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });

    await query('DIRECTORY', 'DELETE FROM _laravel_d1_record_placements');
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    assert.deepEqual(await query('DIRECTORY', 'SELECT * FROM _laravel_d1_record_placements'), []);

    await query('DIRECTORY', "INSERT INTO _laravel_d1_record_placements VALUES ('incident_store', 'incident-40', 'DB_01')");
    assert.equal((await app.find('incident-40')).status, 500);
});

test('verified point reads still find keys on available shards of an older deployment', async t => {
    const { sharded } = await reportApps(t);
    const env = await sharded.env();
    await maintain(localQueries(env), env.D1_TABLE_SHARDS, 'verify');

    await sharded.update(initial);

    assert.deepEqual(await (await sharded.find('incident-40')).json(), { id: 'incident-40' });
    assert.equal((await sharded.find('incident-45')).status, 500);
});

async function measuredInsert(app, id, status, interrupt) {
    const headers = new Headers();
    if (interrupt) {
        headers.set('x-test-interrupt', interrupt);
    }
    const response = await app.post('/api/incidents/' + id, { headers });
    assert.equal(response.status, status);
    const result = await response.json();
    assertBudget(result, id, 13, 13);
    return result;
}

for (const [size, config] of [[2, measuredConfig(initial)], [10, largeLayout(10)], [100, largeLayout()]]) {
    test('verified create budget and single D1 parity on ' + size + ' shards', { timeout: 90000 }, async t => {
        const single = partitionsOnly();
        single.vars.TEST_SINGLE_DATABASE = '1';
        const ordinary = await start(t, single);
        const app = await start(t, config);
        assert.equal((await app.get('/api/incidents')).status, 200);
        const env = await app.env();
        const ready = await maintain(localQueries(env), env.D1_TABLE_SHARDS, 'verify');
        assert.equal(ready.phase, 'ready');

        await app.update(revision(config, 1));
        const cold = await app.insert('cold');
        assert.equal(cold.status, 200);
        const measured = await cold.json();
        assertBudget(measured, 'restart', 750, 1200);
        assert.deepEqual(measured.data, await (await ordinary.insert('cold')).json());

        const fresh = await measuredInsert(app, 'fresh', 200);
        assert.deepEqual(fresh.data, await (await ordinary.insert('fresh')).json());
        const duplicate = await measuredInsert(app, 'fresh', 500);
        assert.equal((await ordinary.insert('fresh')).status, 500);
        t.diagnostic(`${size} shards used ${callCount(measured)} cold, ${callCount(fresh)} fresh and ${callCount(duplicate)} duplicate calls`);

        const current = await app.env();
        for (const [stage, witnesses] of [['placement', 0], ['witness', 1]]) {
            const failed = await measuredInsert(app, stage, 500, stage);
            assert.equal(failed.interrupted, true);
            const directory = current.DIRECTORY.prepare('SELECT binding FROM _laravel_d1_record_placements WHERE record_key = ?').bind(stage);
            const witness = current.DB_01.prepare('SELECT binding FROM _laravel_d1_witnesses WHERE record_key = ?').bind(stage);
            const claim = await directory.raw();
            assert.equal(claim.length, 1);
            assert.equal((await witness.raw()).length, witnesses);

            const retry = await measuredInsert(app, stage, 200);
            assert.deepEqual(retry.data, await (await ordinary.insert(stage)).json());
            assert.deepEqual(await directory.raw(), claim);
            assert.deepEqual(await witness.raw(), claim);
        }

        const unknown = await measuredInsert(app, 'physical', 500, 'physical');
        assert.equal(unknown.interrupted, true);
        await measuredInsert(app, 'physical', 500);
        assert.equal((await ordinary.insert('physical')).status, 200);

        const responses = await Promise.all(Array.from({ length: 12 }, () => app.insert('concurrent')));
        assert.deepEqual(responses.map(response => response.status).sort(), [200, ...Array(11).fill(500)]);
        for (const response of responses) {
            assertBudget(await response.json(), 'concurrent', 13, 13);
        }
        assert.equal((await ordinary.insert('concurrent')).status, 200);

        const rows = await app.get('/api/incidents');
        assert.equal(rows.status, 200);
        assert.deepEqual((await rows.json()).data.map(row => row.id).sort(), (await allIncidents(ordinary)).map(row => row.id));
        assert.deepEqual(await current.DIRECTORY.prepare('SELECT count(*) FROM _laravel_d1_record_placements').raw(), [[6]]);
        assert.deepEqual(await current.DB_01.prepare('SELECT count(*) FROM _laravel_d1_witnesses').raw(), [[6]]);
    });
}

for (const [reason, binding, sql] of [
    ['lost placement', 'DIRECTORY', 'DELETE FROM _laravel_d1_record_placements'],
    ['conflicting placement', 'DIRECTORY', "UPDATE _laravel_d1_record_placements SET binding = 'DB_01'"],
    ['lost witness', 'DB_01', 'DELETE FROM _laravel_d1_witnesses'],
    ['stale witness', 'DB_01', "UPDATE _laravel_d1_witnesses SET generation = 'stale'"],
]) {
    test('verified create cannot duplicate a non-hash key after ' + reason, async t => {
        const { app, env, query, run } = await verificationFixture(t);
        await query('DB_02', "INSERT INTO incidents VALUES ('incident-40')");
        await run('verify');

        await query(binding, sql);
        assert.equal((await app.insert('incident-40')).status, 500);

        assert.deepEqual(await ids(env.DB_01), []);
        assert.deepEqual(await ids(env.DB_02), [['incident-40']]);
    });
}

for (const [reason, binding, sql] of [
    ['stale seal', 'DB_01', 'UPDATE _laravel_d1_placement_seal SET ready = 0'],
    ['wrong identity', 'DB_02', "UPDATE _laravel_d1_identity SET identity = 'other'"],
    ['wrong owner', 'DB_02', "UPDATE _laravel_d1_owner SET owner = 'other'"],
    ['target schema drift', 'DB_02', 'ALTER TABLE incidents ADD COLUMN unexpected TEXT'],
    ['changed publication', 'DIRECTORY', 'DELETE FROM _laravel_d1_table_topologies'],
]) {
    test('verified create refuses a warm ' + reason, async t => {
        const { app, env, query, run } = await verificationFixture(t);
        await run('verify');

        await query(binding, sql);
        assert.equal((await app.insert('incident-41')).status, 500);

        assert.deepEqual(await ids(env.DB_01), []);
        assert.deepEqual(await ids(env.DB_02), []);
    });
}

function bucketConfig(config = initial) {
    const next = structuredClone(config);
    next.vars.D1_TABLE_SHARDS.routing = 'buckets-v1';
    return next;
}

async function reportColumns(database) {
    await database.batch([
        database.prepare('ALTER TABLE incidents ADD COLUMN title TEXT'),
        database.prepare('ALTER TABLE incidents ADD COLUMN priority INTEGER NOT NULL DEFAULT 0'),
    ]);
}

test('bucket model and table writes route by exact UTF-8 bytes without placements', async t => {
    const app = await start(t, bucketConfig(expanded));
    assert.deepEqual(await allIncidents(app), []);
    const env = await app.env();
    for (const binding of env.D1_TABLE_SHARDS.bindings) {
        await reportColumns(env[binding]);
    }

    for (const id of ['A', 'a', 'ć', 'incident-40', 'retry']) {
        assert.deepEqual(await (await app.insert(id)).json(), { id });
        assert.deepEqual(await (await app.find(id)).json(), { id });
    }
    assert.deepEqual(await ids(env.DB_01), [['A'], ['incident-40'], ['ć']]);
    assert.deepEqual(await ids(env.DB_02), [['a']]);
    assert.deepEqual(await ids(env.DB_03), [['retry']]);

    assert.deepEqual(await (await app.post('/api/reports/update/retry')).json(),
        { id: 'retry', title: 'resolved', priority: 7 });
    assert.equal((await app.insert('retry')).status, 500);
    assert.deepEqual(await env.DB_03.prepare('SELECT * FROM incidents').raw(), [['retry', 'resolved', 7]]);
    assert.equal(await (await app.post('/api/reports/update-table/A')).json(), 1);
    assert.equal(await (await app.post('/api/reports/update-table/missing')).json(), 0);
    assert.equal(await (await app.post('/api/reports/delete-table/a')).json(), 1);
    assert.equal(await (await app.post('/api/reports/delete-table/a')).json(), 0);
    assert.equal(await (await app.post('/api/reports/delete/retry')).json(), null);
    assert.deepEqual(await ids(env.DB_01), [['A'], ['incident-40'], ['ć']]);
    assert.deepEqual(await ids(env.DB_02), []);
    assert.deepEqual(await ids(env.DB_03), []);
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _laravel_d1_record_placements').raw(), []);
    assert.deepEqual(await env.DB_01.prepare("SELECT name FROM sqlite_schema WHERE name = '_laravel_d1_witnesses'").raw(), []);
    assert.equal(await (await app.post('/api/reports/update-selected/A')).json(), 1);
    assert.equal((await reportResponse(app, 'page-20')).total, 1);
});

for (const [label, original, next] of [
    ['adopting a populated directory layout', initial, bucketConfig()],
    ['reverting to placement routing', bucketConfig(), initial],
    ['appending a shard online', bucketConfig(), bucketConfig(expanded)],
    ['dropping a shard', bucketConfig(expanded), bucketConfig()],
]) {
    test('bucket isolation rejects ' + label, async t => {
        const app = await start(t, original);
        assert.equal((await app.insert('incident-40')).status, 200);

        await app.update(next);
        assert.equal((await app.insert('incident-41')).status, 500);
        assert.equal((await app.find('incident-40')).status, 500);

        await app.update(original);
        assert.deepEqual(await allIncidents(app), [{ id: 'incident-40' }]);
    });
}

for (const [label, sql] of [
    ['stale generation', 'UPDATE _laravel_d1_buckets SET generation = 0'],
    ['foreign owner', "UPDATE _laravel_d1_owner SET owner = 'other'"],
    ['foreign identity', "UPDATE _laravel_d1_identity SET identity = 'other'"],
    ['schema mismatch', 'ALTER TABLE incidents ADD COLUMN unexpected TEXT'],
    ['trigger', 'CREATE TRIGGER unsafe AFTER INSERT ON incidents BEGIN DELETE FROM incidents; END'],
]) {
    test('warm bucket CRUD fails closed on a ' + label, async t => {
        const app = await start(t, bucketConfig());
        assert.equal((await app.insert('incident-41')).status, 200);
        const { DB_01, DB_02 } = await app.env();
        await reportColumns(DB_01);
        await reportColumns(DB_02);
        await DB_02.prepare(sql).run();

        assert.equal((await app.find('incident-41')).status, 500);
        assert.equal((await app.insert('retry')).status, 500);
        assert.equal((await app.post('/api/reports/update-table/incident-41')).status, 500);
        assert.equal((await app.post('/api/reports/delete-table/incident-41')).status, 500);
        assert.deepEqual(await DB_02.prepare('SELECT id, title, priority FROM incidents').raw(), [['incident-41', null, 0]]);
    });
}

test('bucket writes reject cascades, key changes and broad predicates', async t => {
    const app = await start(t, bucketConfig());
    assert.equal((await app.insert('incident-40')).status, 200);
    const { DB_01 } = await app.env();
    await DB_01.prepare('CREATE TABLE child (parent TEXT REFERENCES incidents(id) ON DELETE CASCADE)').run();

    for (const path of ['move-key', 'broad-update', 'broad-delete', 'delete-table/incident-40']) {
        assert.equal((await app.post('/api/reports/' + path)).status, 500);
    }
    assert.deepEqual(await ids(DB_01), [['incident-40']]);
});

test('bucket scans reject a stale generation on an empty non-reference shard', async t => {
    const app = await start(t, bucketConfig());
    assert.equal((await app.insert('incident-40')).status, 200);
    const { DB_01, DB_02 } = await app.env();
    await reportColumns(DB_01);
    await reportColumns(DB_02);
    await DB_02.prepare('UPDATE _laravel_d1_buckets SET generation = 1').run();

    for (const path of ['incidents', 'reports/counts', 'reports/simple', 'reports/page-20']) {
        assert.equal((await app.get('/api/' + path)).status, 500);
    }

    const extra = Array.from({ length: 97 }, (_, index) => 'extra_' + index + ' TEXT');
    for (const db of [DB_01, DB_02]) {
        await db.batch([
            db.prepare('ALTER TABLE incidents RENAME TO previous'),
            db.prepare('CREATE TABLE incidents (id TEXT PRIMARY KEY, title TEXT, priority INTEGER, ' + extra.join(', ') + ')'),
        ]);
    }

    assert.equal((await app.get('/api/reports/table-page')).status, 500);
});

test('a second fresh bucket layout cannot adopt populated shards after a lost publication', async t => {
    const config = bucketConfig();
    const app = await start(t, config);
    assert.equal((await app.insert('incident-41')).status, 200);
    const { DIRECTORY } = await app.env();
    await DIRECTORY.prepare('DELETE FROM _laravel_d1_table_topologies').run();

    const reordered = revision(config, 1);
    reordered.vars.D1_TABLE_SHARDS.bindings.reverse();
    await app.update(reordered);
    assert.equal((await app.insert('incident-41')).status, 500);

    const env = await app.env();
    assert.deepEqual(await ids(env.DB_01), []);
    assert.deepEqual(await ids(env.DB_02), [['incident-41']]);
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _laravel_d1_table_topologies').raw(), []);
});

function moveAccess(env) {
    return {
        query: localQueries(env),
        batch: (binding, statements) => env[binding].batch(statements.map(([sql, ...args]) =>
            env[binding].prepare(sql).bind(...args))),
    };
}

async function moveFixture(t, planner = planMove) {
    const config = bucketConfig();
    config.d1_databases = expanded.d1_databases;
    const app = await start(t, config);
    assert.deepEqual(await allIncidents(app), []);
    const env = await app.env();
    for (const db of [env.DB_01, env.DB_02]) {
        await reportColumns(db);
    }
    for (const id of ['A', 'a', 'retry', 'incident-41']) {
        assert.equal((await app.insert(id)).status, 200);
    }
    assert.equal((await app.post('/api/reports/update/retry')).status, 200);
    const access = moveAccess(env);
    const plan = await planner(access.query, 'DB_03');
    return { app, env, access, plan };
}

function loseAcknowledgement(access, stage) {
    return {
        async batch(binding, statements) {
            const result = await access.batch(binding, statements);
            if (statements[0][0].startsWith(stage)) {
                throw new Error('Lost batch acknowledgement');
            }
            return result;
        },
        async query(binding, sql, ...args) {
            const rows = await access.query(binding, sql, ...args);
            if (sql.startsWith(stage)) {
                throw new Error('Lost statement acknowledgement');
            }
            return rows;
        },
    };
}

test('bucket expansion fences the warm old Worker and resumes a lost copy acknowledgement', async t => {
    const { app, env, access, plan } = await moveFixture(t);
    const interrupted = loseAcknowledgement(access, 'INSERT INTO incidents');

    await assert.rejects(resumeMove(interrupted, plan), /Lost batch acknowledgement/);
    assert.deepEqual(await ids(env.DB_03), [['A'], ['retry']]);
    assert.deepEqual(await ids(env.DB_02), [['incident-41'], ['retry']]);
    assert.equal((await app.get('/api/incidents')).status, 500);
    assert.equal((await app.get('/api/reports/page-20')).status, 500);
    assert.equal((await app.post('/api/reports/delete-table/retry')).status, 500);

    assert.equal(await resumeMove(access, JSON.parse(JSON.stringify(plan))), 'active');
    assert.deepEqual(await ids(env.DB_01), [['a']]);
    assert.deepEqual(await ids(env.DB_02), [['incident-41']]);
    assert.deepEqual(await env.DB_03.prepare('SELECT * FROM incidents ORDER BY id').raw(),
        [['A', null, 0], ['retry', 'resolved', 7]]);
    assert.equal((await app.find('retry')).status, 500);
    assert.equal((await app.insert('retry')).status, 500);
    assert.equal((await app.post('/api/reports/update-table/retry')).status, 500);

    await app.update(bucketConfig(expanded));
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });
    assert.equal((await app.insert('retry')).status, 500);
    assert.equal(await (await app.post('/api/reports/update-table/retry')).json(), 1);
    assert.equal(await (await app.post('/api/reports/delete-table/A')).json(), 1);
    assert.equal((await app.insert('A')).status, 200);
    assert.equal((await reportResponse(app, 'page-20')).total, 1);
    const current = await app.env();
    assert.equal(await resumeMove(moveAccess(current), plan), 'active');
    assert.deepEqual(await current.DB_03.prepare('SELECT * FROM incidents ORDER BY id').raw(),
        [['A', null, 0], ['retry', 'reviewed', 7]]);
    assert.deepEqual(await ids(current.DB_01), [['a']]);
});

for (const stage of ['DELETE FROM incidents', 'UPDATE _laravel_d1_layout', 'UPDATE _laravel_d1_table_topologies',
    'UPDATE _laravel_d1_buckets SET generation = ?']) {
    test('bucket expansion resumes after ' + stage, async t => {
        const { app, access, plan } = await moveFixture(t);
        const interrupted = loseAcknowledgement(access, stage);

        await assert.rejects(resumeMove(interrupted, plan), /Lost statement acknowledgement/);
        assert.equal((await app.get('/api/incidents')).status, 500);

        assert.equal(await resumeMove(access, plan), 'active');
        await app.update(bucketConfig(expanded));
        assert.deepEqual(await allIncidents(app), [{ id: 'a' }, { id: 'A' }, { id: 'incident-41' }, { id: 'retry' }]);
    });
}

test('bucket expansion refuses a mismatched copy before removing originals', async t => {
    const { app, env, access, plan } = await moveFixture(t);
    const corrupted = {
        ...access,
        async batch(binding, statements) {
            const result = await access.batch(binding, statements);
            if (statements[0][0].startsWith('INSERT INTO incidents')) {
                await access.query(binding, "UPDATE incidents SET title = 'wrong' WHERE id = 'retry'");
            }
            return result;
        },
    };

    await assert.rejects(resumeMove(corrupted, plan), /Incomplete bucket copy/);
    await assert.rejects(resumeMove(access, plan), /Unexpected destination row/);
    assert.equal((await app.insert('unrelated')).status, 500);
    assert.deepEqual(await ids(env.DB_01), [['A'], ['a']]);
    assert.deepEqual(await env.DB_02.prepare("SELECT * FROM incidents WHERE id = 'retry'").raw(),
        [['retry', 'resolved', 7]]);
});

test('bucket expansion rejects inbound cascades before fencing or deleting', async t => {
    const { env, access, plan } = await moveFixture(t);
    await env.DB_02.prepare('CREATE TABLE child (parent TEXT REFERENCES incidents(id) ON DELETE CASCADE)').run();
    await env.DB_02.prepare("INSERT INTO child VALUES ('retry')").run();

    await assert.rejects(resumeMove(access, plan), /Unexpected fixture schema/);

    assert.deepEqual(await env.DB_02.prepare('SELECT * FROM child').raw(), [['retry']]);
    assert.deepEqual(await env.DB_01.prepare('SELECT generation FROM _laravel_d1_buckets').raw(), [[2]]);
});

test('bucket expansion rejects embedded NULs before decoding fixture rows', async t => {
    const { env, access } = await moveFixture(t);
    await env.DB_01.prepare("UPDATE incidents SET title = 'a' || char(0) || 'b'").run();

    await assert.rejects(planMove(access.query, 'DB_03'), /Unsupported fixture values/);
    await assert.rejects(planTransition(access.query, 'DB_03'), /Unsupported fixture values/);
    assert.deepEqual(await env.DB_01.prepare('SELECT generation FROM _laravel_d1_buckets').raw(), [[2]]);

    assert.deepEqual(await env.DB_01.prepare('SELECT hex(title) FROM incidents').raw(), [['610062'], ['610062']]);
});

test('bucket expansion fences physical statements prepared by an old Worker', async t => {
    const config = measuredConfig(bucketConfig());
    config.d1_databases = expanded.d1_databases;
    config.vars.TEST_TRACE_WRITES = '1';
    const app = await start(t, config);
    assert.equal((await app.get('/api/incidents')).status, 200);
    const env = await app.env();
    await reportColumns(env.DB_01);
    await reportColumns(env.DB_02);
    const access = moveAccess(env);
    const writes = [];
    for (const path of ['incidents/retry', 'reports/update-table/retry', 'reports/delete-table/retry']) {
        const response = await app.post('/api/' + path);
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.writes.length, 1);
        writes.push(result.writes[0]);
    }
    assert.equal((await app.insert('retry')).status, 200);
    const plan = await planMove(access.query, 'DB_03');

    await resumeMove(access, plan);

    // Replay the actual SQL after all pre-write checks have already passed.
    for (const { binding, sql, params } of writes) {
        assert.equal(binding, 'DB_02');
        const result = await env[binding].prepare(sql).bind(...params).all();
        assert.equal(result.meta.changes, 0);
    }
    assert.deepEqual(await ids(env.DB_02), []);
    assert.deepEqual(await ids(env.DB_03), [['retry']]);
});

async function comparisonFixture(t, config) {
    config.vars.TEST_ROW_STATS = '1';
    const app = await start(t, config);
    return {
        ...app,
        restart: () => app.update(revision(config, 1)),
        expand() {
            const next = revision(config, 2);
            next.vars.D1_TABLE_SHARDS.bindings.push('DB_101');
            return app.update(next);
        },
    };
}

test('compare fixed buckets with verified placements and single D1 on 100 shards', { timeout: 180000 }, async t => {
    const single = measuredConfig(partitionsOnly());
    single.vars.TEST_SINGLE_DATABASE = '1';
    const directory = largeLayout(101);
    directory.vars.D1_TABLE_SHARDS.bindings.pop();
    const buckets = bucketConfig(directory);
    buckets.vars.TEST_TRACE_WRITES = '1';

    await compareLayouts(t,
        await comparisonFixture(t, single), await comparisonFixture(t, directory),
        await comparisonFixture(t, buckets), moveAccess);
});

for (const [label, change] of [
    ['wrong owner', "UPDATE _laravel_d1_owner SET owner = 'unrelated'"],
    ['wrong binding', "UPDATE _laravel_d1_identity SET binding = 'DB_01'"],
    ['changed identity', "UPDATE _laravel_d1_identity SET identity = 'replacement'"],
    ['partition claim', "UPDATE _laravel_d1_identity SET partition_key = 'assigned'"],
    ['stale generation', 'UPDATE _laravel_d1_buckets SET generation = 1'],
    ['changed base', 'UPDATE _laravel_d1_buckets SET base = 3'],
    ['missing fence', 'DROP TABLE _laravel_d1_buckets'],
    ['invalid schema', 'ALTER TABLE incidents RENAME COLUMN id TO previous'],
]) {
    test('cold bucket boot blocks a write on another shard after ' + label, async t => {
        const config = bucketConfig();
        const app = await start(t, config);
        assert.equal((await app.insert('incident-41')).status, 200);
        const env = await app.env();
        await env.DB_02.prepare(change).run();

        await app.update(revision(config, 1));
        assert.equal((await app.insert('incident-40')).status, 500);

        const current = await app.env();
        assert.deepEqual(await ids(current.DB_01), []);
        assert.deepEqual(await current.DB_02.prepare('SELECT * FROM incidents').raw(), [['incident-41']]);
    });
}

test('cold bucket boot leaves a missing owner unclaimed', async t => {
    const config = bucketConfig();
    const app = await start(t, config);
    assert.equal((await app.insert('incident-41')).status, 200);
    const env = await app.env();
    await env.DB_02.prepare('DELETE FROM _laravel_d1_owner').run();

    await app.update(revision(config, 1));
    assert.equal((await app.find('incident-41')).status, 500);

    const current = await app.env();
    assert.deepEqual(await current.DB_02.prepare('SELECT * FROM _laravel_d1_owner').raw(), []);
    assert.deepEqual(await ids(current.DB_02), [['incident-41']]);
});

test('cold bucket boot still applies pending Laravel migrations', async t => {
    const config = bucketConfig();
    const app = await start(t, config);
    assert.equal((await app.insert('incident-40')).status, 200);
    const env = await app.env();
    await env.DB_02.batch([
        env.DB_02.prepare('DROP TABLE incidents'),
        env.DB_02.prepare('DELETE FROM migrations'),
    ]);

    await app.update(revision(config, 1));
    assert.equal((await app.insert('incident-41')).status, 200);

    const current = await app.env();
    assert.deepEqual(await ids(current.DB_01), [['incident-40']]);
    assert.deepEqual(await ids(current.DB_02), [['incident-41']]);
    assert.deepEqual(await current.DB_02.prepare('SELECT count(*) FROM migrations').raw(), [[1]]);
});

test('bucket transition keeps original reads and unrelated writes through copy and restart', async t => {
    const { app, env, access, plan } = await moveFixture(t, planTransition);
    const before = await allIncidents(app);
    const page = await reportResponse(app, 'page-20');
    const copy = loseAcknowledgement(access, 'INSERT INTO incidents');

    await assert.rejects(resumeTransition(copy, plan), /Lost batch acknowledgement/);
    assert.deepEqual(await ids(env.DB_03), [['A'], ['retry']]);
    assert.deepEqual(await allIncidents(app), before);
    assert.deepEqual(await reportResponse(app, 'page-20'), page);
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });
    assert.equal((await app.insert('test')).status, 500);
    assert.equal((await app.post('/api/reports/update-table/A')).status, 500);
    assert.equal((await app.post('/api/reports/delete-table/retry')).status, 500);
    assert.equal((await app.insert('new')).status, 200);

    await app.update(revision(bucketConfig(expanded), 1));
    assert.equal((await app.find('retry')).status, 500);
    const original = bucketConfig();
    original.d1_databases = expanded.d1_databases;
    await app.update(revision(original, 2));
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });
    assert.equal(await (await app.post('/api/reports/update-table/a')).json(), 1);
    assert.equal(await (await app.post('/api/reports/delete-table/incident-41')).json(), 1);

    const current = moveAccess(await app.env());
    const history = loseAcknowledgement(current, 'UPDATE _laravel_d1_layout');
    await assert.rejects(resumeTransition(history, plan), /Lost statement acknowledgement/);
    assert.equal((await app.find('retry')).status, 500);
    assert.equal((await app.insert('d')).status, 500);

    const publish = loseAcknowledgement(current, 'UPDATE _laravel_d1_table_topologies');
    await assert.rejects(resumeTransition(publish, plan), /Lost statement acknowledgement/);
    assert.equal((await app.find('retry')).status, 500);
    assert.equal((await app.post('/api/reports/delete-table/retry')).status, 500);

    await app.update(bucketConfig(expanded));
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });
    assert.equal(await (await app.post('/api/reports/update-table/retry')).json(), 1);
    assert.equal(await (await app.post('/api/reports/delete-table/A')).json(), 1);
    assert.equal((await app.insert('test')).status, 200);
    assert.equal((await app.get('/api/incidents')).status, 500);

    const active = await app.env();
    const next = moveAccess(active);
    const cleanup = loseAcknowledgement(next, 'UPDATE _laravel_d1_buckets');
    await assert.rejects(resumeTransition(cleanup, plan), /Lost batch acknowledgement/);
    assert.deepEqual(await ids(active.DB_02), [['new']]);
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });
    assert.equal(await (await app.find('A')).json(), null);
    assert.equal((await app.insert('d')).status, 200);
    assert.equal((await app.get('/api/reports/page-20')).status, 500);
    assert.equal((await app.get('/api/reports/counts')).status, 500);

    assert.equal(await resumeTransition(next, JSON.parse(JSON.stringify(plan))), 'active');
    assert.equal(await resumeTransition(next, plan), 'active');
    assert.deepEqual(await allIncidents(app), ['a', 'd', 'new', 'retry', 'test'].map(id => ({ id })));
    assert.deepEqual(await active.DB_01.prepare("SELECT title FROM incidents WHERE id = 'a'").raw(), [['reviewed']]);
    assert.deepEqual(await active.DB_03.prepare('SELECT * FROM incidents ORDER BY id').raw(),
        [['retry', 'reviewed', 7], ['test', null, 0]]);
    assert.equal((await reportResponse(app, 'page-20')).total, 1);

    await active.DB_02.prepare('UPDATE _laravel_d1_buckets SET generation = -2').run();
    for (const path of ['incidents', 'reports/page-20', 'reports/counts']) {
        assert.equal((await app.get('/api/' + path)).status, 500);
    }
});

test('bucket transition rejects a moving lookup paused across atomic source cleanup', async t => {
    const config = measuredConfig(bucketConfig());
    config.d1_databases = expanded.d1_databases;
    config.vars.TEST_PAUSE_LOOKUP = '1';
    config.vars.TEST_TRACE_WRITES = '1';
    config.vars.TEST_TRACE_SQL = '1';
    const app = await start(t, config);
    assert.equal((await app.insert('retry')).status, 200);
    const env = await app.env();
    await env.DB.prepare('CREATE TABLE paused (binding TEXT)').run();
    await reportColumns(env.DB_01);
    await reportColumns(env.DB_02);
    const prepared = await (await app.post('/api/reports/update-table/retry')).json();
    assert.equal(prepared.writes.length, 1);
    const [{ binding, sql, params }] = prepared.writes;
    const access = moveAccess(env);
    const plan = await planTransition(access.query, 'DB_03');

    const copy = loseAcknowledgement(access, 'INSERT INTO incidents');
    await assert.rejects(resumeTransition(copy, plan), /Lost batch acknowledgement/);
    const replay = await env[binding].prepare(sql).bind(...params).all();
    assert.equal(replay.meta.changes, 0);
    const lookup = app.get('/api/incidents/retry', { headers: { 'x-test-pause-lookup': '1' } });
    await t.waitFor(async () => {
        assert.deepEqual(await env.DB.prepare('SELECT binding FROM paused').raw(), [['DB_02']]);
    }, { timeout: 5000 });

    assert.equal(await resumeTransition(access, plan), 'active');
    const response = await lookup;
    assert.equal(response.status, 500);
    const trace = await response.json();
    assert.equal(trace.resumed, true);
    assert.deepEqual(trace.queries.map(query => [query.binding, query.rows]), [['DB_02', 0]]);
    assert.deepEqual(await ids(env.DB_03), [['retry']]);
});

test('bucket transition matches single D1 during 100 to 101 shard expansion', { timeout: 180000 }, async t => {
    const single = measuredConfig(partitionsOnly());
    single.vars.TEST_SINGLE_DATABASE = '1';
    const buckets = bucketConfig(largeLayout(101));
    buckets.vars.D1_TABLE_SHARDS.bindings.pop();

    await compareTransition(t, await comparisonFixture(t, single), await comparisonFixture(t, buckets));
});

test('bucket transition takes the moving subset after fencing and rejects a conflicting copy', async t => {
    const { app, access, env, plan } = await moveFixture(t, planTransition);
    assert.equal((await app.insert('test')).status, 200);
    assert.equal(await (await app.post('/api/reports/delete-table/A')).json(), 1);
    const copy = loseAcknowledgement(access, 'INSERT INTO incidents');

    await assert.rejects(resumeTransition(copy, plan), /Lost batch acknowledgement/);
    assert.deepEqual(await ids(env.DB_03), [['retry'], ['test']]);

    await env.DB_03.prepare("UPDATE incidents SET title = 'conflict' WHERE id = 'retry'").run();
    await assert.rejects(resumeTransition(access, plan), /Unexpected destination row/);
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });
    assert.equal((await app.post('/api/reports/delete-table/retry')).status, 500);
    assert.equal((await app.insert('new')).status, 200);
    assert.deepEqual(await env.DB_02.prepare("SELECT title FROM incidents WHERE id = 'retry'").raw(), [['resolved']]);
});

function withTotals(config, install = false) {
    const next = structuredClone(config);
    next.vars.D1_TABLE_SHARDS.totals = { column: 'priority', minimum: 2, install };
    return next;
}

async function totalsFixture(t) {
    const config = bucketConfig();
    const app = await start(t, config);
    assert.deepEqual(await allIncidents(app), []);
    const env = await app.env();
    for (const db of [env.DB_01, env.DB_02]) {
        await db.prepare('ALTER TABLE incidents ADD COLUMN title TEXT').run();
        await db.prepare('ALTER TABLE incidents ADD COLUMN priority INTEGER DEFAULT 0').run();
    }
    await env.DB_01.prepare("INSERT INTO incidents VALUES ('a', null, 2)").run();
    await env.DB_02.prepare("INSERT INTO incidents VALUES ('retry', 'low', null)").run();

    await app.update(withTotals(config, true));
    assert.deepEqual(await reportResponse(app, 'counts'), [2, 1, 0, 0]);
    await app.update(withTotals(config));
    assert.equal((await reportResponse(app, 'page-20')).total, 1);
    return { app, env: await app.env() };
}

test('bucket totals preserve Laravel affected rows and account for threshold crossings', async t => {
    const { app, env } = await totalsFixture(t);
    assert.equal((await app.insert('incident-41')).status, 200);
    assert.equal((await app.insert('incident-41')).status, 500);
    assert.deepEqual(await reportResponse(app, 'counts'), [3, 1, 0, 0]);

    assert.deepEqual(await (await app.post('/api/reports/update/incident-41')).json(),
        { id: 'incident-41', title: 'resolved', priority: 7 });
    assert.equal((await reportResponse(app, 'page-20')).total, 2);
    assert.equal(await (await app.post('/api/reports/update-table/incident-41')).json(), 1);
    assert.equal(await (await app.post('/api/reports/delete-table/incident-41')).json(), 1);
    assert.equal(await (await app.post('/api/reports/delete-table/incident-41')).json(), 0);
    assert.equal((await reportResponse(app, 'page-20')).total, 1);

    await env.DB_02.prepare("UPDATE incidents SET priority = '10' WHERE id = 'retry'").run();
    assert.equal((await reportResponse(app, 'page-20')).total, 2);
    assert.deepEqual(await reportResponse(app, 'counts'), [2, 1, 0, 1]);
    await env.DB_02.prepare("UPDATE incidents SET priority = null WHERE id = 'retry'").run();
    assert.equal((await reportResponse(app, 'page-20')).total, 1);
});

test('bucket totals preserve failures for invalid keys only on matching rows', async t => {
    const { app, env } = await totalsFixture(t);
    await env.DB_02.prepare("INSERT INTO incidents VALUES (x'00', null, 1)").run();
    assert.equal((await app.get('/api/reports/counts')).status, 500);
    assert.equal((await reportResponse(app, 'page-20')).total, 1);

    await env.DB_02.prepare("UPDATE incidents SET priority = 2 WHERE id = x'00'").run();
    assert.equal((await app.get('/api/reports/page-20')).status, 500);

    await env.DB_02.prepare("DELETE FROM incidents WHERE id = x'00'").run();
    assert.equal((await reportResponse(app, 'page-20')).total, 1);
});

for (const [label, statements] of [
    ['missing counter', ['DELETE FROM _laravel_d1_totals']],
    ['dropped trigger', ['DROP TRIGGER _laravel_d1_delete']],
    ['replacement trigger', ['DROP TRIGGER _laravel_d1_insert',
        'CREATE TRIGGER _laravel_d1_insert AFTER INSERT ON incidents BEGIN SELECT 1; END']],
    ['trigger on counters', ['CREATE TRIGGER corrupt AFTER UPDATE ON _laravel_d1_totals BEGIN SELECT 1; END']],
]) {
    test('bucket totals reject ' + label + ' on a warm non-reference shard', async t => {
        const { app, env } = await totalsFixture(t);
        await env.DB_02.batch(statements.map(sql => env.DB_02.prepare(sql)));

        assert.equal((await app.get('/api/reports/page-20')).status, 500);
        assert.equal((await app.get('/api/reports/window-counts')).status, 500);
        assert.equal((await app.insert('incident-41')).status, 500);
        assert.deepEqual(await ids(env.DB_02), [['retry']]);
    });
}

test('bucket totals roll back together with a failed D1 batch', async t => {
    const { app, env } = await totalsFixture(t);
    const db = env.DB_02;
    await assert.rejects(db.batch([
        db.prepare("UPDATE incidents SET priority = 7 WHERE id = 'retry'"),
        db.prepare("INSERT INTO incidents VALUES ('retry', null, 2)"),
    ]), /UNIQUE constraint/);

    assert.deepEqual(await db.prepare('SELECT total, matched FROM _laravel_d1_totals').raw(), [[1, 0]]);
    assert.equal((await reportResponse(app, 'page-20')).total, 1);
});

function sizedBuckets(size) {
    if (size === 2) {
        return measuredConfig(bucketConfig());
    }
    return bucketConfig(largeLayout(size));
}

async function singleFixture(t) {
    const single = measuredConfig(partitionsOnly());
    single.vars.TEST_SINGLE_DATABASE = '1';
    return comparisonFixture(t, single);
}

for (const size of [2, 10, 100]) {
    test('bucket totals match single D1 with 30k rows on ' + size + ' shards', { timeout: 120000 }, async t => {
        const config = sizedBuckets(size);
        const app = await comparisonFixture(t, config);
        await compareTotals(t, await singleFixture(t), app, withTotals(config, true), withTotals(config));
    });
}

test('bucket totals reject an unapplied threshold change and survive a lost insert acknowledgement', async t => {
    const { app } = await totalsFixture(t);
    const wrong = withTotals(bucketConfig());
    wrong.vars.D1_TABLE_SHARDS.totals.minimum = 10;
    await app.update(wrong);
    assert.equal((await app.get('/api/reports/page-20')).status, 500);

    await app.update(measuredConfig(withTotals(bucketConfig())));
    const lost = await app.post('/api/incidents/incident-41', { headers: { 'x-test-interrupt': 'physical' } });
    assert.equal(lost.status, 500);
    assert.equal((await lost.json()).interrupted, true);
    assert.equal((await app.insert('incident-41')).status, 500);
    assert.deepEqual((await (await app.get('/api/reports/counts')).json()).data, [3, 1, 0, 0]);
});

async function preparedFixture(t) {
    const config = bucketConfig();
    const app = await start(t, config);
    assert.deepEqual(await allIncidents(app), []);
    const env = await app.env();
    await reportColumns(env.DB_01);
    await reportColumns(env.DB_02);
    await app.update(revision(config, 1));
    assert.deepEqual(await reportResponse(app, 'window-counts'), [0, 0, 0]);
    const topology = config.vars.D1_TABLE_SHARDS;
    topology.prepared = (await prepareDeployment(app, localQueries(await app.env()), topology)).manifest;
    await app.update(config);
    assert.equal((await app.insert('incident-41')).status, 200);
    return { app, config, env: await app.env() };
}

test('prepared bucket deployment refuses stale warm and cold revisions', async t => {
    const { app, config, env } = await preparedFixture(t);
    const next = structuredClone(config);
    const revisionId = crypto.randomUUID().replaceAll('-', '');
    next.vars.D1_TABLE_SHARDS.prepared.revision = revisionId;
    await env.DIRECTORY.prepare('UPDATE _laravel_d1_prepared SET revision = ?').bind(revisionId).run();

    assert.equal((await app.insert('new')).status, 500);
    assert.equal((await app.get('/api/reports/page-20')).status, 500);
    await app.update(revision(config, 2));
    assert.equal((await app.find('incident-41')).status, 500);

    await app.update(next);
    assert.deepEqual(await (await app.find('incident-41')).json(), { id: 'incident-41' });
    assert.equal(await (await app.find('new')).json(), null);
});

for (const [label, sql] of [
    ['stale ledger', 'UPDATE migrations SET batch = batch + 1'],
    ['missing migration', 'DELETE FROM migrations'],
    ['schema drift', 'ALTER TABLE incidents ADD COLUMN extra TEXT'],
    ['lost marker', 'DELETE FROM _laravel_d1_buckets'],
    ['wrong identity', "UPDATE _laravel_d1_identity SET identity = 'other'"],
    ['wrong owner', "UPDATE _laravel_d1_owner SET owner = 'other'"],
    ['copy in progress', 'UPDATE _laravel_d1_buckets SET generation = -2'],
]) {
    test('prepared bucket deployment checks a touched shard with ' + label, async t => {
        const { app, config, env } = await preparedFixture(t);
        await env.DB_02.prepare(sql).run();

        assert.equal((await app.find('incident-41')).status, 500);
        assert.equal((await app.post('/api/reports/delete-table/incident-41')).status, 500);
        assert.equal((await app.get('/api/reports/page-20')).status, 500);
        assert.equal((await app.get('/api/incidents')).status, 500);

        await app.update(revision(config, 2));
        assert.equal((await app.insert('a')).status, 200);
        assert.equal((await app.insert('new')).status, 500);
        assert.deepEqual(await ids((await app.env()).DB_02), [['incident-41']]);
    });
}

test('prepared bucket deployment rejects a different catalog before running migrations', async t => {
    const { app, config, env } = await preparedFixture(t);
    const manifest = config.vars.D1_TABLE_SHARDS.prepared;
    manifest.ledger = JSON.stringify([['old_migration', 1, 1]]);
    for (const db of [env.DB_01, env.DB_02]) {
        await db.prepare("UPDATE migrations SET migration = 'old_migration'").run();
    }
    await env.DIRECTORY.prepare('UPDATE _laravel_d1_prepared SET ledger = ?').bind(manifest.ledger).run();

    await app.update(revision(config, 3));
    assert.equal((await app.insert('a')).status, 500);
    const current = await app.env();
    assert.deepEqual(await current.DB_01.prepare('SELECT migration FROM migrations').raw(), [['old_migration']]);
    assert.deepEqual(await ids(current.DB_01), []);
});

test('prepared bucket audit rejects unequal ledgers before publishing a revision', async t => {
    const { app, config } = await preparedFixture(t);
    const previous = config.vars.D1_TABLE_SHARDS.prepared;
    const normal = bucketConfig();
    await app.update(normal);
    assert.equal((await app.get('/api/reports/window-counts')).status, 200);
    const env = await app.env();
    await env.DB_02.prepare('UPDATE migrations SET batch = 2').run();
    await assert.rejects(prepareDeployment(app, localQueries(env), normal.vars.D1_TABLE_SHARDS),
        /Unequal schema or migration ledger/);
    assert.equal(await env.DIRECTORY.prepare('SELECT revision FROM _laravel_d1_prepared').first('revision'),
        previous.revision);
});

for (const size of [2, 10, 100]) {
    test('prepared bucket cold create on ' + size + ' shards with 30k rows', { timeout: 120000 }, async t => {
        const config = sizedBuckets(size);
        const app = await comparisonFixture(t, config);
        await comparePrepared(t, await singleFixture(t), app, revision(config, 2), revision(config, 1));
    });
}

test('prepared bucket cold create with transactional totals on 100 shards', { timeout: 120000 }, async t => {
    const config = sizedBuckets(100);
    const app = await comparisonFixture(t, config);
    await comparePrepared(t, await singleFixture(t), app, withTotals(config), withTotals(config, true));
});

for (const [label, change, error] of [
    ['missing trigger', 'DROP TRIGGER _laravel_d1_insert', /Worker rejected/],
    ['missing counter', 'DELETE FROM _laravel_d1_totals', /Worker rejected/],
    ['incorrect counter', 'UPDATE _laravel_d1_totals SET total = 10', /Inconsistent bucket totals/],
]) {
    test('prepared bucket audit preserves the previous revision after ' + label, async t => {
        const { app, env } = await totalsFixture(t);
        const topology = env.D1_TABLE_SHARDS;
        const query = localQueries(env);
        const { manifest } = await prepareDeployment(app, query, topology);
        await env.DB_02.prepare(change).run();

        await assert.rejects(prepareDeployment(app, query, topology), error);
        assert.equal(await env.DIRECTORY.prepare('SELECT revision FROM _laravel_d1_prepared').first('revision'),
            manifest.revision);
    });
}

async function coordinatedFixture(t) {
    const config = bucketConfig();
    config.d1_databases = expanded.d1_databases;
    const app = await start(t, config);
    assert.deepEqual(await allIncidents(app), []);
    const initialEnv = await app.env();
    await reportColumns(initialEnv.DB_01);
    await reportColumns(initialEnv.DB_02);
    await initialEnv.DB.prepare('CREATE TABLE events (label TEXT, event TEXT)').run();
    await app.update(withTotals(config, true));
    assert.equal((await app.insert('retry')).status, 200);
    assert.equal((await app.insert('A')).status, 200);

    const coordinated = measuredConfig(withTotals(config));
    await app.update(coordinated);
    const setup = moveAccess(await app.env());
    const plan = await planCoordinated(app, setup, 'DB_03');
    await enableCoordinated(setup, plan);
    coordinated.vars.TEST_BUCKET_MOVE = plan.admission;
    coordinated.vars.TEST_ADMISSION_EVENTS = '1';
    coordinated.vars.TEST_TRACE_WRITES = '1';
    await app.update(coordinated);
    const env = await app.env();
    return { app, plan, env, access: moveAccess(env), coordinated };
}

test('coordinated bucket copy reconciles moving writes before the switch', async t => {
    const { app, plan, access, env } = await coordinatedFixture(t);
    const interrupted = loseAcknowledgement(access, 'INSERT INTO incidents');
    await assert.rejects(resumeCoordinated(interrupted, plan), /Lost batch acknowledgement/);

    assert.deepEqual(await ids(env.DB_03), [['A'], ['retry']]);
    assert.equal((await app.post('/api/reports/update/retry')).status, 200);
    assert.equal((await app.post('/api/reports/delete-table/A')).status, 200);
    assert.equal((await app.insert('test')).status, 200);
    assert.equal((await (await app.get('/api/reports/page-20')).json()).data.total, 1);

    assert.equal(await resumeCoordinated(access, plan), 'active');
    assert.deepEqual(await env.DB_03.prepare('SELECT * FROM incidents ORDER BY id').raw(),
        [['retry', 'resolved', 7], ['test', null, 0]]);
    assert.equal((await (await app.get('/api/reports/page-20')).json()).data.total, 1);
    assert.equal((await (await app.post('/api/reports/delete-table/retry')).json()).data, 1);
    assert.equal((await (await app.get('/api/reports/page-20')).json()).data.total, 0);
});

function observeAdmission(label) {
    return { headers: { 'x-test-admission': label } };
}

async function waitForAdmission(t, env, label, event) {
    await t.waitFor(async () => {
        const observed = await env.DB.prepare('SELECT event FROM events WHERE label = ? AND event = ?')
            .bind(label, event).raw();
        assert.deepEqual(observed, [[event]]);
    }, { timeout: 5000 });
}

test('coordinated bucket close drains an admitted writer while other requests run concurrently', async t => {
    const { app, plan, access, env } = await coordinatedFixture(t);
    const inFlight = app.post('/api/reports/update/retry', observeAdmission('hold'));
    await waitForAdmission(t, env, 'hold', 'admitted');
    const page = await app.get('/api/reports/page-20');
    assert.equal(page.status, 200);
    assert.equal((await page.json()).data.total, 0);
    assert.equal(await env.DIRECTORY.prepare('SELECT count(*) FROM _fixture_requests').first('count(*)'), 1);

    const moving = resumeCoordinated(access, plan);
    const changed = await inFlight;
    assert.equal(changed.status, 200);
    assert.deepEqual((await changed.json()).data, { id: 'retry', title: 'resolved', priority: 7 });
    assert.equal(await moving, 'active');
    assert.deepEqual(await env.DB_03.prepare("SELECT title FROM incidents WHERE id = 'retry'").raw(), [['resolved']]);
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _fixture_requests').raw(), []);
});

for (const [phase, stage, failure] of [
    ['publication skew', 'UPDATE _laravel_d1_layout', /Lost statement acknowledgement/],
    ['directory activation', 'UPDATE _laravel_d1_table_topologies', /Lost statement acknowledgement/],
    ['partial cleanup', 'UPDATE _laravel_d1_buckets SET generation = ? WHERE', /Lost batch acknowledgement/],
]) {
    test('coordinated bucket requests wait through ' + phase + ' and dispatch once', async t => {
        const { app, plan, access, env } = await coordinatedFixture(t);
        const interrupted = loseAcknowledgement(access, stage);
        await assert.rejects(resumeCoordinated(interrupted, plan), failure);
        assert.deepEqual(await access.query('DIRECTORY', 'SELECT phase FROM _fixture_move'), [{ phase: 'closed' }]);

        const write = app.post('/api/incidents/test', observeAdmission('write'));
        const lookup = app.get('/api/incidents/retry', observeAdmission('lookup'));
        const page = app.get('/api/reports/page-20', observeAdmission('page'));
        for (const label of ['write', 'lookup', 'page']) {
            await waitForAdmission(t, env, label, 'waiting');
        }
        assert.deepEqual(await ids(env.DB_03), [['A'], ['retry']]);

        assert.equal(await resumeCoordinated(access, structuredClone(plan)), 'active');
        const responses = await Promise.all([write, lookup, page]);
        for (const response of responses) {
            assert.equal(response.status, 200);
        }
        const [created, found, result] = await Promise.all(responses.map(response => response.json()));
        for (const trace of [created, found, result]) {
            assert.ok(trace.waits >= 1);
        }
        assert.deepEqual(created.data, { id: 'test' });
        assert.deepEqual(created.writes.filter(write => write.sql.startsWith('insert or abort')).map(write => write.binding),
            ['DB_03']);
        assert.deepEqual(found.data, { id: 'retry' });
        assert.equal(result.data.total, 0);
        assert.deepEqual(await ids(env.DB_03), [['A'], ['retry'], ['test']]);
        assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _fixture_requests').raw(), []);
        assert.equal(await resumeCoordinated(access, plan), 'active');
    });
}

test('coordinated bucket admission releases failed requests without replaying ambiguous writes', async t => {
    const { app, plan, access, env } = await coordinatedFixture(t);
    const response = await app.post('/api/incidents/test', { headers: { 'x-test-interrupt': 'physical' } });
    assert.equal(response.status, 500);
    const trace = await response.json();
    assert.equal(trace.interrupted, true);
    assert.equal(trace.writes.filter(write => write.sql.startsWith('insert or abort')).length, 1);
    assert.equal((await app.insert('test')).status, 500);
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _fixture_requests').raw(), []);

    assert.equal(await resumeCoordinated(access, plan), 'active');
    assert.deepEqual(await ids(env.DB_03), [['A'], ['retry'], ['test']]);
});

test('coordinated bucket admission never expires a reservation without operator quiescence', async t => {
    const { app, plan, access, env, coordinated } = await coordinatedFixture(t);
    await env.DIRECTORY.prepare("INSERT INTO _fixture_requests VALUES ('orphan', 'copying')").run();
    await assert.rejects(resumeCoordinated(access, plan, 50), /Requests have not drained/);
    assert.deepEqual(await access.query('DIRECTORY', 'SELECT phase FROM _fixture_move'), [{ phase: 'closed' }]);
    assert.deepEqual(await access.query('DB_02', 'SELECT generation FROM _laravel_d1_buckets'), [{ generation: 2 }]);

    // Retire the only local Worker with admission still closed. Only after
    // quiescence can the operator remove this specific abandoned request.
    await app.update(revision(coordinated, 12));
    const current = moveAccess(await app.env());
    assert.deepEqual(await current.query('DIRECTORY',
        "DELETE FROM _fixture_requests WHERE id = 'orphan' RETURNING id"), [{ id: 'orphan' }]);
    assert.equal(await resumeCoordinated(current, JSON.parse(JSON.stringify(plan))), 'active');
    assert.deepEqual((await (await app.find('retry')).json()).data, { id: 'retry' });
});

test('coordinated bucket setup refuses prepared mode before creating admission state', async t => {
    const { app, env } = await preparedFixture(t);
    await assert.rejects(planCoordinated(app, moveAccess(env), 'DB_03'), /Prepared deployments require/);
    assert.deepEqual(await env.DIRECTORY.prepare("SELECT name FROM sqlite_schema WHERE name = '_fixture_move'").raw(), []);
    assert.deepEqual(await env.DB_02.prepare('SELECT generation FROM _laravel_d1_buckets').raw(), [[2]]);
});

for (const size of [2, 10, 100]) {
    test('coordinated bucket switch serves 30k rows from ' + size + ' shards', { timeout: 120000 }, async t => {
        const config = sizedBuckets(size + 1);
        const spare = config.vars.D1_TABLE_SHARDS.bindings.pop();
        const app = await comparisonFixture(t, config);
        await compareCoordinated(t, await singleFixture(t), app, config, spare);
    });
}

test('coordinated bucket rollout retires the old prepared revision and prepares the expanded layout', async t => {
    const config = bucketConfig();
    config.d1_databases = expanded.d1_databases;
    const app = await start(t, config);
    assert.deepEqual(await allIncidents(app), []);
    const initialEnv = await app.env();
    await reportColumns(initialEnv.DB_01);
    await reportColumns(initialEnv.DB_02);
    await app.update(withTotals(config, true));
    assert.equal((await app.insert('retry')).status, 200);

    const normal = withTotals(config);
    await app.update(normal);
    const previous = await prepareDeployment(app, localQueries(await app.env()), normal.vars.D1_TABLE_SHARDS);
    const prepared = structuredClone(normal);
    prepared.vars.D1_TABLE_SHARDS.prepared = previous.manifest;
    await app.update(prepared);
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });

    await app.update(revision(normal, 1));
    const operator = moveAccess(await app.env());
    await assert.rejects(planCoordinated(app, operator, 'DB_03'), /Retire the current deployment/);
    await assert.rejects(retirePrepared(operator.query, 'stale'), /Prepared revision not retired/);
    await retirePrepared(operator.query, previous.manifest.revision);
    const plan = await planCoordinated(app, operator, 'DB_03');
    const interrupted = loseAcknowledgement(operator, 'CREATE TABLE IF NOT EXISTS _fixture_move');
    await assert.rejects(enableCoordinated(interrupted, plan), /Lost batch acknowledgement/);
    await enableCoordinated(operator, JSON.parse(JSON.stringify(plan)));
    const stable = measuredConfig(structuredClone(normal));
    stable.vars.TEST_BUCKET_MOVE = plan.admission;
    await app.update(stable);

    const access = moveAccess(await app.env());
    await assert.rejects(retireCoordinated(access.query, plan.admission.token), /Move not retired/);
    assert.equal(await resumeCoordinated(access, plan), 'active');
    assert.deepEqual((await (await app.find('retry')).json()).data, { id: 'retry' });

    const next = withTotals(bucketConfig(expanded));
    await app.update(next);
    const query = localQueries(await app.env());
    const topology = next.vars.D1_TABLE_SHARDS;
    await assert.rejects(prepareDeployment(app, query, topology), /Retire the current deployment/);
    await assert.rejects(retireCoordinated(query, 'stale'), /Move not retired/);
    await retireCoordinated(query, plan.admission.token);
    const current = await prepareDeployment(app, query, topology);
    topology.prepared = current.manifest;
    await app.update(next);
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });
    assert.equal(await (await app.post('/api/reports/delete-table/retry')).json(), 1);
    assert.deepEqual(await reportResponse(app, 'counts'), [0, 0, 0, 0]);
});

test('coordinated bucket admission times out before dispatch when the operator stops', { timeout: 35000 }, async t => {
    const { app, plan, access, env } = await coordinatedFixture(t);
    const interrupted = loseAcknowledgement(access, "UPDATE _fixture_move SET phase = 'closed'");
    await assert.rejects(resumeCoordinated(interrupted, plan), /Lost statement acknowledgement/);

    const blocked = await app.insert('test');
    assert.equal(blocked.status, 503);
    const stats = await blocked.json();
    assert.ok(stats.waits > 0 && stats.waits <= 150);
    assert.deepEqual(stats.writes.filter(write => write.sql.startsWith('insert or abort')), []);
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _fixture_requests').raw(), []);

    assert.equal(await resumeCoordinated(access, plan), 'active');
    assert.equal((await (await app.find('test')).json()).data, null);
});

test('coordinated bucket copy rejects unrecognized provisional data before switching', async t => {
    const { plan, access, env } = await coordinatedFixture(t);
    const blocked = loseAcknowledgement(access, "UPDATE _fixture_move SET phase = 'closed'");
    await assert.rejects(resumeCoordinated(blocked, plan), /Lost statement acknowledgement/);
    await env.DB_03.prepare("UPDATE incidents SET title = 'conflict' WHERE id = 'retry'").run();

    await assert.rejects(resumeCoordinated(access, plan), /Conflicting provisional row/);
    assert.deepEqual(await ids(env.DB_02), [['retry']]);
    assert.deepEqual(await access.query('DIRECTORY', 'SELECT phase FROM _fixture_move'), [{ phase: 'closed' }]);
    assert.deepEqual(await env.DB_03.prepare("SELECT title FROM incidents WHERE id = 'retry'").raw(), [['conflict']]);
});
