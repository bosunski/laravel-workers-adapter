//! Laravel database connections backed by Cloudflare bindings.

#[cfg(feature = "d1-database")]
mod d1;
#[cfg(feature = "do-database")]
pub(super) mod durable;
#[cfg(feature = "d1-database")]
pub(crate) mod logical_d1;
#[cfg(feature = "d1-database")]
mod sharded_d1;

#[cfg(feature = "d1-database")]
pub use d1::{D1Migrations, D1Sqlite};
#[cfg(feature = "do-database")]
pub use durable::{DurableLaravel, DurableSqlite};
#[cfg(feature = "d1-database")]
pub(crate) use sharded_d1::BindingMigrations;
#[cfg(feature = "d1-database")]
pub use sharded_d1::{ShardedD1, ShardedD1Error};

fn binding_error(error: impl std::fmt::Display) -> laravel::db::DatabaseError {
    laravel::db::DatabaseError::Protocol(error.to_string())
}

fn to_worker_cell(
    cell: laravel::db::SqliteCell,
) -> Result<worker::SqlStorageValue, laravel::db::DatabaseError> {
    use laravel::db::SqliteCell;
    use worker::SqlStorageValue;

    Ok(match cell {
        SqliteCell::Null => SqlStorageValue::Null,
        SqliteCell::Integer(value) => {
            SqlStorageValue::try_from_i64(value).map_err(binding_error)?
        }
        SqliteCell::Real(value) => SqlStorageValue::Float(value),
        SqliteCell::Text(value) => SqlStorageValue::String(value),
        SqliteCell::Blob(value) => SqlStorageValue::Blob(value),
    })
}

fn from_worker_cell(value: worker::SqlStorageValue) -> laravel::db::SqliteCell {
    use laravel::db::SqliteCell;
    use worker::SqlStorageValue;

    match value {
        SqlStorageValue::Null => SqliteCell::Null,
        SqlStorageValue::Boolean(value) => SqliteCell::Integer(i64::from(value)),
        SqlStorageValue::Integer(value) => SqliteCell::Integer(value),
        SqlStorageValue::Float(value) => SqliteCell::Real(value),
        SqlStorageValue::String(value) => SqliteCell::Text(value),
        SqlStorageValue::Blob(value) => SqliteCell::Blob(value),
    }
}
