#![cfg(target_arch = "wasm32")]

use std::rc::Rc;

use laravel::axum::extract::Path;
use laravel::foundation::ApplicationBuilder;
use laravel::model::{create, model};
use laravel::{
    db::{SqliteCell, SqliteStatement, col, connection, migrations, table, values},
    prelude::*,
};
use laravel_workers::{
    WorkerBindings,
    database::{D1Migrations, ShardedD1, ShardedD1Error},
    starter,
};
use worker::{Context, Env, HttpRequest, Response, event};

migrations!(fn catalog = "migrations");

thread_local! {
    static INITIAL_SHARDS: Rc<ShardedD1> = Rc::new(ShardedD1::new("DIRECTORY", &["DB_01"]));
    static SHARDS: Rc<ShardedD1> = Rc::new(ShardedD1::new("DIRECTORY", &["DB_01", "DB_02", "ALIAS"]));
}

#[event(fetch)]
async fn fetch(request: HttpRequest, env: Env, _: Context) -> worker::Result<Response> {
    let path = request.uri().path().to_owned();
    let origin = starter::request_origin(&request)?;
    let app = starter::configure(configure(), &env, &origin)?;
    if env.var("TEST_SINGLE_DATABASE").is_ok() {
        let app = WorkerBindings::new(app, &env)
            .d1("incident_store", "DB")?
            .finish();
        return D1Migrations::new("incident_store")
            .fetch(app, request, env)
            .await?
            .try_into();
    }

    let shards = SHARDS.with(Rc::clone);
    if let Some(binding) = path.strip_prefix("/test/register-broken/") {
        // This migration catalog cannot succeed on the selected fresh shard.
        let app = app.with_migrations(broken_catalog());
        return result_response(shards.register_shard(app, &env, binding).await);
    }
    if let Some(binding) = path.strip_prefix("/test/register/") {
        return result_response(shards.register_shard(app, &env, binding).await);
    }
    if let Some(key) = path.strip_prefix("/test/create/") {
        return result_response(shards.create_partition(&env, key).await);
    }
    let (router, partition) = if let Some(key) = path.strip_prefix("/api/shards/initial/") {
        (INITIAL_SHARDS.with(Rc::clone), key)
    } else if let Some(key) = path.strip_prefix("/api/shards/expanded/") {
        (shards, key)
    } else {
        return starter::serve(configure(), request, env).await;
    };
    match router.fetch(app, request, env, partition).await {
        Ok(response) => Ok(response),
        Err(error) => result_response(Err(error)),
    }
}

fn result_response(result: Result<(), ShardedD1Error>) -> worker::Result<Response> {
    match result {
        Ok(()) => Response::empty().map(|response| response.with_status(204)),
        Err(error) => {
            let status = match error {
                ShardedD1Error::UnknownPartition => 404,
                ShardedD1Error::NoCapacity
                | ShardedD1Error::IdentityMismatch
                | ShardedD1Error::PartitionMismatch => 409,
                ShardedD1Error::MissingBinding => 503,
                _ => 500,
            };
            Response::error(error.to_string(), status)
        }
    }
}

migrations!(fn broken_catalog = "broken-migrations");

#[model(table = "labels")]
struct Label {
    #[key]
    key: String,
    value: Option<String>,
}

async fn write_label(Json(value): Json<String>) -> laravel::Result<Json<Label>> {
    Ok(Json(
        create!(Label {
            key: "shared-id",
            value
        })
        .await?,
    ))
}

async fn read_label() -> laravel::Result<Json<Option<Label>>> {
    Ok(Json(Label::find("shared-id".to_owned()).await?))
}

#[model(table = "incidents", connection = "incident_store")]
struct Incident {
    #[key]
    id: String,
}

async fn store_incident(Path(id): Path<String>) -> laravel::Result<Json<Incident>> {
    Ok(Json(create!(Incident { id }).await?))
}

async fn store_body_id(Json(id): Json<String>) -> laravel::Result<Json<Incident>> {
    Ok(Json(create!(Incident { id }).await?))
}

async fn show_incident(Path(id): Path<String>) -> laravel::Result<Json<Option<Incident>>> {
    Ok(Json(Incident::find(id).await?))
}

async fn list_incidents() -> laravel::Result<Json<Vec<Incident>>> {
    Ok(Json(Incident::all().await?))
}

#[model(table = "incidents", connection = "incident_store")]
struct IncidentDetails {
    title: Option<String>,
    #[key]
    id: String,
}

async fn list_details() -> laravel::Result<Json<Vec<IncidentDetails>>> {
    Ok(Json(IncidentDetails::all().await?))
}

#[model(table = "incidents", connection = "incident_store")]
struct Report {
    #[key]
    id: String,
    title: Option<String>,
    priority: i64,
}

async fn filtered_reports() -> laravel::Result<Json<Vec<Report>>> {
    let reports = Report::query()
        .filter(Report::priority.between(2, 10))
        .filter(Report::title.contains("50%") | Report::title.is_null())
        .get()
        .await?;
    Ok(Json(reports))
}

