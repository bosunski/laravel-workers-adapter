import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const format = 'buckets-v1';
export const buckets = 16_384;
export const identifier = /^[a-zA-Z0-9_]+$/;

export function requireState(ok, message) {
    if (!ok) {
        throw new Error(message);
    }
}

export function same(actual, expected, message) {
    requireState(isDeepStrictEqual(actual, expected), message);
}

async function one(query, binding, sql, ...params) {
    const rows = await query(binding, sql, ...params);
    requireState(rows.length === 1, 'Expected one matching metadata row on ' + binding);
    return rows[0];
}

function validateLayout(raw, bindings) {
    const layout = JSON.parse(raw);
    const base = layout.initial_shards;
    const count = bindings.length;
    requireState(layout.format === format, 'Unsupported D1 storage format. No automatic conversion is available.');
    same(Object.keys(layout).sort(), ['format', 'initial_shards', 'published_sizes', 'shards'], 'Unknown layout fields');
    requireState(Number.isInteger(base) && base >= 2 && base <= count && count <= buckets, 'Invalid D1 generation');
    same(layout.published_sizes, Array.from({ length: count - base + 1 }, (_, i) => base + i), 'Invalid D1 history');
    same(layout.shards.map(row => row.binding), bindings, 'Expected the complete published binding order');
    const identities = new Set();
    for (const marker of layout.shards) {
        requireState(typeof marker.identity === 'string' && marker.identity && marker.partition_key == null, 'Invalid D1 identity');
        identities.add(marker.identity);
    }
    requireState(identities.size === count, 'Duplicate shard identity');
    return layout;
}

export async function publication(query, topology) {
    const { directory, connection, table, key } = topology;
    const row = await one(query, directory, `SELECT shards, owner FROM _laravel_d1_table_topologies
        JOIN _laravel_d1_owners ON scope = 'table:' || connection
        WHERE connection = ? AND table_name = ? AND key_column = ?`, format + ':' + connection, table, key);
    const history = await one(query, topology.bindings[0],
        'SELECT layout, shard_count FROM _laravel_d1_layout WHERE singleton = 1');
    requireState(JSON.parse(history.layout).shards.length === history.shard_count, 'Incorrect recorded shard count');
    return { ...row, history: history.layout };
}

async function metadata(query, marker, owner, base) {
    const { generation, ...row } = await one(query, marker.binding, `SELECT binding, identity, partition_key, owner, base, generation
        FROM _laravel_d1_identity JOIN _laravel_d1_owner USING (singleton)
        JOIN _laravel_d1_buckets USING (singleton) WHERE singleton = 1`);
    same(row, { binding: marker.binding, identity: marker.identity, owner, base, partition_key: null },
        'Wrong physical database, owner or bucket base on ' + marker.binding);
    return generation;
}

const definitions = `SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL
    AND name != '_cf_KV' AND name NOT GLOB 'sqlite_*'
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`;

async function auditTotals(query, binding, topology) {
    const { column, minimum } = topology.totals;
    const matched = '`' + column + '` >= ' + minimum;
    const totals = await one(query, binding, 'SELECT * FROM _laravel_d1_totals WHERE singleton = 1');
    const expected = await one(query, binding, `SELECT 1 AS singleton, count(*) AS total,
        0 AS invalid, count(*) FILTER (WHERE ${matched}) AS matched, 0 AS bad FROM \`${topology.table}\``);
    same(totals, expected, 'Incorrect transactional totals on ' + binding);
}

