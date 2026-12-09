fn main() -> std::io::Result<()> {
    laravel_workers::entrypoint_build::Entrypoint::new("./build/worker/shim.mjs")
        .rust_broadcast_receiver()
        .workflow("Followup", "Followup", None)
        .write(".entry.mjs")
}
