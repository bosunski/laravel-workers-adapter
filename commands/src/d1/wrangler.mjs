import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { append, audit, buckets, expandLayout, format, identifier, prepare, publication, requireState, same } from './operator.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function hasBinding(value, binding) {
    if (!value || typeof value !== 'object') {
        return false;
    }
    return value.binding === binding || value.name === binding || Object.values(value).some(item => hasBinding(item, binding));
}

function validateBindings(config, topology, remote) {
    const { directory, bindings, connection, table, key, totals } = topology;
    requireState(config.env === undefined && topology.routing === format, 'Use top-level buckets-v1 configuration');
    requireState(Array.isArray(bindings) && bindings.length >= 2 && bindings.length <= buckets, 'Invalid binding count');
    requireState(connection !== 'd1', 'A logical table requires its own named connection');
    const names = ['DB', directory, ...bindings];
    requireState(new Set(names).size === names.length, 'Duplicate D1 bindings');
    for (const name of [...names, connection, table, key, ...(totals ? [totals.column] : [])]) {
        requireState(typeof name === 'string' && identifier.test(name), 'Invalid D1 identifier');
    }
    if (totals) {
        requireState(Number.isInteger(totals.minimum) && totals.column.toLowerCase() !== key.toLowerCase()
            && [table, key, totals.column].every(name => name.length <= 64), 'Invalid totals configuration');
    }

    const { d1_databases: entries, ...other } = config;
    const databases = names.map(name => {
        requireState(!hasBinding(other, name) && !Object.hasOwn(config.vars, name), 'Conflicting Worker binding ' + name);
        const matches = entries.filter(item => item.binding === name);
        const [item] = matches;
        requireState(matches.length === 1 && uuid.test(item.database_id) && !item.preview_database_id
            && (remote || !item.remote), 'Expected one explicit, non-preview D1 ID for ' + name);
        return item;
    });
    requireState(new Set(databases.map(db => db.database_id.toLowerCase())).size === databases.length,
        'D1 databases must be distinct');
    if (remote) {
        requireState(/^[a-f0-9]{32}$/i.test(config.account_id) && config.account_id === process.env.CLOUDFLARE_ACCOUNT_ID
            && process.env.CLOUDFLARE_API_TOKEN, 'Remote D1 requires matching account_id, CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN');
    }
    return databases;
}

