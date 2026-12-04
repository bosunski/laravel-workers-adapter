# Laravel Rust on Cloudflare Workers

`laravel-workers` boots an application's existing Laravel configuration, dispatches incoming Worker requests to the Laravel router, and installs Workers Fetch for Laravel's outbound HTTP client. The app supplies its Worker entry point, Wrangler configuration, and application settings.

## Try the source preview

Add the adapter and the matching Laravel Rust revision to your Worker's `Cargo.toml`:

```toml
[dependencies]
laravel-workers = { git = "https://github.com/bosunski/laravel-workers-adapter" }
laravel-rust = { git = "https://github.com/bosunski/rust-framework.git", rev = "9f412f21882f149e0b43dc48d129808539736ece", default-features = false }
worker = { version = "=0.9.0", features = ["http"] }
```

Enable the adapter features your app uses. For example, add `features = ["inertia-ssr"]` to the
`laravel-workers` dependency when providing a server-side renderer. Use the same Laravel Rust Git
revision in the app and the adapter so their framework types match. The adapter currently depends
on a framework fork for Wasm support and extension points.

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

In this example, the app provides `configure_for_workers`, which returns its `ApplicationBuilder` with Worker environment settings applied. Route handlers can retrieve `Env` from Laravel's request extensions. Configure the app's session, cache, database, and other services for the bindings it uses. The deployment still compiles the app for `wasm32-unknown-unknown` and uses Wrangler to run the bundled Worker.

| Cargo feature | Application setup |
| --- | --- |
| `inertia-ssr` | Build and import the JavaScript renderer in the app, then register `laravel_workers::inertia::WorkersSsr::new(render_page)` in the Inertia middleware. |
| `d1-database` | Configure a Laravel database connection with `d1://BINDING_NAME` and register `database::d1_connections(env)` as an application container instance. The adapter opens that binding for Laravel's models and query builder. |
| `do-database` | Inside a SQLite-backed Durable Object, register `durable_database::do_connections` and configure a `do://NAME` Laravel connection for models and migrations. |
| `r2-storage` | Wrap `r2::R2Storage` with `Disk::from_driver` and register the disk by name using Laravel's storage manager. |
| `email` | Register `email::WorkersMail` as a Laravel mail transport and supply an Email Sending binding. Each mailable must have one To recipient and no Cc, Bcc, or provider tags. |
| `broadcasting` | Register `broadcast::DurableBroadcast` as a custom Laravel broadcast connection. The app authorizes the socket upgrade and implements the namespace's internal `POST /broadcast` handler. |
| `workflows` | Boot a Laravel application in the Workflow entrypoint, then invoke a `#[workflow]` handler with `laravel::workflow::execute` and `workflow::WorkersSteps`. The app creates and addresses Cloudflare runs. |
| `queues` | Register `queue::WorkersQueue` for a named binding and call `queue::process_batch` inside the booted application scope. |
| `telemetry` | Use `telemetry::WorkersTelemetry` to export request and queue traces to an HTTP/JSON OTLP collector. |

The Inertia renderer receives the page object and resolves to `{ head: string[], body: string }`. Inertia renders on the client when SSR fails. Keep the renderer and browser bundle on the same components. The app controls its template, asset version, and Wrangler static assets.

The Workers transport handles Laravel HTTP client requests with in-memory bodies. It passes redirects to the caller and cancels abandoned requests and response streams. The app can override Laravel's default HTTP client using normal service registration, or use `dispatch` with an application configured elsewhere.

Use `schedule::scheduled(application, event)` in a Cron entrypoint to run Laravel's callbacks and jobs for the trigger time. Scheduled callbacks can inject `schedule::ScheduledAt`.

The broadcast transport supports private and presence channels with an application-supplied prefix.
Its internal POST body is `{ event, channel, payload, except }`. The Durable Object owns
subscriptions for the same channel suffix, applies socket exclusion, and tracks presence when the
application supplies the authorized member identity.

Use `Run::step_with` with a repeatable Rust closure and a constant retry delay for Cloudflare
Workflows. Pass `WorkersSteps::new` a function receiving `(name, config, work)` that calls
`step.do(name, config, ({ attempt }) => work(attempt))`. Supply `WorkersSteps::with_wait` to map
`Run::wait_for` to `step.waitForEvent`. Cloudflare owns run creation, history, retries, and signal
delivery. The application sends a signal using its Workflow binding.

The `do-database` feature registers a `do://NAME` connection from within a SQLite Durable
Object. Laravel migrations use a migration plan there. Use `execute_atomic_batch` to submit prepared
Laravel statements as one atomic operation on D1 or Durable Object SQLite.

For D1 sessions, enable `d1-database`, set `SESSION_DRIVER=database`, and set `SESSION_CONNECTION`
to your Laravel D1 connection name. Use Laravel's migration runner to install the `sessions` schema.
On the current framework revision, create the schema in a `MigrationPlan` since the
`session::table!()` helper uses an interactive transaction. [Laravel's session schema](https://github.com/bosunski/rust-framework/blob/9f412f21882f149e0b43dc48d129808539736ece/docs/session.md#the-database-session-table)

Cloudflare D1 rejects Laravel's `begin()` and `transaction()` calls with a D1-specific error.
Use `execute_atomic_batch` when you can prepare all statements up front. If a write depends on
the current database state, express the condition in SQL and check what changed. A conditional
`UPDATE` that matches zero rows succeeds, so it leaves other statements in the batch eligible
to commit. Use a database with interactive transactions when Rust must decide the next statement
while the transaction is open. [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).

The R2 driver uses multipart writes above 5 MiB. Add a temporary-download signer using
`with_download_urls` when the application serves the file through a Laravel signed route.

The `telemetry` feature exports Laravel OpenTelemetry spans over HTTP/JSON without the native
background-thread exporter. Requests keep their spans through response completion. Configure
the same exporter for queue invocations to continue traces from Laravel's job payloads.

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
- Use `with_provisioning_key("timeline-ready")` if a trusted operation should provision an object
  before HTTP traffic can reach it. A successful scoped action sets that key. Keep it stable across
  deployments. Without a provisioning key, the first HTTP request can initialize the schema.

The adapter opens the object's `do://` connection, boots Laravel, and checks its migration ledger
on first use of each active object. Both entry points wait for pending migrations before running
app code. Add forward migrations normally and keep existing migration filenames.
