use std::pin::Pin;
use std::task::{Context as PollContext, Poll};

use laravel::axum::body::Body;
use worker::send::SendWrapper;

use super::{InvocationTrace, WorkersTelemetry};

pub(super) struct TracedBody {
    body: Option<Body>,
    dispatch: tracing::Dispatch,
    completion: Option<(
        SendWrapper<worker::Context>,
        WorkersTelemetry,
        InvocationTrace,
    )>,
}

impl TracedBody {
    pub(super) fn new(
        body: Body,
        dispatch: tracing::Dispatch,
        context: worker::Context,
        exporter: WorkersTelemetry,
        trace: InvocationTrace,
    ) -> Self {
        Self {
            body: Some(body),
            dispatch,
            completion: Some((SendWrapper::new(context), exporter, trace)),
        }
    }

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
