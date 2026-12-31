// Local incidents fixture only. Keep the trusted plan until activation.
// One operator, immutable code and schema, no external writes or restores.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const buckets = 16_384;
const namespace = 'buckets-v1:incident_store';
const encoder = new TextEncoder();

export function hashKey(id) {
    let hash = 0x811c9dc5;
    for (const byte of encoder.encode(id)) {
        hash = Math.imul(hash ^ byte, 0x01000193);
    }
    return hash >>> 0;
}

export function bucket(id) {
    return hashKey(id) % buckets;
}

async function metadata(query, binding) {
    const rows = await query(binding, `
        SELECT binding, identity, partition_key, owner, base, generation
        FROM _laravel_d1_identity JOIN _laravel_d1_owner USING (singleton)
        JOIN _laravel_d1_buckets USING (singleton) WHERE singleton = 1`);
    assert.equal(rows.length, 1, 'Missing bucket metadata');
    return rows[0];
}

async function publication(query) {
    const rows = await query('DIRECTORY', `
        SELECT shards, owner FROM _laravel_d1_table_topologies
        JOIN _laravel_d1_owners ON scope = 'table:' || connection
        WHERE connection = ? AND table_name = 'incidents' AND key_column = 'id'`, namespace);
    assert.equal(rows.length, 1, 'Missing bucket publication');
    return rows[0];
}

async function history(query, first) {
    const rows = await query(first, 'SELECT layout, shard_count FROM _laravel_d1_layout WHERE singleton = 1');
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0].layout).shards.length, rows[0].shard_count);
    return rows[0].layout;
}

async function records(query, binding) {
    // Check before transporting text through the D1 binding. SQL comparison
    // and JavaScript decoding must agree on every value in this fixture.
    const unsafe = await query(binding, `
        SELECT 1 FROM incidents WHERE typeof(id) != 'text' OR instr(id, char(0)) > 0
            OR typeof(title) NOT IN ('text', 'null') OR instr(title, char(0)) > 0
            OR typeof(priority) != 'integer' LIMIT 1`);
    assert.deepEqual(unsafe, [], 'Unsupported fixture values');
    const rows = [];
    let cursor = null;
    for (;;) {
        const select = 'SELECT id, title, priority FROM incidents';
        const order = 'ORDER BY id LIMIT 500';
        let batch;
        if (cursor === null) {
            batch = await query(binding, `${select} ${order}`);
        } else {
            batch = await query(binding, `${select} WHERE id > ? ${order}`, cursor);
        }
        for (const row of batch) {
            assert.equal(typeof row.id, 'string');
            assert.ok(row.title === null || typeof row.title === 'string');
            assert.ok(Number.isSafeInteger(row.priority));
        }
        rows.push(...batch);
        if (batch.length < 500) {
            return rows;
        }
        cursor = batch.at(-1).id;
    }
}

async function schema(query, binding, totals) {
    const unsafe = await query(binding, `
        SELECT name FROM sqlite_schema WHERE (type = 'trigger' AND (?1 = 0 OR tbl_name <> 'incidents'))
           OR (type = 'table' AND EXISTS (
               SELECT 1 FROM pragma_foreign_key_list(sqlite_schema.name)
               WHERE [table] = 'incidents' COLLATE NOCASE
           )) LIMIT 1`, Number(Boolean(totals)));
    assert.deepEqual(unsafe, [], 'Unexpected fixture schema');
    const columns = await query(binding, "SELECT name FROM pragma_table_xinfo('incidents') ORDER BY cid");
    assert.deepEqual(columns.map(column => column.name), ['id', 'title', 'priority']);
    const definitions = await query(binding, `
        SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL
          AND name NOT IN ('_cf_KV', '_laravel_d1_layout') AND name NOT GLOB 'sqlite_*'
          ORDER BY type DESC, name`);
    const expected = [
        '_laravel_d1_buckets', '_laravel_d1_identity', '_laravel_d1_owner',
        'incidents', 'migrations', 'migrations_migration_unique',
    ];
    if (totals) {
        expected.push('_laravel_d1_totals', '_laravel_d1_insert', '_laravel_d1_update', '_laravel_d1_delete');
        await auditTotals(query, binding, totals);
    }
    assert.deepEqual(definitions.map(row => row.name).filter(name => name !== 'by_priority').sort(),
        expected.sort(), 'Unexpected fixture schema');
    const ledger = await query(binding, 'SELECT id, migration, batch FROM migrations ORDER BY id');
    return { definitions, ledger };
}

