use laravel::{Result, db::Transaction};

#[laravel::db::migration(connection = "incident_store")]
pub async fn migrate(tx: &mut Transaction<'_>) -> Result<()> {
    tx.schema()
        .create("incidents", |table| {
            table.string("id").primary();
        })
        .await
}
