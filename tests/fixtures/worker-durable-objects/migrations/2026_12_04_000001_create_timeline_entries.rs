use laravel::{Result, db::Transaction};

#[laravel::db::migration(connection = "timeline")]
pub async fn migrate(tx: &mut Transaction<'_>) -> Result<()> {
    tx.schema()
        .create("timeline_entries", |table| {
            table.string("id").primary();
        })
        .await
}
