import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const wrangler = createRequire(realpathSync(process.argv[2]))('wrangler');
const binary = resolve('target/debug/examples/operator');
const run = promisify(execFile);

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'd1-operator-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const config = join(dir, 'wrangler.jsonc');
    const local = join(dir, 'wrangler.local.jsonc');
    const template = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
    template.main = resolve(template.main);
    template.vars.D1_TABLE_SHARDS = {
        routing: 'buckets-v1', connection: 'incident_store', table: 'incidents', key: 'id',
        directory: 'DIRECTORY', bindings: ['DB_01', 'DB_02'],
    };
    writeFileSync(config, '// Preserve unrelated comments\n' + JSON.stringify(template, null, 2));
    const persistTo = join(dir, 'state');
    async function worker(t) {
        const app = await wrangler.unstable_dev(template.main, {
            config: existsSync(local) ? local : config, persistTo, local: true, port: 0, logLevel: 'error',
            experimental: { disableExperimentalWarning: true, watch: false, forceLocal: true },
        });
        t.after(() => app.stop());
        return app;
    }
    const command = (...args) => run(binary, [...args, '--config', config, '--persist-to', persistTo], { timeout: 60000 });
    const read = () => wrangler.experimental_readRawConfig({ config: existsSync(local) ? local : config }).rawConfig;
    return { worker, command, read, config, local, persistTo };
}

test('the public Laravel commands prepare, verify and repeatedly expand a persisted Worker', async t => {
    const { worker, command, read, config, local } = fixture(t);
    const ids = ['A', 'a', 'retry', 'incident-41', 'é', 'test', 'hello'];
    await t.test('boot through the Worker migrations', async t => {
        const app = await worker(t);
        for (const id of ids) {
            const response = await app.fetch('/api/incidents/' + id, { method: 'POST' });
            assert.equal(response.status, 200, await response.clone().text());
            assert.deepEqual(await response.json(), { id });
        }
    });

    const original = readFileSync(config, 'utf8');
    const checked = await command('workers:d1:upgrade');
    assert.match(checked.stdout, /Already current/);
    assert.equal(readFileSync(config, 'utf8'), original);
    await assert.rejects(command('workers:d1:expand', '--shards=3'), /offline/);
    await assert.rejects(command('workers:d1:expand', '--offline', '--shards=4'), /Append exactly one/);

    const prepared = await command('workers:d1:prepare', '--offline');
    assert.match(prepared.stdout, /Prepared 2 shards/);
    const revisions = new Set([read().vars.D1_TABLE_SHARDS.prepared.revision]);
    for (const count of [3, 4, 5]) {
        const changed = await command('workers:d1:expand', '--offline', '--shards=' + count);
        assert.match(changed.stdout, /Expanded buckets-v1/);
        const current = read();
        assert.equal(current.vars.D1_TABLE_SHARDS.bindings.length, count);
        assert.equal(readFileSync(config, 'utf8'), original);
        assert.ok(readFileSync(local, 'utf8').includes('Preserve unrelated comments'));
        revisions.add(current.vars.D1_TABLE_SHARDS.prepared.revision);
        assert.equal(revisions.size, count - 1);

        await t.test('prepared restart with ' + count + ' shards', async t => {
            const app = await worker(t);
            for (const id of ids) {
                const found = await app.fetch('/api/incidents/' + id);
                assert.equal(found.status, 200, await found.clone().text());
                assert.deepEqual(await found.json(), { id });
            }
            const id = 'added-' + count;
            const created = await app.fetch('/api/incidents/' + id, { method: 'POST' });
            assert.equal(created.status, 200);
            ids.push(id);
            const list = await app.fetch('/api/incidents');
            assert.deepEqual((await list.json()).map(row => row.id).sort(), ids.toSorted());
        });
    }

    const retired = await command('workers:d1:prepare', '--offline', '--retire');
    assert.match(retired.stdout, /Retired/);
    assert.equal(read().vars.D1_TABLE_SHARDS.prepared, undefined);
    const ordinary = await worker(t);
    const rows = await ordinary.fetch('/api/incidents');
    assert.deepEqual((await rows.json()).map(row => row.id).sort(), ids.toSorted());
});

