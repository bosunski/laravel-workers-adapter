laravel::db::migrations!(fn catalog = "migrations");

fn main() -> std::process::ExitCode {
    laravel::Application::configure()
        .with_providers(|providers| {
            providers.add(laravel_workers::WorkersCommands);
        })
        .with_migrations(catalog())
        .run()
}
