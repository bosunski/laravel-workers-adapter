use std::time::Duration;

use futures_util::future::BoxFuture;
use laravel::workflow::{StepExecutor, StepOptions, StepWork};
use laravel::{Error, Result};
use serde::Serialize;
use wasm_bindgen::{JsCast, JsValue, closure::Closure};
use worker::js_sys::{Function, Promise};
use worker::send::{SendFuture, SendWrapper};
use worker::wasm_bindgen_futures::{JsFuture, future_to_promise};

/// Connects Laravel workflow steps to a Cloudflare Workflow invocation.
///
/// Supply a function that forwards `(name, config, work)` to `step.do`, passing the
/// Cloudflare step context's attempt number to `work`.
pub struct WorkersSteps {
    step: SendWrapper<Function>,
    wait: Option<SendWrapper<Function>>,
}

impl WorkersSteps {
    pub fn new(step: Function) -> Self {
        Self {
            step: SendWrapper::new(step),
            wait: None,
        }
    }

    /// Supply the callback that bridges Laravel waits to Cloudflare's `step.waitForEvent`.
    #[must_use]
    pub fn with_wait(mut self, wait: Function) -> Self {
        self.wait = Some(SendWrapper::new(wait));
        self
    }
}

impl StepExecutor for WorkersSteps {
    fn execute(
        &self,
        name: String,
        options: StepOptions,
        work: StepWork,
    ) -> BoxFuture<'_, Result<String>> {
        Box::pin(SendFuture::new(async move {
            let config = serde_wasm_bindgen::to_value(&StepConfig::try_from(options)?)
                .map_err(|error| Error::msg(error.to_string()))?;
            let work = Closure::<dyn Fn(u32) -> Promise>::own_assert_unwind_safe(move |attempt| {
                let attempt = work(attempt);
                future_to_promise(async move {
                    attempt
                        .await
                        .map(|output| output.into())
                        .map_err(|error| worker::js_sys::Error::new(&format!("{error:#}")).into())
                })
            });
            let invocation = self
                .step
                .call3(&JsValue::UNDEFINED, &name.into(), &config, work.as_ref())
                .map_err(binding_error)?;
            let promise = invocation
                .dyn_into::<Promise>()
                .map_err(|_| Error::msg("Cloudflare Workflow step did not return a promise"))?;
            let output = JsFuture::from(promise).await.map_err(binding_error)?;

            output
                .as_string()
                .ok_or_else(|| Error::msg("Cloudflare Workflow step did not return JSON text"))
        }))
    }

    fn wait_for_event(
        &self,
        token: String,
        timeout: Option<Duration>,
    ) -> BoxFuture<'_, Result<Option<String>>> {
        Box::pin(SendFuture::new(async move {
            let wait = self
                .wait
                .as_ref()
                .ok_or_else(|| Error::msg("Missing Cloudflare Workflow wait callback"))?;
            let timeout = timeout.map_or(JsValue::UNDEFINED, |value| duration(value).into());
            let invocation = wait
                .call2(&JsValue::UNDEFINED, &token.into(), &timeout)
                .map_err(binding_error)?;
            let promise = invocation
                .dyn_into::<Promise>()
                .map_err(|_| Error::msg("Cloudflare Workflow wait did not return a promise"))?;
            let value = JsFuture::from(promise).await.map_err(binding_error)?;
            if value.is_null() || value.is_undefined() {
                return Ok(None);
            }
            value
                .as_string()
                .map(Some)
                .ok_or_else(|| Error::msg("Cloudflare Workflow wait did not return JSON text"))
        }))
    }
}

#[derive(Serialize)]
struct StepConfig {
    retries: Retries,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeout: Option<String>,
}

#[derive(Serialize)]
struct Retries {
    limit: u32,
    delay: String,
    backoff: &'static str,
}

impl TryFrom<StepOptions> for StepConfig {
    type Error = Error;

    fn try_from(options: StepOptions) -> Result<Self> {
        let delay = options.backoff.first().copied().unwrap_or_default();
        if options.tries == 0 || options.backoff.iter().any(|entry| *entry != delay) {
            return Err(Error::msg(
                "Cloudflare Workflow steps require at least one attempt and a constant retry delay",
            ));
        }

        Ok(Self {
            retries: Retries {
                limit: options.tries - 1,
                delay: duration(delay),
                backoff: "constant",
            },
            timeout: options.timeout.map(duration),
        })
    }
}

fn duration(duration: Duration) -> String {
    format!("{} milliseconds", duration.as_millis().max(1))
}

fn binding_error(error: JsValue) -> Error {
    Error::msg(worker::Error::from(error).to_string())
}
