use std::time::Duration;

use futures_util::future::BoxFuture;
use laravel::workflow::{StepExecutor, StepOptions, StepWork};
use laravel::{Error, Result};
use serde::Serialize;
use serde_wasm_bindgen::Serializer;
use wasm_bindgen::{JsCast, JsValue, closure::Closure, prelude::wasm_bindgen};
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

/// An invocation from the adapter's Cloudflare Workflow entry point.
pub struct Invocation(WorkersSteps);

impl Invocation {
    /// Detect the callbacks supplied by the Workflow runtime.
    pub fn from_env(env: &worker::Env) -> worker::Result<Option<Self>> {
        use worker::js_sys::Reflect;

        let step = Reflect::get(env, &"__laravelWorkflowStep".into())?;
        if step.is_undefined() {
            return Ok(None);
        }

        let step = step
            .dyn_into()
            .map_err(|_| crate::worker_error("invalid Workflow step callback"))?;
        let wait = Reflect::get(env, &"__laravelWorkflowWait".into())?
            .dyn_into()
            .map_err(|_| crate::worker_error("invalid Workflow wait callback"))?;
        Ok(Some(Self(WorkersSteps::new(step).with_wait(wait))))
    }

    /// Run a Laravel workflow built from the Cloudflare instance's input.
    pub async fn run<T, W>(
        self,
        request: worker::HttpRequest,
        app: &laravel::Application,
        workflow: impl FnOnce(T) -> W,
    ) -> worker::Result<worker::Response>
    where
        T: serde::de::DeserializeOwned,
        W: laravel::workflow::Workflow,
    {
        let input = decode_input(laravel::axum::body::Body::new(request.into_body()))
            .await
            .map_err(crate::worker_error)?;
        let (id, timestamp) = input.run_metadata().map_err(crate::worker_error)?;
        let workflow = workflow(input.payload);

        app.scope(async || {
            SendFuture::new(laravel::workflow::execute(
                workflow,
                id,
                timestamp,
                std::sync::Arc::new(self.0),
            ))
            .await
        })
        .await
        .map_err(crate::worker_error)?;
        worker::Response::empty().map(|response| response.with_status(204))
    }
}

/// Register a Cloudflare entry point for a Laravel workflow. Use this in a plain
/// Laravel route file and pass `W::NAME` to the JavaScript entry point factory.
pub fn register<W: laravel::workflow::Workflow>(route: &mut laravel::routing::Router) {
    let name = String::from(worker::js_sys::encode_uri_component(W::NAME));
    route
        .post(&format!("/_laravel/workflows/{name}"), handle::<W>)
        .middleware(laravel::http::middleware::Timeout::none());
}

async fn handle<W: laravel::workflow::Workflow>(
    request: laravel::http::Request,
) -> Result<laravel::axum::Json<W::Output>> {
    let invocation = authorized_invocation(&request)?;
    let input = decode_input(request.into_http().into_body()).await?;
    let (id, timestamp) = input.run_metadata()?;
    let workflow = W::__restore(input.payload).await?;

    let output = SendFuture::new(laravel::workflow::execute(
        workflow,
        id,
        timestamp,
        std::sync::Arc::new(invocation.0),
    ))
    .await?;
    Ok(laravel::axum::Json(output))
}

fn authorized_invocation(request: &laravel::http::Request) -> Result<Invocation> {
    let env = request
        .extension::<worker::Env>()
        .ok_or_else(|| laravel::abort(404))?;
    Invocation::from_env(env)
        .map_err(|error| Error::msg(error.to_string()))?
        .ok_or_else(|| laravel::abort(404))
}

/// Register the internal endpoint for workflows discovered by Laravel.
pub fn register_discovered(route: &mut laravel::routing::Router) {
    route
        .post("/_laravel/registered-workflow", handle_registered)
        .middleware(laravel::http::middleware::Timeout::none());
}

#[derive(serde::Deserialize, Serialize)]
struct RegisteredInput<T> {
    workflow: String,
    input: T,
}

