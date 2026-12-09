#![cfg(target_arch = "wasm32")]

use laravel::foundation::ApplicationBuilder;
use laravel::{
    db::{SqliteCell, SqliteStatement, connection, migrations, table, values},
    prelude::*,
};

migrations!(fn catalog = "migrations");

laravel_workers::worker_entry!(configure(), views = false);

fn configure() -> ApplicationBuilder {
    laravel::Application::configure()
        .with_migrations(catalog())
        .with_routing(|routes, _| {
            routes.api(|router| {
                router.get("/labels", labels);
            });
            routes.web(|router| {
                router.post("/guarded", async || "accepted");
            });
        })
}

async fn labels() -> laravel::Result<Json<serde_json::Value>> {
    let database = connection("d1")?;
    table("labels")
        .insert_or_ignore(values! {key: "retained"})
        .await?;
    let failed_batch = database
        .execute_sqlite_batch(vec![
            SqliteStatement {
                sql: "INSERT INTO labels (key) VALUES (?)".into(),
                bindings: vec![SqliteCell::Text("rolled-back".into())],
            },
            SqliteStatement {
                sql: "INSERT INTO absent_table (key) VALUES (?)".into(),
                bindings: vec![SqliteCell::Text("fail".into())],
            },
        ])
        .await;

    Ok(Json(serde_json::json!({
        "batch_rejected": failed_batch.is_err(),
        "labels": table("labels").count().await?,
        "migrations": table("migrations").count().await?,
    })))
}
