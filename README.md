# Laravel Rust on Cloudflare Workers

> [!WARNING]
> This is an experimental, independent integration for Laravel Rust. It
> supports Laravel Rust `0.7.0`. Setup pins the Workers framework fork for the native and Wasm builds.

Run an existing Laravel Rust app on Cloudflare Workers with the same routes, models,
and schema migrations you use on a native server. See the [compatibility tenets](COMPATIBILITY.md).

## Upgrading from Laravel Rust 0.3

Applications staying on Laravel Rust 0.3 can keep [adapter v0.4.0](https://github.com/bosunski/laravel-workers-adapter/tree/v0.4.0).
Before moving to 0.7, follow the [framework upgrade guide](https://github.com/laravel/rust-framework/blob/v0.7.0/docs/upgrade.md).
Check inferred table names and preserve the exact bytes of existing text keys.
The framework now formats ULIDs in lowercase. Changing the case of a stored ID
can send a lookup to a different shard.

For prepared layouts, stop traffic and run `workers:d1:prepare --offline --retire`
with the old release first. Update the adapter dependencies and Vite plugin to
`v0.5.0`, set the framework patch in Cargo.toml to
`becc55783225f99838007d43c4041897905982b6`, and refresh both lockfiles.
The `buckets-v1` layout stays the same. Run migrations and repeat the preparation
audit before serving a prepared layout again.

## Run the official Inertia starter

Start in the root of a working Laravel Rust React Inertia starter with Rust 1.99
(via rustup), Cargo, Node.js 24, and npm. Install the adapter with its console commands:

```sh
cargo add laravel-workers --git https://github.com/bosunski/laravel-workers-adapter --tag v0.5.0 --features commands
```

In `src/main.rs`, register the command provider before `.run()`:

```rust
app::configure()
    .with_providers(|providers| {
        providers.add(laravel_workers::WorkersCommands);
    })
    .run()
```

Set up the Worker and serve it locally:

```sh
cargo run -- workers:setup --name my-app
cargo run -- workers:dev
```

Open <http://localhost:8787/> to see the starter rendered by the Worker. Local
development uses Wrangler's simulated bindings. The first run creates an
`APP_KEY` in the ignored `.dev.vars` file if the file is absent.

To preview setup, add `--dry-run` to `workers:setup`. To check the Laravel
version, Worker entry, and Wrangler config, run `cargo run -- workers:doctor`.
The Laravel CLI can also run these commands as `laravel workers:setup` and
`laravel workers:dev`.

## What setup changes

| File | What changes |
| --- | --- |
| `Cargo.toml`, `Cargo.lock` | Native and Wasm builds share one package, lockfile, and framework revision. Target-specific dependencies keep native drivers available to the server. |
| `src/lib.rs` | Setup adds the Wasm-only `worker_entry!(crate::configure())`. Other Laravel apps need to export their application builder as `crate::configure()`. |
| `wrangler.jsonc` | Setup writes the Worker name, build command, and bindings. It serves static assets from `public/` when that directory exists. |
| `vite.config.ts`, `package.json`, `package-lock.json`, Inertia middleware | On the official React starter, setup installs the matching Vite plugin and connects its SSR renderer to Laravel. |
| `rust-toolchain.toml`, `.gitignore` | Setup creates a toolchain file if needed and ignores Worker build output, local Wrangler state, and local secrets. If you maintain your own toolchain file, include the `wasm32-unknown-unknown` target. |

On the official starter, setup enables `vite`, `inertia-ssr`, and `d1-database`.
The Worker uses local D1 as `DB`. The native server keeps its own database
configuration. Both read `database/migrations/`. Outbound Laravel HTTP requests use the
Workers Fetch transport on the Worker.

Wrangler invokes `cargo run -- workers:build`. The starter’s browser assets go
in `public/build/`. The generated Worker entry and bundles live under `target/workers/`:

```text
target/workers/
├── entry.mjs    # Local Durable Object and Workflow exports
├── ssr/         # Inertia renderer and Vite tags
└── build/       # Wasm and the workers-rs shim
```

## Deploy

From the app root, sign in with `npx wrangler@4.170.0 login`. For the official
starter, create a Cloudflare D1 database or select an existing one. Set
`database_name` and `database_id` on the existing `DB` binding in
`wrangler.jsonc`. Provision any additional resources your bindings reference.
[Cloudflare D1 setup](https://developers.cloudflare.com/d1/get-started/)

Check the production bundle locally:

```sh
npx wrangler@4.170.0 deploy --dry-run
```

For a new deployment, generate a production Laravel key with
`cargo run -- key:generate --show` and enter it at the secret prompt below.
For an existing deployment, retain its production key so Laravel can decrypt
existing values. Then deploy:

```sh
npx wrangler@4.170.0 secret put APP_KEY
npx wrangler@4.170.0 deploy
```

The default entry applies pending D1 migrations on the first Laravel request.
Moving existing production records is a separate operation.
[Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

## Add an integration

**On first setup**, pass the optional features together. For example, this adds
broadcasting, workflows, and SQLite-backed Durable Objects to the starter:

```sh
cargo run -- workers:setup --name my-app --adapter-features broadcasting,workflows,do-database
```

**After setup**, edit the features on `laravel-workers` under
`[target.'cfg(target_arch = "wasm32")'.dependencies]` in `Cargo.toml` and add
the corresponding bindings to the root `wrangler.jsonc`. Rerunning setup
preserves the existing Wasm adapter dependency and Wrangler config. For an
existing `workers/Cargo.toml` layout, setup expects you to move custom
dependencies and bindings to the app root first.

| Integration | Worker wiring |
| --- | --- |
| [Inertia SSR](#inertia-server-rendering) | The official starter gets the renderer and embedded views during setup. |
| [D1](#d1-and-sqlite) | `d1-database` maps `DB` to the primary Laravel connection `d1`. |
| [Durable Objects](#durable-objects-with-http-and-rpc) | `do-database` exposes object-local SQLite through Laravel. Declare each class and binding in Wrangler. |
| [Broadcasting](#broadcasting) | `broadcasting` maps the `workers` connection to `LIVE` for `rooms.` channels. |
| [Workflows](#workflows) | `workflows` dispatches registered handlers through `LARAVEL_WORKFLOWS`. |
| [R2](#r2-storage), [email](#email), [queues](#queues-and-cron) | Register your disk, mail transport, or queue connection with the matching adapter feature and Cloudflare binding. |
| [Telemetry](#telemetry) | `telemetry` exports request spans to an HTTP/JSON OTLP collector. |

### Inertia server rendering

On the official React starter, `workers:build` builds the browser assets and
the bundled renderer before compiling Wasm. Set `INERTIA_SSR=false` to use
client rendering. The default Worker entry embeds `resources/views`. Override
it with `worker_entry!(crate::configure(), views = "resources/templates")`.

For a custom Vite frontend, install the plugin matching the adapter release:

```sh
npm install --save-dev https://codeload.github.com/bosunski/laravel-workers-adapter/tar.gz/v0.5.0
```

Replace the Inertia plugin in your Vite plugins list with `workersInertia()`
imported from `laravel-workers-vite`. Keep your other plugins. In the
starter’s Inertia middleware, the Wasm hooks come from:

```rust
#[cfg(target_arch = "wasm32")]
laravel_workers::inertia_starter!();
```

Setup leaves unrecognized Vite and middleware code for you to integrate. If
your middleware already defines the root view, version, or renderer, use the
[macro implementation](src/runtime/views/inertia.rs) to combine those hooks.
Outside the detected React starter, build the browser assets and run the SSR
build with `--ssr --mode workers-ssr` before compiling the Worker. See the
[Vite plugin](vite/index.mjs) for Vue and Svelte renderer options.

### D1 and SQLite

Keep one migration catalog in `database/migrations/`. The starter already
registers it with Laravel. An ordinary migration runs on the primary database:

```rust
// database/migrations/2026_12_08_000000_create_labels.rs
use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema().create("labels", |table| {
        table.string("key").primary();
    }).await
}
```

To target a Durable Object, put its migration in the same directory and name
the Laravel connection declared by the object:

```rust
// database/migrations/2026_12_08_000001_create_read_messages.rs
use laravel::db::Transaction;

#[laravel::db::migration(connection = "inbox")]
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema().create("read_messages", |table| {
        table.string("id").primary();
    }).await
}
```

Pass the same catalog to each object. Each database tracks its own applied
migrations. The default Worker entry reuses a successful D1 migration check
within an isolate. Each migration's schema changes and ledger entry commit in
one D1 batch. Reads or raw queries inside a migration, schema changes that
require inspecting the table, and interactive transactions need a native
connection. To commit several writes together on D1 or object SQLite, use
`execute_sqlite_batch`. [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

The starter uses cookie sessions on Workers. For database sessions, include
Laravel’s sessions table in the catalog and add `.database_sessions("d1")`
after `.d1("d1", "DB")?` in a [custom entry](#customize-the-worker-entry).

#### Logical D1 tables

The starter can map one named Laravel connection to a table spread across
multiple D1 databases. Give the model and its migration the same connection
name. Configure `D1_TABLE_SHARDS` as an object in Wrangler's `vars`, for example

```json
{
    "routing": "buckets-v1",
    "connection": "post_store",
    "table": "posts",
    "key": "id",
    "directory": "DIRECTORY",
    "bindings": ["DB_01", "DB_02"]
}
```

Keep the primary `DB` binding. Use a dedicated directory and at least two
fresh data databases. Use identical table definitions, a single binary text
primary key and no application triggers. Each migration must target the named
connection. Keep the published binding list in its exact order.

```rust
let page = Post::query()
    .filter(Post::priority.ge(2))
    .order_by(Post::priority.desc())
    .order_by(Post::id.asc())
    .paginate(20)
    .await?;
```

- `all()` and unbounded reads buffer matches across shards. Select the key
  and any sort columns. Supported filters include grouped comparisons,
  null checks, `IN`, ranges and text searches. Joins, grouping and arbitrary
  expressions are unsupported. Full reads reject duplicate matching IDs.
- `count()` sums one aggregate row per shard, then applies any offset and
  limit once. D1 still checks matching keys for invalid types. Counts and
  paginator totals include every physical match, so duplicate IDs introduced
  outside the adapter can inflate them. A scalar count cannot detect those
  duplicates.
- Ordering and pagination require default SQLite collations and numeric
  sort values within JavaScript's safe range. Limits and offsets apply
  globally. The key breaks ties and supplies a default page order. For
  `cursor_paginate()`, use a unique order of non-null columns including the
  key. Laravel builds the cursor from the query's order.
- A limited read fetches at most the requested number of models per shard,
  including Laravel's extra lookahead row for simple and cursor pages.
  For deep offsets the adapter samples the sort columns and key, skips
  blocks of rows and reuses the other shards’ samples. It finishes with
  at most 16 buffered sort tuples per shard, then loads the page.
  Worker memory scales with page size and shard count, independent of
  the offset. D1 can still scan or sort many rows per probe. Index the
  filter and order columns and prefer cursors for long traversals.
- Pages reject duplicate IDs among the rows merged for the page. A duplicate
  outside those candidates can inflate totals or shift page boundaries.
  After external writes or restores, use an unfiltered full read to check
  all IDs on a static table that fits in memory. A cursor walk can miss
  equal keys on opposite sides of a page boundary.
- Use one explicit text ID per insert or exact key equality for an update
  or delete. Updates accept bound non-key assignments. Mutating inbound
  foreign-key actions for that operation are rejected. Secondary uniqueness
  and foreign keys are local to each database.

There is no cross-shard transaction or snapshot. Separate statements can
observe different data, including the count and page reads in `paginate()`.

**Storage format.** The directory and first shard both record `buckets-v1`,
the original shard count, each published size and the ordered identities.
The adapter hashes the exact UTF-8 bytes of each ID with 32-bit FNV-1a,
modulo 16,384. Initial owners get buckets round-robin in ascending order.
For each appended database, divide the bucket count evenly, giving one
extra to each of the first remainder shards. Each donor keeps its prefix
up to that quota. The new shard receives the suffixes in donor order.
Only its share moves. Never expand by editing the binding list.

Point operations verify the publication and physical generation. Each
write checks the generation in its SQL statement. A lost acknowledgement
can mean the write succeeded. Read back the ID before retrying. Use only
adapter writes. Stop traffic after any restore until ownership and contents
have been independently checked. Generation checks cannot detect lost rows
within the same generation.

The earlier experimental per-record and unversioned formats cannot be
adopted by changing configuration. Keep those deployments on their original
code until exported and verified on fresh databases. The separate
`ShardedD1` partition API and ordinary `DB` connection are unchanged.

**Transactional counts.** After the integer column exists, drain traffic,
add `"totals": {"column":"priority","minimum":2,"install":true}` to
`D1_TABLE_SHARDS` and boot the ordinary Worker once. Remove `install`
before serving. Each database creates the counter, three triggers and
initial totals in a single batch. Retry incomplete installation with the
same settings. All-row counts and the exact bound predicate `priority >= 2`
read the counters. Other filters still scan. Direct writes, trigger changes
and threshold changes require a separate offline audit and rebuild.

**Prepared startup.** Ordinary boot applies migrations and checks all
bindings. A prepared manifest pins the audited schema, migration ledger,
revision and owner. Boot checks the compiled migration names and reference
shard without running migrations. Other shards are checked as queries reach
them. Re-audit offline after any code, dependency, schema, binding or ledger
change. Migration names cannot detect edits to an existing migration.

See the [local workerd measurements](tests/fixtures/worker-d1/COMPARISON.md)
for request costs and limits of the coordinated cutover tests.

#### Manage logical D1 tables

Use the app's native Laravel console and the same migration catalog as the
Worker. First boot the ordinary Worker once on fresh databases, check that
the named migrations succeeded and finish any totals installation. The
commands expect top-level JSONC configuration with explicit, distinct
database UUIDs for `DB`, the directory and all shards. Use dedicated shards
with one application table, ordinary indexes, and no foreign keys, hidden
columns or additional triggers. Use a single operator from one checkout.

**Before changing anything**, stop the Worker, scheduled tasks, consumers
and all other access. Back up the directory, every shard, configuration and
code together. Keep them offline until verification and restart are complete.
`--offline` acknowledges that you have done this. The command cannot stop
traffic or coordinate other hosts.

```sh
cargo run -- workers:d1:upgrade
cargo run -- workers:d1:prepare --offline
cargo run -- workers:d1:expand --offline --shards=3
cargo run -- workers:d1:upgrade
cargo run -- workers:dev
```

- `upgrade` is a read-only compatibility check in this release. It verifies
  both publications, physical identities, schema, migration names, counters,
  routing and any active preparation. It never adopts a prototype or moves
  data. Missing, unknown and conflicting layouts fail closed. Export older
  experimental deployments using their original code, then import into a
  fresh, verified v1 installation.
- `prepare` is optional. It audits all shards and writes a new revision to
  the directory and config. Run `workers:d1:prepare --offline --retire`
  with the current release **before** changing the schema or catalog.
  Restart in ordinary mode for migrations and prepare again afterwards.
- `expand` adds exactly one binding, such as `DB_03`. Repeat with
  `--shards=4`, then `--shards=5` as needed. The command runs the named,
  schema-only migrations in private in-memory SQLite. Their resulting
  table and index SQL must match the published shards exactly. It installs
  that schema and the verified ledger on an empty destination. It fences
  old writes, copies moving rows, checks typed row digests, removes verified
  originals, rechecks both sides and publishes the next layout. Prepared
  configurations receive a new revision. Shrinking is unsupported.

These checks scan all data. Expansion makes multiple passes even if only
a small share moves. Use UTF-8 text keys and SQLite integer, text, blob or
NULL values. Encoded rows must be under 80,000 bytes including SQL syntax
and hex encoding. Check [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
and allow for query costs, maintenance time and space for both copies.

**Local use.** The default is Wrangler's local state. Pass `--persist-to`
with the same directory as `wrangler dev` for custom state. The first
mutating command copies `wrangler.jsonc` to `wrangler.local.jsonc`. Further
local commands and `workers:dev` use that copy. Deployment configuration
stays separate. Keep the local file ignored and sync unrelated changes
manually. With `--config custom.jsonc`, use the resulting
`custom.local.jsonc` explicitly in Wrangler. To reset a disposable test,
stop all processes and archive the local config **together with** the
corresponding local persistence directory. Start with fresh local state.
Never remove only the config or reset an interrupted operation.

**Remote use.** Pass `--remote` to each D1 command and select the deployment
config with `--config` if needed. Set its `account_id`, the matching
`CLOUDFLARE_ACCOUNT_ID` and an appropriately scoped `CLOUDFLARE_API_TOKEN`
in the environment. Avoid preview IDs and environment overrides. Expansion
uses Wrangler to create a database and the D1 HTTP API for SQL. It changes
the selected config on disk. Review the diff, run the remote compatibility
check and deploy the matching Worker separately before resuming traffic.
Remote transport is tested against a local stub. Rehearse on isolated
databases before relying on it.

**Recovery.** Keep traffic stopped. Preserve the private
`.wrangler/laravel-d1.json` checkpoint beside the config, including after
a lost response. Retry the same command from the same directory with the
same options, code and config. The operator checks the original plan,
recovers a newly created database by name and resumes the interrupted phase.
Once active it never replays the copy. If the checkpoint is missing or the
checks disagree, inspect the databases offline. To roll back, restore the
entire coordinated backup and matching release, verify all records and
account for any later writes before reopening. Reverting just the config
or Worker cannot undo a cutover. No database is automatically dropped.

### Durable Objects with HTTP and RPC

Enable `do-database`. First setup with this feature also adds
`wasm-bindgen = "0.2"` to the Wasm dependencies. Include it when configuring
the feature by hand.

#### Declare a class

In `src/app.rs`, make the starter’s existing migration catalog visible to the
object module:

```rust
laravel::db::migrations!(pub(crate) fn migrations = "database/migrations");
```

Declare `#[cfg(target_arch = "wasm32")] mod objects;` in `src/lib.rs`. In
`src/objects.rs`, use the `inbox` connection from the migration above:

```rust
use crate::app::migrations;
use laravel::db::{table, values};
use laravel::foundation::ApplicationBuilder;
use worker::Env;

fn inbox_app(env: &Env, origin: &str) -> worker::Result<ApplicationBuilder> {
    laravel_workers::starter::configure(laravel::Application::configure(), env, origin)
}

laravel_workers::durable_object! {
    pub WorkspaceInbox {
        binding: "WORKSPACE_INBOXES",
        connection: "inbox",
        migrations: migrations,
        configure: inbox_app,
        rpc {
            async fn mark_read(message_id: String) -> laravel::Result<bool> {
                let inserted = table("read_messages")
                    .connection("inbox")
                    .insert_or_ignore(values! { id: message_id })
                    .await?;
                Ok(inserted == 1)
            }
        }
    }
}
```

#### Bind and export the class

In `wrangler.jsonc`, bind the class and declare its SQLite migration.
Use the next migration tag if the Worker already has one.

```jsonc
{
  "main": "target/workers/entry.mjs",
  "durable_objects": {
    "bindings": [
      { "name": "WORKSPACE_INBOXES", "class_name": "WorkspaceInbox" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["WorkspaceInbox"] }
  ]
}
```

The scaffolded build reads local class names from `wrangler.jsonc` and generates
`target/workers/entry.mjs`. Multiple bindings can share a class. A binding with `script_name`
belongs to another Worker.

#### Call the object

```rust
let inbox = WorkspaceInbox::stub(&env, workspace_id)?;
let changed = inbox.mark_read(message_id).await?;
```

RPC runs in the object's Laravel application scope. It serializes arguments
and results with Serde. Authorize RPC calls in the handler because HTTP
middleware does not run there.

If a Laravel route forwards to the object, extract its route parameter and
call `WorkspaceInbox::forward(name, request)` from the forwarding
middleware. Register the corresponding routes as web routes inside the
object if they need Laravel's session and CSRF middleware.

### R2 storage

Enable `r2-storage` and bind your bucket in `wrangler.jsonc`:

```jsonc
"r2_buckets": [{ "binding": "UPLOADS", "bucket_name": "my-uploads" }]
```

Register the binding as the `uploads` disk using the [custom entry below](#customize-the-worker-entry).
Application code writes through the Laravel disk:

```rust
laravel::storage::disk("uploads")?.put("reports/latest.csv", report_csv).await?;
```

### Email

Send through Laravel, selecting the mailer configured for Workers.

```rust
laravel::mail::to(recipient)
    .mailer("workers")
    .send(mailable)
    .await?;
```

Enable `email`, bind Cloudflare Email Sending as `MAIL`, and register
`WorkersMail::new(env.send_email("MAIL")?)` as the transport for the
[custom Laravel mailer](https://laravel.com/rust/docs/mail) named `workers`.

Send one mailable per To recipient. The binding transport rejects Cc, Bcc,
and provider tags.

### Queues and Cron

#### Queue jobs

Dispatch your [Laravel job](https://laravel.com/rust/docs/queues#dispatching-jobs)
as usual. The registered driver sets Cloudflare Queues as the default connection.

```rust
GenerateReport { report_id }.dispatch().await?;
```

Enable `queues` and point both Wrangler entries at your queue.

```jsonc
"queues": {
  "producers": [{ "binding": "JOBS", "queue": "my-jobs" }],
  "consumers": [{ "queue": "my-jobs" }]
}
```

In the [custom entry](#customize-the-worker-entry), add this mapping to the same bindings builder before `.finish()`:

```rust
.queue("workers", "JOBS", "my-jobs".into())?
```

In your `#[worker::event(queue)]` handler, boot Laravel, then call
`laravel_workers::queue::consume(&app, "workers", batch).await` with the
incoming `MessageBatch<String>`. Use the same Laravel connection name so
the consumer dispatches jobs through the registered driver.

#### Run scheduled tasks

Cloudflare ticks every minute. Laravel decides which tasks are due.

```jsonc
// wrangler.jsonc
"triggers": { "crons": ["* * * * *"] }
```

Add `wasm-bindgen = "0.2"` to the Wasm dependencies and export this handler in a Wasm-only module alongside the fetch entry. Register your existing Laravel async task
with `schedule.call` and reuse the app's normal builder.

```rust
use worker::{Env, ScheduledEvent};

laravel_workers::scheduled_event!(tick);

async fn tick(event: ScheduledEvent, env: Env) -> worker::Result<()> {
    let app = laravel_workers::starter::configure(
        crate::configure(),
        &env,
        "https://app.example",
    )?;
    let app = app.with_schedule(|schedule, _| {
        schedule.call(crate::actions::refresh_catalog).hourly();
    });

    laravel_workers::schedule::scheduled(app, event).await
}
```

Set `APP_URL` to your public URL if a task generates links. For D1, register
the connection on the builder and replace the final call with
`D1Migrations::new("d1").scheduled(app, event).await` so migrations run before
the task. [Laravel scheduling](https://laravel.com/rust/docs/scheduling)

### Broadcasting

#### Publish a Laravel event

Select the adapter-backed `workers` connection when broadcasting an event.

```rust
laravel::broadcast::event(ReportReady { report_id })
    .via("workers")
    .await?;
```

#### Register a connection and authorize subscriptions

First setup with `broadcasting` binds `LaravelBroadcastChannel` as `LIVE` and
adds its SQLite class migration. When enabling it later, add the same Durable
Object binding and a new `new_sqlite_classes` migration in Wrangler. The
provider maps `workers` to `LIVE` for channels prefixed with `rooms.`.
For a different binding or channel prefix, override the mapping in
your Worker entry.

```rust
.broadcast("workers", "CHAT", "teams.")?
```

In your Laravel GET route, authorize membership before forwarding the upgrade.
For `private-rooms.red`, the authorized suffix is `red`.

```rust
laravel_workers::broadcast::subscribe(request, "LIVE", &authorized_suffix).await
```

To support sender exclusion, use `subscribe_with_socket_id(request, "LIVE",
&authorized_suffix, &socket_id)` with a trusted, app-assigned Laravel socket
ID such as `123.456`. The receiver retains that ID when idle connections
hibernate. Both subscription helpers check the upgrade and same-origin header.

Set the optional Wrangler variable `BROADCAST_PRESENCE_EVENT` to an event
name such as `room.presence` to send open connection counts on join and
leave. Keep the receiver’s `POST /broadcast` endpoint internal to the namespace.

### Workflows

Write the handler with Laravel's `#[workflow]` and `Run::step_with`.
Cloudflare owns run creation and signals, so use the adapter's
[start and signal helpers](#start-and-signal-a-run) for those
operations. Laravel's queue-backed workflow start API does not start a
Cloudflare run.

#### Start and signal a run

The `workflows` setup feature exposes workflows registered by `#[workflow]`
in the compiled app, including private handler types. Use the same UUID
for a run and its signals. Generate a distinct UUID for each logical run
across all workflow types on the shared binding. A retry with the same ID
reuses that instance.

```rust
use laravel_workers::workflow::{ensure_registered, signal};

ensure_registered::<Followup>(&env, run_id, input).await?;
signal(&env, "LARAVEL_WORKFLOWS", run_id, "acknowledged", payload).await?;
```

When enabling workflows after setup, add the shared binding to `wrangler.jsonc`:

```jsonc
"workflows": [{ "binding": "LARAVEL_WORKFLOWS", "name": "my-app-workflows", "class_name": "LaravelWorkflow" }]
```

The next build picks up each compiled `#[workflow]` declaration. For independently
named Workflow classes, see the [custom entry generator](build-support/src/entrypoint.rs)
and [two-workflow example](tests/fixtures/worker-workflows/).

### Telemetry

Enable `telemetry` in a custom fetch handler. The exporter below accepts an application builder and owns HTTP dispatch. For D1, call [`D1Migrations::ensure`](src/runtime/database/d1.rs) with a builder configured for the same database before handing the request to the exporter. Configure `OTLP_ENDPOINT` as a Worker variable pointing to
your HTTP/JSON traces endpoint, and store its token as `OTLP_TOKEN`.

```rust
let exporter = laravel_workers::telemetry::WorkersTelemetry::new(
    env.var("OTLP_ENDPOINT")?.to_string(),
    format!("Bearer {}", env.secret("OTLP_TOKEN")?.to_string()),
    "my-app".into(),
);

exporter.fetch(app, request, env, context).await?.try_into()
```

Request spans stay open until the response finishes. Wrap queue processing
with [`WorkersTelemetry::trace`](src/runtime/telemetry/mod.rs) to continue
traces from job payloads. Application logs use the Worker runtime's logs.

## Customize the Worker entry

Use a custom fetch handler when your app needs request-time wiring such as an R2
disk. The following example extends the official Inertia starter with the
[`UPLOADS` bucket](#r2-storage), keeping its embedded views, Worker environment,
and automatic D1 migrations.

In `src/lib.rs`, replace the generated `worker_entry!` invocation and its
`#[cfg]` attribute with:

```rust
#[cfg(target_arch = "wasm32")]
#[path = "../workers/entry.rs"]
mod workers_entry;
```

Add `workers/entry.rs` to `build.watch_dir` in the root `wrangler.jsonc`.
Create the handler in that file:

```rust
use std::rc::Rc;

use laravel_workers::{WorkerBindings, database::D1Migrations, starter};
use worker::{Context, Env, HttpRequest, Response, event};

thread_local! {
    static MIGRATIONS: Rc<D1Migrations> = Rc::new(D1Migrations::new("d1"));
}

#[event(fetch)]
async fn fetch(request: HttpRequest, env: Env, _: Context) -> worker::Result<Response> {
    let origin = starter::request_origin(&request)?;
    let app = laravel_workers::vite_views!(crate::configure(), "resources/views");
    let app = starter::configure(app, &env, &origin)?;
    let app = WorkerBindings::new(app, &env)
        .d1("d1", "DB")?
        .r2_disk("uploads", "UPLOADS", 25 * 1024 * 1024)?
        .finish();

    MIGRATIONS.with(Rc::clone).fetch(app, request, env).await?.try_into()
}
```

The disk caps each write at 25 MiB. Add further bindings to the same builder
before `.finish()`. For a lower-level implementation, see the adapter’s
[default fetch handler](src/runtime/starter.rs) and [binding methods](src/runtime/bindings.rs).

## Contributing

Report Workers compatibility issues in the [adapter issue tracker](https://github.com/bosunski/laravel-workers-adapter/issues).
See the [release guide](RELEASING.md) for the local compatibility checks and release process.
