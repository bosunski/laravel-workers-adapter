# Laravel Rust on Cloudflare Workers

> [!WARNING]
> This is an experimental, independent integration for Laravel Rust. Adapter `v0.1.0`
> supports Laravel Rust `0.2.0` and uses the maintained `workers-v0.2.0.2`
> framework fork for Wasm builds. [Adapter releases](https://github.com/bosunski/laravel-workers-adapter/releases)

`laravel-workers` runs an existing Laravel Rust app on Cloudflare Workers.
It sends incoming requests to the Laravel router and uses Workers Fetch for
outbound HTTP. Enable the Cargo features for the Cloudflare bindings your app uses.

## Add Workers to an existing app

Start from an app using Laravel Rust 0.2.0 from crates.io with a project
`Cargo.toml`, an exported `configure()` in `src/lib.rs`, and a working native
console. Install rustup, Node.js 24, and the [Laravel CLI](https://laravel.com/rust/docs/installation#installing-the-laravel-cli).
Check that `laravel --version` starts with `Laravel CLI`.

Add the adapter to the native app.

```sh
cargo add laravel-workers --git https://github.com/bosunski/laravel-workers-adapter --tag v0.1.0 --features commands
```

Register the provider in the app's existing builder. The Worker build reuses
this builder, so guard the console provider for native builds.

```rust
.with_providers(|providers| {
    #[cfg(not(target_arch = "wasm32"))]
    providers.add(laravel_workers::WorkersCommands);
})
```

From the app root, check the project, preview the generated files, then apply
setup.

```sh
laravel workers:doctor
laravel workers:setup --name my-app --dry-run
laravel workers:setup --name my-app
```

Setup adds a separate Worker manifest with the matching Wasm framework pin, a
Wrangler config, and an entry point that calls the existing Laravel builder.
It preserves existing files. Use `--adapter-features` to enable features such as
`r2-storage`. Review the generated manifest for native-only dependencies, supply
any required bindings, and make sure the configured assets directory exists.

```sh
laravel workers:dev
```

The Laravel CLI builds the native app and runs its registered command. To run
the same command through Cargo, use `cargo run -- workers:dev`.

`workers:dev` starts Wrangler locally and creates a persistent local `APP_KEY` if
`workers/.dev.vars` is missing. Open the URL Wrangler prints, usually
`http://localhost:8787`, and visit an existing Laravel route to confirm it works.

If you already have a Wrangler project, follow [manual Worker setup](#manual-worker-setup).

## Manual Worker setup

Add the adapter and the matching Laravel Rust revision to your Worker's
`Cargo.toml`. Use the same Laravel Rust Git source and revision as the adapter
so Cargo uses the same framework types.

```toml
[lib]
crate-type = ["cdylib"]

[dependencies]
laravel-workers = { git = "https://github.com/bosunski/laravel-workers-adapter", tag = "v0.1.0" }
laravel-rust = { git = "https://github.com/bosunski/rust-framework.git", rev = "e12840b74800230889f7c7923524c6403b199b15", default-features = false }
worker = { version = "=0.9.0", features = ["http"] }
```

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

Set `main` to the Wasm shim in the Wrangler config beside the Worker manifest.
If you have a JavaScript entry point, import the shim there and use that file
as `main`. Keep your app's existing Wrangler compatibility date and bindings.

```jsonc
{
  "name": "my-app",
  "main": "build/worker/shim.mjs",
  "compatibility_date": "2026-12-02",
  "build": { "command": "worker-build --release" }
}
```

The fetch handler expects an `APP_KEY` secret. From the native app, run
`laravel key:generate --show` and save the result as `APP_KEY=<key>` in
a local, ignored `.dev.vars` file beside the Wrangler config.

With worker-build 0.9.0 and Wrangler 4.170.0 on PATH, start Wrangler from the
Worker directory. Wrangler builds for `wasm32-unknown-unknown`.

```sh
wrangler dev --local
```

Open an existing Laravel route at the URL Wrangler prints. Set `APP_KEY` with
`wrangler secret put APP_KEY` for the deployed Worker.

## Integrations

Enable each feature on the adapter dependency in the Worker manifest.

| Cargo feature | Application setup |
| --- | --- |
| `inertia-ssr` | [Inertia server rendering](#inertia-server-rendering) |
| `d1-database` | [D1 models, migrations, and database sessions](#d1-and-sqlite) |
| `do-database` | [Durable Object SQLite, HTTP, and RPC](#durable-objects-with-http-and-rpc) |
| `r2-storage` | [R2 filesystem disks](#r2-storage) |
| `email` | [Email Sending transport](#email) |
| `broadcasting` | [Broadcasting over WebSockets](#broadcasting) |
| `workflows` | [Durable workflows](#workflows) |
| `queues` | [Queue connections and consumers](#queues-and-cron) |
| `telemetry` | [Request and queue tracing](#telemetry) |

### HTTP transport

Laravel handlers can read the raw Worker `Env` from request extensions or the
service container. Use `WorkerBindings` to map Wrangler bindings to Laravel
drivers.

The Workers transport handles Laravel HTTP client requests with in-memory
bodies. It passes redirects to the caller and cancels abandoned requests and
response streams. Override Laravel's default HTTP client through service
registration, or use `dispatch` with an application configured elsewhere.

### Inertia server rendering

Build and import the JavaScript renderer in the app, then register
`laravel_workers::inertia::WorkersSsr::new(render_page)` in the Inertia
middleware. The renderer takes the page object and resolves to
`{ head: string[], body: string }`. Inertia falls back to client rendering if
SSR fails. Keep the renderer and browser bundle on the same components. The
app supplies the template, asset version, and Wrangler static assets.

#### Use the Laravel Inertia starter

For the starter layout, enable `inertia-ssr` and `vite` on the Worker dependency,
and use the same adapter revision with `vite-build` as a build dependency.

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

Call `laravel_workers::vite_build::starter()` in the Worker build script. In the
app's existing Inertia middleware, add `laravel_workers::inertia_starter!()`
under the Wasm target guard. The app supplies its React pages, Vite builds, and
Wrangler static assets. Set `APP_KEY` as a Worker secret. The starter can use
`APP_URL` to set the application's public URL and `INERTIA_SSR=false` to turn
off server rendering.

With Inertia and Vite 8, add the `laravel-workers-vite` package from this
Git repository at the same revision as the Rust adapter. In the Vite config,
replace the `inertia()` plugin entry with `workersInertia(mode)` imported from
`laravel-workers-vite`. Pass `"vue"` or `"svelte"` as the second argument for those renderers.
Keep the app's other plugins in place. The
`vite build --ssr --mode workers-ssr` build writes `workers/.ssr/render.mjs`,
which the Rust helper loads. Native builds use the standard Inertia plugin.

### D1 and SQLite

With `d1-database` enabled, use `WorkerBindings::d1` for the shared database
connection and `database::D1Migrations` to run the application's registered
migrations on first boot.

Pass the same migration catalog to the Worker application and `DurableLaravel`. Tag an object migration
with `#[laravel::db::migration(connection = "timeline")]`, using the Laravel connection name you pass
to `DurableLaravel::new`. The unmarked migrations run on the primary database. Each object runs the
migrations for its named connection and records them in its own SQLite ledger. Use `MigrationPlan`
for D1 and Durable Object SQLite migrations.

For D1 sessions, use `WorkerBindings::database_sessions` with your Laravel D1 connection name. Use Laravel's migration runner to install the `sessions` schema.
On the current framework revision, create the schema in a `MigrationPlan` since the
`session::table!()` helper uses an interactive transaction. [Laravel's session schema](https://github.com/bosunski/rust-framework/blob/e12840b74800230889f7c7923524c6403b199b15/docs/session.md#the-database-session-table)

Laravel rejects `begin()` and `transaction()` on D1 and Durable Object SQLite connections registered by this adapter.
Use `execute_sqlite_batch` to run prepared Laravel statements as one atomic operation. If a write depends on
the current database state, express the condition in SQL and check what changed. A conditional
`UPDATE` that matches zero rows succeeds, so it leaves other statements in the batch eligible
to commit. Use a database with interactive transactions when Rust must decide the next statement
while the transaction is open. [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

### Durable Objects with HTTP and RPC

Enable `do-database` and declare each class with `laravel_workers::durable_object!`.
The macro creates its HTTP handler, the native RPC exports, and a typed Rust client.
Each RPC handler runs in the object's Laravel application scope. Put any access checks
the operation requires in the handler. Arguments and results are serialized with Serde.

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

The configuration function takes `(&worker::Env, &str)` and returns
`worker::Result<ApplicationBuilder>`. HTTP forwards the request origin to that function.
RPC supplies `https://durable-object.invalid` as a placeholder, so the app should use a
configured public URL if an RPC action needs to generate links. To customize HTTP response
conversion, supply `respond: path_to_function,` after `configure`.

```rust
let inbox = WorkspaceInbox::stub(&env, workspace_id)?;
let response = inbox.fetch(request).await?;
let changed = inbox.mark_read(message_id).await?;
```

Declare the binding and SQLite class in Wrangler. Export the class from the Worker entry
point using the generated class helper. It installs the Cloudflare prototype for
worker-build's Wasm export.

```js
import Worker, { WorkspaceInbox as RustWorkspaceInbox } from './build/worker/shim.mjs';

export default Worker;
export const WorkspaceInbox = RustWorkspaceInbox.exposeClass(RustWorkspaceInbox);
```

The [two-class example](examples/two-durable-objects/) exercises native RPC
and Laravel HTTP on both classes without a D1 binding.

When Laravel handles the public routing, mount the object routes in a plain
route file with forwarding middleware. Extract the Laravel route parameter,
and call the generated `Class::forward(name, request)`.
Register the same route definitions as web routes inside the object so its
Laravel app applies the session and CSRF middleware.

#### Write a custom Durable Object handler

Enable `do-database` and construct a `DurableLaravel` once per SQLite-backed object.
Give it the connection name used by your models and that object's migrations.

```rust
use laravel::db::migrations;
use laravel_workers::durable_database::DurableLaravel;

let laravel = DurableLaravel::new(state, "timeline", migrations!("timeline-migrations"));
```

- Call `laravel.fetch(builder, request, env).await` from the object's fetch handler. Laravel handles
  routing, middleware, and HTTP responses.
- Call `laravel.scope(builder, env, action).await` from a method exported as a binding RPC. The
  action uses Laravel models and services in the same object. It runs without HTTP middleware, so
  keep the RPC internal or authorize it explicitly. Use your SDK's RPC bridge to expose the method.

The adapter opens the object's `do://` connection, boots Laravel, and checks its migration ledger
on first use of each active object. Both entry points wait for pending migrations before running
app code. Add forward migrations normally and keep existing migration filenames.

### R2 storage

Use `WorkerBindings::r2_disk` to register a named Laravel filesystem disk.
The R2 driver uses multipart writes above 5 MiB. Add a temporary-download signer using
`with_download_urls` when the application serves the file through a Laravel signed route.

### Email

Enable `email`, register `email::WorkersMail` as a Laravel mail transport,
and supply a Cloudflare Email Sending binding. Each mailable must have one
To recipient and cannot use Cc, Bcc, or provider tags.

### Queues and Cron

With `queues` enabled, register the Laravel queue connection with
`WorkerBindings::queue` and call `queue::consume` with the booted application
in the Worker queue event.

Use `scheduled_event!` to export a Cron callback and
`schedule::scheduled(application, event)` to run Laravel's due tasks.
Scheduled callbacks can inject `schedule::ScheduledAt`. The D1 integration also
provides `D1Migrations::fetch`, `consume`, and `scheduled` to prepare the schema
before dispatch.

### Generate JavaScript class exports

Enable `entrypoint-build` on your Worker build dependency to generate the module Wrangler loads.
Declare the class exports in `build.rs`.

```rust
laravel_workers::entrypoint_build::Entrypoint::new("./build/worker/shim.mjs")
    .durable_object("WorkspaceInbox")
    .broadcast_receiver("LiveChannel", Some("room.presence"))
    .workflow("Followup", "incidents.followup", Some("id"))
    .write(".entry.mjs")?;
```

Set `"main": ".entry.mjs"` in the Wrangler config beside the generated file.
Declare only the classes you use. Enable `broadcasting` or `workflows` on the build
dependency for their respective exports. Keep the matching class names, bindings, and
migrations in your Wrangler configuration. Ignore the generated file in the application repo.

### Broadcasting

Enable `broadcasting` and register a named Laravel broadcast connection with
`WorkerBindings::broadcast`.

The broadcast transport supports private and presence channels with an application-supplied prefix.
Use a Laravel GET route to authorize subscriptions and pass the request, binding name, and
authorized channel suffix to `broadcast::subscribe`. It validates same-origin upgrades and
forwards the WebSocket response from the receiver.

For applications with a custom Worker entry point, enable
`broadcasting` on the runtime and build dependencies and call
`broadcast_build::write_receiver(".broadcast.mjs")` from the Worker build script. Export the
receiver as the class named in the Wrangler Durable Object binding.

```js
import { broadcastReceiver } from './.broadcast.mjs';

export const LiveChannel = broadcastReceiver({ presenceEvent: 'room.presence' });
```

Keep the receiver's `POST /broadcast` endpoint internal to the namespace. The receiver
uses WebSocket hibernation and delivers Laravel envelopes to connected clients. The optional
`presenceEvent` emits the number of open connections on join and leave. To use Laravel's socket
exclusion, provide a `socketId(request)` option that resolves to the trusted socket ID assigned to
that connection by your application.

### Workflows

Enable `workflows` and register each `#[workflow]` handler in a plain Laravel
route file.

```rust
routing.routes(|route| {
    laravel_workers::workflow::register::<Followup>(route);
    laravel_workers::workflow::register::<SendIncidentDigest>(route);
});
```

Export a Cloudflare entry point for each Wrangler Workflow binding. For a
custom Worker entry point, enable `workflows` on the runtime and build
dependencies and call `workflow_build::write_entrypoint(".workflow.mjs")` from
the build script. Import the generated helper and pass the name from each
Laravel `#[workflow(name = "...")]` declaration.

```js
import Worker from './build/worker/shim.mjs';
import { workflowEntrypoint } from './.workflow.mjs';

export default Worker;
export const Followup = workflowEntrypoint(Worker, { workflow: 'incidents.followup' });
export const SendIncidentDigest = workflowEntrypoint(Worker, { workflow: 'incidents.digest' });
```

The generated entry point calls the registered Laravel route internally with
Cloudflare's step and wait callbacks. Normal HTTP requests to these routes
receive a 404. Use `workflow::ensure_started` and `workflow::signal` to start a
run or deliver an event. Supply a Laravel run ID when starting a Workflow. If
the event lacks an instance ID, pass a `runId` function to read it from the
payload. The [two-workflow example](examples/two-workflows/) includes both
registrations and a local test.

For custom step handling, invoke the Laravel handler with
`laravel::workflow::execute` and `workflow::WorkersSteps`. Use `Run::step_with`
with a repeatable Rust closure and a constant retry delay. Pass
`WorkersSteps::new` a function receiving `(name, config, work)` that calls
`step.do(name, config, ({ attempt }) => work(attempt))`. Use
`WorkersSteps::with_wait` to map `Run::wait_for` to `step.waitForEvent`.
Cloudflare owns run creation, history, retries, and signal delivery.

### Telemetry

Use `telemetry::WorkersTelemetry` to export Laravel spans over HTTP/JSON to an
OTLP collector. The subscriber is scoped to the invocation, and request spans
stay open through response completion. Configure the same exporter for queue
invocations to continue traces from Laravel's job payloads. Application log
events go to the Worker runtime's logs.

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
