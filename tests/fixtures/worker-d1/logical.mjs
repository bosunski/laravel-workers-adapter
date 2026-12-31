import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
    enableCoordinated, planCoordinated, prepareDeployment, resumeCoordinated,
    retireCoordinated, retirePrepared,
} from './buckets.mjs';
import { operate } from '../../../commands/src/d1/wrangler.mjs';
import { append, audit, expandLayout } from '../../../commands/src/d1/operator.mjs';
import { compareCoordinated, comparePrepared, compareTotals } from './comparison.mjs';

const wrangler = createRequire(realpathSync(process.argv[2]))('wrangler');
const { createTestHarness } = wrangler;
const origin = 'https://shards.example';
const initial = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
initial.vars.D1_TABLE_SHARDS = {
    routing: 'buckets-v1',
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
    const sharded = await start(t, expanded);
    for (const app of [ordinary, sharded]) {
        assert.equal((await app.insert('incident-40')).status, 200);
        assert.equal((await app.insert('incident-41')).status, 200);
    }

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

test('grouped model filters, ranges, nullable fields and IN match one database on three shards', async t => {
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
    assertBudget(warm, 'first page', 215, 215);

    const pages = [
        ['page-20?page=2', 315],
        ['page-20?page=5', 315],
        ['page-20?page=1301', 1250],
        ['page-20?page=1500', 1350],
        ['page-20?page=1501', 108],
        ['simple', 108],
        ['cursor', 108],
        ['slice/9223372036854775807', 210],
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
    const { DB_01, DB_03 } = await sharded.env();

    for (const app of [ordinary, sharded]) {
        const updated = await reportWrite(app, 'update/incident-40');

        assert.deepEqual(updated, { id: 'incident-40', title: 'resolved', priority: 7 });
        assert.deepEqual(await reportResponse(app, 'priorities'), [
            reports[4], reports[1], reports[3], updated, reports[2], reports[5],
        ]);
    }
    assert.deepEqual(await ids(DB_01), [['incident-40'], ['incident-45'], ['incident-46']]);
    assert.deepEqual(await ids(DB_03), []);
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
    assert.deepEqual(await DB_01.prepare("SELECT priority FROM incidents WHERE id = 'incident-40'").raw(), [[2]]);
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
    assert.deepEqual(await ids(DB_01), [['incident-40'], ['incident-45'], ['incident-46']]);
    assert.deepEqual(await ids(DB_03), []);
});

test('keyed model and table deletes return the affected count, including after a retry', async t => {
    const { ordinary, sharded } = await reportApps(t);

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
        assert.deepEqual(await ids(DB_01), [['incident-40'], ['incident-45'], ['incident-46']]);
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

test('replacing the directory blocks reads and writes until the original is restored', async t => {
    const app = await start(t, expanded);
    assert.equal((await app.insert('incident-40')).status, 200);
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
    assert.deepEqual(await ids(corrected.DB_01), [['incident-45']]);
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
    assert.deepEqual(await ids(env.DB_01), []);
    assert.deepEqual(await ids(env.DB_02), []);
});

for (const definition of [
    'id TEXT PRIMARY KEY COLLATE NOCASE',
    'id INTEGER PRIMARY KEY',
    'id TEXT, workspace TEXT, PRIMARY KEY (id, workspace)',
]) {
    test('cold boot rejects an incompatible key: ' + definition, async t => {
        const app = await start(t);
        assert.equal((await app.find('missing')).status, 200);
        const original = await app.env();
        const definitionSql = await original.DB_01.prepare("SELECT sql FROM sqlite_schema WHERE name = 'incidents'").first('sql');
        assert.equal(typeof definitionSql, 'string');
        await original.DB_02.batch([
            original.DB_02.prepare('DROP TABLE incidents'),
            original.DB_02.prepare('CREATE TABLE incidents (' + definition + ')'),
        ]);

        await app.update(revision(initial, 1));
        assert.equal((await app.insert('incident-45')).status, 500);
        const env = await app.env();
        const layout = await env.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
        assert.equal(JSON.parse(layout).shards.length, 2);

        await env.DB_02.batch([
            env.DB_02.prepare('DROP TABLE incidents'),
            env.DB_02.prepare(definitionSql),
        ]);
        assert.equal((await app.insert('incident-45')).status, 200);
        assert.deepEqual(await ids(env.DB_02), [['incident-45']]);
    });
}

test('changing the connection name cannot claim the same physical shards', async t => {
    const app = await start(t);
    assert.equal((await app.insert('incident-40')).status, 200);

    const renamed = structuredClone(initial);
    renamed.vars.D1_TABLE_SHARDS.connection = 'other_store';
    await app.update(renamed);
    assert.equal((await app.find('incident-40')).status, 500);
    const env = await app.env();
    const connections = await env.DIRECTORY.prepare('SELECT connection FROM _laravel_d1_table_topologies').raw();
    assert.deepEqual(connections, [['buckets-v1:incident_store']]);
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
        assert.deepEqual(published, [['buckets-v1:incident_store', 'incidents', 'id']]);
        assert.deepEqual(await ids(env.DB_01), [['incident-40']]);

        await app.update(typo);
        assert.equal((await app.find('incident-40')).status, 500);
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

    await app.update(revision(initial, 1));
    assert.equal((await app.insert('A')).status, 500);
    const env = await app.env();
    assert.deepEqual(await ids(env.DB_01), []);
    const layout = await env.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
    assert.equal(JSON.parse(layout).shards.length, 2);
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

test('warm logical routing rejects a replacement directory under the same name', async t => {
    const app = await warmLogicalApp(t);
    assert.equal((await app.insert('incident-40')).status, 200);
    const headers = { 'x-test-directory': 'DB_03' };
    assert.equal((await app.get('/api/incidents/incident-40', { headers })).status, 500);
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

async function reportColumns(database) {
    await database.batch([
        database.prepare('ALTER TABLE incidents ADD COLUMN title TEXT'),
        database.prepare('ALTER TABLE incidents ADD COLUMN priority INTEGER NOT NULL DEFAULT 0'),
    ]);
}

test('bucket model and table writes route by exact UTF-8 bytes without placements', async t => {
    const app = await start(t, structuredClone(expanded));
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
    assert.deepEqual(await env.DIRECTORY.prepare("SELECT name FROM sqlite_schema WHERE name = '_laravel_d1_record_placements'").raw(), []);
    assert.deepEqual(await env.DB_01.prepare("SELECT name FROM sqlite_schema WHERE name = '_laravel_d1_witnesses'").raw(), []);
    assert.equal(await (await app.post('/api/reports/update-selected/A')).json(), 1);
    assert.equal((await reportResponse(app, 'page-20')).total, 1);
});

for (const [label, original, next] of [
    ['appending a shard online', initial, expanded],
    ['dropping a shard', expanded, initial],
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
        const app = await start(t, structuredClone(initial));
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
    const app = await start(t, structuredClone(initial));
    assert.equal((await app.insert('incident-40')).status, 200);
    const { DB_01 } = await app.env();
    await DB_01.prepare('CREATE TABLE child (parent TEXT REFERENCES incidents(id) ON DELETE CASCADE)').run();

    for (const path of ['move-key', 'broad-update', 'broad-delete', 'delete-table/incident-40']) {
        assert.equal((await app.post('/api/reports/' + path)).status, 500);
    }
    assert.deepEqual(await ids(DB_01), [['incident-40']]);
});

test('bucket scans reject a stale generation on an empty non-reference shard', async t => {
    const app = await start(t, structuredClone(initial));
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
    const config = structuredClone(initial);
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

function localQueries(env) {
    return async (binding, sql, ...args) => (await env[binding].prepare(sql).bind(...args).all()).results;
}

function moveAccess(env) {
    return {
        query: localQueries(env),
        batch: (binding, statements) => env[binding].batch(statements.map(([sql, ...args]) =>
            env[binding].prepare(sql).bind(...args))),
    };
}

// The original two-shard fixture predates the native command. Keep its
// first expansion as an independent compatibility vector.
async function planMove(query, destination, topology = initial.vars.D1_TABLE_SHARDS, totals) {
    const ledger = await query('DB_01', 'SELECT migration FROM migrations ORDER BY migration');
    const input = {
        topology, totals,
        names: ledger.map(row => row.migration),
    };
    const owners = Array.from({ length: 16384 }, (_, bucket) => bucket % 2);
    const next = owners.map((index, bucket) => bucket >= 10923 ? 2 : index);
    const plan = await audit(query, input, () => ({ owners, next }));
    append(plan, destination);
    return { ...plan, input, phase: 'provision' };
}

async function resumeMove({ query }, plan) {
    await expandLayout(query, plan.input, plan, phase => {
        plan.phase = phase;
    });
}

async function moveFixture(t) {
    const config = structuredClone(initial);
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
    const plan = await planMove(access.query, 'DB_03');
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

function remoteFixture(t, access, plan, action) {
    const state = mkdtempSync(join(tmpdir(), 'd1-stub-'));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    const config = structuredClone(initial);
    config.vars.D1_TABLE_SHARDS = plan.input.topology;
    config.account_id = 'a'.repeat(32);
    const path = join(state, 'wrangler.jsonc');
    const source = JSON.stringify(config);
    writeFileSync(path, source);
    const input = {
        ...plan.input, action, config: path, remote: true, shards: null,
        schema: [plan.schema.definition],
    };
    const context = {
        state, source, input, config, wrangler, persist: state,
        executable: resolve('wrangler-stub.mjs'),
    };
    const previous = process.env;
    process.env = { ...previous, CLOUDFLARE_ACCOUNT_ID: config.account_id, CLOUDFLARE_API_TOKEN: 'fixture' };
    t.after(() => { process.env = previous; });

    const bindings = new Map(expanded.d1_databases.filter(db => db.binding !== 'ALIAS').map(db => [
        'https://api.cloudflare.com/client/v4/accounts/' + config.account_id + '/d1/database/' + db.database_id + '/query',
        db.binding,
    ]));
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const binding = bindings.get(url);
        assert.ok(binding, 'Unexpected D1 URL');
        assert.equal(options.method, 'POST');
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.authorization, 'Bearer fixture');
        const { sql, params } = JSON.parse(options.body);
        assert.ok(params.every(value => typeof value === 'string'));
        const results = await access.query(binding, sql, ...params);
        return Response.json({ success: true, errors: [], result: [{ success: true, results }] });
    });
    const run = () => operate(context, () => ({ owners: plan.owners, next: plan.next }));
    return { context, run, path, state };
}

async function assertRemoteMove({ run, path, state }, env) {
    assert.match(await run(), /Moved 2 rows/);
    const document = wrangler.experimental_readRawConfig({ config: path }).rawConfig;
    const created = JSON.parse(readFileSync(join(state, 'laravel-d1-create.json.created')));
    assert.deepEqual(document.d1_databases.at(-1),
        { binding: 'DB_03', database_id: created.uuid, database_name: created.name });
    assert.deepEqual(document.vars.D1_TABLE_SHARDS.bindings, ['DB_01', 'DB_02', 'DB_03']);
    assert.deepEqual(await ids(env.DB_03), [['A'], ['retry']]);
    assert.equal(existsSync(join(state, 'laravel-d1.json')), false);
}

test('remote D1 transport creates a destination through the Wrangler CLI contract', async t => {
    const { access, env, plan } = await moveFixture(t);
    const transport = remoteFixture(t, access, plan, 'expand');
    transport.context.input.shards = 3;

    await assertRemoteMove(transport, env);
});

test('remote D1 transport recovers a lost creation acknowledgement by database name', async t => {
    const { access, env, plan } = await moveFixture(t);
    const transport = remoteFixture(t, access, plan, 'expand');
    transport.context.input.shards = 3;
    writeFileSync(join(transport.state, 'laravel-d1-create.json.interrupt'), '');

    await assert.rejects(transport.run(), /Command failed/);
    assert.equal(readFileSync(transport.path, 'utf8'), transport.context.source);
    assert.deepEqual(await ids(env.DB_01), [['A'], ['a']]);

    await assertRemoteMove(transport, env);
});

for (const [label, sql, failure] of [
    ['schema', 'ALTER TABLE incidents ADD COLUMN added TEXT', /compiled migrations/],
    ['ledger', 'UPDATE migrations SET batch = batch + 1', /migration ledger/],
    ['data', "DELETE FROM incidents WHERE id = 'a'", /Data changed/],
]) {
    test('prepared revision recovery rechecks ' + label + ' after a lost directory acknowledgement', async t => {
        const { access, plan } = await moveFixture(t);
        const interrupted = loseAcknowledgement(access, 'INSERT INTO _laravel_d1_prepared');
        const { context, run, path } = remoteFixture(t, interrupted, plan, 'prepare');
        await assert.rejects(run(), /Lost statement acknowledgement/);
        const before = await access.query('DIRECTORY', 'SELECT revision FROM _laravel_d1_prepared');
        assert.match(before[0].revision, /^r[a-f0-9]{31}$/);
        await access.query('DB_01', sql);

        await assert.rejects(run(), failure);
        assert.equal(readFileSync(path, 'utf8'), context.source);
        assert.deepEqual(await access.query('DIRECTORY', 'SELECT revision FROM _laravel_d1_prepared'), before);
    });
}

test('prepared revision recovery reuses the acknowledged directory revision', async t => {
    const { access, plan } = await moveFixture(t);
    const interrupted = loseAcknowledgement(access, 'INSERT INTO _laravel_d1_prepared');
    const { run, path } = remoteFixture(t, interrupted, plan, 'prepare');
    await assert.rejects(run(), /Lost statement acknowledgement/);
    const [issued] = await access.query('DIRECTORY', 'SELECT revision FROM _laravel_d1_prepared');
    interrupted.query = access.query;

    assert.match(await run(), /Prepared 2 shards/);
    const document = wrangler.experimental_readRawConfig({ config: path }).rawConfig;
    assert.equal(document.vars.D1_TABLE_SHARDS.prepared.revision, issued.revision);
});

test('an existing non-D1 binding blocks expansion before provisioning', async t => {
    const { access, plan } = await moveFixture(t);
    const { context, run, state } = remoteFixture(t, access, plan, 'expand');
    context.input.shards = 3;
    context.config.durable_objects = { bindings: [{ name: 'DB_03', class_name: 'Other' }] };

    await assert.rejects(run(), /already exists/);
    assert.equal(existsSync(join(state, 'laravel-d1-create.json.created')), false);
    assert.equal(existsSync(join(state, 'laravel-d1.json')), false);
});

test('bucket expansion fences the warm old Worker and resumes a lost copy acknowledgement', async t => {
    const { app, env, access, plan } = await moveFixture(t);
    const interrupted = loseAcknowledgement(access, 'INSERT OR ABORT INTO `incidents`');

    await assert.rejects(resumeMove(interrupted, plan), /Lost statement acknowledgement/);
    assert.deepEqual(await ids(env.DB_03), [['A']]);
    assert.deepEqual(await ids(env.DB_02), [['incident-41'], ['retry']]);
    assert.equal((await app.get('/api/incidents')).status, 500);
    assert.equal((await app.get('/api/reports/page-20')).status, 500);
    assert.equal((await app.post('/api/reports/delete-table/retry')).status, 500);

    const resumed = JSON.parse(JSON.stringify(plan));
    await resumeMove(access, resumed);
    assert.deepEqual(await ids(env.DB_01), [['a']]);
    assert.deepEqual(await ids(env.DB_02), [['incident-41']]);
    assert.deepEqual(await env.DB_03.prepare('SELECT * FROM incidents ORDER BY id').raw(),
        [['A', null, 0], ['retry', 'resolved', 7]]);
    assert.equal((await app.find('retry')).status, 500);
    assert.equal((await app.insert('retry')).status, 500);
    assert.equal((await app.post('/api/reports/update-table/retry')).status, 500);

    await app.update(structuredClone(expanded));
    assert.deepEqual(await (await app.find('retry')).json(), { id: 'retry' });
    assert.equal((await app.insert('retry')).status, 500);
    assert.equal(await (await app.post('/api/reports/update-table/retry')).json(), 1);
    assert.equal(await (await app.post('/api/reports/delete-table/A')).json(), 1);
    assert.equal((await app.insert('A')).status, 200);
    assert.equal((await reportResponse(app, 'page-20')).total, 1);
    const current = await app.env();
    await resumeMove(moveAccess(current), resumed);
    assert.deepEqual(await current.DB_03.prepare('SELECT * FROM incidents ORDER BY id').raw(),
        [['A', null, 0], ['retry', 'reviewed', 7]]);
    assert.deepEqual(await ids(current.DB_01), [['a']]);
});

for (const stage of ['CREATE TABLE _laravel_d1_owner', 'INSERT INTO migrations', 'DELETE FROM `incidents`',
    'UPDATE _laravel_d1_layout', 'UPDATE _laravel_d1_table_topologies', 'UPDATE _laravel_d1_buckets SET generation = ?']) {
    test('bucket expansion resumes after ' + stage, async t => {
        const { app, access, plan } = await moveFixture(t);
        const interrupted = loseAcknowledgement(access, stage);

        await assert.rejects(resumeMove(interrupted, plan), /Lost statement acknowledgement/);
        await resumeMove(access, plan);
        await app.update(structuredClone(expanded));
        assert.deepEqual(await allIncidents(app), [{ id: 'a' }, { id: 'A' }, { id: 'incident-41' }, { id: 'retry' }]);
    });
}

test('bucket expansion refuses a mismatched copy before removing originals', async t => {
    const { app, env, access, plan } = await moveFixture(t);
    const lost = loseAcknowledgement(access, 'INSERT OR ABORT INTO `incidents`');
    await assert.rejects(resumeMove(lost, plan), /Lost statement acknowledgement/);
    await access.query('DB_03', "UPDATE incidents SET title = 'wrong' WHERE id = 'A'");

    await assert.rejects(resumeMove(access, plan), /conflicting destination copy/);
    assert.equal((await app.insert('unrelated')).status, 500);
    assert.deepEqual(await ids(env.DB_01), [['A'], ['a']]);
    assert.deepEqual(await env.DB_02.prepare("SELECT * FROM incidents WHERE id = 'retry'").raw(),
        [['retry', 'resolved', 7]]);
});

test('bucket expansion rejects inbound cascades before fencing or deleting', async t => {
    const { env, access, plan } = await moveFixture(t);
    await env.DB_02.prepare('CREATE TABLE child (parent TEXT REFERENCES incidents(id) ON DELETE CASCADE)').run();
    await env.DB_02.prepare("INSERT INTO child VALUES ('retry')").run();

    await assert.rejects(resumeMove(access, plan), /dedicated D1 shard/);

    assert.deepEqual(await env.DB_02.prepare('SELECT * FROM child').raw(), [['retry']]);
    assert.deepEqual(await env.DB_01.prepare('SELECT generation FROM _laravel_d1_buckets').raw(), [[2]]);
});

test('bucket expansion preserves embedded NULs and 64-bit integers', async t => {
    const { env, access } = await moveFixture(t);
    await env.DB_01.prepare("UPDATE incidents SET title = 'a' || char(0) || 'b', priority = 9223372036854775807").run();
    const plan = await planMove(access.query, 'DB_03');

    await resumeMove(access, plan);

    assert.deepEqual(await env.DB_03.prepare("SELECT hex(title), CAST(priority AS TEXT) FROM incidents WHERE id = 'A'").raw(),
        [['610062', '9223372036854775807']]);
});

test('resumed cleanup cannot remove a modified source row', async t => {
    const { env, access, plan } = await moveFixture(t);
    const lost = loseAcknowledgement(access, 'DELETE FROM `incidents`');
    await assert.rejects(resumeMove(lost, plan), /Lost statement acknowledgement/);
    await access.query('DB_02', "UPDATE incidents SET title = 'edited' WHERE id = 'retry'");

    await assert.rejects(resumeMove(access, plan), /Source differs/);
    assert.deepEqual(await env.DB_02.prepare("SELECT title FROM incidents WHERE id = 'retry'").raw(), [['edited']]);
    assert.deepEqual(await env.DB_01.prepare('SELECT generation FROM _laravel_d1_buckets').raw(), [[0]]);
});

for (const [label, binding, sql, failure] of [
    ['lost destination', 'DB_03', "DELETE FROM incidents WHERE id = 'A'", /conflicting destination copy/],
    ['lost retained row', 'DB_02', "DELETE FROM incidents WHERE id = 'incident-41'", /Source changed/],
    ['obsolete source row', 'DB_01', "INSERT INTO incidents (id) VALUES ('A')", /obsolete source/],
]) {
    test('resuming a published but fenced layout rejects ' + label, async t => {
        const { app, env, access, plan } = await moveFixture(t);
        const lost = loseAcknowledgement(access, 'UPDATE _laravel_d1_table_topologies');
        await assert.rejects(resumeMove(lost, plan), /Lost statement acknowledgement/);
        await access.query(binding, sql);

        await assert.rejects(resumeMove(access, plan), failure);
        assert.equal((await app.find('retry')).status, 500);
        assert.deepEqual(await env.DB_01.prepare('SELECT generation FROM _laravel_d1_buckets').raw(), [[0]]);
    });
}

test('bucket expansion fences physical statements prepared by an old Worker', async t => {
    const config = measuredConfig(structuredClone(initial));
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
    };
}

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
        const config = structuredClone(initial);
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
    const config = structuredClone(initial);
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
    const config = structuredClone(initial);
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

function withTotals(config, install = false) {
    const next = structuredClone(config);
    next.vars.D1_TABLE_SHARDS.totals = { column: 'priority', minimum: 2, install };
    return next;
}

async function totalsFixture(t, config = structuredClone(initial)) {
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

async function totalsMove(t) {
    const config = structuredClone(initial);
    config.d1_databases = expanded.d1_databases;
    const { app, env } = await totalsFixture(t, config);
    const access = moveAccess(env);
    const definitions = await access.query('DB_01', `SELECT sql FROM sqlite_schema
        WHERE type = 'trigger' OR name = '_laravel_d1_totals'`);
    const plan = await planMove(access.query, 'DB_03', withTotals(initial).vars.D1_TABLE_SHARDS,
        definitions.map(row => row.sql));
    return { access, app, env, plan };
}

test('bucket expansion installs transactional totals before copying rows', async t => {
    const { access, app, env, plan } = await totalsMove(t);

    await resumeMove(access, plan);
    assert.deepEqual(await env.DB_03.prepare('SELECT total, matched FROM _laravel_d1_totals').raw(), [[1, 0]]);
    await app.update(withTotals(expanded));
    assert.deepEqual(await reportResponse(app, 'counts'), [2, 1, 0, 0]);

    assert.equal((await app.post('/api/reports/update-selected/retry')).status, 200);
    assert.equal((await reportResponse(app, 'page-20')).total, 2);
});

test('prepared revision recovery rechecks transactional totals', async t => {
    const { access, plan } = await totalsMove(t);
    const interrupted = loseAcknowledgement(access, 'INSERT INTO _laravel_d1_prepared');
    const { context, run, path } = remoteFixture(t, interrupted, plan, 'prepare');
    await assert.rejects(run(), /Lost statement acknowledgement/);
    await access.query('DB_01', 'UPDATE _laravel_d1_totals SET total = 2');

    await assert.rejects(run(), /Incorrect transactional totals/);
    assert.equal(readFileSync(path, 'utf8'), context.source);
});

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
        return measuredConfig(structuredClone(initial));
    }
    return structuredClone(largeLayout(size));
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
    const wrong = withTotals(structuredClone(initial));
    wrong.vars.D1_TABLE_SHARDS.totals.minimum = 10;
    await app.update(wrong);
    assert.equal((await app.get('/api/reports/page-20')).status, 500);

    await app.update(measuredConfig(withTotals(structuredClone(initial))));
    const lost = await app.post('/api/incidents/incident-41', { headers: { 'x-test-interrupt': 'physical' } });
    assert.equal(lost.status, 500);
    assert.equal((await lost.json()).interrupted, true);
    assert.equal((await app.insert('incident-41')).status, 500);
    assert.deepEqual((await (await app.get('/api/reports/counts')).json()).data, [3, 1, 0, 0]);
});

async function preparedFixture(t) {
    const config = structuredClone(initial);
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
    const normal = structuredClone(initial);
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
    const config = structuredClone(initial);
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
    const config = structuredClone(initial);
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

    const next = withTotals(structuredClone(expanded));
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

for (const [label, change] of [
    ['unversioned layout', layout => { delete layout.format; }],
    ['future layout', layout => { layout.format = 'buckets-v2'; }],
    ['extra layout field', layout => { layout.bucket_count = 64; }],
    ['skipped generation', layout => { layout.published_sizes = [2, 4]; }],
]) {
    test('warm and cold Workers reject ' + label + ' without rewriting metadata', async t => {
        const app = await start(t);
        assert.equal((await app.insert('incident-40')).status, 200);
        const { DIRECTORY, DB_01 } = await app.env();
        const saved = await DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards');
        const layout = JSON.parse(saved);
        assert.equal(layout.format, 'buckets-v1');
        change(layout);
        const changed = JSON.stringify(layout);
        await DIRECTORY.prepare('UPDATE _laravel_d1_table_topologies SET shards = ?').bind(changed).run();
        await DB_01.prepare('UPDATE _laravel_d1_layout SET layout = ?').bind(changed).run();

        assert.equal((await app.find('incident-40')).status, 500);
        await app.update(revision(initial, 2));
        assert.equal((await app.insert('incident-41')).status, 500);
        const current = await app.env();
        assert.equal(await current.DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards'), changed);
        assert.equal(await current.DB_01.prepare('SELECT layout FROM _laravel_d1_layout').first('layout'), changed);
        assert.deepEqual(await ids(current.DB_02), []);

        await current.DIRECTORY.prepare('UPDATE _laravel_d1_table_topologies SET shards = ?').bind(saved).run();
        await current.DB_01.prepare('UPDATE _laravel_d1_layout SET layout = ?').bind(saved).run();
        await app.update(initial);
        assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
    });
}

test('concurrent creates converge on one physical key', async t => {
    const app = await start(t);
    const responses = await Promise.all([app.insert('incident-40'), app.insert('incident-40')]);

    assert.deepEqual(responses.map(response => response.status).sort(), [200, 500]);
    const env = await app.env();
    assert.deepEqual(await ids(env.DB_01), [['incident-40']]);
    assert.deepEqual(await ids(env.DB_02), []);
});
