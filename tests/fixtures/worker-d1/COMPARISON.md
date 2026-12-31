# Logical D1 tables on 100 shards

Use the [release toolchain](../../../RELEASING.md) and run

```sh
cd tests/fixtures/worker-d1
worker-build --release
node --test-name-pattern='bucket totals|prepared bucket|coordinated bucket' logical.mjs "$(command -v wrangler)"
```

The fixture compares Laravel queries with a single local D1 database on
30,000 IDs, nullable titles and tied integer priorities. It records D1
binding calls and statement metadata, including initialization. The trace
uses the pinned local D1 client because `raw()` and `first()` omit metadata.
These measurements do not establish hosted latency or billing.

## Transactional totals

Run the command above with `--test-name-pattern='bucket totals'`. The local
fixture adds `"totals": {"column":"priority","minimum":2,"install":true}`
to the bucket configuration after the column exists. Drain all traffic
while installing, then omit `install`. Each shard installs the table, three
triggers and initial counts in one batch. Retry an interrupted setup with
the identical configuration. A missing counter or changed trigger fails
validation. Applications may use only the adapter’s own triggers.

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
installation used 813 calls, read 38,343 rows and wrote 600. A warm create
used 10 calls, read 89 instead of 64 rows and wrote four instead of three.
Keyed update and delete each used 11 calls, read 102 instead of 72 rows
and wrote two instead of one. Trigger validation adds work to every probe.

Use only adapter writes. Direct counter edits, restores, replacement writes,
schema changes and changing the threshold require a separate offline audit
and rebuild. This fixture has no automatic repair or counter migration.

## Prepared bucket startup

Use `--test-name-pattern='prepared bucket'` for the immutable-build
tests. While traffic is drained, boot normally with the final code,
bindings and migration catalog. Finish any totals installation first.
`prepareDeployment` checks the same Worker’s global count guards, compares
all physical markers, definitions and ledgers, and reconciles counters
when present. Only then does it publish the revision in the directory.
Use the returned manifest as `D1_TABLE_SHARDS.prepared` in the same build.

The 281-byte manifest in this fixture pins a revision, owner, table SQL
and ledger. Prepared startup checks the compiled migration names without
running migration code. This uses the pinned database crate’s internal
catalog trait to read migration names. The directory must match
the audited revision and layout. Each touched shard must pass identity,
ownership, generation, schema and ledger checks. Untouched shard failures
can go undetected until a request reaches that shard. Global reads still
visit them all.

| Cold create with 30,000 records | Calls | Rows read | Rows written |
| --- | ---: | ---: | ---: |
| 2 shards | 32 → 20 | 171 → 125 | 3 |
| 10 shards | 72 → 20 | 459 → 125 | 3 |
| 100 shards | 522 → 20 | 3,699 → 125 | 3 |
| 100 shards with totals | 522 → 20 | 5,328 → 162 | 4 |

The probe targets a non-reference shard. Warm lookup remains 11 calls.
The bound covers D1 calls and measured rows. Enumerating bindings and
transferring and checking the published layout still scale with shard count.

On 100 existing shards, ordinary provisioning used 513 calls, read 3,641
rows and wrote zero. The guard and operator audit, including the check for
an active move, added 527 calls, 99,528 reads and three writes. With totals,
installation used 813 calls, 38,343 reads and 600 writes. Its audit added
727 calls, 43,664 reads and three writes.

Re-audit offline after any code, dependency, schema, binding or ledger change.
Migration names cannot detect edits to an existing migration.
Keep the same release throughout and retire old Workers before switching.

## Public offline operator

Run `cargo build --example operator` in this fixture, then
`node operator.mjs "$(command -v wrangler)"`. The test uses persistent local
D1 state and the [Laravel commands](../../../README.md#manage-logical-d1-tables).
A prepared Worker restarted successfully after each move from two through
five shards. In a separate run with 30,000 six-digit IDs on 100 shards,
expanding to 101 moved 306 records. The command took 16–32 seconds in
three local runs. That includes provisioning, verification and config updates,
excludes the separate compatibility check and restart, and uses an ID-only
schema. After restart the Worker returned all 30,000 IDs.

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
The initial 100-shard audit and setup read 161,771 rows and wrote five.
These figures exclude serving traffic, seeding and independent assertions.

**Request cost.** Each coordinated request reserves and releases a row
in the directory, even for a read. A warm lookup on 100 shards went from
11 to 13 calls, 63 to 67 rows read and zero to two written. A deep page
during copy used 1,162 calls, read 118,901 rows and wrote two. Startup and wait costs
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