test('the public operator verifies 30,000 records on 100 shards and expands to 101', { timeout: 180000 }, async t => {
    const { worker, command, config, read, persistTo } = fixture(t);
    const template = read();
    for (let i = 3; i <= 100; i++) {
        const binding = 'DB_' + String(i).padStart(2, '0');
        template.vars.D1_TABLE_SHARDS.bindings.push(binding);
        template.d1_databases.push({ binding, database_name: 'fixture-' + i, database_id: crypto.randomUUID() });
    }
    writeFileSync(config, JSON.stringify(template));
    await t.test('initialize the published layout', async t => {
        const app = await worker(t);
        const first = await app.fetch('/api/incidents');
        assert.equal(first.status, 200);
        assert.deepEqual(await first.json(), []);
    });

    const ids = Array.from({ length: 30000 }, (_, i) => String(i).padStart(6, '0'));
    const { bucket } = await import('./buckets.mjs');
    const groups = Object.groupBy(ids, id => bucket(id) % 100);
    await t.test('seed the published layout', async t => {
        const proxy = await wrangler.getPlatformProxy({ configPath: config, persist: { path: join(persistTo, 'v3') } });
        t.after(() => proxy.dispose());
        for (const [index, binding] of template.vars.D1_TABLE_SHARDS.bindings.entries()) {
            const result = await proxy.env[binding].prepare('INSERT INTO incidents SELECT value FROM json_each(?)')
                .bind(JSON.stringify(groups[index])).run();
            assert.equal(result.meta.changes, groups[index].length);
        }
    });

    const start = performance.now();
    const result = await command('workers:d1:expand', '--offline', '--shards=101');
    t.diagnostic('100 to 101 local operator ' + Math.round(performance.now() - start) + ' ms');
    assert.match(result.stdout, /Moved 306 rows/);
    const checked = await command('workers:d1:upgrade');
    assert.match(checked.stdout, /101 shards/);

    const app = await worker(t);
    const all = await app.fetch('/api/incidents');
    assert.equal(all.status, 200);
    assert.deepEqual((await all.json()).map(row => row.id).sort(), ids);
    const moving = ids.find(id => bucket(id) >= 16384 - 162);
    const moved = await app.fetch('/api/incidents/' + moving);
    assert.deepEqual(await moved.json(), { id: moving });
});

test('upgrade refuses a future persisted format without rewriting either publication', async t => {
    const { worker, command, config, persistTo, local } = fixture(t);
    await t.test('initialize the original layout', async t => {
        const app = await worker(t);
        const first = await app.fetch('/api/incidents/A', { method: 'POST' });
        assert.equal(first.status, 200);
    });

    const persist = { path: join(persistTo, 'v3') };
    await t.test('simulate a newer format', async t => {
        const proxy = await wrangler.getPlatformProxy({ configPath: config, persist });
        t.after(() => proxy.dispose());
        const { DB_01, DIRECTORY } = proxy.env;
        await DIRECTORY.prepare("UPDATE _laravel_d1_table_topologies SET shards = json_set(shards, '$.format', 'buckets-v2')").run();
        await DB_01.prepare("UPDATE _laravel_d1_layout SET layout = json_set(layout, '$.format', 'buckets-v2')").run();
    });

    await assert.rejects(command('workers:d1:upgrade'), /Unsupported D1 storage format/);
    assert.equal(existsSync(local), false);

    const proxy = await wrangler.getPlatformProxy({ configPath: config, persist });
    t.after(() => proxy.dispose());
    const { DB_01, DIRECTORY } = proxy.env;
    const layout = await DB_01.prepare('SELECT layout FROM _laravel_d1_layout').first('layout');
    assert.equal(JSON.parse(layout).format, 'buckets-v2');
    assert.equal(await DIRECTORY.prepare('SELECT shards FROM _laravel_d1_table_topologies').first('shards'), layout);
    assert.deepEqual(await DB_01.prepare('SELECT id FROM incidents').raw(), [['A']]);
});
