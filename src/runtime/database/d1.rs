use std::cell::Cell;

use laravel::Application;
use laravel::db::{D1Connections, Migrations, Migrator, connection};
use laravel::foundation::ApplicationBuilder;
use sqlx_cloudflare_d1::D1Connection;
use worker::{Env, ScheduledEvent};

use crate::runtime::http::incoming::with_workers_fetch;
use crate::worker_error;

/// Resolve Laravel's configured `d1://BINDING` connections from this Worker invocation.
pub fn d1_connections(env: Env) -> D1Connections {
    D1Connections::new(move |binding| {
        D1Connection::from_env(&env, binding)
            .map_err(|error| laravel::Error::msg(error.to_string()))
    })
}

/// Boots a Laravel application and runs its primary D1 migrations once per isolate.
/// Keep an instance per primary database. The database ledger tracks applied migrations.
pub struct D1Migrations {
    connection: &'static str,
    migrated: Cell<bool>,
}

impl D1Migrations {
    pub const fn new(connection: &'static str) -> Self {
        Self {
            connection,
            migrated: Cell::new(false),
        }
    }

    pub async fn boot(&self, builder: ApplicationBuilder) -> worker::Result<Application> {
        let app = with_workers_fetch(builder)
            .try_create()
            .map_err(worker_error)?;
        app.boot().await.map_err(worker_error)?;
        if !self.migrated.get() {
            app.scope(async || {
                let catalog = laravel::resolve::<Migrations>().await?;
                let db = connection(self.connection)?;
                let selected = catalog.for_connection(
                    self.connection,
                    laravel::config().database.default == self.connection,
                );
                let migrator = Migrator::new(db, &selected);
                if migrator.migrate(|_| {}).await.is_err() {
                    // A concurrent isolate may have recorded the migration first.
                    migrator.migrate(|_| {}).await?;
                }
                Ok::<_, laravel::Error>(())
            })
            .await
            .map_err(worker_error)?;
            self.migrated.set(true);
        }
        Ok(app)
    }

    /// Prepare the primary schema before forwarding a request to another runtime.
    pub async fn ensure(
        &self,
        builder: impl FnOnce() -> worker::Result<ApplicationBuilder>,
    ) -> worker::Result<()> {
        if !self.migrated.get() {
            self.boot(builder()?).await?;
        }
        Ok(())
    }

    /// Serve an HTTP request once the D1 schema is ready.
    pub async fn fetch(
        &self,
        builder: ApplicationBuilder,
        request: worker::HttpRequest,
        env: Env,
    ) -> worker::Result<laravel::axum::response::Response> {
        crate::runtime::http::incoming::route(self.boot(builder).await?, request, env).await
    }

    /// Run a queue delivery once the D1 schema is ready.
    #[cfg(feature = "queues")]
    pub async fn consume(
        &self,
        builder: ApplicationBuilder,
        connection: &str,
        batch: worker::MessageBatch<String>,
    ) -> worker::Result<()> {
        crate::queue::consume(&self.boot(builder).await?, connection, batch).await
    }

    /// Run Laravel's due tasks after the primary schema is ready.
    pub async fn scheduled(
        &self,
        builder: ApplicationBuilder,
        event: ScheduledEvent,
    ) -> worker::Result<()> {
        crate::schedule::scheduled_with(builder, event, async |builder| self.boot(builder).await)
            .await
    }
}
