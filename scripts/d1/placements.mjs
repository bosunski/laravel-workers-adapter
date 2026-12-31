import { randomUUID } from 'node:crypto';

export function validateConfig(topology) {
    const { table, key, connection, directory, bindings } = topology;
    if (Object.keys(topology).length !== 5 || ![table, key, connection].every(value => typeof value === 'string' && /^[a-z0-9_]+$/i.test(value))
        || connection === 'd1' || !Array.isArray(bindings) || bindings.length < 2
        || ![directory, ...bindings].every(name => typeof name === 'string' && name.length > 0)
        || new Set(['DB', directory, ...bindings]).size !== bindings.length + 2) {
        throw new Error('Invalid D1_TABLE_SHARDS configuration');
    }
    return topology;
}

function one(rows, message) {
    if (rows.length !== 1) {
        throw new Error(message);
    }
    return rows[0];
}

// Before any metadata write, prove that all bindings match the published
// layout and its independent copy on the first shard. Do not initialize D1.
async function inspect(query, { directory, connection, table, key, bindings }) {
    const publication = one(await query(directory,
        'SELECT shards FROM _laravel_d1_table_topologies WHERE connection = ? AND table_name = ? AND key_column = ?',
        connection, table, key), 'Missing or mismatched publication');
    const recorded = one(await query(bindings[0],
        'SELECT layout, shard_count FROM _laravel_d1_layout WHERE singleton = 1'), 'Missing layout history');
    const { shards } = JSON.parse(publication.shards);
    if (publication.shards !== recorded.layout || recorded.shard_count !== bindings.length || shards.length !== bindings.length
        || new Set(shards.map(shard => shard.identity)).size !== bindings.length) {
        throw new Error('Incomplete or ambiguous layout');
    }

    let owner;
    let definition;
    for (const [index, binding] of bindings.entries()) {
        const marker = shards[index];
        if (marker.binding !== binding || marker.partition_key != null || !marker.identity) {
            throw new Error('Shard order or identity changed');
        }
        const row = one(await query(binding, `
            SELECT owner, tbl.sql AS definition FROM _laravel_d1_identity
            JOIN _laravel_d1_owner USING (singleton)
            JOIN sqlite_schema AS tbl
            JOIN pragma_table_info(?1) AS col
            JOIN pragma_index_list(?1) AS idx ON idx.origin = 'pk'
            JOIN pragma_index_xinfo(idx.name) AS part ON part.cid = col.cid
            WHERE singleton = 1 AND binding = ?3 AND identity = ?4 AND partition_key IS NULL
              AND tbl.type = 'table' AND tbl.name = ?1 COLLATE NOCASE
              AND col.pk = 1 AND col.name = ?2 AND upper(col.type) IN ('TEXT', 'VARCHAR')
              AND part.coll = 'BINARY' AND NOT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE pk > 1)
              AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE)
        `, table, key, binding, marker.identity), 'Invalid shard identity or schema');
        owner ??= row.owner;
        definition ??= row.definition;
        if (!owner || !definition || row.owner !== owner || row.definition !== definition) {
            throw new Error('Shard owners or schemas differ');
        }
    }
    one(await query(directory, `SELECT owner FROM _laravel_d1_owners
        WHERE owner = ?1 AND (scope = ?2 OR scope GLOB ?2 || ':*')`, owner, 'table:' + connection),
    'Directory owner mismatch');
    return { layout: publication.shards, owner, definition };
}

async function readState(query, { directory, connection }) {
    const tables = await query(directory, "SELECT name FROM sqlite_schema WHERE name = '_laravel_d1_verification'");
    if (tables.length === 0) {
        return null;
    }
    const rows = await query(directory, 'SELECT * FROM _laravel_d1_verification WHERE connection = ?', connection);
    return rows[0] ?? null;
}

