use std::{cell::Cell, rc::Rc, sync::Arc};

use laravel::{
    Application,
    config::database::ConnectionConfig,
    db::{DatabaseManager, Migrations, Migrator, connection},
    foundation::ApplicationBuilder,
};
use worker::{Env, HttpRequest, State, send::SendWrapper};

use crate::{
    database::DurableSqlite,
    runtime::http::incoming::{route, with_workers_fetch},
    worker_error,
};

/// Runs Laravel against the SQLite storage of one Durable Object.
pub struct DurableLaravel {
    state: Arc<SendWrapper<State>>,
    name: &'static str,
    migrations: Migrations,
    migrated: Rc<Cell<bool>>,
}

impl DurableLaravel {
    /// Use the named subset of a shared catalog, or a dedicated catalog of unmarked migrations.
    pub fn new(state: State, name: &'static str, migrations: Migrations) -> Self {
        let migrations = if migrations.has_connection_targets() {
            migrations.for_connection(name, false)
        } else {
            migrations
        };
        Self {
            state: Arc::new(SendWrapper::new(state)),
            name,
            migrations,
            migrated: Rc::new(Cell::new(false)),
        }
    }

    /// Serve ordinary Laravel routes and middleware using this object's connection.
    pub async fn fetch(
        &self,
        app: ApplicationBuilder,
        request: HttpRequest,
        env: Env,
    ) -> worker::Result<laravel::axum::response::Response> {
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
        app.scope(operation).await.map_err(worker_error)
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
            })
            .booted(async move |app| {
                let manager = app.resolve::<DatabaseManager>().await?;
                let config = manager.configuration(name)?;
                manager.add_sqlite_binding(name, config, DurableSqlite::new(state.storage()));
                Ok(())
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
                            (Migrator {
                                connection: connection(name)?,
                                migrations: &migrations,
                            })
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
