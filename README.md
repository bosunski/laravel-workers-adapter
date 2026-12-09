# Laravel Rust on Cloudflare Workers

> [!WARNING]
> This is an experimental, independent integration for Laravel Rust. It
> supports Laravel Rust `0.3.0` and uses the maintained `workers-v0.3.0.2`
> framework fork for Wasm builds.

`laravel-workers` runs an existing Laravel Rust app on Cloudflare Workers.
Incoming requests go through your app's Laravel router.

## Add Workers to an existing app

You need a Laravel Rust 0.3.0 app from crates.io that already runs natively,
[rustup](https://rustup.rs/), Node.js 24 with npm, and the
[Laravel CLI](https://laravel.com/rust/docs/installation#installing-the-laravel-cli).
Check that `laravel --version` prints `Laravel CLI` followed by a version.

### Install the adapter

From the directory containing the app's `Cargo.toml`, add the adapter with
native console commands enabled.

```sh
cargo add laravel-workers --git https://github.com/bosunski/laravel-workers-adapter --tag v0.2.0 --features commands
```

The Worker uses the adapter revision from your app's `Cargo.lock`. [Tagged releases](https://github.com/bosunski/laravel-workers-adapter/releases)

### Register the service provider

The generated Worker calls your app's `configure()` to reuse its routes and
middleware. If `configure()` lives in `src/app.rs`, export it from `src/lib.rs`.

```rust
// src/lib.rs
pub use app::configure;
```

In `configure()`, register the adapter's CLI commands on the existing builder.
The guard keeps the console provider out of the Wasm build.

```rust
let application = Application::configure();

#[cfg(not(target_arch = "wasm32"))]
let application = application.with_providers(|providers| {
    providers.add(laravel_workers::WorkersCommands);
});
```

If you already have a provider closure shared by both targets, add this inside it.

```rust
#[cfg(not(target_arch = "wasm32"))]
providers.add(laravel_workers::WorkersCommands);
```

### Generate the Worker files

Check the Laravel version and preview the edits.

```sh
laravel workers:doctor
laravel workers:setup --name my-app --dry-run
```

On a fresh app, doctor reports both files as `missing`. The preview lists
what setup will create or keep.

```sh
laravel workers:setup --name my-app
```

| File | Purpose |
| --- | --- |
| `workers/Cargo.toml` | Dependencies and release settings for the Wasm build. |
| `workers/wrangler.jsonc` | Worker name, assets, and Cloudflare bindings. |
| `workers/entry.rs` | Passes incoming requests to Laravel. |
| `workers/rust-toolchain.toml` and `workers/.gitignore` | Pin Rust 1.99.0 and the Wasm target, and ignore local tools, secrets, and build output. |

Setup registers the Wasm module in `src/lib.rs` and keeps generated files on reruns.

The generated manifest keeps Laravel’s default view features unless the app disables
them, omits the native allocator `mimalloc`, and selects Wasm-compatible Tokio
features. Review any other app dependencies that require a native runtime.

For an existing Worker, apply these size settings in `workers/Cargo.toml`:

```toml
[profile.release]
opt-level = "z"
lto = true
codegen-units = 1
strip = "debuginfo"

[package.metadata.wasm-pack.profile.release]
wasm-opt = ["-Oz", "--strip-debug", "--strip-producers"]
```

From `workers/`, run `wrangler deploy --dry-run` with worker-build on PATH to
measure the bundle. Cloudflare’s [Worker size limit](https://developers.cloudflare.com/workers/platform/limits/#worker-size)
is 64 MiB uncompressed on Free and Paid.

#### Add an integration

To enable R2 as part of setup, run this in place of the setup command above.

```sh
laravel workers:setup --name my-app --adapter-features r2-storage
```

If you already ran setup, add `"r2-storage"` to the `features` list on the
existing `laravel-workers` dependency in `workers/Cargo.toml`. If it has no
list, add `features = ["r2-storage"]`. Keep the existing revision. Then configure the [R2 binding and disk](#r2-storage).

#### Static assets

Setup adds an assets binding if `public/` exists. To serve assets later,
build your frontend into `public/` and add this to `workers/wrangler.jsonc`.

```jsonc
"assets": { "directory": "../public" }
```

Wrangler resolves the path from `workers/wrangler.jsonc`. Remove an old
`assets` entry from an API-only app that has no `public/` directory.

### Run locally

```sh
laravel workers:dev
```

The command runs Wrangler 4.170.0 through `npx`. If needed, it installs
worker-build 0.9.0 into `workers/.tools/` and puts it on Wrangler's PATH.
The local `APP_KEY` lives in the ignored `workers/.dev.vars`, so it survives
restarts.

In another terminal, check a route your app already serves. Replace
`/health` and the port with your route and the port Wrangler prints.

```sh
curl -i http://localhost:8787/health
```

Expect HTTP 200 and your usual route response. If you run Laravel commands
through Cargo, use `cargo run -- workers:dev` from the app root.

### Upgrade from Laravel 0.2

This example upgrades a Laravel Rust 0.2.0 app from adapter v0.1.0 to v0.2.0.
Its Worker maps the Laravel connection `d1` to a custom Wrangler binding named
`CATALOG_DB`. The app tracks both Cargo lockfiles.

1. In the app’s `Cargo.toml`, update `laravel-rust` to `=0.3.0` and the
   `laravel-workers` Git tag to `v0.2.0`. Keep your existing features.
2. In `workers/Cargo.toml`, update the two dependency revisions.

   | Dependency | v0.1.0 revision | v0.2.0 revision |
   | --- | --- | --- |
   | `laravel-workers` | `9734d7a6` | `1508e25618d1a5b65ed52cb8cd8917ea2dd59c8e` |
   | `laravel-rust` | `e12840b7` | `4fda2a024ec7f4879f8297ffda93fb49168e3f8a` |

3. From the app root, run `cargo run -- workers:dev` and request a route that
   uses D1. Cargo refreshes the app lockfile when it builds the command and
   the Worker lockfile when Wrangler builds the Worker.

After the upgrade, the route could still read the row saved through `CATALOG_DB`.
The binding in `workers/wrangler.jsonc` and its mapping in `workers/entry.rs`
carried over. Only the manifests and their lockfiles changed.

```console
$ git diff --name-only
Cargo.lock
Cargo.toml
workers/Cargo.lock
workers/Cargo.toml
```

Rerunning `workers:setup` keeps existing Worker files. To adopt the new Wasm
size settings as well, merge the [release settings](#generate-the-worker-files)
into `workers/Cargo.toml`. Apps staying on Laravel Rust 0.2.0 can use
[adapter v0.1.0](https://github.com/bosunski/laravel-workers-adapter/releases/tag/v0.1.0).

### Next steps

- Map your app's Laravel connections to [Cloudflare integrations](#integrations).
- Add [Inertia server rendering](#inertia-server-rendering) if your app uses Inertia.
- Use [manual Worker setup](#manual-worker-setup) if you already have a Wrangler project.

## Integrations

Enable the Cargo features your app uses on the `laravel-workers` dependency in
`workers/Cargo.toml`. Examples that use `WorkerBindings` extend the builder in
`workers/entry.rs`. Match their binding names to `workers/wrangler.jsonc`.

| Integration | App code | Worker wiring |
| --- | --- | --- |
| [D1 and SQLite](#d1-and-sqlite) | Laravel models, query builder, and migrations | `d1-database` binds D1 as a Laravel database connection. |
| [Durable Object SQLite](#durable-objects-with-http-and-rpc) | Laravel models and queries inside the object. App callers use its typed RPC or HTTP client. | `do-database` opens the object's SQLite as a Laravel connection. |
| [R2 storage](#r2-storage) | `laravel::storage::disk("uploads")` | `r2-storage` registers R2 as a Laravel filesystem disk. |
| [Email](#email) | Laravel mailables and `mail::to(...).send(...)` | `email` supplies a Laravel mail transport backed by Email Sending. |
| [Queues](#queues-and-cron) | Laravel jobs and `.dispatch()` | `queues` supplies the Laravel driver and hands Cloudflare deliveries to Laravel's job runner. |
| [Broadcasting](#broadcasting) | Laravel broadcast events and `.dispatch()` | `broadcasting` supplies the connection and forwards authorized WebSocket subscriptions to a Durable Object. |
| [Workflows](#workflows) | Laravel `#[workflow]` handlers and `Run` steps. Start runs and deliver events with adapter helpers. | `workflows` connects the Laravel handler to a Cloudflare Workflow entry point. |
| [Inertia](#inertia-server-rendering) | Laravel Inertia middleware and pages | `inertia-ssr` calls the Worker-bundled renderer. |
| [Telemetry](#telemetry) | Laravel spans and application logs | `telemetry` exports spans to an HTTP/JSON OTLP collector. |

### HTTP transport

The adapter uses Workers Fetch for Laravel's [HTTP client](https://laravel.com/rust/docs/http-client).
It sends in-memory bodies, returns redirects to the caller, and cancels
abandoned requests and streams.

Read the raw Worker `Env` from request extensions or the Laravel container.
To use another HTTP client, override it through Laravel service registration
or call `dispatch` with an already configured application.

### Inertia server rendering

The Worker renderer returns `{ head: string[], body: string }` to Laravel.
Inertia falls back to client rendering if SSR fails. [Laravel Inertia guide](https://laravel.com/rust/docs/inertia)

#### Build the browser and SSR bundles

For the Laravel Inertia starter with Vite 8, install the adapter's Vite
package at the revision from your app's `Cargo.lock`. Replace
`<adapter-revision>` with that commit.

```sh
npm install 'git+https://github.com/bosunski/laravel-workers-adapter.git#<adapter-revision>'
```

In `vite.config.ts`, replace the Inertia plugin import and its entry in your
existing plugins list. Keep the rest of the Vite config.

```ts
import { workersInertia } from 'laravel-workers-vite'

// Inside the plugins list, using the mode from your Vite config callback.
workersInertia(mode)
```

React is the default. For Vue or Svelte, pass `"vue"` or `"svelte"` as the
second argument. The plugin uses standard Inertia settings for native builds.

```sh
npm run build
npm run build -- --ssr --mode workers-ssr
```

The browser build supplies the Vite manifest and assets in `public/`. The
SSR build writes `workers/.ssr/render.mjs`, which the Wasm Worker imports.
Run both before compiling the Worker so its browser and server bundles
use the same pages.

#### Use the Laravel Inertia starter

In `workers/Cargo.toml`, enable `inertia-ssr` and `vite` on the adapter
dependency. Add `wasm-bindgen = "0.2"` for the renderer import. Add the same
adapter Git revision under `[build-dependencies]` with `vite-build` enabled.

Call the helper from `workers/build.rs` to embed the Vite asset tags.

```rust
fn main() -> Result<(), Box<dyn std::error::Error>> {
    laravel_workers::vite_build::starter()
}
```

Replace the fetch handler in `workers/entry.rs` with the starter helper to
embed the root view and use the generated asset tags.

```rust
#[worker::event(fetch)]
async fn fetch(
    request: worker::HttpRequest,
    env: worker::Env,
    _: worker::Context,
) -> worker::Result<laravel::axum::response::Response> {
    let app = laravel_workers::vite_views!(crate::configure(), "../resources/views");
    laravel_workers::starter::fetch(app, request, env).await
}
```

Add the starter macro inside your existing `impl inertia::Middleware`. The
macro provides the root view, asset version, and renderer on Wasm.

```rust
#[cfg(target_arch = "wasm32")]
laravel_workers::inertia_starter!();
```

Use the [static assets config](#static-assets) for `public/` and set
`APP_KEY` as a Worker secret when deploying. Set `APP_URL` to override the
request origin or `INERTIA_SSR=false` to disable server rendering.

For custom templates, register
[`WorkersSsr::new(render_page)`](src/runtime/views/inertia.rs) in your
Inertia middleware.

### D1 and SQLite

#### Register D1 in Wrangler and Laravel

Enable `d1-database` and add your database to `workers/wrangler.jsonc`.

```jsonc
"d1_databases": [
  { "binding": "DB", "database_name": "my-app-db", "database_id": "<database-id>" }
]
```

In `workers/entry.rs`, map `DB` to Laravel's default connection, `d1`.
Pass the request through the migration runner so Laravel applies the
schema before serving it.

```rust
use laravel_workers::{WorkerBindings, database::D1Migrations};

// In the existing fetch handler, after configuring the app.
let app = WorkerBindings::new(app, &env).d1("d1", "DB")?.finish();

D1Migrations::new("d1").fetch(app, request, env).await?.try_into()
```

#### Write the migration and query in Laravel

```rust
// database/migrations/2026_12_08_000000_create_labels.rs
use laravel::{Result, db::MigrationPlan};

pub fn migrate(plan: &mut MigrationPlan<'_>) -> Result<()> {
    plan.create("labels", |table| {
        table.string("key").primary();
    })
}
```

To share this migration with native SQLite, enable `database-sqlite` on your
app’s native `laravel-rust` dependency. Add this patch to the native app’s
workspace-root `Cargo.toml` so the app and `WorkersCommands` use the same
framework types. Use the exact revision in your generated Worker manifest.

```toml
[patch.crates-io]
laravel-rust = { git = "https://github.com/bosunski/rust-framework.git", rev = "4fda2a024ec7f4879f8297ffda93fb49168e3f8a" }
```

Declare the catalog in `src/app.rs` and register it once in the shared builder.
Cargo resolves each path from that target’s manifest directory. Both point to
the same migration files.

```rust
#[cfg(not(target_arch = "wasm32"))]
laravel::db::migrations!(fn catalog = "database/migrations");
#[cfg(target_arch = "wasm32")]
laravel::db::migrations!(fn catalog = "../database/migrations");

// In configure():
let app = laravel::Application::configure().with_migrations(catalog());
```

Convert existing D1 migrations to the plan signature above. D1 batches the schema
changes and migration ledger entry together. An async migration that takes a
connection or transaction cannot run in that batch.

```rust
// In a Laravel handler.
let count = laravel::db::table("labels").count().await?;
```

#### Target a Durable Object database

To run a migration on a [Durable Object connection](#declare-a-class),
tag it above `pub fn migrate`. Untagged migrations run on the primary
database. Both use a `MigrationPlan`.

```rust
#[laravel::db::migration(connection = "inbox")]
```

Use the same catalog for the app and object. Each object has its own ledger.

#### Database sessions

Add the [Laravel sessions table](https://github.com/bosunski/rust-framework/blob/4fda2a024ec7f4879f8297ffda93fb49168e3f8a/docs/session.md#the-database-session-table)
to the catalog using `MigrationPlan`. The built-in `session::table!()`
opens an interactive transaction, which D1 does not support.

```rust
let app = WorkerBindings::new(app, &env)
    .d1("d1", "DB")?
    .database_sessions("d1")
    .finish();
```

#### Atomic writes

Run both inserts through the Laravel connection as one batch. If either
fails, SQLite rolls both back.

```rust
use laravel::db::{SqliteCell, SqliteStatement, connection};

connection("d1")?
    .execute_sqlite_batch(
        ["ready", "archived"]
            .map(|key| SqliteStatement {
                sql: "INSERT INTO labels (key) VALUES (?)".into(),
                bindings: vec![SqliteCell::Text(key.into())],
            })
            .into(),
    )
    .await?;
```

A duplicate key fails the batch. An `UPDATE` matching zero rows still
succeeds. D1 and the adapter's Durable Object SQLite connections reject
`begin()` and `transaction()`. Use a database with interactive transactions
when Rust must choose the next statement while the transaction is open.
[D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

### Durable Objects with HTTP and RPC

Enable `do-database` and add a `wasm-bindgen = "0.2"` Worker dependency.
The macro connects each class to Laravel and generates the typed HTTP and
RPC client.

#### Declare a class

```rust
laravel_workers::durable_object! {
    pub WorkspaceInbox {
        binding: "WORKSPACE_INBOXES",
        connection: "inbox",
        migrations: migration_catalog,
        configure: inbox_app,
        rpc {
            async fn mark_read(message_id: String) -> laravel::Result<bool> {
                inbox::mark_read(message_id).await
            }
        }
    }
}
```

The `configure` function takes `(&worker::Env, &str)` and returns
`worker::Result<ApplicationBuilder>`. HTTP supplies the request origin.
RPC supplies `https://durable-object.invalid`, so use a configured public
URL when an RPC needs to generate links. Set `respond: path_to_function,`
after `configure` to customize HTTP response conversion.

#### Bind and export the class

In `workers/wrangler.jsonc`, bind the class and declare its SQLite migration.
Use the next migration tag if the Worker already has one.

```jsonc
{
  "main": "entry.mjs",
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

Generate `entry.mjs` with the [entry point builder](#generate-javascript-class-exports)
or export the class in your own `workers/entry.mjs`. The `exposeClass` call
connects Cloudflare's Durable Object prototype to the Wasm export.

```js
import Worker, { WorkspaceInbox as RustWorkspaceInbox } from './build/worker/shim.mjs';

export default Worker;
export const WorkspaceInbox = RustWorkspaceInbox.exposeClass(RustWorkspaceInbox);
```

#### Call the object

```rust
let inbox = WorkspaceInbox::stub(&env, workspace_id)?;
let response = inbox.fetch(request).await?;
let changed = inbox.mark_read(message_id).await?;
```

RPC runs in the object's Laravel application scope. It serializes arguments
and results with Serde. Authorize RPC calls in the handler because HTTP
middleware does not run there.

If a Laravel route forwards to the object, extract its route parameter and
call `WorkspaceInbox::forward(name, request)` from the forwarding
middleware. Register the corresponding routes as web routes inside the
object if they need Laravel's session and CSRF middleware.

#### Write a custom Durable Object handler

Enable `do-database` and construct a `DurableLaravel` once per SQLite-backed object.
Give it the connection name used by your models and that object's migrations.

```rust
use laravel::db::migrations;
use laravel_workers::durable_database::DurableLaravel;

migrations!(fn timeline_migrations = "timeline-migrations");

// In the object constructor:
let laravel = DurableLaravel::new(state, "timeline", timeline_migrations());
```

- Call `laravel.fetch(builder, request, env).await` from the object's fetch handler. Laravel handles
  routing, middleware, and HTTP responses.
- Call `laravel.scope(builder, env, action).await` from a method exported as a binding RPC. The
  action uses Laravel models and services in the same object. It runs without HTTP middleware, so
  keep the RPC internal or authorize it explicitly. Use your SDK's RPC bridge to expose the method.

Both entry points wait for pending object migrations. Keep existing
migration filenames when adding new migrations.

### R2 storage

App code writes through the [Laravel disk](https://laravel.com/rust/docs/filesystem).

```rust
laravel::storage::disk("uploads")?
    .put("reports/latest.csv", report_csv)
    .await?;
```

Enable `r2-storage`. In `workers/wrangler.jsonc`, point the `UPLOADS` binding
at your bucket.

```jsonc
"r2_buckets": [
  { "binding": "UPLOADS", "bucket_name": "my-uploads" }
]
```

In `workers/entry.rs`, register the binding as the `uploads` disk.

```rust
let app = laravel_workers::WorkerBindings::new(app, &env)
    .r2_disk("uploads", "UPLOADS", 25 * 1024 * 1024)?
    .finish();
```

The last argument caps writes at 25 MiB in this example. The driver uses
multipart writes above 5 MiB. To serve temporary downloads through a Laravel
signed route, attach your signer with
[`R2Storage::with_download_urls`](src/runtime/drivers/r2.rs).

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

Map the `JOBS` binding to the Laravel connection `workers`.

```rust
let app = laravel_workers::WorkerBindings::new(app, &env)
    .queue("workers", "JOBS", "my-jobs".into())?
    .finish();
```

In your `#[worker::event(queue)]` handler, boot Laravel, then call
`laravel_workers::queue::consume(&app, "workers", batch).await` with the
incoming `MessageBatch<String>`. Use the same Laravel connection name so
the consumer dispatches jobs through the registered driver.

#### Run scheduled tasks

Cloudflare ticks every minute. Laravel decides which tasks are due.

```jsonc
// workers/wrangler.jsonc
"triggers": { "crons": ["* * * * *"] }
```

Add `wasm-bindgen = "0.2"` under `[dependencies]` in `workers/Cargo.toml`, then export the Cron
handler in `workers/entry.rs`. Register your existing Laravel async task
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

### Generate JavaScript class exports

Generate the JavaScript module Wrangler loads to keep its class exports
in the Rust build. Enable `entrypoint-build` on the adapter's entry under
`[build-dependencies]` in `workers/Cargo.toml`. In `workers/build.rs`,
generate the exports for the classes you use.

```rust
laravel_workers::entrypoint_build::Entrypoint::new("./build/worker/shim.mjs")
    .durable_object("WorkspaceInbox")
    .broadcast_receiver("LiveChannel", Some("room.presence"))
    .workflow("Followup", "incidents.followup", Some("id"))
    .write(".entry.mjs")?;
```

- Enable `broadcasting` or `workflows` on the build dependency for those exports.
- Set `"main": ".entry.mjs"` in `workers/wrangler.jsonc` and use the same class
  names in its bindings and migrations.
- Add `/.entry.mjs` to `workers/.gitignore` because the build regenerates it.

### Broadcasting

#### Publish a Laravel event

Select the adapter-backed `workers` connection when broadcasting an event.

```rust
laravel::broadcast::event(ReportReady { report_id })
    .via("workers")
    .await?;
```

#### Register a connection and authorize subscriptions

Enable `broadcasting` and bind a receiver Durable Object as `LIVE` in
Wrangler. Register a Laravel connection named `workers` in the Worker entry
point. The prefix identifies the channels the connection serves.

```rust
let app = laravel_workers::WorkerBindings::new(app, &env)
    .broadcast("workers", "LIVE", "rooms.")?
    .finish();
```

In a Laravel GET handler, check membership in the private or presence
channel before forwarding the authorized suffix.

```rust
laravel_workers::broadcast::subscribe(request, "LIVE", &authorized_suffix).await
```

`subscribe` checks the WebSocket upgrade and origin. Your route decides
which channel the user may join.

#### Export the receiver

For a custom entry point, enable `broadcasting` on the build dependency and
call `broadcast_build::write_receiver(".broadcast.mjs")` in `workers/build.rs`.
Export the receiver under its Wrangler class name.

```js
import { broadcastReceiver } from './.broadcast.mjs';

export const LiveChannel = broadcastReceiver({ presenceEvent: 'room.presence' });
```

Keep `POST /broadcast` internal to the namespace. The receiver hibernates
idle WebSockets. `presenceEvent` reports open connection counts on join
and leave. For socket exclusion, supply `socketId(request)` to return the
trusted ID your app assigned to that connection.

### Workflows

Write the handler with Laravel's `#[workflow]` and `Run::step_with`.
Cloudflare owns run creation and signals, so use the adapter's
[`ensure_started` and `signal` helpers](#start-and-signal-a-run) for those
operations. Laravel's queue-backed workflow start API does not start a
Cloudflare run.

#### Register and bind a workflow

Enable `workflows` and register the Laravel handler in a plain route file.

```rust
routing.routes(|route| {
    laravel_workers::workflow::register::<Followup>(route);
});
```

Use the handler's Laravel `#[workflow(name = "incidents.followup")]` name
for the JavaScript export. The export calls Laravel internally with
Cloudflare's durable step and wait callbacks. A direct HTTP request to the
registered route returns 404.

For a custom entry point, enable `workflows` on the build dependency and
call `workflow_build::write_entrypoint(".workflow.mjs")` from
`workers/build.rs`.

```js
import Worker from './build/worker/shim.mjs';
import { workflowEntrypoint } from './.workflow.mjs';

export default Worker;
export const Followup = workflowEntrypoint(Worker, { workflow: 'incidents.followup' });
```

Point the Wrangler binding to the exported class.

```jsonc
"workflows": [
  { "binding": "FOLLOWUP", "name": "my-followup", "class_name": "Followup" }
]
```

#### Start and signal a run

Use the same run ID to start a workflow and deliver events to it.
`ensure_started` accepts an existing instance with that ID, so a retried
Laravel job can reuse the same run.

```rust
use laravel_workers::workflow::{ensure_started, signal};

// When dispatching the workflow.
ensure_started(&env, "FOLLOWUP", run_id, input).await?;

// When handling the acknowledgement.
signal(&env, "FOLLOWUP", run_id, "acknowledged", payload).await?;
```

If Cloudflare omits the instance ID, use the export's `runId` option to
read it from the payload.

#### Customize the step runner

For custom step handling, invoke the Laravel handler with
`laravel::workflow::execute` and `workflow::WorkersSteps`. Use `Run::step_with`
with a repeatable Rust closure and a constant retry delay. Pass
`WorkersSteps::new` a function receiving `(name, config, work)` that calls
`step.do(name, config, ({ attempt }) => work(attempt))`. Use
`WorkersSteps::with_wait` to map `Run::wait_for` to `step.waitForEvent`.
Cloudflare manages history, retries, and signals.

### Telemetry

Enable `telemetry` and replace the call to `laravel_workers::fetch` with
the exporter. Configure `OTLP_ENDPOINT` as a Worker variable pointing to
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

## Manual Worker setup

### Add the Worker dependencies

In your existing Worker's `Cargo.toml`, add the adapter and its Laravel Rust
Git revision. The pins must match so the app and adapter share framework types
such as `ApplicationBuilder`.

```toml
[lib]
crate-type = ["cdylib"]

[dependencies]
laravel-workers = { git = "https://github.com/bosunski/laravel-workers-adapter", tag = "v0.2.0" }
laravel-rust = { git = "https://github.com/bosunski/rust-framework.git", rev = "4fda2a024ec7f4879f8297ffda93fb49168e3f8a", default-features = false }
worker = { version = "=0.9.0", features = ["http"] }
```

### Route requests through Laravel

Add the fetch handler to the Worker library. Here `crate::configure()` is the
app's existing function that returns its Laravel `ApplicationBuilder`. In a
separate Worker crate, use the app library's exported function.

```rust
use worker::{Context, Env, HttpRequest, Response, event};

#[event(fetch)]
async fn fetch(request: HttpRequest, env: Env, _: Context) -> worker::Result<Response> {
    let origin = laravel_workers::starter::request_origin(&request)?;
    let app = laravel_workers::starter::configure_with_env(crate::configure(), &env, &origin, &[])?;
    let app = laravel_workers::WorkerBindings::new(app, &env).finish();
    laravel_workers::fetch(app, request, env).await?.try_into()
}
```

### Configure Wrangler and start the Worker

Set `main` to the Wasm shim in the Wrangler config beside the Worker manifest.
For a JavaScript entry point, import the shim there and point `main` to
that file. Keep your existing compatibility date and bindings.

```jsonc
{
  "name": "my-app",
  "main": "build/worker/shim.mjs",
  "compatibility_date": "2026-12-02",
  "build": { "command": "worker-build --release" }
}
```

Laravel uses `APP_KEY` to encrypt cookies and sessions. Generate a local key
from the native app.

```sh
laravel key:generate --show
```

Add the printed key to the ignored `.dev.vars` file beside the Wrangler config.

```dotenv
APP_KEY=<printed key>
```

With worker-build 0.9.0 and Wrangler 4.170.0 on PATH, start Wrangler from the
Worker directory. Wrangler builds for `wasm32-unknown-unknown`.

```sh
wrangler dev --local
```

Open an existing Laravel route at the URL Wrangler prints. Set `APP_KEY` with
`wrangler secret put APP_KEY` for the deployed Worker.

## Contributing

Report Workers compatibility issues in the [adapter issue tracker](https://github.com/bosunski/laravel-workers-adapter/issues).
For issues that also affect upstream Laravel, use the [upstream issue tracker](https://github.com/laravel/rust-framework/issues).
See [Releasing](RELEASING.md) for framework upgrades and [rollback](RELEASING.md#roll-back).

### Source layout

- [`src/build/`](src/build/) contains the Worker entry point generator, its JavaScript templates,
  and Vite asset generation. Cargo runs this code on the build host.
- [`src/runtime/`](src/runtime/) contains the code compiled to Wasm. Laravel drivers and
  transports live in [`drivers/`](src/runtime/drivers/). `bindings.rs` maps named Cloudflare
  resources to Laravel services.
  Incoming HTTP dispatch lives in `http/`, database connections and migrations in `database/`,
  event delivery and subscriptions in `events/`, and Inertia and Vite integration in `views/`.

### Verify the crate

```sh
rustup target add wasm32-unknown-unknown
cargo clippy --locked --target wasm32-unknown-unknown --all-features -- -D warnings
cargo build --locked --target wasm32-unknown-unknown --no-default-features --features do-database
```

Run the full local Workers verification with `scripts/check-release.sh`.
Use the [release check prerequisites](RELEASING.md#verify-the-candidate).
