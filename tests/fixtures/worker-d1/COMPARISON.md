# Fixed buckets and verified placements on 100 D1 shards

For this fixture, a warm keyed update or delete fell from 312 D1 calls
to 11 with fixed buckets. The change helps workloads with frequent keyed
mutations. Reads still depend on shared metadata, and global queries still
need every shard. The verified directory keeps existing placements through
expansion without moving the data.

## Reproduce locally

Use the repository toolchain, Node 24.22.3, worker-build 0.9.0 and Wrangler
4.170.0 on PATH. From the repository root, run

```sh
cd tests/fixtures/worker-d1
worker-build --release
node --test-name-pattern='compare fixed|bucket transition' logical.mjs "$(command -v wrangler)"
```

The test uses temporary local workerd databases. It seeds the same 30,000
six-digit IDs, nullable titles and tied priorities in each layout, using
the respective initial hash for each sharded import. It verifies the
directory, restarts the Workers and runs the same Laravel handlers.
Temporary CRUD keys are deleted before the bulk reads. The test compares
whole responses, sorting unordered IDs, and repeats reads and an update
on a moved key after expansion.

## D1 calls per request

One local run counted every `first`, `all`, `raw`, `run`, `batch` and
`exec` call, including metadata and migration checks. The command also
prints counts by method and SQL statement totals. One batch counts as
one call. The single D1 fixture constructs its migration runner for each
request, so these numbers include that overhead.

| Operation | Single | Verified | Buckets |
| --- | ---: | ---: | ---: |
| Fresh setup and empty full read | 6 | 1,225 | 1,527 |
| First create after restart | 4 | 727 | 524 |
| Warm create or duplicate attempt | 4 | 13 | 10 |
| Find existing ID | 4 | 9 | 11 |
| Find missing ID | 4 | 11 | 11 |
| Table update or delete by ID | 4 | 312 | 11 |
| Repeat delete, zero affected | 4 | 312 | 12 |
| Find and update model | 5 | 320 | 21 |
| Find, delete and look up again | 6 | 328 | 31 |
| All IDs or ordered reports | 4 | 306 | 308 |
| Four counts | 7 | 421 | 429 |
| Table, simple or cursor page (2 rows) | 4 | 106 | 108 |
| Paginate 20, first page | 5 | 211 | 215 |
| Paginate 20, offset 26,000 | 5 | 1,156 | 1,160 |
| Paginate 20, offset 29,980 | 5 | 1,319 | 1,324 |

The measured warm bucket create issued nine reads and one insert on the
target, with no central write. A lost acknowledgement after insertion
produced a failed request in all three modes. Retrying failed on the
duplicate and a lookup found the original ID. With an unrelated shard
unavailable, the directory update failed during validation. The bucket
update succeeded. This does not cover loss of the owner, first shard or
directory.

