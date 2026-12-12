use laravel::{Result, db::Transaction};

pub async fn migrate(tx: &mut Transaction<'_>) -> Result<()> {
    tx.schema()
        .create("labels", |table| {
            table.string("key").primary();
            table.string("value").nullable();
        })
        .await
}