async function checkShard(query, marker, plan) {
    const { binding, identity, partition_key, owner, base, generation } = await metadata(query, marker.binding);
    assert.deepEqual({ binding, identity }, marker, 'Wrong physical shard');
    assert.equal(partition_key, null);
    assert.equal(owner, plan.owner);
    assert.equal(base, plan.base);
    assert.deepEqual(await schema(query, binding, plan.totals), plan.schema);
    return generation;
}

const tables = "SELECT name FROM sqlite_schema WHERE name != '_cf_KV' AND name NOT GLOB 'sqlite_*'";

async function preparePlan(query, destination, snapshot, totals) {
    const { shards, owner } = await publication(query);
    const layout = JSON.parse(shards);
    const base = layout.shards.length;
    const first = layout.shards[0].binding;
    assert.equal(await history(query, first), shards);
    assert.ok(base >= 2 && base < buckets);
    assert.equal(layout.initial_shards, base);
    assert.deepEqual(layout.published_sizes, [base]);
    assert.deepEqual(await query(destination, tables), [], 'Destination must be empty');

    const appended = { binding: destination, identity: crypto.randomUUID() };
    const next = { ...layout, shards: [...layout.shards, appended], published_sizes: [base, base + 1] };
    const plan = {
        original: shards, expanded: JSON.stringify(next), owner, base,
        schema: await schema(query, first, totals),
    };
    if (totals) {
        plan.totals = totals;
    }
    for (const [index, marker] of layout.shards.entries()) {
        assert.equal(await checkShard(query, marker, plan), base);
        const rows = await sourceRows(query, marker, index, base);
        snapshot?.push(rows);
    }
    return plan;
}

export function planTransition(query, destination) {
    return preparePlan(query, destination);
}

// Offline only. Keep the complete snapshot with all writers drained.
export async function planMove(query, destination) {
    const sources = [];
    const plan = await preparePlan(query, destination, sources);
    return { ...plan, sources };
}

async function provision(batch, marker, plan) {
    const definitions = plan.schema.definitions;
    const statements = definitions.filter(row => !row.sql.startsWith('CREATE TRIGGER')).map(({ sql }) => [sql]);
    if (plan.totals) {
        statements.push(['INSERT INTO _laravel_d1_totals VALUES (1, 0, 0, 0, 0)']);
        for (const { sql } of definitions.filter(row => row.sql.startsWith('CREATE TRIGGER'))) {
            statements.push([sql]);
        }
    }
    for (const row of plan.schema.ledger) {
        statements.push(['INSERT INTO migrations VALUES (?, ?, ?)', row.id, row.migration, row.batch]);
    }
    statements.push(
        ['INSERT INTO _laravel_d1_identity VALUES (1, ?, ?, NULL)', marker.binding, marker.identity],
        ['INSERT INTO _laravel_d1_owner VALUES (1, ?)', plan.owner],
        ['INSERT INTO _laravel_d1_buckets VALUES (1, ?, 0)', plan.base],
    );
    await batch(marker.binding, statements);
}

function byId(rows) {
    return new Map(rows.map(row => [row.id, row]));
}

async function verifiedCopy(query, destination, moving) {
    const copied = byId(await records(query, destination));
    for (const [id, row] of copied) {
        assert.deepEqual(row, moving.get(id), 'Unexpected destination row');
    }
    return copied;
}

async function copyRemaining(query, batch, destination, moving, copied) {
    const remaining = [...moving.values()].filter(row => !copied.has(row.id));
    for (let start = 0; start < remaining.length; start += 32) {
        await batch(destination, remaining.slice(start, start + 32).map(row =>
            ['INSERT INTO incidents VALUES (?, ?, ?)', row.id, row.title, row.priority]));
    }
    assert.deepEqual(byId(await records(query, destination)), moving, 'Incomplete bucket copy');
}

async function transfer(query, batch, plan, layout, destination, moving) {
    const copied = await verifiedCopy(query, destination, moving);

    // Only resume a deletion if the exact row already exists at the target.
    for (const [index, { binding }] of layout.shards.entries()) {
        const original = byId(plan.sources[index]);
        for (const row of await records(query, binding)) {
            assert.deepEqual(row, original.get(row.id), 'Source changed after snapshot');
            original.delete(row.id);
        }
        for (const [id, row] of original) {
            assert.deepEqual(copied.get(id), row, 'Missing source and copy');
        }
    }

    await copyRemaining(query, batch, destination, moving, copied);

    for (const [index, { binding }] of layout.shards.entries()) {
        const ids = plan.sources[index].filter(row => moving.has(row.id)).map(row => row.id);
        for (let start = 0; start < ids.length; start += 90) {
            const keys = ids.slice(start, start + 90);
            await query(binding, 'DELETE FROM incidents WHERE id IN (' + keys.map(() => '?').join(',') + ')', ...keys);
        }
    }
}

