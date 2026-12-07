use futures_util::future::BoxFuture;
use laravel::db::{DatabaseError, SqliteBinding, SqliteResponse, SqliteStatement};
use worker::{
    SqlStorage, SqlStorageValue, Storage,
    send::{SendFuture, SendWrapper},
};

use super::super::{binding_error, from_worker_cell, to_worker_cell};

/// A SQLite database owned by the active Durable Object.
pub struct DurableSqlite(SendWrapper<Storage>);

impl DurableSqlite {
    pub fn new(storage: Storage) -> Self {
        Self(SendWrapper::new(storage))
    }
}

impl SqliteBinding for DurableSqlite {
    fn execute(
        &self,
        statement: SqliteStatement,
    ) -> BoxFuture<'_, Result<SqliteResponse, DatabaseError>> {
        Box::pin(SendFuture::new(async move {
            let bindings = statement
                .bindings
                .into_iter()
                .map(to_worker_cell)
                .collect::<Result<Vec<_>, _>>()?;
            let sql = self.0.sql();
            let cursor = sql.exec(&statement.sql, bindings).map_err(binding_error)?;
            let columns = cursor.column_names();
            let rows = cursor
                .raw()
                .map(|row| {
                    row.map(|values| values.into_iter().map(from_worker_cell).collect())
                        .map_err(binding_error)
                })
                .collect::<Result<Vec<Vec<_>>, _>>()?;
            let (rows_affected, last_insert_id) = if cursor.rows_written() == 0 {
                (0, None)
            } else {
                write_metadata(&sql)?
            };
            Ok(SqliteResponse {
                columns,
                rows,
                rows_affected,
                last_insert_id,
            })
        }))
    }

    fn batch(&self, statements: Vec<SqliteStatement>) -> BoxFuture<'_, Result<(), DatabaseError>> {
        Box::pin(SendFuture::new(async move {
            let statements = statements
                .into_iter()
                .map(|statement| {
                    let bindings = statement
                        .bindings
                        .into_iter()
                        .map(to_worker_cell)
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok((statement.sql, bindings))
                })
                .collect::<Result<Vec<_>, DatabaseError>>()?;
            let sql = self.0.sql();
            self.0
                .transaction(move |_| async move {
                    for (statement, bindings) in statements {
                        let cursor = sql.exec(&statement, bindings)?;
                        for row in cursor.raw() {
                            row?;
                        }
                    }
                    Ok(())
                })
                .await
                .map_err(binding_error)
        }))
    }
}

fn write_metadata(sql: &SqlStorage) -> Result<(u64, Option<i64>), DatabaseError> {
    // Read SQLite's logical changes before yielding. The cursor counts physical writes.
    let cursor = sql
        .exec("SELECT changes(), last_insert_rowid()", vec![])
        .map_err(binding_error)?;
    let row = cursor.raw().next().transpose().map_err(binding_error)?;
    let Some(
        [
            SqlStorageValue::Integer(changes),
            SqlStorageValue::Integer(rowid),
        ],
    ) = row.as_deref()
    else {
        return Err(DatabaseError::Protocol(
            "invalid SQLite write metadata".into(),
        ));
    };
    let rows_affected = u64::try_from(*changes)
        .map_err(|error| DatabaseError::Protocol(error.to_string().into()))?;
    Ok((rows_affected, Some(*rowid)))
}
