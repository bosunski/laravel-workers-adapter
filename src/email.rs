use laravel::mail::{Email, SentMessage, Transport};
use laravel::{Error, Result};
use worker::{EmailMessage, SendEmail, send::SendFuture};

/// Sends a Laravel mailable through a Cloudflare Email Sending binding.
/// The MIME envelope supports one recipient. Use a separate mailable for each recipient.
pub struct WorkersMail {
    binding: SendEmail,
}

impl WorkersMail {
    pub const fn new(binding: SendEmail) -> Self {
        Self { binding }
    }
}

impl Transport for WorkersMail {
    async fn send(&self, email: &Email) -> Result<SentMessage> {
        let [recipient] = email.to() else {
            return Err(Error::msg("Workers Mail requires exactly one To recipient"));
        };
        if !email.cc().is_empty() || !email.bcc().is_empty() {
            return Err(Error::msg("Workers Mail does not support Cc or Bcc"));
        }
        if !email.tags().is_empty() {
            return Err(Error::msg("Workers Mail does not support provider tags"));
        }
        let mime = String::from_utf8(email.to_mime().await?)
            .map_err(|error| Error::msg(error.to_string()))?;
        SendFuture::new(async {
            let message = EmailMessage::new(email.from().email(), recipient.email(), &mime)
                .map_err(|error| Error::msg(error.to_string()))?;
            let receipt = self
                .binding
                .send(&message)
                .await
                .map_err(|error| Error::msg(error.to_string()))?;
            Ok(SentMessage::new(receipt.message_id()))
        })
        .await
    }
}
