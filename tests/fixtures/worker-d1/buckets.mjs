// Offline experiment for the local incidents fixture only. One operator owns
// the drained databases. Keep the serialized plan until activation succeeds.
import assert from 'node:assert/strict';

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
        const batch = await query(binding, `
            SELECT id, title, priority FROM incidents WHERE ?1 IS NULL OR id > ?1
            ORDER BY id LIMIT 500`, cursor);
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

async function schema(query, binding) {
    const unsafe = await query(binding, `
        SELECT name FROM sqlite_schema WHERE type = 'trigger'
           OR (type = 'table' AND EXISTS (
               SELECT 1 FROM pragma_foreign_key_list(sqlite_schema.name)
               WHERE [table] = 'incidents' COLLATE NOCASE
           )) LIMIT 1`);
    assert.deepEqual(unsafe, [], 'Unexpected fixture schema');
    const columns = await query(binding, "SELECT name FROM pragma_table_xinfo('incidents') ORDER BY cid");
    assert.deepEqual(columns.map(column => column.name), ['id', 'title', 'priority']);
    const definitions = await query(binding, `
        SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL
          AND name NOT IN ('_cf_KV', '_laravel_d1_layout') AND name NOT GLOB 'sqlite_*'
          ORDER BY type DESC, name`);
    assert.deepEqual(definitions.map(row => row.name).filter(name => name !== 'by_priority'), [
        '_laravel_d1_buckets', '_laravel_d1_identity', '_laravel_d1_owner',
        'incidents', 'migrations', 'migrations_migration_unique',
    ], 'Unexpected fixture schema');
    const ledger = await query(binding, 'SELECT id, migration, batch FROM migrations ORDER BY id');
    return { definitions, ledger };
}

async function checkShard(query, marker, plan) {
    const { binding, identity, partition_key, owner, base, generation } = await metadata(query, marker.binding);
    assert.deepEqual({ binding, identity }, marker, 'Wrong physical shard');
    assert.equal(partition_key, null);
    assert.equal(owner, plan.owner);
    assert.equal(base, plan.base);
    assert.deepEqual(await schema(query, binding), plan.schema);
    return generation;
}

const tables = "SELECT name FROM sqlite_schema WHERE name != '_cf_KV' AND name NOT GLOB 'sqlite_*'";

// The local operator keeps the complete original dataset outside D1.
// The plan is trusted and must survive the entire maintenance window.
export async function planMove(query, destination) {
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
        schema: await schema(query, first), sources: [],
    };
    for (const [index, marker] of layout.shards.entries()) {
        assert.equal(await checkShard(query, marker, plan), base);
        const rows = await records(query, marker.binding);
        for (const row of rows) {
            assert.equal(bucket(row.id) % base, index, 'Misplaced source row');
        }
        plan.sources.push(rows);
    }
    return plan;
}

async function provision(batch, marker, plan) {
    const statements = plan.schema.definitions.map(({ sql }) => [sql]);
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

async function transfer(query, batch, plan, layout, destination, moving) {
    const copied = byId(await records(query, destination));
    for (const [id, row] of copied) {
        assert.deepEqual(row, moving.get(id), 'Unexpected destination row');
    }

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

    const remaining = [...moving.values()].filter(row => !copied.has(row.id));
    for (let start = 0; start < remaining.length; start += 32) {
        await batch(destination, remaining.slice(start, start + 32).map(row =>
            ['INSERT INTO incidents VALUES (?, ?, ?)', row.id, row.title, row.priority]));
    }
    assert.deepEqual(byId(await records(query, destination)), moving, 'Incomplete bucket copy');

    for (const [index, { binding }] of layout.shards.entries()) {
        const ids = plan.sources[index].filter(row => moving.has(row.id)).map(row => row.id);
        for (let start = 0; start < ids.length; start += 90) {
            const keys = ids.slice(start, start + 90);
            await query(binding, 'DELETE FROM incidents WHERE id IN (' + keys.map(() => '?').join(',') + ')', ...keys);
        }
    }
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
        await query(first, 'UPDATE _laravel_d1_layout SET layout = ?, shard_count = ? WHERE layout = ?',
            plan.expanded, generation, plan.original);
        assert.equal(await history(query, first), plan.expanded);
        await query('DIRECTORY', 'UPDATE _laravel_d1_table_topologies SET shards = ? WHERE connection = ? AND shards = ?',
            plan.expanded, namespace, plan.original);
        assert.deepEqual(await publication(query), { shards: plan.expanded, owner });
    }

    // The first shard opens last. Never re-fence a completed generation.
    for (const { binding } of next.shards.toReversed()) {
        const opened = await query(binding, `UPDATE _laravel_d1_buckets SET generation = ?1
            WHERE generation IN (0, ?1) RETURNING generation`, generation);
        assert.deepEqual(opened, [{ generation }]);
    }
    return 'active';
}
