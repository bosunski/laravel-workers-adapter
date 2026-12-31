# Verify logical D1 placements

Use this offline tool for a single logical table. It needs Node 24 and the
`scripts/d1-placements.mjs` and `scripts/d1/` files from the same revision as
the adapter. Run it from any directory. It installs no Worker endpoint or cron.

## Select the target

Prepare a dedicated, strict JSON Wrangler configuration for one environment.
Use the deployed `vars.D1_TABLE_SHARDS` object verbatim. Include the
`d1_databases` entries for the directory and each data shard with their
exact `binding`, `database_name` and distinct `database_id`. Avoid environment
overrides and preview IDs. Review the IDs independently. A consistent copy
of an entire layout cannot be distinguished from the intended target by
its contents.

For local data, omit remote bindings. Use Wrangler 4.170.0 and the actual
Miniflare persistence directory (including `v3` for Wrangler dev).
The CLI disables remote bindings in Wrangler's
[`getPlatformProxy`](https://developers.cloudflare.com/workers/wrangler/api/).

```sh
tool=/path/to/scripts/d1-placements.mjs
node "$tool" status --local --config local.json --wrangler "$(command -v wrangler)" --persist-to .wrangler/state/v3
```

For remote data set `account_id` and mark **each** selected database
`"remote": true`. Set `CLOUDFLARE_API_TOKEN` through your secret manager
with D1 edit access to that account. The tool calls the
[D1 query API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/)
directly with the configured IDs. It never uses Wrangler login or local storage.

```sh
node "$tool" status --remote --account "$ACCOUNT_ID" --config remote.json
```

## Rollout

1. Publish the entire layout through the adapter and finish migrations.
   Back up the directory and every shard. Stop traffic and all other writers,
   including old Workers, queues, scheduled jobs and manual changes. Drain
   in-flight requests. Keep one maintenance process and freeze the layout.
2. Run `status` with the selected arguments. This checks both published layouts,
   identities, owners and schemas. It reports markers, not row integrity.
   An untouched layout reports `unverified`.
3. Replace `status` with `preflight` to check key compatibility without writing.
   Require `compatible` before proceeding. Use UTF-8 text IDs up to 128 KiB
   each, including empty strings, whitespace and embedded NUL. Verified creates enforce this limit.
   Preflight is read-only and starts over on each attempt. If interrupted
   or rate limited, repeat it from the start. Increase `--steps` for larger
   tables. Above 10,000 pages (or if the API quota prevents a full pass),
   check the same key constraints independently on a trusted offline
   export before starting verification.
4. Run `verify`, including for empty layouts. Repeat with the same arguments
   after a disconnect or a partial result. Progress is stored in the
   directory. Keep traffic stopped until both `verify` and `status` report
   `ready` for the same generation. Resume only with upgraded writers.

Each invocation checks all bindings before modifying metadata. A step
processes at most 1,024 keys and 128 KiB of key bytes, or advances a phase.
The default is 500 steps per invocation, configurable from 1 to 10,000.
Verification walks each physical primary index twice and also pages through
the directory and witnesses. It retains deleted and interrupted reservations.
Both metadata stores need space for all distinct reserved keys, including
an extra copy on the first shard.

Budget downtime for sequential API requests and the
[shared Cloudflare API limit](https://developers.cloudflare.com/fundamentals/api/reference/limits/).
A 100-shard local fixture with 30,000 short IDs takes under 1,150 D1
queries for verification alone. Each remote query uses one HTTP request.
On HTTP 429 wait for the reported interval. Check status and resume
verification with `verify`. Choose a smaller `--steps` and pause between
invocations to leave room for other calls. Each invocation repeats binding
checks and the last checks all shards again. A large run can span many quota
windows. Preflight and status consume additional quota.

Never resume a saved cursor after a restore, external write or layout change.
Keep traffic stopped if physical keys conflict, a binding is unavailable or
verification fails. Resolve duplicates from a trusted source. The tool never
chooses between conflicting physical rows. Older writers and direct SQL can
bypass these safeguards. D1 has no cross-database snapshot or commit.

## Recovery and expansion

Drain all traffic and take backups as for initial verification. Recover after
**any** restore, direct mutation, missing or misplaced mapping, failed
verification requiring data correction, schema change or expansion. Keep
the original shard order. For expansion, publish and migrate the appended
bindings through the adapter while traffic is stopped. A verified writer
refuses the new layout until recovery finishes. If the publication or owner
metadata is missing or inconsistent, restore trusted copies first. The tool
does not invent identities, reassign databases or restore application data.

1. Run `status` and `preflight` against the complete layout. A stale seal,
   layout or schema reports `stale`. If no generation exists use
   `unverified` as the generation argument.
2. With the same target options, run `recover --generation GENERATION` once,
   substituting the value from status. Recovery starts from the beginning
   even when the previous generation reported ready. This replaces any
   unfinished cursor and immediately invalidates the previous generation.
3. On interruption, read `status` again. If the generation changed, use
   `verify` to **resume** it. If unchanged, retry the original recovery.
   A stale recovery command cannot reset a newer generation. Recheck
   `ready` before restarting traffic.

A complete physical scan takes precedence over stale directory entries and
old reservations. Existing reservations without physical rows stay in place.
Witness records are reused by key, so another run adds no per-generation
copies. A duplicate physical ID blocks publication. Resolve it offline and
start a new recovery after the correction.

Neither `status` nor `verify` on an already ready generation rechecks every
key. They can report ready after individual records disappear. Restoring both
metadata databases to the same older point can hide a later write completely.
Never use a matching pair of markers as permission to skip recovery after
a restore. Only the operator can enforce this boundary.

For verified layouts, a point lookup can use a surviving witness when a
directory placement is missing, including on an older deployment that still
has the database. Conflicting copies fail. Lookups never repair metadata.
A key claimed in the directory but still awaiting its witness can also
temporarily fail a lookup. Retry the original create or recover offline.

## Verified inserts

The directory claims a key atomically. A conditional upsert on the first
shard confirms the same destination before the application insert. Retrying
after either reservation reuses that destination. A lost acknowledgement
after the physical write can mean the row already exists. The retry then
gets a duplicate-key error. Use the normal model lookup to check the result.

The release fixture budgets 13 D1 calls and 13 statements for warm creates,
duplicates and retries across 2, 10 and 100 shards. The counters include
metadata operations and failures. A batch counts as one call and each
statement inside it counts separately. A cold 100-shard restart has a
separate budget of 750 calls and 1,200 statements. These are local regression
limits, not latency or service guarantees.

Warm requests still compare the complete layout metadata, which grows with
the shard count. They recheck the first shard and destination without
inspecting unrelated physical databases for drift. The directory and first
shard are shared write bottlenecks. The adapter assumes exclusive ownership
of writes and cannot detect a new out-of-band row on an unrelated shard.
