//! Laravel database connections backed by Cloudflare bindings.

#[cfg(feature = "d1-database")]
mod d1;
#[cfg(feature = "do-database")]
mod durable_object;

#[cfg(feature = "d1-database")]
pub use d1::{D1Migrations, d1_connections};
#[cfg(feature = "do-database")]
pub use durable_object::do_connections;

#[cfg(feature = "do-database")]
mod durable_laravel;
#[cfg(feature = "do-database")]
pub use durable_laravel::DurableLaravel;