async fn selected_reports() -> laravel::Result<Json<Vec<Report>>> {
    let reports = Report::query()
        .filter(Report::id.is_in(["incident-40", "incident-41", "incident-45"]))
        .filter(Report::priority.ge(2))
        .filter(!Report::title.is_null())
        .get()
        .await?;
    Ok(Json(reports))
}

async fn table_reports() -> laravel::Result<Json<Vec<Report>>> {
    let reports = connection("incident_store")?
        .table("incidents")
        .filter(col("priority").ge(10))
        .get()
        .await?;
    Ok(Json(reports))
}

async fn search_reports(Json(text): Json<String>) -> laravel::Result<Json<Vec<Report>>> {
    Ok(Json(
        Report::query()
            .filter(Report::title.contains(text))
            .get()
            .await?,
    ))
}

async fn ordered_reports() -> laravel::Result<Json<Vec<Report>>> {
    let reports = Report::query()
        .filter(Report::priority.ge(2))
        .order_by(Report::title.asc())
        .order_by(Report::priority.desc())
        .order_by(Report::id.asc())
        .get()
        .await?;
    Ok(Json(reports))
}

async fn priorities() -> laravel::Result<Json<Vec<Report>>> {
    let reports = Report::query()
        .order_by(Report::priority.desc())
        .get()
        .await?;
    Ok(Json(reports))
}

async fn table_page() -> laravel::Result<Json<Vec<Report>>> {
    let rows = connection("incident_store")?
        .table("incidents")
        .order_by(col("id").asc())
        .limit(2)
        .get()
        .await?;
    Ok(Json(rows))
}

type Detail = (Option<String>, String, Vec<u8>, i64, String);

async fn projected_details() -> laravel::Result<Json<Vec<Detail>>> {
    let details = connection("incident_store")?
        .table("incidents")
        .select(["present", "id", "definition", "42", "__proto__"])
        .filter(col("42").between(2, 5))
        .order_by(col("42").desc())
        .limit(2)
        .get()
        .await?;
    Ok(Json(details))
}

async fn report_counts() -> laravel::Result<Json<[u64; 4]>> {
    let total = Report::query().count().await?;
    let filtered = Report::query()
        .filter(Report::priority.ge(2))
        .filter(Report::title.is_null() | Report::title.starts_with("50%"))
        .order_by(Report::priority.desc())
        .count()
        .await?;
    let empty = Report::query()
        .filter(Report::priority.lt(0))
        .count()
        .await?;
    let table = connection("incident_store")?
        .table("incidents")
        .filter(col("priority").ge(10))
        .count()
        .await?;
    Ok(Json([total, filtered, empty, table]))
}

async fn window_counts() -> laravel::Result<Json<[u64; 3]>> {
    let capped = Report::query().offset(1).limit(2).count().await?;
    let empty = Report::query()
        .offset(4_294_967_296)
        .limit(3)
        .count()
        .await?;
    let tail = Report::query().offset(4).count().await?;
    Ok(Json([capped, empty, tail]))
}

async fn report_page() -> laravel::Result<Json<laravel::pagination::Paginator<Report>>> {
    let page = Report::query()
        .filter(Report::priority.ge(2))
        .order_by(Report::priority.desc())
        .order_by(Report::id.asc())
        .paginate(2)
        .await?;
    Ok(Json(page))
}

async fn report_page_20() -> laravel::Result<Json<laravel::pagination::Paginator<Report>>> {
    let page = Report::query()
        .filter(Report::priority.ge(2))
        .order_by(Report::priority.desc())
        .order_by(Report::id.asc())
        .paginate(20)
        .await?;
    Ok(Json(page))
}

async fn report_slice(Path(offset): Path<u64>) -> laravel::Result<Json<Vec<Report>>> {
    let rows = Report::query()
        .order_by(Report::title.asc())
        .order_by(Report::priority.desc())
        .order_by(Report::id.asc())
        .limit(3)
        .offset(offset)
        .get()
        .await?;
    Ok(Json(rows))
}

async fn simple_page() -> laravel::Result<Json<laravel::pagination::SimplePaginator<Report>>> {
    let page = Report::query()
        .order_by(Report::id.desc())
        .simple_paginate(2)
        .await?;
    Ok(Json(page))
}

async fn cursor_page() -> laravel::Result<Json<laravel::pagination::CursorPaginator<Report>>> {
    let page = Report::query()
        .filter(Report::priority.ge(2))
        .order_by(Report::priority.desc())
        .order_by(Report::id.asc())
        .cursor_paginate(2)
        .await?;
    Ok(Json(page))
}

async fn default_page() -> laravel::Result<Json<laravel::pagination::Paginator<Report>>> {
    Ok(Json(Report::query().paginate(2).await?))
}

