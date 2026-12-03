#![cfg(target_arch = "wasm32")]

#[cfg(feature = "broadcasting")]
pub mod broadcast;
#[cfg(feature = "d1-sessions")]
pub mod d1;
#[cfg(feature = "d1-database")]
pub mod database;
#[cfg(feature = "do-database")]
pub mod durable_database;
#[cfg(feature = "email")]
pub mod email;
#[cfg(feature = "inertia-ssr")]
pub mod inertia;
#[cfg(feature = "queues")]
pub mod queue;
#[cfg(feature = "r2-storage")]
pub mod r2;
pub mod schedule;
#[cfg(feature = "telemetry")]
pub mod telemetry;
mod transport;
#[cfg(feature = "workflows")]
pub mod workflow;

use laravel::Application;
use laravel::axum::response::Response;
use laravel::container::Registrar;
use laravel::foundation::{ApplicationBuilder, ServiceProvider};
use laravel::http::client::Client;
use tower_service::Service;
use worker::{Env, HttpRequest};

pub use transport::WorkersFetch;

/// Installs Workers Fetch as Laravel's default HTTP transport and serves the incoming request.
/// The app can override the default client through its usual service registration.
pub async fn fetch(
    application: ApplicationBuilder,
    request: HttpRequest,
    env: Env,
) -> worker::Result<Response> {
    let application = with_workers_fetch(application)
        .try_create()
        .map_err(worker_error)?;
    dispatch(application, request, env).await
}

fn with_workers_fetch(application: ApplicationBuilder) -> ApplicationBuilder {
    application.with_providers(|providers| {
        providers.add(WorkersHttp);
    })
}

/// Serves a configured Laravel application, with the Worker's bindings in request extensions.
pub async fn dispatch(
    application: Application,
    mut request: HttpRequest,
    env: Env,
) -> worker::Result<Response> {
    request.extensions_mut().insert(env);
    application.boot().await.map_err(worker_error)?;
    Ok(application.into_router().call(request).await?)
}

struct WorkersHttp;

impl ServiceProvider for WorkersHttp {
    fn register(&self, app: &mut Registrar) {
        app.instance(Client::new().with_transport(WorkersFetch));
    }
}

fn worker_error(error: impl std::fmt::Display) -> worker::Error {
    worker::Error::RustError(error.to_string())
}
