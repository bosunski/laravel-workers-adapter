use laravel::{Application, config::database::ConnectionConfig, testing::MakesConsoleRequests};
use laravel_workers::WorkersCommands;

laravel::db::migrations!(fn catalog = "migrations");

#[tokio::test]
async fn native_sqlite_runs_the_d1_catalog_with_workers_commands_registered() {
    let app = Application::configure()
        .with_providers(|providers| {
            providers.add(WorkersCommands);
        })
        .with_config(|config, _| {
            config.database.default = "local".into();
            let mut connection = ConnectionConfig::new("sqlite::memory:");
            connection.max_connections = 1;
            config
                .database
                .connections
                .insert("local".into(), connection);
        })
        .with_migrations(catalog())
        .create();

    app.command("list")
        .await
        .assert_successful()
        .assert_output_contains("workers:setup");
    app.command("migrate --force")
        .await
        .assert_successful()
        .assert_error_output_contains("create_labels");
    app.command("migrate --force")
        .await
        .assert_successful()
        .assert_error_output_contains("No pending migrations found.");
}