async function publish(query, first, plan) {
    await query(first, 'UPDATE _laravel_d1_layout SET layout = ?, shard_count = ? WHERE layout = ?',
        plan.expanded, plan.base + 1, plan.original);
    assert.equal(await history(query, first), plan.expanded);
    await query('DIRECTORY', 'UPDATE _laravel_d1_table_topologies SET shards = ? WHERE connection = ? AND shards = ?',
        plan.expanded, namespace, plan.original);
    assert.deepEqual(await publication(query), { shards: plan.expanded, owner: plan.owner });
}

export async function resumeMove({ query, batch }, plan) {
    const layout = JSON.parse(plan.original);
    const next = JSON.parse(plan.expanded);
    const appended = next.shards.at(-1);
    const first = layout.shards[0].binding;
    const generation = plan.base + 1;
    const { shards, owner } = await publication(query);
    assert.equal(owner, plan.owner);
    assert.ok(shards === plan.original || shards === plan.expanded, 'Publication changed');
    const recorded = await history(query, first);
    assert.ok(recorded === plan.expanded || (shards === plan.original && recorded === plan.original));

    const published = shards === plan.expanded;
    const generations = [];
    for (const marker of layout.shards) {
        const current = await checkShard(query, marker, plan);
        assert.ok(current === 0 || current === (published ? generation : plan.base));
        generations.push(current);
    }
    if (published && generations[0] === generation) {
        assert.ok(generations.every(value => value === generation));
        assert.equal(await checkShard(query, appended, plan), generation);
        return 'active';
    }

    const cutoff = buckets - Math.floor(buckets / generation);
    const moving = byId(plan.sources.flat().filter(row => bucket(row.id) >= cutoff));
    if (!published) {
        // Close the reference gate first. Each subsequent local fence also
        // stops requests which passed the reference gate before it closed.
        for (const { binding } of layout.shards) {
            const fenced = await query(binding, `UPDATE _laravel_d1_buckets SET generation = 0
                WHERE generation IN (0, ?) RETURNING generation`, plan.base);
            assert.deepEqual(fenced, [{ generation: 0 }]);
        }
        if ((await query(appended.binding, tables)).length === 0) {
            await provision(batch, appended, plan);
        }
        assert.equal(await checkShard(query, appended, plan), 0);
        await transfer(query, batch, plan, layout, appended.binding, moving);
    }

    for (const [index, { binding }] of layout.shards.entries()) {
        const expected = plan.sources[index].filter(row => !moving.has(row.id));
        assert.deepEqual(await records(query, binding), expected, 'Unexpected source contents');
    }
    assert.deepEqual(byId(await records(query, appended.binding)), moving);
    const target = await checkShard(query, appended, plan);
    assert.ok(target === 0 || (published && target === generation));

    if (!published) {
        await publish(query, first, plan);
    }

    // The first shard opens last. Never re-fence a completed generation.
    for (const { binding } of next.shards.toReversed()) {
        const opened = await query(binding, `UPDATE _laravel_d1_buckets SET generation = ?1
            WHERE generation IN (0, ?1) RETURNING generation`, generation);
        assert.deepEqual(opened, [{ generation }]);
    }
    return 'active';
}

// The moving subset is immutable only after the last source is fenced.
// Unrelated writes may change between cursor reads and must never be replayed.
async function movingRows(query, marker, index, base) {
    const cutoff = buckets - Math.floor(buckets / (base + 1));
    const rows = await sourceRows(query, marker, index, base);
    return rows.filter(row => bucket(row.id) >= cutoff);
}

async function sourceRows(query, marker, index, base) {
    const rows = await records(query, marker.binding);
    for (const row of rows) {
        assert.equal(bucket(row.id) % base, index, 'Misplaced source row');
    }
    return rows;
}

