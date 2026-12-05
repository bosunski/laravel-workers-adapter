use laravel::http::{Request as LaravelRequest, Response as LaravelResponse};
use laravel::{Error, Result};
use worker::send::SendFuture;
use worker::{Env, HttpResponse, Request, Url};

/// Forward an authorized Laravel route's same-origin upgrade to the named broadcast object.
///
/// The route must authorize the subscription and resolve the same object name as the publisher.
pub async fn subscribe(
    request: LaravelRequest,
    binding: &str,
    channel: &str,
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
        let request = Request::try_from(request.into_http()).map_err(binding_error)?;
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
