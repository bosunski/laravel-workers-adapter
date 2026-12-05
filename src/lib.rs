#[cfg(not(target_arch = "wasm32"))]
mod build;
#[cfg(all(not(target_arch = "wasm32"), feature = "commands"))]
mod commands;
#[cfg(all(not(target_arch = "wasm32"), feature = "commands"))]
extern crate laravel_native as laravel;
#[cfg(target_arch = "wasm32")]
mod runtime;

#[cfg(all(not(target_arch = "wasm32"), feature = "broadcasting"))]
pub use build::broadcast as broadcast_build;
#[cfg(all(not(target_arch = "wasm32"), feature = "entrypoint-build"))]
pub use build::entrypoint as entrypoint_build;
#[cfg(all(not(target_arch = "wasm32"), feature = "vite-build"))]
pub use build::vite as vite_build;
#[cfg(all(not(target_arch = "wasm32"), feature = "workflows"))]
pub use build::workflow as workflow_build;

#[cfg(all(not(target_arch = "wasm32"), feature = "commands"))]
pub use commands::WorkersCommands;

#[cfg(target_arch = "wasm32")]
pub use runtime::*;

#[cfg(target_arch = "wasm32")]
fn worker_error(error: impl std::fmt::Display) -> worker::Error {
    worker::Error::RustError(error.to_string())
}
