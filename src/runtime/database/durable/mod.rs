mod application;
mod connection;
mod declaration;

pub use crate::durable_object;
pub use application::DurableLaravel;
pub use connection::do_connections;

use wasm_bindgen::prelude::*;

#[doc(hidden)]
pub use serde_wasm_bindgen::{from_value, to_value};

#[doc(hidden)]
pub fn laravel_error(error: impl std::fmt::Display) -> laravel::Error {
    laravel::Error::msg(error.to_string())
}

#[wasm_bindgen(inline_js = "
import { DurableObject } from 'cloudflare:workers';

export function exposeDurableObject(klass) {
    Object.setPrototypeOf(klass.prototype, DurableObject.prototype);
    Object.setPrototypeOf(klass, DurableObject);
    return klass;
}
")]
extern "C" {
    #[wasm_bindgen(js_name = exposeDurableObject)]
    fn expose_class(class: JsValue) -> JsValue;
}

#[doc(hidden)]
pub fn expose_durable_object(class: JsValue) -> JsValue {
    expose_class(class)
}
