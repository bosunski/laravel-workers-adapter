#![cfg(target_arch = "wasm32")]

use laravel::{
    db::{SqliteCell, SqliteStatement, connection, migrations, table, values},
    prelude::*,
};
use laravel_workers::{WorkerBindings, database::D1Migrations};
use worker::{Context, Env, HttpRequest, Response, event};

migrations!(fn catalog = "migrations");

#[event(fetch)]
async fn fetch(request: HttpRequest, env: Env, _: Context) -> worker::Result<Response> {
    let origin = laravel_workers::starter::request_origin(&request)?;
    let app = laravel::Application::configure()
        .with_migrations(catalog())
        .with_routing(|routes, _| {
            routes.api(|router| {
                router.get("/labels", labels);
            });
            routes.web(|router| {
                router.post("/guarded", async || "accepted");
            });
        });
    let app = laravel_workers::starter::configure(app, &env, &origin)?;
    let app = WorkerBindings::new(app, &env).d1("d1", "DB")?.finish();

    D1Migrations::new("d1")
        .fetch(app, request, env)
        .await?
        .try_into()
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