async function stageTransition({ query, batch }, plan, sources, destination) {
    const { base } = plan;
    for (const { binding } of sources) {
        const fenced = await query(binding, `UPDATE _laravel_d1_buckets SET generation = ?1
            WHERE generation IN (?1, ?2) RETURNING generation`, -base, base);
        assert.deepEqual(fenced, [{ generation: -base }]);
    }

    const rows = [];
    for (const [index, marker] of sources.entries()) {
        rows.push(...await movingRows(query, marker, index, base));
    }

    const { binding } = destination;
    if ((await query(binding, tables)).length === 0) {
        await provision(batch, destination, plan);
    }
    const current = await checkShard(query, destination, plan);
    assert.ok(current === 0 || current === base + 1);
    const moving = byId(rows);
    if (plan.prefill && current === 0) {
        await discardObsolete(query, binding, plan.prefill, moving);
    }
    const copied = await verifiedCopy(query, binding, moving);
    await copyRemaining(query, batch, binding, moving, copied);

    if (plan.totals) {
        await auditTotals(query, binding, plan.totals);
    }
    const opened = await query(binding, `UPDATE _laravel_d1_buckets SET generation = ?1
        WHERE generation IN (0, ?1) RETURNING generation`, base + 1);
    assert.deepEqual(opened, [{ generation: base + 1 }]);
    await publish(query, sources[0].binding, plan);
}

async function retireSource({ query, batch }, marker, index, base) {
    const rows = await movingRows(query, marker, index, base);
    const statements = [[
        'UPDATE _laravel_d1_buckets SET generation = ? WHERE generation = ?', base + 1, -base,
    ]];
    for (let start = 0; start < rows.length; start += 90) {
        const keys = rows.slice(start, start + 90).map(row => row.id);
        statements.push(['DELETE FROM incidents WHERE id IN (' + keys.map(() => '?').join(',') + ')', ...keys]);
    }
    // The local generation and obsolete copies change atomically. An old
    // lookup that misses a removed row must also fail its generation check.
    await batch(marker.binding, statements);
}

// During copy the original layout serves reads and non-moving writes.
// Once published, never replay a snapshot over new authoritative writes.
export async function resumeTransition(access, plan) {
    assert.ok(!plan.prefill, 'Coordinated moves must drain admissions first');
    return finishTransition(access, plan);
}

async function finishTransition(access, plan) {
    const { query } = access;
    const { base } = plan;
    const sources = JSON.parse(plan.original).shards;
    const destination = JSON.parse(plan.expanded).shards.at(-1);
    const { shards, owner } = await publication(query);
    assert.equal(owner, plan.owner);
    assert.ok(shards === plan.original || shards === plan.expanded, 'Publication changed');
    const published = shards === plan.expanded;
    const recorded = await history(query, sources[0].binding);
    assert.ok(recorded === plan.expanded || (!published && recorded === plan.original));

    const pending = [];
    for (const [index, marker] of sources.entries()) {
        const generation = await checkShard(query, marker, plan);
        assert.ok(generation === -base || generation === (published ? base + 1 : base));
        if (generation !== base + 1) {
            pending.push(index);
        }
    }

    if (published) {
        assert.equal(await checkShard(query, destination, plan), base + 1);
    } else {
        await stageTransition(access, plan, sources, destination);
    }

    for (const index of pending.reverse()) {
        await retireSource(access, sources[index], index, base);
    }
    return 'active';
}