async function auditSchema(query, binding, input) {
    const { topology, names, schema, totals } = input;
    const { table, key } = topology;
    const rows = await query(binding, definitions);
    const ddl = rows.filter(row => binding !== topology.bindings[0] || row.name !== '_laravel_d1_layout');
    const application = ddl.filter(row => row.tbl_name === table && row.type !== 'trigger');
    const internal = ddl.filter(row => row.tbl_name !== table && row.type !== 'trigger'
        && row.name !== '_laravel_d1_totals');
    same(internal.map(row => row.name).sort(), [
        '_laravel_d1_buckets', '_laravel_d1_identity', '_laravel_d1_owner', 'migrations', 'migrations_migration_unique',
    ], 'Expected a dedicated D1 shard on ' + binding);
    requireState(application[0]?.type === 'table' && application.slice(1).every(row => row.type === 'index'),
        'Expected a single application table on ' + binding);
    if (schema) {
        same(application.map(row => row.sql), schema, 'The compiled migrations differ from ' + binding);
    }
    const triggers = ddl.filter(row => row.type === 'trigger' || row.name === '_laravel_d1_totals');
    same(triggers.map(row => row.sql).sort(), [...(totals ?? [])].sort(), 'Unexpected triggers or counters on ' + binding);
    const columns = await query(binding, 'SELECT name, type, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid', table);
    requireState(columns.every(c => identifier.test(c.name) && c.hidden === 0), 'Unsupported columns on ' + binding);
    const primary = columns.filter(c => c.pk);
    requireState(primary.length === 1 && primary[0].name === key && /^(text|varchar)$/i.test(primary[0].type),
        'Expected a single text primary key on ' + binding);
    await one(query, binding, `SELECT 1 FROM pragma_index_list(?) AS idx JOIN pragma_index_xinfo(idx.name) AS part
        WHERE idx.origin = 'pk' AND part.name = ? AND part.coll = 'BINARY'`, table, key);
    same(await query(binding, 'SELECT 1 FROM pragma_foreign_key_list(?) LIMIT 1', table), [], 'Foreign keys prevent expansion');
    const { ledger } = await one(query, binding, `SELECT json_group_array(json_array(migration, batch, id)) AS ledger
        FROM (SELECT migration, batch, id FROM migrations ORDER BY migration)`);
    const entries = JSON.parse(ledger);
    same(entries.map(entry => entry[0]), names, 'Migration catalog changed on ' + binding);
    requireState(entries.every(([, batch, id]) => Number.isSafeInteger(batch) && Number.isSafeInteger(id)),
        'Invalid migration ledger on ' + binding);
    if (totals) {
        requireState(columns.some(c => c.name === topology.totals.column && /^integer$/i.test(c.type)),
            'Totals require an integer column');
        await auditTotals(query, binding, topology);
    }
    return { ddl, columns: columns.map(c => c.name), definition: application[0].sql, ledger };
}

function bucket(bytes) {
    let hash = 0x811c9dc5;
    for (const byte of bytes) {
        hash = Math.imul(hash ^ byte, 0x01000193);
    }
    return hash >>> 0 & (buckets - 1);
}

// Use tagged text to preserve SQLite storage classes and 64-bit integers
// across both transports. Never put unchecked SQL or raw data into a log.
function literal(cell) {
    requireState(typeof cell === 'string', 'Invalid D1 value');
    if (cell === 'n') {
        return 'NULL';
    }
    if (/^i-?[0-9]+$/.test(cell)) {
        return cell.slice(1);
    }
    requireState(/^[tb](?:[A-F0-9]{2})*$/.test(cell), 'Unsupported D1 value. Expected NULL, integer, text or blob.');
    const blob = "X'" + cell.slice(1) + "'";
    return cell[0] === 't' ? 'CAST(' + blob + ' AS TEXT)' : blob;
}

async function* records(query, binding, topology, columns, keys) {
    const projection = columns.map((field, index) => {
        const name = '`' + field + '`';
        return `CASE typeof(${name}) WHEN 'null' THEN 'n' WHEN 'integer' THEN 'i' || ${name}
            WHEN 'text' THEN 't' || hex(${name}) WHEN 'blob' THEN 'b' || hex(${name}) ELSE 'unsupported' END AS c${index}`;
    });
    const key = '`' + topology.key + '` COLLATE BINARY';
    const keyIndex = columns.indexOf(topology.key);
    let cursor = keys ? 'WHERE ' + key + ' IN (' + keys.join(',') + ')' : '';
    for (;;) {
        const rows = await query(binding, `SELECT ${projection.join(',')} FROM \`${topology.table}\`
            ${cursor} ORDER BY ${key} LIMIT 128`);
        for (const row of rows) {
            const values = columns.map((_, index) => row['c' + index]);
            const id = values[keyIndex];
            requireState(typeof id === 'string' && id.startsWith('t'), 'Expected a text key on ' + binding);
            const tuple = '(' + values.map(literal).join(',') + ')';
            requireState(tuple.length < 80_000, 'A row exceeds the supported copy size on ' + binding);
            const bytes = Buffer.from(id.slice(1), 'hex');
            requireState(Buffer.from(bytes.toString()).equals(bytes), 'Invalid UTF-8 key on ' + binding);
            cursor = 'WHERE ' + key + ' > ' + literal(id);
            yield { bucket: bucket(bytes), tuple, key: literal(id) };
        }
        if (keys || rows.length < 128) {
            return;
        }
    }
}

