use laravel::Application;
use laravel::axum::response::Response;
use laravel::container::Registrar;
use laravel::foundation::{ApplicationBuilder, ServiceProvider};
use laravel::http::client::Client;
use tower_service::Service;
use worker::{Env, HttpRequest};

use super::WorkersFetch;
use crate::worker_error;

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

pub(crate) fn with_workers_fetch(application: ApplicationBuilder) -> ApplicationBuilder {
    application.with_providers(|providers| {
        providers.add(WorkersHttp);
    })
}

/// Serves a configured Laravel application, with the Worker's bindings in request extensions.
pub async fn dispatch(
    application: Application,
    request: HttpRequest,
    env: Env,
) -> worker::Result<Response> {
    application.boot().await.map_err(worker_error)?;
    route(application, request, env).await
}

pub(crate) async fn route(
    application: Application,
    mut request: HttpRequest,
    env: Env,
) -> worker::Result<Response> {
    request.extensions_mut().insert(env);
    Ok(application.into_router().call(request).await?)
}

struct WorkersHttp;

impl ServiceProvider for WorkersHttp {
    fn register(&self, app: &mut Registrar) {
        app.instance(Client::new().with_transport(WorkersFetch));
    }
}
