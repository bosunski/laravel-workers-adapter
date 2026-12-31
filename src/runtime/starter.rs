use laravel::config::Env as LaravelEnv;
use laravel::foundation::ApplicationBuilder;
use worker::{Env, HttpRequest};

/// Apply the official starter's Worker defaults. A configured APP_URL takes
/// precedence over the request origin.
pub fn configure(
    app: ApplicationBuilder,
    env: &Env,
    origin: &str,
) -> worker::Result<ApplicationBuilder> {
    configure_with_env(app, env, origin, &[])
}

/// Bridge application-specific Worker variables or secrets into Laravel's configuration.
/// The application explicitly lists the additional keys it reads.
pub fn configure_with_env(
    app: ApplicationBuilder,
    env: &Env,
    origin: &str,
    additional: &[&str],
) -> worker::Result<ApplicationBuilder> {
    let key = env.secret("APP_KEY")?.to_string();
    let variables = [
        ("APP_ENV", "production"),
        ("APP_NAME", "Laravel"),
        ("APP_URL", origin),
        ("INERTIA_SSR", "true"),
        ("CACHE_STORE", "memory"),
        ("SESSION_DRIVER", "cookie"),
        ("QUEUE_CONNECTION", "sync"),
    ];
    let settings = variables.map(|(name, fallback)| {
        let value = env
            .var(name)
            .map_or_else(|_| fallback.into(), |value| value.to_string());
        (name, value)
    });

    let app = app.replace_env(LaravelEnv::from_iter(
        settings.into_iter().chain([("APP_KEY", key)]),
    ));
    let extra = additional.iter().filter_map(|&name| {
        env.var(name)
            .map(|value| value.to_string())
            .or_else(|_| env.secret(name).map(|value| value.to_string()))
            .ok()
            .map(|value| (name, value))
    });
    Ok(app.with_envs(extra))
}

/// Extract the origin carried by an incoming Worker request.
pub fn request_origin(request: &HttpRequest) -> worker::Result<String> {
    let url = worker::Url::parse(&request.uri().to_string()).map_err(crate::worker_error)?;
    Ok(url.origin().ascii_serialization())
}

/// Run the starter's Laravel application for an incoming Worker request.
pub async fn fetch(
    app: ApplicationBuilder,
    request: HttpRequest,
    env: Env,
) -> worker::Result<laravel::axum::response::Response> {
    let app = configure(app, &env, &request_origin(&request)?)?;
    crate::fetch(app, request, env).await
}

/// Serve the scaffolded app with the standard Worker environment and bindings.
pub async fn serve(
    app: ApplicationBuilder,
    request: HttpRequest,
    env: Env,
) -> worker::Result<worker::Response> {
    let app = configure(app, &env, &request_origin(&request)?)?;
    let bindings = crate::WorkerBindings::new(app, &env);
    #[cfg(feature = "d1-database")]
    let response = {
        use crate::database::BindingMigrations;
        use std::rc::Rc;

        thread_local! {
            static MIGRATIONS: Rc<BindingMigrations> = Rc::new(BindingMigrations::new());
        }
        // An ordinary starter can be rebound to a previously claimed shard
        // even when the deployment no longer configures logical sharding.
        let database = crate::database::ShardedD1::check_default(&env).await?;
        let app = bindings.d1("d1", "DB")?.finish();
        let app = crate::runtime::database::logical_d1::configure(app, &env)?;
        let app = MIGRATIONS.with(Rc::clone).boot(app, database).await?;
        crate::runtime::http::incoming::route(app, request, env).await?
    };
    #[cfg(not(feature = "d1-database"))]
    let response = crate::fetch(bindings.finish(), request, env).await?;

    response.try_into()
}

/// Export the fetch handler, embedding `resources/views` when Vite is enabled.
/// Use `views = "path"` for a custom directory or `views = false` to skip embedding.
#[macro_export]
macro_rules! worker_entry {
    ($app:expr $(,)?) => {
        $crate::__worker_default_entry!($app);
    };
    ($app:expr, views = false $(,)?) => {
        $crate::worker_entry!(@fetch $app);
    };
    ($app:expr, views = $views:literal $(,)?) => {
        $crate::worker_entry!(@fetch $crate::vite_views!($app, $views));
    };
    (@fetch $app:expr) => {
        #[::worker::event(fetch)]
        async fn fetch(
            request: ::worker::HttpRequest,
            env: ::worker::Env,
            _: ::worker::Context,
        ) -> ::worker::Result<::worker::Response> {
            $crate::starter::serve($app, request, env).await
        }
    };
}

#[cfg(feature = "vite")]
#[doc(hidden)]
#[macro_export]
macro_rules! __worker_default_entry {
    ($app:expr) => {
        $crate::worker_entry!($app, views = "resources/views");
    };
}

#[cfg(not(feature = "vite"))]
#[doc(hidden)]
#[macro_export]
macro_rules! __worker_default_entry {
    ($app:expr) => {
        $crate::worker_entry!(@fetch $app);
    };
}
