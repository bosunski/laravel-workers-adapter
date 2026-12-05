//! Laravel database connections backed by Cloudflare bindings.

#[cfg(feature = "d1-database")]
mod d1;
#[cfg(feature = "do-database")]
pub(super) mod durable;

#[cfg(feature = "d1-database")]
pub use d1::{D1Migrations, d1_connections};
#[cfg(feature = "do-database")]
pub use durable::{DurableLaravel, do_connections};
