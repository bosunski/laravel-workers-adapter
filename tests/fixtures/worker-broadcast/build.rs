fn main() -> std::io::Result<()> {
    laravel_workers::entrypoint_build::Entrypoint::new("./build/worker/shim.mjs")
        .registered_workflows()
        .write(".entry.mjs")
}
