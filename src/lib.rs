#[cfg(target_arch = "wasm32")]
pub mod bindings;
#[cfg(all(target_arch = "wasm32", feature = "broadcasting"))]
pub mod broadcast;
#[cfg(all(not(target_arch = "wasm32"), feature = "broadcasting"))]
pub mod broadcast_build;
#[cfg(all(
    target_arch = "wasm32",
    any(feature = "d1-database", feature = "do-database")
))]
pub mod database;
#[cfg(all(target_arch = "wasm32", feature = "do-database"))]
pub mod durable_database;
#[cfg(all(target_arch = "wasm32", feature = "email"))]
pub mod email;
#[cfg(all(not(target_arch = "wasm32"), feature = "entrypoint-build"))]
pub mod entrypoint_build;
#[cfg(target_arch = "wasm32")]
mod http;

#[cfg(all(target_arch = "wasm32", feature = "inertia-ssr"))]
pub mod inertia;
#[cfg(all(target_arch = "wasm32", feature = "queues"))]
pub mod queue;
#[cfg(all(target_arch = "wasm32", feature = "r2-storage"))]
pub mod r2;
#[cfg(target_arch = "wasm32")]
pub mod schedule;
#[cfg(target_arch = "wasm32")]
pub mod starter;
#[cfg(all(target_arch = "wasm32", feature = "telemetry"))]
pub mod telemetry;
#[cfg(all(target_arch = "wasm32", feature = "vite"))]
pub mod vite;
#[cfg(all(not(target_arch = "wasm32"), feature = "vite-build"))]
pub mod vite_build;
#[cfg(all(target_arch = "wasm32", feature = "workflows"))]
pub mod workflow;
#[cfg(all(not(target_arch = "wasm32"), feature = "workflows"))]
pub mod workflow_build;

#[cfg(target_arch = "wasm32")]
pub use bindings::WorkerBindings;

#[cfg(target_arch = "wasm32")]
pub use http::WorkersFetch;
#[cfg(target_arch = "wasm32")]
pub use http::incoming::{dispatch, fetch};

#[cfg(target_arch = "wasm32")]
fn worker_error(error: impl std::fmt::Display) -> worker::Error {
    worker::Error::RustError(error.to_string())
}
