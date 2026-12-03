use bytes::Bytes;
use futures_util::{StreamExt, future::BoxFuture, stream};
use http::{Request, Response};
use laravel::http::client::{ConnectionError, HttpTransport, TransportBody};
use worker::{
    AbortController, Fetch, Headers, ResponseBody,
    js_sys::Uint8Array,
    send::{SendFuture, SendWrapper},
    web_sys,
};

/// Outbound HTTP through the Workers Fetch API. Redirects are returned to the caller.
pub struct WorkersFetch;

impl HttpTransport for WorkersFetch {
    fn send(
        &self,
        request: Request<Bytes>,
    ) -> BoxFuture<'static, Result<Response<TransportBody>, ConnectionError>> {
        Box::pin(SendFuture::new(send(request)))
    }
}

async fn send(request: Request<Bytes>) -> Result<Response<TransportBody>, ConnectionError> {
    let (parts, bytes) = request.into_parts();
    let url = parts.uri.to_string();
    let failed = || ConnectionError::transport_failed(&url);
    let headers = Headers::new();
    for (name, value) in &parts.headers {
        headers
            .append(name.as_str(), value.to_str().map_err(|_| failed())?)
            .map_err(|_| failed())?;
    }

    let init = web_sys::RequestInit::new();
    init.set_method(parts.method.as_str());
    init.set_headers(headers.as_ref());
    init.set_redirect(web_sys::RequestRedirect::Manual);
    if !bytes.is_empty() {
        init.set_body(&Uint8Array::from(bytes.as_ref()));
    }
    let request =
        web_sys::Request::new_with_str_and_init(url.as_str(), &init).map_err(|_| failed())?;
    let abort = AbortOnDrop(Some(AbortController::default()));
    let signal = abort
        .0
        .as_ref()
        .expect("abort controller is active")
        .signal();
    let mut upstream = Fetch::Request(request.into())
        .send_with_signal(&signal)
        .await
        .map_err(|_| failed())?;

    let mut response = Response::builder().status(upstream.status_code());
    for (name, value) in upstream.headers().entries() {
        response = response.header(name, value);
    }
    let stream: TransportBody = match upstream.body() {
        ResponseBody::Empty => stream::empty().boxed(),
        _ => {
            let source = SendWrapper::new(upstream.stream().map_err(|_| failed())?);
            stream::unfold(
                (source, SendWrapper::new(abort), url.clone()),
                |(mut source, mut abort, url)| async move {
                    match SendFuture::new(source.next()).await {
                        Some(chunk) => {
                            let chunk = chunk
                                .map(Bytes::from)
                                .map_err(|_| ConnectionError::transport_failed(&url));
                            Some((chunk, (source, abort, url)))
                        }
                        None => {
                            abort.disarm();
                            None
                        }
                    }
                },
            )
            .boxed()
        }
    };
    response.body(stream).map_err(|_| failed())
}

struct AbortOnDrop(Option<AbortController>);

impl AbortOnDrop {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(controller) = self.0.take() {
            controller.abort();
        }
    }
}
