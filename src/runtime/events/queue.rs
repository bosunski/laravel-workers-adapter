use std::time::Duration;

use laravel::queue::{Driver, QueueManager, Reservation, ReservedJob};
use laravel::{Error, Result};
use worker::send::{SendFuture, SendWrapper};
use worker::{
    MessageBatch, MessageBuilder, MessageExt, Queue, QueueRetryOptionsBuilder, RawMessage,
};

/// The producer side of a push-delivered Cloudflare queue connection.
pub struct WorkersQueue {
    binding: Queue,
    name: String,
}

impl WorkersQueue {
    pub fn new(binding: Queue, name: impl Into<String>) -> Self {
        Self {
            binding,
            name: name.into(),
        }
    }
}

impl Driver for WorkersQueue {
    type Job = WorkersDelivery;

    async fn push(&self, queue: &str, payload: String, delay: Duration) -> Result<()> {
        if queue != self.name {
            return Err(Error::msg(format!(
                "The Workers binding serves queue `{}`, not `{queue}`",
                self.name
            )));
        }
        let seconds = delay_seconds(delay)?;
        SendFuture::new(async {
            self.binding
                .send::<String, _>(MessageBuilder::new(payload).delay_seconds(seconds).build())
                .await
                .map_err(|error| Error::msg(error.to_string()))
        })
        .await
    }

    async fn reserve(&self, _queues: &[String]) -> Result<Option<Self::Job>> {
        Err(Error::msg("Consume this Workers queue from a queue event"))
    }

    async fn clear(&self, _queue: &str) -> Result<u64> {
        Err(Error::msg(
            "Queue clearing is unavailable through a Workers producer binding",
        ))
    }
}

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
        let payload = message.body().as_string().unwrap_or_default();
        manager
            .process_reserved(
                connection,
                WorkersDelivery {
                    queue: queue.clone(),
                    payload,
                    message: SendWrapper::new(message),
                },
            )
            .await?;
    }
    Ok(())
}

/// A message delivered to a Worker queue event.
pub struct WorkersDelivery {
    queue: String,
    payload: String,
    message: SendWrapper<RawMessage>,
}

impl ReservedJob for WorkersDelivery {
    fn queue(&self) -> &str {
        &self.queue
    }
    fn payload(&self) -> &str {
        &self.payload
    }
    fn attempts(&self) -> u32 {
        self.message.attempts()
    }

    async fn renew(&self) -> Result<Reservation> {
        // Cloudflare owns the delivery lease for the lifetime of the queue invocation.
        Ok(Reservation::Held)
    }

    async fn delete(&self) -> Result<Reservation> {
        self.message.ack();
        Ok(Reservation::Held)
    }

    async fn release(&self, delay: Duration) -> Result<Reservation> {
        let options = QueueRetryOptionsBuilder::new()
            .with_delay_seconds(delay_seconds(delay)?)
            .build();
        self.message.retry_with_options(&options);
        Ok(Reservation::Held)
    }
}

fn delay_seconds(delay: Duration) -> Result<u32> {
    delay
        .as_secs()
        .saturating_add(u64::from(delay.subsec_nanos() > 0))
        .try_into()
        .map_err(|_| Error::msg("Queue delay does not fit in seconds"))
}
