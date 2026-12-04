#![cfg(target_arch = "wasm32")]

#[cfg(feature = "broadcasting")]
pub mod broadcast;
#[cfg(any(feature = "d1-database", feature = "do-database"))]
pub mod database;
#[cfg(feature = "do-database")]
pub mod durable_database {
    pub use crate::database::{DurableLaravel, do_connections};
}
pub mod bindings;
#[cfg(feature = "email")]
pub mod email;
mod http;

#[cfg(feature = "inertia-ssr")]
pub mod inertia;
#[cfg(feature = "queues")]
pub mod queue;
#[cfg(feature = "r2-storage")]
pub mod r2;
pub mod schedule;
#[cfg(feature = "telemetry")]
pub mod telemetry;
#[cfg(feature = "workflows")]
pub mod workflow;

pub use bindings::WorkerBindings;

pub use http::WorkersFetch;
pub use http::incoming::{dispatch, fetch};

fn worker_error(error: impl std::fmt::Display) -> worker::Error {
    worker::Error::RustError(error.to_string())
}