// After a normal cold boot under the same immutable build, verify every
// published binding and seal the exact layout. Drain all Workers during
// rollout. Only the local operator can issue a new revision.
export async function prepareDeployment(app, query, topology) {
    const env = await app.env();
    assert.deepEqual(env.D1_TABLE_SHARDS, topology, 'Worker configuration differs from audit');
    assert.equal(topology.routing, 'buckets-v1');
    assert.equal(topology.connection, 'incident_store');
    assert.equal(topology.table, 'incidents');
    assert.equal(topology.key, 'id');
    assert.equal(topology.directory, 'DIRECTORY');
    assert.equal(topology.prepared, undefined);
    assert.ok(!topology.totals?.install);
    await requireRetired(query, '_fixture_move');

    // Check every binding using the adapter's own exact schema, key,
    // generation and trigger guards before issuing a new revision.
    const guard = await app.get('/api/reports/window-counts');
    assert.equal(guard.status, 200, 'Worker rejected the deployment audit');
    const { shards, owner } = await publication(query);
    const layout = JSON.parse(shards);
    assert.deepEqual(layout.shards.map(marker => marker.binding), topology.bindings);
    assert.equal(await history(query, topology.bindings[0]), shards);
    const manifests = [];
    for (const marker of layout.shards) {
        const { binding, identity, partition_key, ...state } = await metadata(query, marker.binding);
        assert.deepEqual({ binding, identity }, marker);
        assert.equal(partition_key, null);
        assert.deepEqual(state, { owner, base: layout.initial_shards, generation: layout.shards.length });
        const rows = await query(binding, `SELECT sql AS definition,
            (SELECT json_group_array(json_array(migration, batch, id))
             FROM (SELECT migration, batch, id FROM migrations ORDER BY migration)) AS ledger
            FROM sqlite_schema WHERE name = 'incidents' AND type = 'table'`);
        assert.equal(rows.length, 1);
        assert.ok(JSON.parse(rows[0].ledger).length > 0);
        manifests.push(rows[0]);
        if (topology.totals) {
            await auditTotals(query, binding, topology.totals);
        }
    }

    const [reference] = manifests;
    for (const manifest of manifests) {
        assert.deepEqual(manifest, reference, 'Unequal schema or migration ledger');
    }
    const { definition, ledger } = reference;
    assert.ok(Buffer.byteLength(definition + ledger) <= 4096);
    const revision = crypto.randomUUID().replaceAll('-', '');
    await query('DIRECTORY', `CREATE TABLE IF NOT EXISTS _laravel_d1_prepared (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision TEXT NOT NULL, owner TEXT NOT NULL, definition TEXT NOT NULL,
        ledger TEXT NOT NULL, layout TEXT NOT NULL)`);
    const issued = await query('DIRECTORY', `INSERT OR REPLACE INTO _laravel_d1_prepared
        SELECT 1, ?, ?, ?, ?, shards FROM _laravel_d1_table_topologies
        WHERE connection = ? AND shards = ? RETURNING revision`, revision, owner, definition, ledger, namespace, shards);
    assert.deepEqual(issued, [{ revision }]);
    return { manifest: { revision, owner, definition, ledger }, guard };
}

async function auditTotals(query, binding, { column, minimum }) {
    assert.match(column, /^[A-Za-z0-9_]+$/);
    const matches = '`' + column + '` >= ?1';
    const rows = await query(binding, `SELECT * FROM _laravel_d1_totals WHERE singleton = 1`);
    const expected = await query(binding, `SELECT 1 AS singleton, count(*) AS total,
        count(*) FILTER (WHERE typeof(id) <> 'text') AS invalid,
        count(*) FILTER (WHERE ${matches}) AS matched,
        count(*) FILTER (WHERE typeof(id) <> 'text' AND ${matches}) AS bad
        FROM incidents`, minimum);
    assert.deepEqual(rows, expected, 'Inconsistent bucket totals');
}

async function requireRetired(query, table) {
    const existing = await query('DIRECTORY', 'SELECT name FROM sqlite_schema WHERE name = ?', table);
    if (existing.length) {
        const live = await query('DIRECTORY', 'SELECT 1 FROM ' + table + ' LIMIT 1');
        assert.deepEqual(live, [], 'Retire the current deployment before changing modes');
    }
}

// Offline operator only. Retire all Workers first. A stale plan cannot
// revoke a newer revision or remove a gate with outstanding requests.
export async function retirePrepared(query, revision) {
    const rows = await query('DIRECTORY',
        'DELETE FROM _laravel_d1_prepared WHERE revision = ? RETURNING revision', revision);
    assert.deepEqual(rows, [{ revision }], 'Prepared revision not retired');
}

export async function retireCoordinated(query, token) {
    const rows = await query('DIRECTORY', `DELETE FROM _fixture_move
        WHERE token = ? AND phase = 'active' AND NOT EXISTS (SELECT 1 FROM _fixture_requests)
        RETURNING token`, token);
    assert.deepEqual(rows, [{ token }], 'Move not retired');
}

// One stable Worker has a spare binding. Create the admission tables under
// quiescence, then serve the original layout during the provisional copy.
export async function planCoordinated(app, { query }, spare) {
    const env = await app.env();
    const topology = env.D1_TABLE_SHARDS;
    assert.equal(topology.routing, 'buckets-v1');
    assert.equal(topology.directory, 'DIRECTORY');
    assert.equal(topology.connection, 'incident_store');
    assert.equal(topology.prepared, undefined, 'Prepared deployments require a new rollout');
    assert.ok(!topology.totals?.install);
    assert.ok(!topology.bindings.includes(spare) && env[spare]);
    await requireRetired(query, '_laravel_d1_prepared');
    // Verify exact trigger DDL through the normal guarded path before
    // including it in a trusted, serializable plan.
    assert.equal((await app.get('/api/reports/window-counts')).status, 200);
    const snapshot = [];
    const plan = await preparePlan(query, spare, snapshot, topology.totals);
    const cutoff = buckets - Math.floor(buckets / (plan.base + 1));
    plan.prefill = snapshot.flat().filter(row => bucket(row.id) >= cutoff);
    const token = JSON.parse(plan.expanded).shards.at(-1).identity;
    plan.admission = { token, spare };
    return plan;
}