async function begin(query, { directory, connection, bindings }, snapshot, previous) {
    await query(directory, `CREATE TABLE IF NOT EXISTS _laravel_d1_verification (
        connection TEXT PRIMARY KEY NOT NULL, generation TEXT NOT NULL, layout TEXT NOT NULL,
        owner TEXT NOT NULL, definition TEXT NOT NULL, phase TEXT NOT NULL, shard INTEGER NOT NULL,
        cursor TEXT, revision INTEGER NOT NULL
    )`);
    await query(bindings[0], `CREATE TABLE IF NOT EXISTS _laravel_d1_placement_seal (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL,
        layout TEXT NOT NULL, ready INTEGER NOT NULL, checkpoint TEXT
    )`);
    await query(bindings[0], `CREATE TABLE IF NOT EXISTS _laravel_d1_witnesses (
        record_key TEXT PRIMARY KEY NOT NULL, binding TEXT NOT NULL, generation TEXT NOT NULL
    ) WITHOUT ROWID`);
    return one(await query(directory, `INSERT INTO _laravel_d1_verification
        (connection, generation, layout, owner, definition, phase, shard, revision)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0)
        ON CONFLICT(connection) DO UPDATE SET generation = excluded.generation, layout = excluded.layout,
            owner = excluded.owner, definition = excluded.definition, phase = excluded.phase,
            shard = 0, cursor = NULL, revision = 0
        WHERE generation = ?7 RETURNING *`,
    connection, randomUUID(), snapshot.layout, snapshot.owner, snapshot.definition,
    previous ? 'restart' : 'start', previous ?? ''), 'Verification generation changed');
}

// All page writes are idempotent. Save progress only after both databases
// acknowledge the page. A late retry cannot move a newer cursor backwards.
async function advance(query, topology, state, phase, shard = 0, cursor = null) {
    return one(await query(topology.directory, `UPDATE _laravel_d1_verification
        SET phase = ?1, shard = ?2, cursor = nullif(?3, '-'), revision = revision + 1
        WHERE connection = ?4 AND generation = ?5 AND revision = ?6 RETURNING *`,
    phase, shard, cursor ?? '-', topology.connection, state.generation, state.revision),
    'Verification changed concurrently');
}

const pageSize = 1024;

async function page(query, binding, table, column, cursor, selection, filter = '', params = []) {
    const predicates = [];
    if (filter) {
        predicates.push(filter);
    }
    if (cursor !== null) {
        predicates.push(`source."${column}" COLLATE BINARY > CAST(unhex(?) AS TEXT)`);
        params = [...params, cursor];
    }
    const where = predicates.length ? 'WHERE ' + predicates.join(' AND ') : '';
    // Bound the bytes before transport. Return hex so neither a D1 string
    // conversion nor a JSON decoder can silently truncate the source key.
    const rows = await query(binding, `
        WITH candidates AS (
            SELECT source."${column}" AS id, ${selection} FROM "${table}" AS source ${where}
            ORDER BY source."${column}" COLLATE BINARY LIMIT ${pageSize}
        ), sized AS (
            SELECT *, sum(length(CAST(id AS BLOB))) OVER (
                ORDER BY id COLLATE BINARY ROWS UNBOUNDED PRECEDING
            ) AS bytes FROM candidates
        )
        SELECT typeof(id) AS storage, CASE WHEN bytes <= 131072 THEN hex(id) END AS encoded, binding, generation
        FROM sized ORDER BY id COLLATE BINARY`, ...params);
    const keys = [];
    for (const row of rows) {
        if (row.storage !== 'text') {
            throw new Error('Keys must be text');
        }
        if (row.encoded === null && keys.length > 0) {
            break;
        }
        if (typeof row.encoded !== 'string') {
            throw new Error('Placement key exceeds 128 KiB');
        }
        const key = Buffer.from(row.encoded, 'hex').toString('utf8');
        if (Buffer.from(key).toString('hex').toUpperCase() !== row.encoded) {
            throw new Error('Keys must be losslessly readable text');
        }
        keys.push({ record_key: row.encoded, binding: row.binding, generation: row.generation });
    }
    return { rows: keys, more: rows.length === pageSize || keys.length < rows.length };
}

async function stage(query, topology, state, rows) {
    const first = topology.bindings[0];
    const payload = JSON.stringify(rows);
    const saved = await query(first, `INSERT INTO _laravel_d1_witnesses (record_key, binding, generation)
        SELECT CAST(unhex(value ->> 'record_key') AS TEXT), value ->> 'binding', ?2 FROM json_each(?1)
        WHERE EXISTS (SELECT 1 FROM _laravel_d1_placement_seal WHERE generation = ?2 AND ready = 0)
        ON CONFLICT(record_key) DO UPDATE SET binding = excluded.binding, generation = excluded.generation
        WHERE generation <> excluded.generation OR binding = excluded.binding RETURNING 1 AS saved`,
    payload, state.generation);
    if (saved.length !== rows.length) {
        throw new Error('Duplicate key on different D1 shards or superseded verification');
    }
}

