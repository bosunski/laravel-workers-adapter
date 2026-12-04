use laravel::Application;
use laravel::foundation::ApplicationBuilder;
use laravel::schedule::run_due_at;
use laravel::time::Timestamp;
use worker::{Error, ScheduledEvent};

/// The timestamp a Cron trigger assigned to this scheduler tick.
pub struct ScheduledAt(pub Timestamp);

/// Run Laravel's due tasks in an application scope using the trigger's timestamp.
pub async fn scheduled(
    application: ApplicationBuilder,
    event: ScheduledEvent,
) -> worker::Result<()> {
    scheduled_with(application, event, async |builder| {
        let app = builder.try_create().map_err(super::worker_error)?;
        app.boot().await.map_err(super::worker_error)?;
        Ok(app)
    })
    .await
}

pub(crate) async fn scheduled_with(
    application: ApplicationBuilder,
    event: ScheduledEvent,
    boot: impl AsyncFnOnce(ApplicationBuilder) -> worker::Result<Application>,
) -> worker::Result<()> {
    let milliseconds = event.schedule();
    if milliseconds.fract() != 0.0
        || !(-8_640_000_000_000_000.0..=8_640_000_000_000_000.0).contains(&milliseconds)
    {
        return Err(Error::RustError("invalid scheduled event timestamp".into()));
    }
    let timestamp =
        Timestamp::from_millisecond(milliseconds as i64).map_err(super::worker_error)?;
    let app = boot(application.with_services(move |services| {
        services.instance(ScheduledAt(timestamp));
    }))
    .await?;
    app.scope(async || run_due_at(timestamp).await)
        .await
        .map_err(super::worker_error)
}