// Persist the plan before enabling the stable Worker. A lost setup
// acknowledgement can be retried without reopening a closed admission.
export async function enableCoordinated({ query, batch }, plan) {
    const { token, spare } = plan.admission;
    await requireRetired(query, '_laravel_d1_prepared');
    assert.deepEqual(await publication(query), { owner: plan.owner, shards: plan.original });
    await batch('DIRECTORY', [
        [`CREATE TABLE IF NOT EXISTS _fixture_move (singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
            token TEXT NOT NULL, spare TEXT NOT NULL,
            phase TEXT NOT NULL CHECK(phase IN ('copying', 'closed', 'active')))`],
        ['CREATE TABLE IF NOT EXISTS _fixture_requests (id TEXT PRIMARY KEY, phase TEXT NOT NULL) WITHOUT ROWID'],
        ["INSERT INTO _fixture_move VALUES (1, ?, ?, 'copying') ON CONFLICT(singleton) DO NOTHING", token, spare],
    ]);
    const issued = await query('DIRECTORY', 'SELECT token, spare, phase FROM _fixture_move');
    assert.deepEqual(issued, [{ token, spare, phase: 'copying' }]);
}

async function prefill({ query, batch }, plan) {
    const target = JSON.parse(plan.expanded).shards.at(-1);
    const { binding } = target;
    if ((await query(binding, tables)).length === 0) {
        await provision(batch, target, plan);
    }
    assert.equal(await checkShard(query, target, plan), 0);
    const snapshot = byId(plan.prefill);
    const copied = await verifiedCopy(query, binding, snapshot);
    await copyRemaining(query, batch, binding, snapshot, copied);
}

// A provisional row can be replaced only if it is the exact original
// snapshot and the unpublished target is still fenced. A restarted delta
// may already contain the final row. Never overwrite an unknown value.
async function discardObsolete(query, binding, snapshot, moving) {
    const original = byId(snapshot);
    const obsolete = [];
    for (const row of await records(query, binding)) {
        if (!isDeepStrictEqual(row, moving.get(row.id))) {
            assert.deepEqual(row, original.get(row.id), 'Conflicting provisional row');
            obsolete.push(row.id);
        }
    }
    for (let start = 0; start < obsolete.length; start += 90) {
        const ids = obsolete.slice(start, start + 90);
        await query(binding, 'DELETE FROM incidents WHERE id IN (' + ids.map(() => '?').join(',') + ')' +
            ' AND EXISTS (SELECT 1 FROM _laravel_d1_buckets WHERE generation = 0)', ...ids);
    }
}

export async function resumeCoordinated(access, plan, drainMs = 10000) {
    assert.ok(Number.isInteger(drainMs) && drainMs >= 0 && drainMs <= 10000);
    const { query } = access;
    const { token, spare } = plan.admission;
    const state = await query('DIRECTORY', 'SELECT phase FROM _fixture_move WHERE token = ? AND spare = ?', token, spare);
    assert.equal(state.length, 1, 'Wrong admission token');
    if (state[0].phase === 'active') {
        return 'active';
    }
    if (state[0].phase === 'copying') {
        await prefill(access, plan);
        const closed = await query('DIRECTORY', `UPDATE _fixture_move SET phase = 'closed'
            WHERE token = ? AND phase = 'copying' RETURNING phase`, token);
        assert.deepEqual(closed, [{ phase: 'closed' }]);
    }

    const deadline = Date.now() + drainMs;
    while ((await query('DIRECTORY', 'SELECT id FROM _fixture_requests LIMIT 1')).length) {
        assert.ok(Date.now() < deadline, 'Requests have not drained');
        await delay(25);
    }

    await finishTransition(access, plan);
    const opened = await query('DIRECTORY', `UPDATE _fixture_move SET phase = 'active'
        WHERE token = ? AND phase = 'closed' AND NOT EXISTS (SELECT 1 FROM _fixture_requests)
        RETURNING phase`, token);
    assert.deepEqual(opened, [{ phase: 'active' }]);
    return 'active';
}
