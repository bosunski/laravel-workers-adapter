use laravel::{Result, db::Transaction};

#[laravel::db::migration(connection = "inbox")]
pub async fn migrate(tx: &mut Transaction<'_>) -> Result<()> {
    tx.schema()
        .create("read_messages", |table| {
            table.string("id").primary();
        })
        .await
}
