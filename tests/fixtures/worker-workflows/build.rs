fn main() -> std::io::Result<()> {
    laravel_workers::workflow_build::write_entrypoint(".workflow.mjs")
}
