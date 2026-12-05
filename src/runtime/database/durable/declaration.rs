/// Declare a SQLite-backed Durable Object with a Laravel HTTP handler and typed RPC methods.
///
/// The configure function takes `(&worker::Env, &str)` and returns
/// `worker::Result<laravel::foundation::ApplicationBuilder>`. RPC arguments and
/// results use Serde, and handlers run in Laravel's application scope.
/// Apply any authorization the RPC operation requires in its handler.
#[macro_export]
macro_rules! durable_object {
    (
        $visibility:vis $class:ident {
            binding: $binding:literal,
            connection: $connection:literal,
            migrations: $migrations:path,
            configure: $configure:path,
            $(respond: $respond:path,)?
            rpc {
                $(
                    $(#[wasm_bindgen(js_name = $js_name:ident)])?
                    async fn $method:ident($($arg:ident: $arg_type:ty),* $(,)?)
                        -> laravel::Result<$result:ty> $body:block
                )*
            }
        }
    ) => {
        #[::worker::durable_object]
        $visibility struct $class {
            laravel: $crate::durable_database::DurableLaravel,
            env: ::worker::Env,
        }

        impl ::worker::DurableObject for $class {
            fn new(state: ::worker::State, env: ::worker::Env) -> Self {
                Self {
                    laravel: $crate::durable_database::DurableLaravel::new(
                        state, $connection, $migrations(),
                    ),
                    env,
                }
            }

            async fn fetch(&self, request: ::worker::Request) -> ::worker::Result<::worker::Response> {
                let origin = request.url()?.origin().ascii_serialization();
                let response = self.laravel.fetch(
                    $configure(&self.env, &origin)?,
                    request.try_into()?,
                    self.env.clone(),
                ).await?;
                $crate::durable_object!(@respond response $(, $respond)?)
            }
        }

        const _: () = {
            use ::wasm_bindgen::prelude::*;

            #[wasm_bindgen(wasm_bindgen_futures = ::worker::wasm_bindgen_futures, js_sys = ::worker::js_sys)]
            impl $class {
                #[wasm_bindgen(js_name = exposeClass)]
                pub fn expose_js_class(class: JsValue) -> JsValue {
                    $crate::durable_database::expose_durable_object(class)
                }

                $(
                    $(#[wasm_bindgen(js_name = $js_name)])?
                    pub async fn $method(&self, $($arg: JsValue),*) -> Result<JsValue, JsValue> {
                        $(
                            let $arg: $arg_type = $crate::durable_database::from_value($arg)
                                .map_err(|error| JsError::new(&error.to_string()))?;
                        )*
                        let application = $configure(&self.env, "https://durable-object.invalid")?;
                        let value = self.laravel.scope(
                            application,
                            self.env.clone(),
                            async move || -> ::laravel::Result<$result> { $body },
                        ).await?;
                        $crate::durable_database::to_value(&value).map_err(Into::into)
                    }
                )*
            }

            #[wasm_bindgen]
            extern "C" {
                #[wasm_bindgen(extends = ::worker::worker_sys::DurableObject)]
                type Rpc;

                $(
                    #[wasm_bindgen(method, catch, structural $(, js_name = $js_name)?)]
                    fn $method(this: &Rpc, $($arg: JsValue),*) -> Result<::worker::js_sys::Promise, JsValue>;
                )*
            }

            $visibility struct Stub(::worker::send::SendWrapper<Rpc>);

            impl $class {
                /// Get this class's Durable Object by name.
                $visibility fn stub(env: &::worker::Env, name: &str) -> ::worker::Result<Stub> {
                    let stub = env.durable_object($binding)?.get_by_name(name)?;
                    Ok(Stub(::worker::send::SendWrapper::new(stub.into_rpc())))
                }

                /// Forward a Laravel request to this class's named object.
                $visibility async fn forward(
                    name: &str,
                    request: ::laravel::http::Request,
                ) -> ::laravel::Result<::laravel::http::Response> {
                    let env = request.extension::<::worker::Env>()
                        .ok_or_else(|| ::laravel::Error::msg("Missing Worker environment"))?;
                    let stub = Self::stub(env, name).map_err($crate::durable_database::laravel_error)?;
                    stub.forward(request).await
                }
            }

            impl Stub {
                $visibility async fn fetch(
                    &self,
                    request: impl TryInto<::worker::Request, Error: ::std::fmt::Display>,
                ) -> ::worker::Result<::worker::Response> {
                    let request = request.try_into().map_err(|error| {
                        ::worker::Error::RustError(error.to_string())
                    })?;
                    let request = ::worker::web_sys::Request::try_from(request)?;
                    let promise = self.0.fetch_with_request(&request)?;
                    let response = ::worker::wasm_bindgen_futures::JsFuture::from(promise).await?;
                    Ok(response.dyn_into::<::worker::web_sys::Response>()?.into())
                }

                async fn forward(
                    &self,
                    request: ::laravel::http::Request,
                ) -> ::laravel::Result<::laravel::http::Response> {
                    use $crate::durable_database::laravel_error;

                    ::worker::send::SendFuture::new(async {
                        let response = self.fetch(request.into_http()).await.map_err(laravel_error)?;
                        let response = ::worker::HttpResponse::try_from(response).map_err(laravel_error)?;
                        Ok(::laravel::http::Response::from_http(
                            response.map(::laravel::axum::body::Body::new),
                        ))
                    }).await
                }

                $(
                    $visibility async fn $method(&self, $($arg: $arg_type),*) -> ::laravel::Result<$result> {
                        use $crate::durable_database::{from_value, laravel_error, to_value};
                        ::worker::send::SendFuture::new(async {
                            let promise = self.0.$method($(to_value(&$arg).map_err(laravel_error)?),*)
                                .map_err(|error| laravel_error(::worker::Error::from(error)))?;
                            let value = ::worker::wasm_bindgen_futures::JsFuture::from(promise).await
                                .map_err(|error| laravel_error(::worker::Error::from(error)))?;
                            from_value(value).map_err(laravel_error)
                        }).await
                    }
                )*
            }
        };
    };
    (@respond $response:ident, $respond:path) => { $respond($response) };
    (@respond $response:ident) => { $response.try_into() };
}
