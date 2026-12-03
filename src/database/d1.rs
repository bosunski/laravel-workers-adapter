use laravel::db::D1Connections;
use sqlx_cloudflare_d1::D1Connection;
use worker::Env;

/// Resolve Laravel's configured `d1://BINDING` connections from this Worker invocation.
pub fn d1_connections(env: Env) -> D1Connections {
    D1Connections::new(move |binding| {
        D1Connection::from_env(&env, binding)
            .map_err(|error| laravel::Error::msg(error.to_string()))
    })
}
