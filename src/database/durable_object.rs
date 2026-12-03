use laravel::db::DoConnections;
use sqlx_cloudflare_do::DoConnection;
use worker::Storage;

/// Registers storage owned by the active Durable Object for a Laravel `do://NAME` connection.
pub fn do_connections(
    name: String,
    storage: impl Fn() -> Storage + Send + Sync + 'static,
) -> DoConnections {
    DoConnections::new(move |requested| {
        if requested != name {
            return Err(laravel::Error::msg(
                "No Durable Object storage was registered under that name",
            ));
        }
        Ok(DoConnection::new(storage()))
    })
}
