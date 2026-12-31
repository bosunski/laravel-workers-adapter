#[cfg(any(test, all(target_arch = "wasm32", feature = "d1-database")))]
mod bucket_map;
#[cfg(all(target_arch = "wasm32", feature = "d1-database"))]
mod bucket_totals;
#[cfg(target_arch = "wasm32")]
mod runtime;

#[cfg(all(not(target_arch = "wasm32"), feature = "broadcasting"))]
pub use laravel_workers_build::broadcast as broadcast_build;
#[cfg(all(not(target_arch = "wasm32"), feature = "entrypoint-build"))]
pub use laravel_workers_build::entrypoint as entrypoint_build;
#[cfg(all(not(target_arch = "wasm32"), feature = "vite-build"))]
pub use laravel_workers_build::vite as vite_build;
#[cfg(all(not(target_arch = "wasm32"), feature = "workflows"))]
pub use laravel_workers_build::workflow as workflow_build;

#[cfg(all(not(target_arch = "wasm32"), feature = "commands"))]
pub use laravel_workers_commands::WorkersCommands;

#[cfg(target_arch = "wasm32")]
pub use runtime::*;

#[cfg(target_arch = "wasm32")]
fn worker_error(error: impl std::fmt::Display) -> worker::Error {
    worker::Error::RustError(error.to_string())
}
