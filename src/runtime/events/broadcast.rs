use laravel::Result;
use laravel::http::{Request, Response};

/// Forward an authorized subscription to the same named object used by the publisher.
pub async fn subscribe(request: Request, binding: &str, channel: &str) -> Result<Response> {
    crate::websocket::forward(request, binding, channel).await
}
