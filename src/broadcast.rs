use futures_util::future::BoxFuture;
use laravel::broadcast::{Envelope, Transport};
use laravel::http::{Request as LaravelRequest, Response as LaravelResponse};
use laravel::{Error, Result};
use serde::Serialize;
use worker::send::SendFuture;
use worker::{Env, HttpResponse, Method, ObjectNamespace, Request, RequestInit, Url};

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

/// Publishes to one Durable Object per private or presence channel. The namespace must route each
/// channel's suffix to the same object used to authorize subscriptions.
#[derive(Debug)]
pub struct DurableBroadcast {
    namespace: ObjectNamespace,
    prefix: String,
}

impl DurableBroadcast {
    pub fn new(namespace: ObjectNamespace, channel_prefix: impl Into<String>) -> Self {
        Self {
            namespace,
            prefix: channel_prefix.into(),
        }
    }
}

impl Transport for DurableBroadcast {
    fn publish<'a>(&'a self, message: Envelope<'a>) -> BoxFuture<'a, Result<()>> {
        Box::pin(SendFuture::new(async move {
            let targets = message
                .channels
                .iter()
                .map(|channel| {
                    channel
                        .strip_prefix("private-")
                        .or_else(|| channel.strip_prefix("presence-"))
                        .and_then(|name| name.strip_prefix(&self.prefix))
                        .filter(|suffix| !suffix.is_empty())
                        .ok_or_else(|| {
                            Error::msg("Broadcast channel is outside the configured namespace")
                        })
                })
                .collect::<Result<Vec<_>>>()?;
            let payload = serde_json::from_str(message.data)?;
            for (target, channel) in targets.into_iter().zip(message.channels) {
                let body = serde_json::to_string(&Event {
                    event: message.name,
                    channel,
                    payload: &payload,
                    except: message.socket,
                })?;
                let mut init = RequestInit::new();
                init.with_method(Method::Post).with_body(Some(body.into()));
                let request = Request::new_with_init("https://durable-object/broadcast", &init)
                    .map_err(binding_error)?;
                let response = self
                    .namespace
                    .get_by_name(target)
                    .map_err(binding_error)?
                    .fetch_with_request(request)
                    .await
                    .map_err(binding_error)?;
                if response.status_code() != 204 {
                    return Err(Error::msg(format!(
                        "Durable Object rejected broadcast ({})",
                        response.status_code()
                    )));
                }
            }

            Ok(())
        }))
    }
}

#[derive(Serialize)]
struct Event<'a> {
    event: &'a str,
    channel: &'a str,
    payload: &'a serde_json::Value,
    except: Option<&'a str>,
}

fn binding_error(error: worker::Error) -> Error {
    Error::msg(error.to_string())
}
