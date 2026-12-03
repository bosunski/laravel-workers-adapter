use std::future::Future;
use std::pin::Pin;
use std::task::{Context as PollContext, Poll};

use laravel::axum::body::Body;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use worker::send::SendWrapper;

use laravel::Application;
use laravel::foundation::ApplicationBuilder;
use opentelemetry::Context;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::transform::trace::tonic::group_spans_by_resource_and_scope;
use opentelemetry_sdk::Resource;
use opentelemetry_sdk::error::OTelSdkResult;
use opentelemetry_sdk::trace::{Sampler, SdkTracerProvider, Span, SpanData, SpanProcessor};
use tracing::instrument::WithSubscriber;
use worker::{Env, Fetch, Headers, HttpRequest, Method, Request, RequestInit};

const MAX_SPANS: usize = 256;

/// Exports one Worker's invocation to an HTTP/JSON OTLP endpoint without a background thread.
#[derive(Clone)]
pub struct WorkersTelemetry {
    endpoint: String,
    authorization: String,
    service: String,
}

impl WorkersTelemetry {
    pub fn new(endpoint: String, authorization: String, service: String) -> Self {
        Self {
            endpoint,
            authorization,
            service,
        }
    }

    pub async fn fetch(
        &self,
        application: ApplicationBuilder,
        request: HttpRequest,
        env: Env,
        context: worker::Context,
    ) -> worker::Result<laravel::axum::response::Response> {
        let app = super::with_workers_fetch(application)
            .try_create()
            .map_err(super::worker_error)?;
        let trace = InvocationTrace::new(&self.service, false);
        let dispatch = app.trace_dispatch(&trace.provider);
        let response = super::dispatch(app, request, env)
            .with_subscriber(dispatch.clone())
            .await;
        match response {
            Ok(response) => Ok(response.map(|body| {
                Body::new(TracedBody {
                    body: Some(body),
                    dispatch,
                    completion: Some((SendWrapper::new(context), self.clone(), trace)),
                })
            })),
            Err(error) => {
                context.wait_until(trace.finish(self.clone()));
                Err(error)
            }
        }
    }

    /// Trace work done through Laravel. Queue consumers sample only messages with a sampled parent.
    pub async fn trace<T>(
        &self,
        app: &Application,
        parent_only: bool,
        work: impl Future<Output = T>,
    ) -> T {
        let trace = InvocationTrace::new(&self.service, parent_only);
        let output = work
            .with_subscriber(app.trace_dispatch(&trace.provider))
            .await;
        trace.finish(self.clone()).await;
        output
    }

    async fn flush(&self, spans: Vec<SpanData>, resource: &Resource) -> worker::Result<()> {
        let payload = ExportTraceServiceRequest {
            resource_spans: group_spans_by_resource_and_scope(spans, &resource.into()),
        };
        let body = serde_json::to_string(&payload).map_err(super::worker_error)?;
        let headers = Headers::new();
        headers.set("Content-Type", "application/json")?;
        headers.set("Authorization", &self.authorization)?;
        let mut init = RequestInit::new();
        init.with_method(Method::Post)
            .with_headers(headers)
            .with_body(Some(body.into()));
        let response = Fetch::Request(Request::new_with_init(&self.endpoint, &init)?)
            .send()
            .await?;
        if !(200..300).contains(&response.status_code()) {
            return Err(super::worker_error(format!(
                "collector returned HTTP {}",
                response.status_code()
            )));
        }
        Ok(())
    }
}

struct InvocationTrace {
    buffer: SpanBuffer,
    resource: Resource,
    provider: SdkTracerProvider,
}

impl InvocationTrace {
    fn new(service: &str, parent_only: bool) -> Self {
        let buffer = SpanBuffer::default();
        let resource = Resource::builder_empty()
            .with_service_name(service.to_owned())
            .build();
        let root = if parent_only {
            Sampler::AlwaysOff
        } else {
            Sampler::AlwaysOn
        };
        let provider = SdkTracerProvider::builder()
            .with_span_processor(buffer.clone())
            .with_sampler(Sampler::ParentBased(Box::new(root)))
            .with_resource(resource.clone())
            .build();
        Self {
            buffer,
            resource,
            provider,
        }
    }

    async fn finish(self, exporter: WorkersTelemetry) {
        let spans = std::mem::take(
            &mut *self
                .buffer
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        if !spans.is_empty()
            && let Err(error) = exporter.flush(spans, &self.resource).await
        {
            worker::console_error!("OTLP export failed: {error}");
        }
    }
}

struct TracedBody {
    body: Option<Body>,
    dispatch: tracing::Dispatch,
    completion: Option<(
        SendWrapper<worker::Context>,
        WorkersTelemetry,
        InvocationTrace,
    )>,
}

impl TracedBody {
    fn finish(&mut self) {
        tracing::dispatcher::with_default(&self.dispatch, || drop(self.body.take()));
        if let Some((context, exporter, trace)) = self.completion.take() {
            context.wait_until(trace.finish(exporter));
        }
    }
}

impl Drop for TracedBody {
    fn drop(&mut self) {
        self.finish();
    }
}

impl http_body::Body for TracedBody {
    type Data = bytes::Bytes;
    type Error = laravel::axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut PollContext<'_>,
    ) -> Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
        let this = &mut *self;
        let result = tracing::dispatcher::with_default(&this.dispatch, || match &mut this.body {
            Some(body) => Pin::new(body).poll_frame(cx),
            None => Poll::Ready(None),
        });
        if matches!(result, Poll::Ready(None) | Poll::Ready(Some(Err(_)))) {
            this.finish();
        }
        result
    }

    fn is_end_stream(&self) -> bool {
        self.body
            .as_ref()
            .is_none_or(http_body::Body::is_end_stream)
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.body.as_ref().map_or_else(
            || http_body::SizeHint::with_exact(0),
            http_body::Body::size_hint,
        )
    }
}

#[derive(Clone, Debug, Default)]
struct SpanBuffer(Arc<Mutex<Vec<SpanData>>>);

impl SpanProcessor for SpanBuffer {
    fn on_start(&self, _: &mut Span, _: &Context) {}

    fn on_end(&self, span: SpanData) {
        let mut spans = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if spans.len() < MAX_SPANS {
            spans.push(span);
        }
    }

    fn force_flush(&self) -> OTelSdkResult {
        Ok(())
    }

    fn shutdown_with_timeout(&self, _: Duration) -> OTelSdkResult {
        Ok(())
    }
}