function digest() {
    const hash = createHash('sha256');
    let count = 0;
    return {
        add(row) {
            hash.update(row.tuple).update('\n');
            count++;
        },
        finish() {
            return { count, hash: hash.digest('hex') };
        },
    };
}

async function scanSource(query, plan, index, visit) {
    const binding = plan.topology.bindings[index];
    const retained = digest();
    const moving = digest();
    for await (const row of records(query, binding, plan.topology, plan.schema.columns)) {
        requireState(plan.owners[row.bucket] === index, 'Misplaced record on ' + binding);
        if (plan.next?.[row.bucket] === plan.count) {
            moving.add(row);
            if (visit) {
                await visit(row);
            }
        } else {
            retained.add(row);
        }
    }
    return { retained: retained.finish(), moving: moving.finish() };
}

async function verifyTarget(query, plan) {
    const copies = plan.topology.bindings.map(digest);
    for await (const row of records(query, plan.target.binding, plan.topology, plan.schema.columns)) {
        requireState(plan.next[row.bucket] === plan.count, 'Unexpected destination bucket');
        copies[plan.owners[row.bucket]].add(row);
    }
    same(copies.map(copy => copy.finish()), plan.sources.map(source => source.moving), 'Incomplete or conflicting destination copy');
}

async function transfer(query, plan, index, deleting) {
    const { topology, target } = plan;
    const binding = deleting ? topology.bindings[index] : target.binding;
    const prefix = deleting
        ? `DELETE FROM \`${topology.table}\` WHERE \`${topology.key}\` COLLATE BINARY IN (`
        : `INSERT OR ABORT INTO \`${topology.table}\` VALUES `;
    const suffix = deleting ? ')' : ` ON CONFLICT(\`${topology.key}\`) DO NOTHING`;
    let pending = [];
    let originals = [];
    let size = 0;
    async function flush() {
        if (!pending.length) {
            return;
        }
        // After partial cleanup, a restored or edited source row must
        // still equal the verified copy before this batch may delete it.
        if (deleting) {
            const copied = [];
            for await (const row of records(query, target.binding, topology, plan.schema.columns, pending)) {
                copied.push(row.tuple);
            }
            same(copied, originals, 'Source differs from its verified destination copy');
        }
        await query(binding, prefix + pending.join(',') + suffix);
        pending = [];
        originals = [];
        size = 0;
    }
    const current = await scanSource(query, plan, index, async row => {
        const value = deleting ? row.key : row.tuple;
        if (size + value.length > 90_000 || pending.length >= 100) {
            await flush();
        }
        pending.push(value);
        originals.push(row.tuple);
        size += value.length + 1;
    });
    await flush();
    same(current.retained, plan.sources[index].retained, 'Source contents changed on ' + binding);
    if (!deleting) {
        same(current.moving, plan.sources[index].moving, 'Moving rows changed on ' + binding);
    }
}

async function installTarget(query, plan) {
    const { binding, identity } = plan.target;
    const existing = await query(binding, definitions);
    for (const row of existing) {
        requireState(plan.schema.ddl.some(expected => isDeepStrictEqual(row, expected)), 'Unexpected destination schema');
    }
    for (const { name, sql } of plan.schema.ddl) {
        if (!existing.some(row => row.name === name)) {
            await query(binding, sql);
        }
    }
    await query(binding, 'INSERT INTO _laravel_d1_identity VALUES (1, ?, ?, NULL) ON CONFLICT DO NOTHING', binding, identity);
    await query(binding, 'INSERT INTO _laravel_d1_owner VALUES (1, ?) ON CONFLICT DO NOTHING', plan.owner);
    await query(binding, 'INSERT INTO _laravel_d1_buckets VALUES (1, ?, 0) ON CONFLICT DO NOTHING', plan.base);
    same(await metadata(query, plan.target, plan.owner, plan.base), 0, 'Destination is already active');
    for (const [migration, batch, id] of JSON.parse(plan.schema.ledger)) {
        await query(binding, 'INSERT INTO migrations (id, migration, batch) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
            id, migration, batch);
    }
    if (plan.topology.totals) {
        await query(binding, 'INSERT INTO _laravel_d1_totals VALUES (1, 0, 0, 0, 0) ON CONFLICT DO NOTHING');
    }
}