async fn handle_registered(
    request: laravel::http::Request,
) -> Result<laravel::axum::Json<serde_json::Value>> {
    let invocation = authorized_invocation(&request)?;
    let input: Input<RegisteredInput<serde_json::Value>> =
        decode_input(request.into_http().into_body()).await?;
    let (id, timestamp) = input.run_metadata()?;
    let output = SendFuture::new(laravel::workflow::execute_registered(
        &input.payload.workflow,
        input.payload.input,
        id,
        timestamp,
        std::sync::Arc::new(invocation.0),
    ))
    .await?;
    Ok(laravel::axum::Json(output))
}

#[derive(serde::Deserialize)]
struct Input<T> {
    id: String,
    timestamp: i64,
    payload: T,
}

impl<T> Input<T> {
    fn run_metadata(&self) -> Result<(laravel::workflow::RunId, laravel::time::Timestamp)> {
        let id = self
            .id
            .parse::<laravel::workflow::RunId>()
            .map_err(|error| Error::msg(error.to_string()))?;
        let timestamp = laravel::time::Timestamp::from_millisecond(self.timestamp)
            .map_err(|error| Error::msg(error.to_string()))?;
        Ok((id, timestamp))
    }
}

async fn decode_input<T: serde::de::DeserializeOwned>(
    body: laravel::axum::body::Body,
) -> Result<Input<T>> {
    let bytes = laravel::axum::body::to_bytes(body, 1024 * 1024)
        .await
        .map_err(|error| Error::msg(error.to_string()))?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Start a registered Laravel workflow on the shared setup binding.
pub async fn ensure_registered<W: laravel::workflow::Workflow>(
    env: &worker::Env,
    id: &str,
    input: impl Serialize,
) -> Result<()> {
    ensure_started(
        env,
        "LARAVEL_WORKFLOWS",
        id,
        RegisteredInput {
            workflow: W::NAME.into(),
            input,
        },
    )
    .await
}

/// Start the named instance, accepting an existing instance with the same ID.
pub async fn ensure_started(
    env: &worker::Env,
    binding: &str,
    id: &str,
    input: impl Serialize,
) -> Result<()> {
    SendFuture::new(async {
        let input = input
            .serialize(&Serializer::json_compatible())
            .map_err(|error| Error::msg(error.to_string()))?;
        JsFuture::from(ensure_workflow(env, binding, id, input).map_err(binding_error)?)
            .await
            .map_err(binding_error)?;
        Ok(())
    })
    .await
}

/// Deliver an event to the named Workflow instance.
pub async fn signal(
    env: &worker::Env,
    binding: &str,
    id: &str,
    event: &str,
    payload: impl Serialize,
) -> Result<()> {
    SendFuture::new(async {
        let payload = payload
            .serialize(&Serializer::json_compatible())
            .map_err(|error| Error::msg(error.to_string()))?;
        JsFuture::from(signal_workflow(env, binding, id, event, payload).map_err(binding_error)?)
            .await
            .map_err(binding_error)?;
        Ok(())
    })
    .await
}

#[wasm_bindgen(inline_js = "
export async function ensureWorkflow(env, binding, id, params) {
    const workflow = env[binding];
    try {
        await workflow.create({ id, params });
    } catch (error) {
        try {
            await (await workflow.get(id)).status();
        } catch {
            throw error;
        }
    }
}

export async function signalWorkflow(env, binding, id, type, payload) {
    const instance = await env[binding].get(id);
    await instance.sendEvent({ type, payload });
}
")]
extern "C" {
    #[wasm_bindgen(catch, js_name = ensureWorkflow)]
    fn ensure_workflow(
        env: &worker::Env,
        binding: &str,
        id: &str,
        input: JsValue,
    ) -> std::result::Result<Promise, JsValue>;

    #[wasm_bindgen(catch, js_name = signalWorkflow)]
    fn signal_workflow(
        env: &worker::Env,
        binding: &str,
        id: &str,
        event: &str,
        payload: JsValue,
    ) -> std::result::Result<Promise, JsValue>;
}
