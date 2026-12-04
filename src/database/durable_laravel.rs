use std::{cell::Cell, rc::Rc, sync::Arc};

use laravel::{
    Application,
    config::database::ConnectionConfig,
    db::{Migrations, Migrator, connection},
    foundation::ApplicationBuilder,
};
use worker::{Env, HttpRequest, State, send::SendWrapper};

use crate::{
    database::do_connections,
    http::incoming::{route, with_workers_fetch},
    worker_error,
};

/// Runs Laravel against the SQLite storage of one Durable Object.
pub struct DurableLaravel {
    state: Arc<SendWrapper<State>>,
    name: &'static str,
    migrations: Migrations,
    migrated: Rc<Cell<bool>>,
    provisioning_key: Option<&'static str>,
}

impl DurableLaravel {
    pub fn new(state: State, name: &'static str, migrations: Migrations) -> Self {
        Self {
            state: Arc::new(SendWrapper::new(state)),
            name,
            migrations,
            migrated: Rc::new(Cell::new(false)),
            provisioning_key: None,
        }
    }

    /// Require a successful trusted `scope` call before accepting HTTP requests.
    /// Use a stable key so existing instances remain reachable across deployments.
    #[must_use]
    pub fn with_provisioning_key(mut self, key: &'static str) -> Self {
        self.provisioning_key = Some(key);
        self
    }

    /// Serve ordinary Laravel routes and middleware using this object's connection.
    pub async fn fetch(
        &self,
        app: ApplicationBuilder,
        request: HttpRequest,
        env: Env,
    ) -> worker::Result<laravel::axum::response::Response> {
        if let Some(key) = self.provisioning_key
            && self.state.storage().get::<bool>(key).await? != Some(true)
        {
            return laravel::axum::response::Response::builder()
                .status(404)
                .body(laravel::axum::body::Body::empty())
                .map_err(worker_error);
        }

        let app = self.boot(app, env.clone()).await?;
        route(app, request, env).await
    }

    /// Run a trusted operation, such as a binding RPC, in a Laravel application scope.
    /// This does not run HTTP middleware. Authorize the caller as appropriate for the operation.
    pub async fn scope<T>(
        &self,
        app: ApplicationBuilder,
        env: Env,
        operation: impl AsyncFnOnce() -> laravel::Result<T>,
    ) -> worker::Result<T> {
        let app = self.boot(app, env).await?;
        let result = app.scope(operation).await.map_err(worker_error)?;
        if let Some(key) = self.provisioning_key
            && self.state.storage().get::<bool>(key).await? != Some(true)
        {
            self.state.storage().put(key, true).await?;
        }

        Ok(result)
    }

    async fn boot(&self, app: ApplicationBuilder, env: Env) -> worker::Result<Application> {
        let state = Arc::clone(&self.state);
        let name = self.name;
        let app = with_workers_fetch(app)
            .with_config(move |config, _| {
                config
                    .database
                    .add_connection(name, ConnectionConfig::new(format!("do://{name}")));
            })
            .with_services(move |services| {
                services.instance(env);
                services.instance(do_connections(name.into(), move || state.storage()));
            })
            .try_create()
            .map_err(worker_error)?;

        if self.migrated.get() {
            app.boot().await.map_err(worker_error)?;
            return Ok(app);
        }

        let migrated = Rc::clone(&self.migrated);
        let migrations = self.migrations.clone();
        let (app, result) = self
            .state
            .block_concurrency_while(async move {
                let result = async {
                    app.boot().await?;
                    if !migrated.get() {
                        app.scope(async || {
                            Migrator::new(connection(name)?, &migrations)
                                .migrate(|_| {})
                                .await?;
                            Ok::<_, laravel::Error>(())
                        })
                        .await?;
                        migrated.set(true);
                    }
                    Ok::<_, laravel::Error>(())
                }
                .await;
                Ok((app, result))
            })
            .await?;
        result.map_err(worker_error)?;

        Ok(app)
    }
}
