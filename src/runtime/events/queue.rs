use laravel::{Result, queue::QueueManager};
use worker::MessageBatch;

use crate::runtime::drivers::queue::WorkersDelivery;

/// Run a Cloudflare queue delivery in a booted Laravel application.
pub async fn consume(
    app: &laravel::Application,
    connection: &str,
    batch: MessageBatch<String>,
) -> worker::Result<()> {
    app.scope(async || {
        let manager = laravel::resolve::<QueueManager>().await?;
        process_batch(&manager, connection, batch).await
    })
    .await
    .map_err(crate::worker_error)
}

/// Runs a delivered batch using Laravel's job runner and the active application context.
/// If processing returns an infrastructure error, Cloudflare retries unsettled messages.
pub async fn process_batch(
    manager: &QueueManager,
    connection: &str,
    batch: MessageBatch<String>,
) -> Result<()> {
    let queue = batch.queue();
    for message in batch.raw_iter() {
        manager
            .process_reserved(connection, WorkersDelivery::new(queue.clone(), message))
            .await?;
    }
    Ok(())
}
