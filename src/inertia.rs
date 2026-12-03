use inertia::ssr::{Gateway, Rendered};
use inertia::{Page, Request};
use serde::Deserialize;
use worker::js_sys::{JSON, Promise};
use worker::send::IntoSendFuture;
use worker::wasm_bindgen::JsValue;
use worker::wasm_bindgen_futures::JsFuture;

type RenderPage = fn(JsValue) -> Result<Promise, JsValue>;

/// Renders Inertia pages through a JavaScript function bundled into the same Worker.
pub struct WorkersSsr {
    render_page: RenderPage,
}

impl WorkersSsr {
    /// `render_page` receives the Inertia page object and resolves to `{ head, body }`.
    pub const fn new(render_page: RenderPage) -> Self {
        Self { render_page }
    }
}

#[derive(Deserialize)]
struct RenderedPage {
    head: Vec<String>,
    body: String,
}

impl Gateway for WorkersSsr {
    async fn dispatch(&self, page: &Page, _request: &Request) -> Option<Rendered> {
        match render(self.render_page, page).into_send().await {
            Ok(page) => Some(Rendered {
                head: page.head,
                body: page.body,
            }),
            Err(error) => {
                worker::console_error!("Inertia SSR failed for {}: {error}", page.component);
                None
            }
        }
    }
}

async fn render(render_page: RenderPage, page: &Page) -> Result<RenderedPage, &'static str> {
    let json = serde_json::to_string(page).map_err(|_| "could not serialize the page")?;
    let page = JSON::parse(&json).map_err(|_| "could not parse the page in JavaScript")?;
    let promise = render_page(page).map_err(|_| "could not call the JavaScript renderer")?;
    let result = JsFuture::from(promise)
        .await
        .map_err(|_| "the JavaScript renderer rejected the request")?;
    serde_wasm_bindgen::from_value(result)
        .map_err(|_| "the JavaScript renderer returned an invalid response")
}
