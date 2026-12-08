# Laravel Rust on Cloudflare Workers

`laravel-workers` boots an application's existing Laravel configuration, dispatches incoming Worker requests to the Laravel router, and installs Workers Fetch for Laravel's outbound HTTP client. The app supplies its Worker entry point, Wrangler configuration, and application settings.

## Project status

This is an experimental, independent integration for Laravel for Rust on Cloudflare Workers. The adapter implements Cloudflare bindings. Its maintained framework fork supplies the JavaScript Wasm runtime and framework extension points. The Laravel 0.2 line is supported through the matching revisions listed in [adapter releases](https://github.com/bosunski/laravel-workers-adapter/releases).

Report Workers compatibility issues here. For an issue that also affects upstream Laravel, use the [upstream issue tracker](https://github.com/laravel/rust-framework/issues). See [Releasing](RELEASING.md) for the upgrade checks and how to roll back.

## Add Workers to an existing app

On the native side, use Laravel Rust 0.2.0 and add this crate with the
`commands` feature. Register its provider in your existing application builder:

```rust
.with_providers(|providers| {
    providers.add(laravel_workers::WorkersCommands);
})
```

```sh
laravel workers:doctor
laravel workers:setup --name my-app --dry-run
laravel workers:setup --name my-app
laravel workers:dev
```

The commands target apps with a Cargo manifest and an exported `configure()`.
Setup proposes a Worker manifest, Wrangler config, and an entry that calls the
existing Laravel builder. It preserves files already present. Enable optional
adapter features with `--adapter-features`, such as `r2-storage`. Review the
Worker manifest for native-only dependencies and configure your own bindings.

`workers:dev` runs Wrangler locally, with a persistent local session key.
Wrangler builds the app from `workers/Cargo.toml` when you start or edit it.

## Manual Worker setup

Add the adapter and the matching Laravel Rust revision to your Worker's `Cargo.toml`:

```toml
[dependencies]
laravel-workers = { git = "https://github.com/bosunski/laravel-workers-adapter", tag = "v0.1.0" }
laravel-rust = { git = "https://github.com/bosunski/rust-framework.git", rev = "16a0283d3285f29b97d2b69115f85f09ffd1d993", default-features = false }
worker = { version = "=0.9.0", features = ["http"] }
```

Enable the adapter features your app uses. For example, add `features = ["inertia-ssr"]` to the
`laravel-workers` dependency when providing a server-side renderer. Use the same Laravel Rust Git
revision in the app and the adapter so their framework types match.

## Official Inertia starter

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

## Worker entry point

```rust
use laravel::axum::response::Response;
use worker::{Context, Env, HttpRequest, event};

#[event(fetch)]
async fn fetch(request: HttpRequest, env: Env, _context: Context) -> worker::Result<Response> {
    let app = crate::configure_for_workers(&env)?;
    laravel_workers::fetch(app, request, env).await
}
```

In this example, the app provides `configure_for_workers`, which returns its `ApplicationBuilder` with Worker environment settings applied. Route handlers can retrieve `Env` from Laravel's request extensions. Use `WorkerBindings` to map your Wrangler bindings to Laravel drivers. The raw `Env` is also available in the service container. The deployment still compiles the app for `wasm32-unknown-unknown` and uses Wrangler to run the bundled Worker.

| Cargo feature | Application setup |
| --- | --- |
| `inertia-ssr` | Build and import the JavaScript renderer in the app, then register `laravel_workers::inertia::WorkersSsr::new(render_page)` in the Inertia middleware. |
| `d1-database` | Use `WorkerBindings::d1` for the primary database and `database::D1Migrations` to run the application's registered migrations on first boot. |
| `do-database` | Use `durable_database::DurableLaravel` to serve Laravel HTTP routes or run trusted RPC handlers on the object's SQLite connection. |
| `r2-storage` | Use `WorkerBindings::r2_disk` for a named Laravel filesystem disk. |
| `email` | Register `email::WorkersMail` as a Laravel mail transport and supply an Email Sending binding. Each mailable must have one To recipient and no Cc, Bcc, or provider tags. |
| `broadcasting` | Use `WorkerBindings::broadcast` for a named Laravel broadcast connection. The adapter provides a WebSocket receiver for the bound Durable Object. |
| `workflows` | Boot a Laravel application in the Workflow entrypoint, then invoke a `#[workflow]` handler with `laravel::workflow::execute` and `workflow::WorkersSteps`. The app creates and addresses Cloudflare runs. |
| `queues` | Use `WorkerBindings::queue` for the default queue connection and call `queue::consume` with the booted application in the Worker queue event. |
| `telemetry` | Use `telemetry::WorkersTelemetry` to export request and queue traces to an HTTP/JSON OTLP collector. |

The Inertia renderer receives the page object and resolves to `{ head: string[], body: string }`. Inertia renders on the client when SSR fails. Keep the renderer and browser bundle on the same components. The app controls its template, asset version, and Wrangler static assets.

The Workers transport handles Laravel HTTP client requests with in-memory bodies. It passes redirects to the caller and cancels abandoned requests and response streams. The app can override Laravel's default HTTP client using normal service registration, or use `dispatch` with an application configured elsewhere.

Use `scheduled_event!` to export a Cron callback and `schedule::scheduled(application, event)` to run Laravel's due tasks. The D1 integration also provides `D1Migrations::fetch`, `consume`, and `scheduled` to prepare the schema before dispatch. Scheduled callbacks can inject `schedule::ScheduledAt`.

Enable `entrypoint-build` on your Worker build dependency to generate the module Wrangler loads.
Declare the class exports in `build.rs` and set `main` to the generated file in Wrangler:

```rust
laravel_workers::entrypoint_build::Entrypoint::new("./build/worker/shim.mjs")
    .durable_object("WorkspaceInbox")
    .broadcast_receiver("LiveChannel", Some("room.presence"))
    .workflow("Followup", "incidents.followup", Some("id"))
    .write(".entry.mjs")?;
```

Declare only the classes you use. Enable `broadcasting` or `workflows` on the build
dependency for their respective exports. Keep the matching class names, bindings, and
migrations in your Wrangler configuration. Ignore the generated file in the application repo.

The broadcast transport supports private and presence channels with an application-supplied prefix.
Use a Laravel GET route to authorize subscriptions and pass the request, binding name, and
authorized channel suffix to `broadcast::subscribe`. It validates same-origin upgrades and
forwards the WebSocket response from the receiver.

For applications with a custom Worker entry point, enable
`broadcasting` on the runtime and build dependencies and call
`broadcast_build::write_receiver(".broadcast.mjs")` from the Worker build script. Export the
receiver as the class named in the Wrangler Durable Object binding:

```js
import { broadcastReceiver } from './.broadcast.mjs';

export const LiveChannel = broadcastReceiver({ presenceEvent: 'room.presence' });
```

Keep the receiver's `POST /broadcast` endpoint internal to the namespace. The receiver
uses WebSocket hibernation and delivers Laravel envelopes to connected clients. The optional
`presenceEvent` emits the number of open connections on join and leave. To use Laravel's socket
exclusion, provide a `socketId(request)` option that resolves to the trusted socket ID assigned to
that connection by your application.

Use `Run::step_with` with a repeatable Rust closure and a constant retry delay for Cloudflare
Workflows. Pass `WorkersSteps::new` a function receiving `(name, config, work)` that calls
`step.do(name, config, ({ attempt }) => work(attempt))`. Supply `WorkersSteps::with_wait` to map
`Run::wait_for` to `step.waitForEvent`. Cloudflare owns run creation, history, retries, and signal
delivery. For a custom Worker entry point, enable `workflows` on the runtime and build
dependencies and call `workflow_build::write_entrypoint(".workflow.mjs")` from the build script.

Register each workflow in a plain Laravel route file:

```rust
routing.routes(|route| {
    laravel_workers::workflow::register::<Followup>(route);
    laravel_workers::workflow::register::<SendIncidentDigest>(route);
});
```

Export a Cloudflare entry point for each Wrangler Workflow binding. Pass the
name from the corresponding Laravel `#[workflow(name = "...")]` declaration:

```js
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


## Durable Objects with HTTP and RPC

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
point using the generated class helper, which installs the Cloudflare prototype for
worker-build's Wasm export:

```js
import { WorkspaceInbox as RustWorkspaceInbox } from './build/worker/shim.mjs';

export const WorkspaceInbox = RustWorkspaceInbox.exposeClass(RustWorkspaceInbox);
```

The [two-class example](examples/two-durable-objects/) exercises native RPC and Laravel HTTP
on both classes without a D1 binding. From that directory, run `worker-build --release`
with worker-build 0.9.0, then `wrangler dev --local --port 8795`. In another terminal run
`node test.mjs`.

When Laravel handles the public routing, mount the object routes in a plain
route file with forwarding middleware. Extract the Laravel route parameter,
and call the generated `Class::forward(name, request)`.
Register the same route definitions as web routes inside the object so its
Laravel app applies the session and CSRF middleware.

The lower-level `DurableLaravel` API also supports custom Durable Object handler implementations.

Pass the same migration catalog to the Worker application and `DurableLaravel`. Tag an object migration
with `#[laravel::db::migration(connection = "timeline")]`, using the Laravel connection name you pass
to `DurableLaravel::new`. The unmarked migrations run on the primary database. Each object runs the
migrations for its named connection and records them in its own SQLite ledger. Use `MigrationPlan`
for D1 and Durable Object SQLite migrations. Use `execute_sqlite_batch` to submit prepared
Laravel statements as one atomic operation on D1 or Durable Object SQLite.

For D1 sessions, use `WorkerBindings::database_sessions` with your Laravel D1 connection name. Use Laravel's migration runner to install the `sessions` schema.
On the current framework revision, create the schema in a `MigrationPlan` since the
`session::table!()` helper uses an interactive transaction. [Laravel's session schema](https://github.com/bosunski/rust-framework/blob/16a0283d3285f29b97d2b69115f85f09ffd1d993/docs/session.md#the-database-session-table)

Laravel rejects `begin()` and `transaction()` on D1 and Durable Object SQLite connections registered by this adapter.
Use `execute_sqlite_batch` when you can prepare all statements up front. If a write depends on
the current database state, express the condition in SQL and check what changed. A conditional
`UPDATE` that matches zero rows succeeds, so it leaves other statements in the batch eligible
to commit. Use a database with interactive transactions when Rust must decide the next statement
while the transaction is open. [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).

The R2 driver uses multipart writes above 5 MiB. Add a temporary-download signer using
`with_download_urls` when the application serves the file through a Laravel signed route.

The `telemetry` feature exports Laravel spans over HTTP/JSON using an invocation-scoped subscriber. Application log events use the Worker runtime’s logging separately. Requests keep their spans through response completion. Configure
the same exporter for queue invocations to continue traces from Laravel's job payloads.

## Source layout

- [`src/build/`](src/build/) contains the Worker entry-point generator, its JavaScript templates,
  and Vite asset generation. Cargo runs this code on the build host.
- [`src/runtime/`](src/runtime/) contains the code compiled to Wasm. Laravel drivers and
  transports live in [`drivers/`](src/runtime/drivers/). `bindings.rs` maps named Cloudflare
  resources to Laravel services.
  Incoming HTTP dispatch lives in `http/`, database connections and migrations in `database/`,
  event delivery and subscriptions in `events/`, and Inertia and Vite integration in `views/`.

## Verify the crate

```sh
rustup target add wasm32-unknown-unknown
cargo clippy --locked --target wasm32-unknown-unknown --all-features -- -D warnings
cargo build --locked --target wasm32-unknown-unknown --no-default-features --features do-database
```

### Serve Laravel inside a Durable Object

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