async function copy(query, topology, state, rows) {
    // Recovery may replace a stale placement only when this complete scan
    // found a single physical owner. Never move an existing reservation on
    // the evidence of an old witness alone.
    const action = state.phase === 'repair' ? 'DO UPDATE SET binding = excluded.binding' : 'DO NOTHING';
    const current = rows.filter(row => row.generation === state.generation);
    const retained = rows.filter(row => row.generation !== state.generation);
    if (retained.length) {
        await copyBatch(query, topology, state, retained, 'DO NOTHING');
    }
    if (current.length) {
        await copyBatch(query, topology, state, current, action);
    }
}

async function copyBatch(query, topology, state, rows, action) {
    await query(topology.directory, `INSERT INTO _laravel_d1_record_placements (connection, record_key, binding)
        SELECT ?1, CAST(unhex(value ->> 'record_key') AS TEXT), value ->> 'binding' FROM json_each(?2)
        WHERE EXISTS (SELECT 1 FROM _laravel_d1_verification
                      WHERE connection = ?1 AND generation = ?3 AND phase = ?4)
        ON CONFLICT(connection, record_key) ${action}`,
    topology.connection, JSON.stringify(rows), state.generation, state.phase);
}

async function check(query, topology, rows) {
    const mismatch = await query(topology.directory, `SELECT 1 FROM json_each(?1) AS entry
        LEFT JOIN _laravel_d1_record_placements AS placement
          ON placement.connection = ?2 AND placement.record_key = CAST(unhex(entry.value ->> 'record_key') AS TEXT)
        WHERE placement.binding IS NOT (entry.value ->> 'binding') LIMIT 1`,
    JSON.stringify(rows), topology.connection);
    if (mismatch.length) {
        throw new Error('Missing or conflicting placement');
    }
}

async function step(query, topology, state) {
    const { directory, connection, bindings, key, table } = topology;
    const { phase, generation, cursor, shard } = state;
    const first = bindings[0];
    if (phase === 'start' || phase === 'restart') {
        await query(first, `INSERT INTO _laravel_d1_placement_seal VALUES (1, ?, ?, 0, NULL)
            ON CONFLICT(singleton) DO UPDATE SET generation = excluded.generation,
            layout = excluded.layout, ready = 0, checkpoint = NULL`, generation, state.layout);
        return advance(query, topology, state, phase === 'restart' ? 'rescan' : 'scan');
    }
    if (['scan', 'rescan', 'audit'].includes(phase)) {
        const { rows, more } = await page(query, bindings[shard], table, key, cursor, 'NULL AS binding, NULL AS generation');
        const physical = rows.map(row => ({ ...row, binding: bindings[shard] }));
        if (phase === 'audit') {
            const missing = await query(first, `SELECT 1 FROM json_each(?1) AS entry
                LEFT JOIN _laravel_d1_witnesses AS w ON w.record_key = CAST(unhex(entry.value ->> 'record_key') AS TEXT)
                WHERE w.generation IS NOT ?2 OR w.binding IS NOT (entry.value ->> 'binding') LIMIT 1`,
            JSON.stringify(physical), generation);
            if (missing.length) {
                throw new Error('Physical key missing from verification generation');
            }
        } else if (rows.length) {
            await stage(query, topology, state, physical);
        }
        if (more) {
            return advance(query, topology, state, phase, shard, rows.at(-1).record_key);
        }
        if (shard + 1 < bindings.length) {
            return advance(query, topology, state, phase, shard + 1);
        }
        const next = { scan: 'copy', rescan: 'repair', audit: 'publish' };
        return advance(query, topology, state, next[phase]);
    }
    if (['copy', 'repair', 'check'].includes(phase)) {
        const { rows, more } = await page(query, first, '_laravel_d1_witnesses', 'record_key', cursor, 'binding, generation');
        if (phase === 'check') {
            if (rows.some(row => row.generation !== generation)) {
                throw new Error('Incomplete witness generation');
            }
            await check(query, topology, rows);
        } else {
            await copy(query, topology, state, rows);
        }
        if (more) {
            return advance(query, topology, state, phase, 0, rows.at(-1).record_key);
        }
        return advance(query, topology, state, phase === 'check' ? 'audit' : 'retain');
    }
    if (phase === 'retain') {
        // Preserve reservations for deleted rows and interrupted inserts.
        const { rows, more } = await page(query, directory, '_laravel_d1_record_placements', 'record_key',
            cursor, 'binding, NULL AS generation', 'connection = ?', [connection]);
        if (rows.some(row => !bindings.includes(row.binding))) {
            throw new Error('Placement names an unavailable shard');
        }
        if (rows.length) {
            await stage(query, topology, state, rows);
        }
        if (more) {
            return advance(query, topology, state, phase, 0, rows.at(-1).record_key);
        }
        // A first-shard restore to before the audit cannot certify an
        // advanced directory cursor. No witness is modified after this point.
        one(await query(first, `UPDATE _laravel_d1_placement_seal SET checkpoint = generation
            WHERE generation = ? AND ready = 0 RETURNING checkpoint`, generation), 'Lost verification checkpoint');
        return advance(query, topology, state, 'check');
    }
    if (phase === 'publish') {
        assertSnapshot(state, await inspect(query, topology));
        one(await query(first, `UPDATE _laravel_d1_placement_seal SET ready = 1
            WHERE singleton = 1 AND generation = ? AND layout = ? AND checkpoint = generation RETURNING ready`,
        generation, state.layout), 'Missing verification seal');
        return advance(query, topology, state, 'ready');
    }
    throw new Error('Unknown verification phase');
}