These local counts depend on the keys, physical distribution and query
shape. They do not measure production latency, throughput, contention,
billed rows or the feasibility of a full read under Worker memory limits.
Check the [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
before choosing a layout. Even this dataset needs over 1,000 calls for
some pages.

## Storage and expansion

After seeding, the local `size_after` totals were 1,744,896 bytes on
single D1, 8,642,560 with verified placements and 6,193,152 with buckets.
Sharded totals include the directory and all 100 active data databases.
These are allocated database sizes, including schemas, indexes and page
slack. The different distribution of records also affects page counts.

Verification added 2,932,736 bytes to the directory layout, taking the
directory itself from 40,960 to 1,146,880 bytes and the first shard from
61,440 to 1,888,256. This includes 30,000 placements and 30,000 witnesses.
The bucket directory stayed at 40,960 bytes with no placements. Bucket
metadata adds a table per shard even on an empty layout.

| Local step | Verified | Buckets |
| --- | ---: | ---: |
| Initial preflight and verification | 205 + 1,089 | No audit |
| Boot 101 bindings with no model query | 724 | 520 |
| Offline expansion work | 1 + 266 + 1,097 | 1,933 |
| Existing records relocated | 0 | 306 |
| Keyed update after expansion | 315 | 11 |

The verified path appends an empty database, adds the fixture columns
and index in one batch, runs preflight and recovers the indexes. The
bucket path provisions its target during maintenance, before the new
Worker boots. The last 162 buckets moved. Planning, copying, exact
verification, cleanup and activation took 1,922 individual calls and
11 batches, or 2,239 SQL statements. The local snapshot plan occupied
1,429,070 bytes as JSON. It scales with record count and requires a
drained maintenance window. Neither path here converts an existing
placement directory to buckets.

Counts exclude seeding, storage measurements and independent assertions
against the physical databases. The maintenance totals include the checks
performed by each operator. Local bindings do not model remote maintenance
API quotas or deployment time.

## Rows read on 100 shards

Read costs include metadata and the exact count inside each paginator.
The baseline is the original bucket comparison (`32de63f`) with the same
measurement code. Both runs used the index on `(priority DESC, id ASC)`.
Each request below wrote zero rows. Calls stayed the same in both runs.

| Request | Single | Verified before → after | Buckets before → after | Verified / bucket calls |
| --- | ---: | ---: | ---: | ---: |
| Four exact counts | 68,195 | 81,783 → 78,535 | 82,967 → 79,331 | 421 / 429 |
| Cursor page | 15 | 4,255 → 3,043 | 4,551 → 3,242 | 106 / 108 |
| Paginate 20 | 30,032 | 44,404 → 38,980 | 44,996 → 39,378 | 211 / 215 |
| Offset 26,000 | 56,032 | 331,099 → 116,655 | 334,264 → 118,897 | 1,156 / 1,160 |
| Offset 29,980 | 60,012 | 407,016 → 121,177 | 410,789 → 123,444 | 1,319 / 1,324 |
| Offset 26,000, one shared priority | 56,032 | 331,116 → 116,730 | 336,102 → 119,217 | 1,157 / 1,165 |

The guard checks the table and triggers together and compares the schema
in SQLite. Counts still examine matching keys. For a single comparison on
an integer sort value with an ascending ID tie-breaker, the next probe
seeks past the last skipped pair using two disjoint ranges. This avoids
walking long ties repeatedly. Other shapes and oversized statements use
absolute offsets. Without a suitable index both ranges may require scans.

The local trace observes the pinned Miniflare client's internal response
because `raw()` and `first()` omit [D1 result metadata](https://developers.cloudflare.com/d1/worker-api/return-object/).
The comparison checks the number of results with metadata against the
statement count. A failed duplicate statement and a simulated unavailable
binding each leave one uncovered statement on those requests. Do not
interpret their partial totals as complete costs. Local counters are
useful for comparing query plans and cannot establish a hosted bill.

## Published bucket startup

A published shard needs one read to verify its binding, identity, ownership,
partition status and generation. Fresh layouts still claim every database.
Every restart still runs Laravel’s migration checks and schema validation.
The baseline here includes the read optimizations above.

| Bucket request | Calls before → after | Statements before → after | Rows read before → after | Rows written |
| --- | ---: | ---: | ---: | ---: |
| First create after restart, 100 shards | 824 → 524 | 1,227 → 627 | 4,904 → 3,703 | 3 |
| Boot after expansion, 101 shards | 823 → 520 | 1,230 → 624 | 4,895 → 3,681 | 0 |

Warm creates stayed at 10 calls, 64 rows read and 3 rows written for the
measured key. Cold work still grows with the number of shards.

## Serving requests during a bucket move

The local D1 fixture enables `d1-bucket-move-fixture` for one expansion.
Normal `d1-database` builds reject the negative generation used during
copy. The two operators moved the same 306 IDs from 100 to 101 shards.

| Operator | Calls | Statements | Rows read | Rows written | Plan bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Drained snapshot | 1,933 | 2,239 | 189,156 | 1,448 | 1,429,070 |
| Serve during copy | 1,835 | 2,232 | 188,821 | 1,448 | 16,414 |

The second plan retains metadata only. The operator still scans every
source during planning, copy and cleanup, and holds the moving rows in
memory. Counts include all returned D1 statement metadata, including 111
batches in the second run. Request probes and restarts are separate.

| Phase | Point reads | Writes | Global reads |
| --- | --- | --- | --- |
| Copy, original layout | Original shard | Unaffected keys only | Original layout |
| Publication records disagree | Retry | Retry | Retry |
| Published, expanded Worker | Current owner | Current owner | Retry until cleanup finishes |
| Cleanup complete | Current owner | Current owner | Expanded layout |

After the first 32 copies, a moving lookup used 11 calls and read 63 rows.
An unrelated update used 11 calls, read 72 rows and wrote one. The deep
page at offset 26,000 used 1,160 calls and read 118,897 rows. All three
matched single D1. After expansion the same deep page used 1,169 calls and
read 119,263 rows. Both reads wrote zero rows. The final ordered response
matched all 30,000 records, including the concurrent update.

Keep the same trusted `planTransition` result for every `resumeTransition`
attempt. The operator fences each source before collecting the moving
subset, verifies the unpublished copy and switches the first shard’s
history and directory separately. An interrupted switch can block all
requests until resumed. Old layouts fail after publication. Each source
advances its generation and removes obsolete rows in one local batch.
Recovery never copies over post-publication edits.

Use one operator, fixed physical bindings, identical code and schema with
all migrations applied, and only fixture adapter traffic. Restarts still
run Laravel migration checks. Concurrent writes must also use short text
IDs, nullable text titles without embedded NULs, and safe integer priorities.
Each source’s cleanup must fit one batch. External changes, restores,
concurrent operators and further expansions are unsupported. The local
tests cannot establish a hosted cutover duration or continuous availability.

## Transactional totals

Run the command above with `--test-name-pattern='bucket totals'`. The local
fixture adds `"totals": {"column":"priority","minimum":2,"install":true}`
to the bucket configuration after the column exists. Drain all traffic
while installing, then omit `install`. Each shard installs the table, three
triggers and initial counts in one batch. Retry an interrupted setup with
the identical configuration. A missing counter or changed trigger fails
validation. The normal adapter still requires a trigger-free table.

The accelerated counts cover all rows and the exact bound integer predicate
`priority >= 2`. Other thresholds, compound filters and ordered windows
keep the scan. A NULL priority contributes only to the overall total. The
counters track invalid keys separately for each set. These are local exact
counts with the existing cross-shard consistency limits.

| Shards | Page 1 reads | Offset 26,000 reads | Three window counts | Window counts on empty shards with totals |
| --- | ---: | ---: | ---: | ---: |
| 2 | 30,264 → 336 | 65,968 → 36,412 | 90,276 → 384 | 384 |
| 10 | 31,008 → 1,272 | 83,273 → 55,553 | 90,924 → 1,320 | 1,320 |
| 100 | 39,378 → 11,802 | 118,897 → 102,661 | 98,214 → 11,850 | 11,850 |

Calls stayed the same and these reads wrote zero rows. The four mixed
counts on 100 shards still read 54,179 rows, down from 79,331. Boot with
installation used 815 calls, read 38,347 rows and wrote 600. A warm create
used 10 calls, read 89 instead of 64 rows and wrote four instead of three.
Keyed update and delete each used 11 calls, read 102 instead of 72 rows
and wrote two instead of one. Trigger validation adds work to every probe.

Use only adapter writes. Direct counter edits, restores, replacement writes,
schema changes and changing the threshold require a separate offline audit
and rebuild. This fixture has no automatic repair or counter migration.

## Prepared bucket startup

Use `--test-name-pattern='prepared bucket'` for the local immutable-build
experiment. While traffic is drained, boot normally with the final code,
bindings and migration catalog. Finish any totals installation first.
`prepareDeployment` checks the same Worker’s global count guards, compares
all physical markers, definitions and ledgers, and reconciles counters
when present. Only then does it publish the revision in the directory.
Use the returned manifest as `D1_TABLE_SHARDS.prepared` in the same build.

The 281-byte manifest in this fixture pins a revision, owner, table SQL
and ledger. Prepared startup checks the compiled migration names without
running migration code. This uses the pinned database crate’s internal
catalog trait only under the fixture feature. The directory must match
the audited revision and layout. Each touched shard must pass identity,
ownership, generation, schema and ledger checks. Untouched shard failures
can go undetected until a request reaches that shard. Global reads still
visit them all.

| Cold create with 30,000 records | Calls | Rows read | Rows written |
| --- | ---: | ---: | ---: |
| 2 shards | 34 → 20 | 175 → 128 | 3 |
| 10 shards | 74 → 20 | 463 → 128 | 3 |
| 100 shards | 524 → 20 | 3,703 → 128 | 3 |
| 100 shards with totals | 524 → 20 | 5,332 → 165 | 4 |

The probe targets a non-reference shard. Warm lookup remains 11 calls.
The bound covers D1 calls and measured rows. Enumerating bindings and
transferring and checking the published layout still scale with shard count.

On 100 existing shards, ordinary provisioning used 515 calls, read 3,645
rows and wrote zero. The guard and operator audit, including the check for
an active move, added 527 calls, 99,531 reads and three writes. With totals,
installation used 815 calls, 38,347 reads and 600 writes. Its audit added
727 calls, 43,667 reads and three writes.

Re-audit offline after any code, dependency, schema, binding or ledger change.
Migration names cannot detect edits to an existing migration.
Keep the same release throughout and retire old Workers before switching.

## Coordinated copy and cutover

Use `--test-name-pattern='coordinated bucket'` for this separate workerd
experiment. During provisional copy a stable Worker continues serving all
requests on the original layout, including writes to moving IDs. The
operator then closes admission, drains current requests and reconciles
the provisional copy against the fenced sources. It publishes and cleans
up before opening the expanded layout. Waiting happens inside the Worker
before dispatch. **Every request can stall during the switch.**

| Initial shards | Target rows after traffic | Audit and setup calls | Move calls | Move reads | Move writes |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2 | 9,691 | 114 | 555 | 217,107 | 38,798 |
| 10 | 2,752 | 188 | 360 | 148,036 | 11,058 |
| 100 | 307 | 1,034 | 1,146 | 127,177 | 1,458 |

The runs start with 30,000 records and no totals. During copy the test
updates, deletes and creates moving IDs and compares a deep page. Another
create and page arrive during cutover. Each completes in its original
request. The final ordered report and all 30,001 records match single D1.
The initial 100-shard audit and setup read 161,777 rows and wrote five.
These figures exclude serving traffic, seeding and independent assertions.

**Request cost.** Each coordinated request reserves and releases a row
in the directory, even for a read. A warm lookup on 100 shards went from
11 to 13 calls, 63 to 67 rows read and zero to two written. A deep page
during copy used 1,162 calls, read 118,901 rows and wrote two. In one local
run both queued requests waited 68 polls at 100 ms intervals, over 6.8
seconds. The create including the expanded cold boot used 596 calls and
the page used 287. Which request pays for startup and how long each waits
depend on scheduling. Polling stops at 150 attempts or a 15-second
deadline. A timeout returns 503 before dispatch. No response or ambiguous
write is replayed. A long pause or unavailable database can still fail a
request. These measurements do not establish hosted capacity or latency.

**Local operator sequence.** Use one operator and immutable code, bindings,
schema and migration catalog. Keep the spare outside the active list.
The coordinated path supports installed totals. Mode changes require
quiescence and retirement of the previous Workers.

1. For a prepared deployment, use `retirePrepared` with its exact revision.
   Boot the ordinary original layout. Persist the trusted `planCoordinated`
   result before `enableCoordinated`. The plan holds the provisional rows.
2. Set `TEST_BUCKET_MOVE` to the plan’s `admission` object on the local
   trace Worker. Route all traffic through it for the move. Run
   `resumeCoordinated` with the same plan after any interruption.
3. After activation retire the coordinated Workers, call `retireCoordinated`
   with the exact token and boot the ordinary expanded layout. A new
   prepared revision requires another full audit.

The operator waits up to ten seconds for admitted requests to drain.
A lost admission or release acknowledgement may leave a reservation.
It never expires automatically. Keep admission closed, stop every Worker
and verify quiescence before removing an identified abandoned reservation
and resuming. Never clear a reservation on elapsed time alone.