export async function prepare(query, plan, layout) {
    const { revision, owner, topology } = plan;
    const { definition, ledger } = plan.schema;
    requireState(Buffer.byteLength(definition + ledger) <= 4096, 'Prepared manifest exceeds 4096 bytes');
    await query(topology.directory, `CREATE TABLE IF NOT EXISTS _laravel_d1_prepared (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision TEXT NOT NULL, owner TEXT NOT NULL, definition TEXT NOT NULL,
        ledger TEXT NOT NULL, layout TEXT NOT NULL)`);
    const issued = await one(query, topology.directory, `INSERT INTO _laravel_d1_prepared
        SELECT 1, ?, ?, ?, ?, shards FROM _laravel_d1_table_topologies
        WHERE connection = ? AND shards = ?
        ON CONFLICT(singleton) DO UPDATE SET revision = excluded.revision,
            definition = excluded.definition, ledger = excluded.ledger, layout = excluded.layout
        WHERE owner = excluded.owner AND revision IN (?, ?) RETURNING revision`,
        revision, owner, definition, ledger, format + ':' + topology.connection, layout,
        topology.prepared?.revision ?? revision, revision);
    same(issued.revision, revision, 'Prepared revision changed');
    return { revision, owner, definition, ledger };
}

async function setGeneration(query, marker, from, to) {
    const { generation } = await one(query, marker.binding, `UPDATE _laravel_d1_buckets SET generation = ?
        WHERE singleton = 1 AND generation IN (?, ?) AND EXISTS (
            SELECT 1 FROM _laravel_d1_identity WHERE singleton = 1 AND identity = ?) RETURNING generation`,
        to, from, to, marker.identity);
    same(generation, to, 'D1 generation did not change');
}

async function publish(query, plan) {
    const { topology, original, expanded, count } = plan;
    await query(topology.bindings[0], `UPDATE _laravel_d1_layout SET layout = ?, shard_count = ?
        WHERE singleton = 1 AND layout = ?`, expanded, count + 1, original);
    const partial = await publication(query, topology);
    same(partial.history, expanded, 'Conflicting D1 history');
    await query(topology.directory, `UPDATE _laravel_d1_table_topologies SET shards = ?
        WHERE connection = ? AND shards = ?`, expanded, format + ':' + topology.connection, original);
    same(await publication(query, topology), { history: expanded, shards: expanded, owner: plan.owner },
        'Conflicting D1 publication');
}

