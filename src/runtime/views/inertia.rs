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

/// Configure Inertia with the Worker's built renderer when Laravel enables SSR.
#[macro_export]
macro_rules! inertia_ssr {
    ($config:expr) => {
        $crate::inertia_ssr!($config, "/target/workers/ssr/render.mjs")
    };
    ($config:expr, $module:literal) => {{
        use ::wasm_bindgen::prelude::*;

        #[wasm_bindgen(module = $module)]
        extern "C" {
            #[wasm_bindgen(catch, js_name = renderPage)]
            fn render_page(page: JsValue) -> Result<::worker::js_sys::Promise, JsValue>;
        }

        let config = $config;
        if ::laravel::config().inertia.ssr {
            config.ssr($crate::inertia::WorkersSsr::new(render_page))
        } else {
            config
        }
    }};
}

/// Supply the official starter's embedded root view, Vite version, and Workers SSR.
/// Use within a Laravel Inertia middleware implementation on Wasm.
#[macro_export]
macro_rules! inertia_starter {
    () => {
        fn root_view(
            &self,
            page: &::laravel::inertia::RootPage<'_>,
        ) -> ::laravel::Result<::laravel::view::Html> {
            page.view("starter::app").render()
        }

        fn version(&self) -> Option<String> {
            Some(env!("VITE_ASSET_VERSION").into())
        }

        fn configure(&self, config: ::laravel::inertia::Config) -> ::laravel::inertia::Config {
            $crate::inertia_ssr!(config)
        }
    };
}
