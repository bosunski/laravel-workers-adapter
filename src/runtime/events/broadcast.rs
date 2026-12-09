use laravel::Result;
use laravel::http::{Request, Response};

/// Forward an authorized subscription to the same named object used by the publisher.
pub async fn subscribe(request: Request, binding: &str, channel: &str) -> Result<Response> {
    crate::websocket::forward(request, binding, channel).await
}

/// Forward an authorized subscription with the socket identity assigned by the app.
pub async fn subscribe_with_socket_id(
    request: Request,
    binding: &str,
    channel: &str,
    socket_id: &str,
) -> Result<Response> {
    crate::websocket::forward_subscription(request, binding, channel, Some(socket_id)).await
}