function matchesSnapshot(state, snapshot) {
    return state.layout === snapshot.layout && state.owner === snapshot.owner && state.definition === snapshot.definition;
}

function assertSnapshot(state, snapshot) {
    if (!matchesSnapshot(state, snapshot)) {
        throw new Error('Layout, schema or owner changed during verification');
    }
}

// Read-only compatibility check for imported data. Never print keys or
// persist an operator cursor outside D1.
async function preflight(query, topology, limit) {
    const { directory, connection, table, key, bindings } = topology;
    const sources = bindings.map(binding => [binding, table, key, 'NULL AS binding, NULL AS generation']);
    sources.push([directory, '_laravel_d1_record_placements', 'record_key',
        'binding, NULL AS generation', 'connection = ?', [connection]]);
    const tables = await query(bindings[0], "SELECT name FROM sqlite_schema WHERE name = '_laravel_d1_witnesses'");
    if (tables.length) {
        sources.push([bindings[0], '_laravel_d1_witnesses', 'record_key', 'binding, generation']);
    }

    let steps = 0;
    for (const [binding, tableName, column, selection, filter, params] of sources) {
        let cursor = null;
        do {
            if (++steps > limit) {
                throw new Error('Preflight incomplete. Increase --steps and repeat preflight');
            }
            const result = await page(query, binding, tableName, column, cursor, selection, filter, params);
            cursor = result.more ? result.rows.at(-1).record_key : null;
        } while (cursor !== null);
    }
    return { phase: 'compatible', steps };
}

export async function maintain(query, topology, action, steps = 500, generation) {
    validateConfig(topology);
    if (!['verify', 'status', 'preflight', 'recover'].includes(action) || !Number.isSafeInteger(steps) || steps < 1 || steps > 10000) {
        throw new Error('Choose preflight, status, verify or recover and 1 to 10000 steps');
    }
    if ((action === 'recover') !== (generation !== undefined)) {
        throw new Error('Use --generation from status only with recover');
    }
    const snapshot = await inspect(query, topology);
    if (action === 'preflight') {
        return preflight(query, topology, steps);
    }
    let state = await readState(query, topology);
    if (!state && action === 'status') {
        return { phase: 'unverified' };
    }
    if (action === 'recover') {
        if (generation !== (state?.generation ?? 'unverified')) {
            throw new Error('Verification generation changed. Check status before recovery');
        }
        state = await begin(query, topology, snapshot, generation);
    }
    state ??= await begin(query, topology, snapshot);
    if (action === 'status' && !matchesSnapshot(state, snapshot)) {
        return { phase: 'stale', generation: state.generation };
    }
    assertSnapshot(state, snapshot);
    for (let i = 0; action !== 'status' && i < steps && state.phase !== 'ready'; i++) {
        state = await step(query, topology, state);
    }
    if (state.phase === 'ready') {
        const first = topology.bindings[0];
        const tables = await query(first, `SELECT name FROM sqlite_schema
            WHERE type = 'table' AND name IN ('_laravel_d1_placement_seal', '_laravel_d1_witnesses')`);
        const seal = tables.length === 2 && await query(first, `SELECT 1 FROM _laravel_d1_placement_seal
            WHERE singleton = 1 AND generation = ? AND layout = ? AND ready = 1 AND checkpoint = generation`,
        state.generation, state.layout);
        if (!seal || seal.length !== 1) {
            if (action === 'status') {
                return { phase: 'stale', generation: state.generation };
            }
            throw new Error('Missing verification seal');
        }
    }
    return { phase: state.phase, generation: state.generation, steps: state.revision };
}
