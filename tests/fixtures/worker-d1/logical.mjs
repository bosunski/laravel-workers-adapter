import assert from 'node:assert/strict';
import { readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const { createTestHarness } = createRequire(realpathSync(process.argv[2]))('wrangler');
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
        post: path => server.fetch(origin + path, { method: 'POST' }),
        insert: id => server.fetch(origin + '/api/incidents/' + id, { method: 'POST' }),
        find: id => server.fetch(origin + '/api/incidents/' + id),
    };
}

async function ids(database) {
    return database.prepare('SELECT id FROM incidents ORDER BY id').raw();
}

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
    assert.deepEqual(await env.DIRECTORY.prepare('SELECT * FROM _laravel_d1_table_topologies').raw(), []);

    await app.update(expanded);
    assert.deepEqual(await (await app.find('incident-40')).json(), { id: 'incident-40' });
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

test('only the original directory can adopt shards from the fixed-layout prototype', async t => {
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
