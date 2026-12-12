use laravel::{Error, Result, db::Transaction};

pub async fn migrate(_: &mut Transaction<'_>) -> Result<()> {
    Err(Error::msg("Deliberately failed shard migration."))
}
