use laravel::http::{Request, Response};
use laravel::queue::Queueable;
use laravel::workflow::{Run, StepOptions, workflow};
use worker::Env;

#[derive(Queueable)]
struct Followup {
    service: String,
}

#[workflow(name = "incidents.followup")]
impl Followup {
    async fn handle(self, run: &Run) -> laravel::Result<String> {
        let options = StepOptions {
            tries: 1,
            backoff: vec![],
            timeout: None,
        };
        run.step_with("Prepare follow-up", options, move || {
            let service = self.service.clone();
            async move { Ok(format!("Follow up with {service}")) }
        })
        .await
    }
}

async fn start_followup(request: Request) -> laravel::Result<&'static str> {
    let env = request
        .extension::<Env>()
        .ok_or_else(|| laravel::abort(500))?;
    let id = request
        .header("x-run-id")
        .ok_or_else(|| laravel::abort(400))?;
    laravel_workers::workflow::ensure_registered::<Followup>(
        env,
        id,
        std::collections::BTreeMap::from([("service", "Checkout")]),
    )
    .await?;
    Ok("started")
}

async fn subscribe(request: Request) -> laravel::Result<Response> {
    let identity = match request.header("authorization") {
        Some("Bearer alice-test-token") => "1.1",
        Some("Bearer bob-test-token") => "2.2",
        _ => return Err(laravel::abort(403)),
    };
    laravel_workers::broadcast::subscribe_with_socket_id(request, "LIVE", "red", identity).await
}

async fn publish(request: Request) -> laravel::Result<&'static str> {
    let event = laravel::broadcast::private("rooms.red")
        .send_now(
            "report.ready",
            std::collections::BTreeMap::from([("id", 42)]),
        )
        .via("workers");
    if request.uri().path().ends_with("/others") {
        event.except_socket("1.1").await?;
    } else {
        event.await?;
    }
    Ok("published")
}

laravel_workers::worker_entry!(configure());

fn configure() -> laravel::foundation::ApplicationBuilder {
    laravel::Application::configure().with_routing(|routes, _| {
        routes.routes(|router| {
            router.post("/followup", start_followup);
            router.get("/join", subscribe);
            router.post("/emit/others", publish);
            router.post("/emit/all", publish);
        });
    })
}