async fn report_window() -> laravel::Result<Json<(u64, Vec<Report>)>> {
    let query = Report::query()
        .filter(Report::priority.ge(2))
        .order_by(Report::priority.desc())
        .order_by(Report::id.asc())
        .limit(3)
        .offset(3);
    Ok(Json((query.count().await?, query.get().await?)))
}

async fn update_report(Path(id): Path<String>) -> laravel::Result<Json<Report>> {
    let mut report = Report::find_or_fail(id).await?;
    report.update().priority(7).title("resolved").await?;
    Ok(Json(report))
}

async fn update_selected(Path(id): Path<String>) -> laravel::Result<Json<u64>> {
    let changed = Report::query()
        .filter(Report::id.eq(id))
        .update()
        .priority(8)
        .await?;
    Ok(Json(changed))
}

async fn update_table(Path(id): Path<String>) -> laravel::Result<Json<u64>> {
    let changed = connection("incident_store")?
        .table("incidents")
        .filter(col("id").eq(id))
        .update(values! { title: "reviewed" })
        .await?;
    Ok(Json(changed))
}

async fn move_key() -> laravel::Result<Json<u64>> {
    let changed = connection("incident_store")?
        .table("incidents")
        .filter(col("id").eq("incident-40"))
        .update(values! { "ID": "other" })
        .await?;
    Ok(Json(changed))
}

async fn broad_update() -> laravel::Result<Json<u64>> {
    let changed = Report::query()
        .filter(Report::priority.ge(1))
        .update()
        .priority(20)
        .await?;
    Ok(Json(changed))
}

async fn delete_report(Path(id): Path<String>) -> laravel::Result<Json<Option<Report>>> {
    let report = Report::find_or_fail(id.clone()).await?;
    report.delete().await?;
    Ok(Json(Report::find(id).await?))
}

async fn delete_selected(Path(id): Path<String>) -> laravel::Result<Json<u64>> {
    let deleted = Report::query().filter(Report::id.eq(id)).delete().await?;
    Ok(Json(deleted))
}

async fn delete_table(Path(id): Path<String>) -> laravel::Result<Json<u64>> {
    let deleted = connection("incident_store")?
        .table("incidents")
        .filter(col("id").eq(id))
        .delete()
        .await?;
    Ok(Json(deleted))
}

async fn broad_delete() -> laravel::Result<Json<u64>> {
    Ok(Json(Report::query().delete().await?))
}

async fn multiple_delete() -> laravel::Result<Json<u64>> {
    let deleted = Report::query()
        .filter(Report::id.eq("incident-40") | Report::id.eq("incident-45"))
        .delete()
        .await?;
    Ok(Json(deleted))
}

async fn duplicate_columns() -> laravel::Result<String> {
    let result = connection("incident_store")?
        .query("insert into `incidents` (`ID`, `id`) values (?, ?)")
        .bind("incident-40")
        .bind("incident-41")
        .statement()
        .await;
    Ok(match result {
        Ok(_) => "accepted".into(),
        Err(error) => error.to_string(),
    })
}

fn configure() -> ApplicationBuilder {
    laravel::Application::configure()
        .with_migrations(catalog())
        .with_routing(|routes, _| {
            routes.api(|router| {
                router.get("/labels", labels);
                router.post("/duplicate-columns", duplicate_columns);
                router.get("/incidents", list_incidents);
                router.post("/incidents", store_body_id);
                router.get("/incident-details", list_details);
                router.get("/reports/filtered", filtered_reports);
                router.get("/reports/selected", selected_reports);
                router.get("/reports/table", table_reports);
                router.post("/reports/search", search_reports);
                router.get("/reports/ordered", ordered_reports);
                router.get("/reports/priorities", priorities);
                router.get("/reports/projected", projected_details);
                router.get("/reports/table-page", table_page);
                router.get("/reports/counts", report_counts);
                router.get("/reports/window-counts", window_counts);
                router.get("/reports/page", report_page);
                router.get("/reports/page-20", report_page_20);
                router.get("/reports/slice/{offset}", report_slice);
                router.get("/reports/simple", simple_page);
                router.get("/reports/default-page", default_page);
                router.get("/reports/cursor", cursor_page);
                router.get("/reports/window", report_window);
                router.post("/reports/update/{id}", update_report);
                router.post("/reports/update-selected/{id}", update_selected);
                router.post("/reports/update-table/{id}", update_table);
                router.post("/reports/move-key", move_key);
                router.post("/reports/broad-update", broad_update);
                router.post("/reports/delete/{id}", delete_report);
                router.post("/reports/delete-selected/{id}", delete_selected);
                router.post("/reports/delete-table/{id}", delete_table);
                router.post("/reports/broad-delete", broad_delete);
                router.post("/reports/multiple-delete", multiple_delete);
                router.get("/incidents/{id}", show_incident);
                router.post("/incidents/{id}", store_incident);
                for path in [
                    "/shards/initial/{partition}",
                    "/shards/expanded/{partition}",
                ] {
                    router.get(path, read_label);
                    router.post(path, write_label);
                }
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
