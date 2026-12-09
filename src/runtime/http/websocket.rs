use laravel::http::{Request as LaravelRequest, Response as LaravelResponse};
use laravel::{Error, Result};
use worker::send::SendFuture;
use worker::{Env, HttpResponse, Request, Url};

pub(crate) const SOCKET_ID: &str = "x-laravel-workers-socket-id";

/// Forward an authorized Laravel route's same-origin upgrade to a named Durable Object.
pub async fn forward(
    request: LaravelRequest,
    binding: &str,
    channel: &str,
) -> Result<LaravelResponse> {
    forward_subscription(request, binding, channel, None).await
}

pub(crate) async fn forward_subscription(
    request: LaravelRequest,
    binding: &str,
    channel: &str,
    socket_id: Option<&str>,
) -> Result<LaravelResponse> {
    let url =
        Url::parse(&request.uri().to_string()).map_err(|error| Error::msg(error.to_string()))?;
    let origin = url.origin().ascii_serialization();
    if request.method() != http::Method::GET
        || !request
            .header(http::header::UPGRADE)
            .is_some_and(|upgrade| upgrade.eq_ignore_ascii_case("websocket"))
        || request.header(http::header::ORIGIN) != Some(origin.as_str())
    {
        return Err(laravel::abort(403));
    }

    SendFuture::new(async move {
        let env = request
            .extension::<Env>()
            .ok_or_else(|| Error::msg("Missing Worker environment"))?;
        let stub = env
            .durable_object(binding)
            .and_then(|namespace| namespace.get_by_name(channel))
            .map_err(binding_error)?;
        let mut request = request.into_http();
        request.headers_mut().remove(SOCKET_ID);
        if let Some(id) = socket_id {
            let value =
                http::HeaderValue::from_str(id).map_err(|error| Error::msg(error.to_string()))?;
            request.headers_mut().insert(SOCKET_ID, value);
        }
        let request = Request::try_from(request).map_err(binding_error)?;
        let response = stub
            .fetch_with_request(request)
            .await
            .map_err(binding_error)?;
        let response = HttpResponse::try_from(response).map_err(binding_error)?;
        Ok(LaravelResponse::from_http(
            response.map(laravel::axum::body::Body::new),
        ))
    })
    .await
}

fn binding_error(error: worker::Error) -> Error {
    Error::msg(error.to_string())
}