function remoteQuery(account, databases) {
    const ids = new Map(databases.map(db => [db.binding, db.database_id]));
    return async (binding, sql, ...params) => {
        const id = ids.get(binding);
        requireState(uuid.test(id), 'Missing D1 database ID');
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${id}/query`, {
            method: 'POST',
            redirect: 'error',
            headers: { authorization: 'Bearer ' + process.env.CLOUDFLARE_API_TOKEN, 'content-type': 'application/json' },
            body: JSON.stringify({ sql, params: params.map(String) }),
        });
        requireState(response.ok, 'D1 API HTTP failure ' + response.status + ' on ' + binding);
        const body = await response.json();
        requireState(body.success === true && body.errors?.length === 0 && body.result?.length === 1,
            'D1 API rejected the query on ' + binding);
        const [result] = body.result;
        requireState(result.success === true && !result.error && !result.errors?.length && Array.isArray(result.results),
            'D1 statement failed on ' + binding);
        return result.results;
    };
}

async function withBindings(context, databases, action) {
    const { input, config, wrangler, state, persist } = context;
    if (input.remote) {
        return action(remoteQuery(config.account_id, databases));
    }

    // Isolate operator access from the app's build scripts, other resources
    // and remote binding settings. Wrangler keys local D1 by database ID.
    const path = join(state, 'laravel-d1-local.json');
    atomicWrite(path, JSON.stringify({ name: 'laravel-d1', compatibility_date: config.compatibility_date, d1_databases: databases }));
    const proxy = await wrangler.getPlatformProxy({ configPath: path, remoteBindings: false, persist: { path: persist } });
    try {
        return await action(async (binding, sql, ...params) => {
            const result = await proxy.env[binding].prepare(sql).bind(...params).all();
            requireState(result.success && Array.isArray(result.results), 'D1 statement failed on ' + binding);
            return result.results;
        });
    } finally {
        await proxy.dispose();
    }
}

function atomicWrite(path, data, mode = 0o600) {
    const tmp = path + '.' + randomUUID();
    try {
        writeFileSync(tmp, data, { mode, flag: 'wx', flush: true });
        renameSync(tmp, path);
    } finally {
        rmSync(tmp, { force: true });
    }
}

function hash(value) {
    return createHash('sha256').update(value).digest('hex');
}

function provision(context, plan, checkpoint) {
    const { input, executable, state, config } = context;
    const { binding, identity } = plan.target;
    const name = 'laravel-d1-' + identity;
    let id = randomUUID();
    if (input.remote) {
        const path = join(state, 'laravel-d1-create.json');
        atomicWrite(path, JSON.stringify({ account_id: config.account_id, name: 'laravel-d1' }));
        const cli = args => execFileSync(process.execPath, [executable, 'd1', ...args, '--config', path],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        // The random name is journaled before creation. If the reply was
        // lost, resolve that exact name before attempting another create.
        let database;
        if (plan.creating) {
            try {
                database = JSON.parse(cli(['info', name, '--json']));
            } catch {
                // A failed lookup may be transient. Creation uses the same
                // unique name, so it cannot allocate a second database.
            }
        }
        if (!database) {
            plan.creating = true;
            checkpoint('create');
            cli(['create', name, '--binding', binding, '--update-config']);
            const created = context.wrangler.experimental_readRawConfig({ config: path }).rawConfig.d1_databases;
            requireState(created.length === 1 && created[0].binding === binding, 'Unexpected Wrangler binding');
            database = { name: created[0].database_name, uuid: created[0].database_id };
        }
        requireState(database.name === name && uuid.test(database.uuid), 'Unexpected Wrangler database');
        id = database.uuid;
    }
    requireState(!config.d1_databases.some(db => db.database_id?.toLowerCase() === id.toLowerCase()),
        'Destination is already configured');
    plan.database = { binding, database_name: name, database_id: id };
    checkpoint('empty');
}

function activateConfig(context, plan, checkpoint) {
    const { input, wrangler, source, config, state } = context;
    const path = join(state, 'laravel-d1-next.jsonc');
    const expected = structuredClone(config);
    const change = {};
    if (plan.database) {
        change.bindings = [plan.database.binding];
        expected.d1_databases.push(plan.database);
        expected.vars.D1_TABLE_SHARDS.bindings.push(plan.database.binding);
    }
    if (input.action === 'retire') {
        change.prepared = undefined;
        delete expected.vars.D1_TABLE_SHARDS.prepared;
    } else if (plan.prepared) {
        change.prepared = plan.prepared;
        expected.vars.D1_TABLE_SHARDS.prepared = plan.prepared;
    }
    const patch = { vars: { D1_TABLE_SHARDS: change } };
    if (plan.database) {
        patch.d1_databases = [plan.database];
    }
    atomicWrite(path, source);
    try {
        const updated = wrangler.experimental_patchConfig(path, patch, true);
        same(wrangler.experimental_readRawConfig({ config: path }).rawConfig, expected,
            'Wrangler changed unrelated configuration');
        same(readFileSync(input.config, 'utf8'), source, 'Configuration changed during D1 maintenance');
        plan.result = hash(updated);
        checkpoint('config');
        atomicWrite(input.config, updated, statSync(input.config).mode);
    } finally {
        rmSync(path, { force: true });
    }
}

function verifyPreparation(checked, plan) {
    same(checked.original, plan.original, 'Layout changed during preparation');
    same(checked.owner, plan.owner, 'Owner changed during preparation');
    same(checked.schema, plan.schema, 'Schema changed during preparation');
    same(checked.sources, plan.sources, 'Data changed during preparation');
}

// A crash can happen on either side of the final config rename. Verify
// the actual layout and revision before installing or accepting that file.
async function resumeConfig(context, databases, plan, routing, checkpoint) {
    const { input, source } = context;
    const activated = plan.result === hash(source);
    const topology = structuredClone(input.topology);
    if (!activated) {
        same(plan.source, hash(source), 'Configuration differs from the D1 checkpoint');
        if (plan.database) {
            topology.bindings.push(plan.database.binding);
            databases.push(plan.database);
        }
        topology.prepared = plan.prepared;
    }
    const checked = await withBindings(context, databases, query => audit(query, { ...input, topology }, routing));
    same(checked.original, plan.expanded ?? plan.original, 'Unexpected D1 publication');
    same(checked.owner, plan.owner, 'Unexpected D1 owner');
    same(checked.schema, plan.schema, 'Unexpected D1 schema');
    if (!activated) {
        if (input.action === 'prepare') {
            verifyPreparation(checked, plan);
        }
        activateConfig(context, plan, checkpoint);
    }
}

export async function operate(context, routing) {
    const { input, config, source, state, persist } = context;
    const { action, topology, shards, remote } = input;
    same(config.vars.D1_TABLE_SHARDS, topology, 'D1 configuration changed');
    const databases = validateBindings(config, topology, remote);
    const journal = join(state, 'laravel-d1.json');
    const scope = { version: 1, action, shards, remote, persist, path: input.config, names: input.names, schema: input.schema };
    const resuming = existsSync(journal);
    let plan;
    function checkpoint(phase) {
        plan.phase = phase;
        const { owners, next, ...saved } = plan;
        atomicWrite(journal, JSON.stringify(saved));
    }

    if (resuming) {
        plan = JSON.parse(readFileSync(journal, 'utf8'));
        same(plan.scope, scope, 'Resume the original D1 operation with the same code, config and options');
        if (plan.phase === 'config') {
            await resumeConfig(context, databases, plan, routing, checkpoint);
            rmSync(journal);
            return 'Verified completed D1 operation.';
        }
        same(plan.source, hash(source), 'Configuration differs from the D1 checkpoint');
        Object.assign(plan, await routing(plan.base, plan.count));
    } else {
        const count = topology.bindings.length;
        if (action === 'retire') {
            requireState(topology.prepared, 'No prepared configuration to retire');
        }
        if (action === 'expand') {
            requireState(shards === count + 1 && shards <= buckets, 'Append exactly one D1 database at a time');
        }
        plan = await withBindings(context, databases, query => audit(query, input, routing));
        if (action === 'upgrade') {
            return `Verified ${format} on ${count} shards. Already current. No data or layout changes.`;
        }
        plan.scope = scope;
        plan.source = hash(source);
        plan.revision = 'r' + randomUUID().replaceAll('-', '').slice(1);
        if (action === 'expand') {
            const binding = 'DB_' + String(shards).padStart(2, '0');
            requireState(!hasBinding(config, binding) && !Object.hasOwn(config.vars, binding),
                'The next D1 binding already exists');
            append(plan, binding);
            checkpoint('create');
        } else {
            checkpoint(action);
        }
    }

    if (plan.phase === 'create') {
        provision(context, plan, checkpoint);
    }
    if (action === 'retire') {
        await withBindings(context, databases, async query => {
            const state = await publication(query, topology);
            same(state, { history: plan.original, shards: plan.original, owner: plan.owner }, 'Layout changed before retirement');
            await query(topology.directory, `DELETE FROM _laravel_d1_prepared
                WHERE revision = ? AND owner = ? AND layout = ?`, topology.prepared.revision, plan.owner, plan.original);
            same(await query(topology.directory, 'SELECT revision FROM _laravel_d1_prepared'), [],
                'Another prepared revision is active');
        });
    } else if (action === 'prepare') {
        await withBindings(context, databases, async query => {
            if (resuming) {
                const checked = await audit(query, input, () => ({ owners: plan.owners, next: plan.next }), plan.revision);
                verifyPreparation(checked, plan);
            }
            plan.prepared = await prepare(query, plan, plan.original);
        });
    } else {
        await withBindings(context, [...databases, plan.database], async query => {
            if (plan.phase === 'empty') {
                same(await query(plan.target.binding, `SELECT name FROM sqlite_schema WHERE name != '_cf_KV'
                    AND name NOT GLOB 'sqlite_*'`), [], 'Expected an empty destination');
                checkpoint('provision');
            }
            await expandLayout(query, input, plan, checkpoint);
        });
    }
    activateConfig(context, plan, checkpoint);
    rmSync(journal);
    if (action === 'retire') {
        return 'Retired the prepared revision. Restart in ordinary mode before serving.';
    }
    if (action === 'prepare') {
        return `Prepared ${plan.count} shards. Restart with the updated Wrangler config before serving.`;
    }
    const moved = plan.sources.reduce((total, row) => total + row.moving.count, 0);
    return `Expanded ${format} to ${shards} shards. Moved ${moved} ${moved === 1 ? 'row' : 'rows'}. Restart with the updated Wrangler config before serving.`;
}

async function main() {
    const lines = createInterface({ input: process.stdin });
    const iterator = lines[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await iterator.next()).value);
    try {
        const input = await read();
        const bin = process.env.PATH.split(delimiter).map(dir => join(dir, 'wrangler')).find(path => existsSync(path));
        const executable = realpathSync(bin);
        const load = createRequire(executable);
        const wrangler = load('wrangler');
        requireState(load('wrangler/package.json').version === '4.170.0', 'Expected Wrangler 4.170.0');
        const { rawConfig: config } = wrangler.experimental_readRawConfig({ config: input.config });
        const source = readFileSync(input.config, 'utf8');
        const state = join(dirname(input.config), '.wrangler');
        const persist = input.persistTo ? resolve(input.persistTo, 'v3') : join(state, 'state', 'v3');
        const result = await operate({ input, config, source, state, persist, executable, wrangler }, async (base, count) => {
            console.log(JSON.stringify({ base, count }));
            return read();
        });
        console.log(result);
    } catch (error) {
        console.error('D1 maintenance stopped:', error.message);
        process.exitCode = 1;
    } finally {
        lines.close();
    }
}

if (import.meta.main) {
    await main();
}
