use std::{cell::Cell, sync::Arc};

use futures_util::future::BoxFuture;
use laravel::Application;
use laravel::db::{
    DatabaseError, Migrations, Migrator, SqliteBinding, SqliteResponse, SqliteStatement, connection,
};
use laravel::foundation::ApplicationBuilder;
use wasm_bindgen::{JsCast, JsValue};
use worker::{
    D1Database, D1PreparedStatement, Env, ScheduledEvent,
    send::{SendFuture, SendWrapper},
};

use super::{binding_error, from_worker_cell, to_worker_cell};
use crate::runtime::http::incoming::with_workers_fetch;
use crate::worker_error;

/// A SQLite database supplied by a D1 binding.
#[derive(Clone)]
pub struct D1Sqlite(Arc<SendWrapper<D1Database>>);

impl D1Sqlite {
    pub fn new(database: D1Database) -> Self {
        Self(Arc::new(SendWrapper::new(database)))
    }

    pub(super) fn database(&self) -> &D1Database {
        &self.0
    }

    fn prepare(&self, statement: SqliteStatement) -> Result<D1PreparedStatement, DatabaseError> {
        let bindings = statement
            .bindings
            .into_iter()
            .map(|cell| to_worker_cell(cell).map(JsValue::from))
            .collect::<Result<Vec<_>, _>>()?;
        self.0
            .prepare(statement.sql)
            .bind(&bindings)
            .map_err(binding_error)
    }
}

#[derive(serde::Deserialize)]
struct D1Cell(#[serde(with = "serde_wasm_bindgen::preserve")] JsValue);

impl SqliteBinding for D1Sqlite {
    fn execute(
        &self,
        statement: SqliteStatement,
    ) -> BoxFuture<'_, Result<SqliteResponse, DatabaseError>> {
        Box::pin(SendFuture::new(async move {
            let result = self
                .prepare(statement)?
                .all()
                .await
                .map_err(binding_error)?;
            let meta = result.meta().map_err(binding_error)?;
            Ok(SqliteResponse {
                rows_affected: meta
                    .as_ref()
                    .and_then(|meta| meta.changes)
                    .unwrap_or_default() as u64,
                last_insert_id: meta.and_then(|meta| meta.last_row_id),
                ..SqliteResponse::default()
            })
        }))
    }

    fn query(
        &self,
        statement: SqliteStatement,
    ) -> BoxFuture<'_, Result<SqliteResponse, DatabaseError>> {
        Box::pin(SendFuture::new(async move {
            let (columns, rows) = self
                .prepare(statement)?
                .raw_with_column_names::<D1Cell>()
                .await
                .map_err(binding_error)?;
            let rows = rows
                .into_iter()
                .map(|row| {
                    row.into_iter()
                        .map(|D1Cell(value)| {
                            if let Some(array) = value.dyn_ref::<js_sys::Array>() {
                                return serde_wasm_bindgen::from_value::<Vec<u8>>(
                                    array.clone().into(),
                                )
                                .map(laravel::db::SqliteCell::Blob)
                                .map_err(binding_error);
                            }
                            worker::SqlStorageValue::try_from(value)
                                .map(from_worker_cell)
                                .map_err(binding_error)
                        })
                        .collect()
                })
                .collect::<Result<Vec<Vec<_>>, _>>()?;
            Ok(SqliteResponse {
                rows_affected: rows.len() as u64,
                columns,
                rows,
                last_insert_id: None,
            })
        }))
    }

    fn batch(&self, statements: Vec<SqliteStatement>) -> BoxFuture<'_, Result<(), DatabaseError>> {
        Box::pin(SendFuture::new(async move {
            if statements.is_empty() {
                return Ok(());
            }
            let statements = statements
                .into_iter()
                .map(|statement| self.prepare(statement))
                .collect::<Result<_, _>>()?;
            self.0.batch(statements).await.map_err(binding_error)?;
            Ok(())
        }))
    }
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
        let app = Self::boot_application(builder).await?;
        self.migrate(&app).await?;
        Ok(app)
    }

    pub(super) async fn boot_application(
        builder: ApplicationBuilder,
    ) -> worker::Result<Application> {
        let app = with_workers_fetch(builder)
            .try_create()
            .map_err(worker_error)?;
        app.boot().await.map_err(worker_error)?;
        Ok(app)
    }

    pub(super) async fn migrate(&self, app: &Application) -> worker::Result<()> {
        if !self.migrated.get() {
            app.scope(async || {
                let catalog = laravel::resolve::<Migrations>().await?;
                let db = connection(self.connection)?;
                let migrations = catalog.for_connection(
                    self.connection,
                    laravel::config().database.default == self.connection,
                );
                let migrator = Migrator {
                    connection: db,
                    migrations: &migrations,
                };
                migrator.migrate(|_| {}).await?;
                Ok::<_, laravel::Error>(())
            })
            .await
            .map_err(worker_error)?;
            self.migrated.set(true);
        }
        Ok(())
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