// The journal never contains application rows. No originals are removed
// until the entire copy matches the ordered, typed digests from preflight.
export async function expandLayout(query, input, plan, checkpoint) {
    const { original, expanded, topology, target, base, count, sources } = plan;
    const markers = validateLayout(original, topology.bindings).shards;
    const publicationState = await publication(query, topology);
    const { shards, history } = publicationState;
    const published = shards === expanded;
    requireState(publicationState.owner === plan.owner && (published || shards === original)
        && (history === expanded || (!published && history === original)), 'D1 publication changed');
    const active = [];
    for (const marker of markers) {
        const generation = await metadata(query, marker, plan.owner, base);
        requireState(generation === 0 || generation === (published ? count + 1 : count), 'Unexpected source generation');
        active.push(generation);
        same(await auditSchema(query, marker.binding, input), plan.schema, 'Source schema changed');
    }

    if (plan.phase === 'provision') {
        requireState(!published && history === original && active.every(value => value === count), 'Stale provisioning plan');
        await installTarget(query, plan);
        same(await query(target.binding, `SELECT 1 FROM \`${topology.table}\` LIMIT 1`), [], 'Destination must be empty');
        checkpoint('copy');
    }
    const destination = await metadata(query, target, plan.owner, base);
    requireState(destination === 0 || (published && destination === count + 1), 'Unexpected destination generation');
    same(await auditSchema(query, target.binding, input), plan.schema, 'Destination schema changed');

    if (plan.phase === 'copy') {
        requireState(!published && history === original, 'Cannot copy into a published database');
        for (const marker of markers) {
            await setGeneration(query, marker, count, 0);
        }
        for (const index of markers.keys()) {
            await transfer(query, plan, index, false);
        }
        await verifyTarget(query, plan);
        same(await auditSchema(query, target.binding, input), plan.schema, 'Destination audit failed');
        checkpoint('cleanup');
    }

    if (plan.phase === 'cleanup') {
        requireState(!published && history === original, 'Cannot clean up a published layout');
        await verifyTarget(query, plan);
        for (const [index, marker] of markers.entries()) {
            same(await metadata(query, marker, plan.owner, base), 0, 'Source is not fenced');
            await transfer(query, plan, index, true);
            const current = await scanSource(query, plan, index);
            same(current.retained, sources[index].retained, 'Unexpected source changes');
            same(current.moving.count, 0, 'Incomplete source cleanup');
            same(await auditSchema(query, marker.binding, input), plan.schema, 'Source audit failed');
        }
        checkpoint('publish');
    }

    requireState(plan.phase === 'publish', 'Unknown expansion checkpoint');
    if (published && active[0] === count + 1) {
        requireState(destination === count + 1 && active.every(value => value === count + 1),
            'Incomplete activation after the reference shard opened');
        if (topology.prepared) {
            const issued = await one(query, topology.directory, `SELECT revision, owner, definition, ledger
                FROM _laravel_d1_prepared WHERE singleton = 1 AND layout = ?`, expanded);
            same(issued, { revision: plan.revision, owner: plan.owner, ledger: plan.schema.ledger,
                definition: plan.schema.definition }, 'A different prepared revision is active');
            plan.prepared = issued;
        }
        return;
    }
    await verifyTarget(query, plan);
    for (const [index, marker] of markers.entries()) {
        const generation = await metadata(query, marker, plan.owner, base);
        requireState(generation === 0 || (published && generation === count + 1), 'Source reopened before publication');
        const current = await scanSource(query, plan, index);
        same(current.retained, sources[index].retained, 'Source changed before activation');
        same(current.moving.count, 0, 'Unexpected obsolete source data');
    }
    if (!published) {
        await publish(query, plan);
    }
    if (topology.prepared) {
        plan.prepared = await prepare(query, plan, expanded);
    }
    // A lost response after opening the first shard must never restart copy.
    for (const marker of [...markers, target].reverse()) {
        await setGeneration(query, marker, 0, count + 1);
    }
}

export async function audit(query, input, routing, pendingRevision) {
    const { topology } = input;
    const live = await publication(query, topology);
    same(live.history, live.shards, 'Directory and reference shard disagree');
    const layout = validateLayout(live.shards, topology.bindings);
    const count = layout.shards.length;
    const base = layout.initial_shards;
    const maps = await routing(base, count);
    const plan = { topology, original: live.shards, owner: live.owner, base, count, sources: [], ...maps };
    for (const [index, marker] of layout.shards.entries()) {
        same(await metadata(query, marker, live.owner, base), count, 'Inactive D1 generation');
        const schema = await auditSchema(query, marker.binding, input);
        plan.schema ??= schema;
        same(schema, plan.schema, 'Unequal schema or migration ledger on ' + marker.binding);
        plan.sources.push(await scanSource(query, plan, index));
    }
    const registered = await query(topology.directory,
        "SELECT 1 FROM sqlite_schema WHERE name = '_laravel_d1_prepared'");
    const manifests = registered.length ? await query(topology.directory,
        'SELECT revision, owner, definition, ledger, layout FROM _laravel_d1_prepared') : [];
    const expected = topology.prepared;
    if (expected || manifests.length) {
        const { definition, ledger } = plan.schema;
        const revision = pendingRevision && manifests[0]?.revision === pendingRevision
            ? pendingRevision : expected?.revision;
        requireState(typeof revision === 'string' && /^[a-zA-Z0-9_]{32}$/.test(revision), 'Invalid prepared revision');
        same(manifests, [{ revision, definition, ledger, owner: live.owner, layout: live.shards }],
            'Prepared deployment changed');
        if (revision !== pendingRevision) {
            same(expected, { revision, definition, ledger, owner: live.owner }, 'Prepared configuration changed');
        }
    }
    return plan;
}

export function append(plan, binding) {
    const layout = JSON.parse(plan.original);
    plan.target = { binding, identity: randomUUID() };
    layout.shards.push(plan.target);
    layout.published_sizes.push(plan.count + 1);
    plan.expanded = JSON.stringify(layout);
}
