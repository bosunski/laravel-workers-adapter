use laravel::{
    Application,
    config::Env as LaravelEnv,
    db::{Migrations, migrations, table, values},
    foundation::ApplicationBuilder,
};
use worker::{Context, Env, Method, Request, Response, event};

laravel_workers::durable_object! {
    pub IncidentTimeline {
        binding: "INCIDENT_TIMELINES",
        connection: "timeline",
        migrations: migration_catalog,
        configure: timeline_app,
        rpc {
            async fn record_opened() -> laravel::Result<()> {
                table("timeline_entries")
                    .connection("timeline")
                    .insert_or_ignore(values! { id: "opened" })
                    .await?;
                Ok(())
            }
        }
    }
}

laravel_workers::durable_object! {
    pub WorkspaceInbox {
        binding: "WORKSPACE_INBOXES",
        connection: "inbox",
        migrations: migration_catalog,
        configure: inbox_app,
        rpc {
            async fn mark_read(message_id: String) -> laravel::Result<bool> {
                let inserted = table("read_messages")
                    .connection("inbox")
                    .insert_or_ignore(values! { id: message_id })
                    .await?;
                Ok(inserted == 1)
            }
        }
    }
}

fn migration_catalog() -> Migrations {
    migrations!("migrations")
}

fn application(origin: &str) -> ApplicationBuilder {
    Application::configure().replace_env(LaravelEnv::from_iter([
        ("APP_ENV", "local"),
        ("APP_URL", origin),
    ]))
}

fn timeline_app(_: &Env, origin: &str) -> worker::Result<ApplicationBuilder> {
    Ok(application(origin).with_routing(|routing, _| {
        routing.routes(|route| {
            route.get("/timeline/{name}", async || -> laravel::Result<String> {
                Ok(table("timeline_entries")
                    .connection("timeline")
                    .count()
                    .await?
                    .to_string())
            });
        });
    }))
}

fn inbox_app(_: &Env, origin: &str) -> worker::Result<ApplicationBuilder> {
    Ok(application(origin).with_routing(|routing, _| {
        routing.routes(|route| {
            route.get("/inbox/{name}", async || -> laravel::Result<String> {
                Ok(table("read_messages")
                    .connection("inbox")
                    .count()
                    .await?
                    .to_string())
            });
        });
    }))
}

#[event(fetch)]
async fn fetch(mut request: Request, env: Env, _: Context) -> worker::Result<Response> {
    let path = request.path();
    match (
        request.method(),
        path.split('/').collect::<Vec<_>>().as_slice(),
    ) {
        (Method::Get, ["", "timeline", name]) => {
            IncidentTimeline::stub(&env, name)?.fetch(request).await
        }
        (Method::Get, ["", "inbox", name]) => {
            WorkspaceInbox::stub(&env, name)?.fetch(request).await
        }
        (Method::Post, ["", "timeline", name]) => {
            IncidentTimeline::stub(&env, name)?
                .record_opened()
                .await
                .map_err(|error| worker::Error::RustError(error.to_string()))?;
            Response::empty()
        }
        (Method::Post, ["", "inbox", name]) => {
            let message_id = request.text().await?;
            let inserted = WorkspaceInbox::stub(&env, name)?
                .mark_read(message_id)
                .await
                .map_err(|error| worker::Error::RustError(error.to_string()))?;
            Response::from_json(&inserted)
        }
        _ => Response::error("Not found", 404),
    }
}
