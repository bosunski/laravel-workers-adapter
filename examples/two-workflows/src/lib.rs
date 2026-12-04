use laravel::{
    Application, Result,
    config::Env as LaravelEnv,
    queue::Queueable,
    workflow::{Run, StepOptions, workflow},
};
use worker::{Context, Env, HttpRequest, event};

#[derive(Queueable)]
struct Followup {
    service: String,
}

#[workflow(name = "incidents.followup")]
impl Followup {
    async fn handle(self, run: &Run) -> Result<String> {
        run.step_with("Prepare follow-up", once(), move || {
            let service = self.service.clone();
            async move { Ok(format!("Follow up with {service}")) }
        })
        .await
    }
}

#[derive(Queueable)]
struct SendIncidentDigest {
    incidents: u32,
}

#[workflow(name = "incidents.digest")]
impl SendIncidentDigest {
    async fn handle(self, run: &Run) -> Result<String> {
        run.step_with("Prepare incident digest", once(), move || async move {
            Ok(format!("{} incidents in the digest", self.incidents))
        })
        .await
    }
}

fn once() -> StepOptions {
    StepOptions {
        tries: 1,
        backoff: Vec::new(),
        timeout: None,
    }
}

#[event(fetch)]
async fn fetch(
    request: HttpRequest,
    env: Env,
    _: Context,
) -> worker::Result<laravel::axum::response::Response> {
    let app = Application::configure()
        .replace_env(LaravelEnv::from_iter([("APP_ENV", "local")]))
        .with_routing(|routing, _| {
            routing.routes(|route| {
                laravel_workers::workflow::register::<Followup>(route);
                laravel_workers::workflow::register::<SendIncidentDigest>(route);
            });
        });
    laravel_workers::fetch(app, request, env).await
}
