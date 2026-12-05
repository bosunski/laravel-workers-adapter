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

    Ok(app.replace_env(LaravelEnv::from_iter(
        settings.into_iter().chain([("APP_KEY", key)]),
    )))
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
