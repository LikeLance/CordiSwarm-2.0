use std::{env, error::Error as _, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::any,
};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::json;
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};
use tracing::{info, warn};

const REQUEST_BODY_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_IN_FLIGHT: usize = 16;

#[derive(Clone, Debug)]
struct Config {
    listen: SocketAddr,
    upstream: Url,
    timeout: Duration,
    allowed_origins: Vec<HeaderValue>,
    max_request_bytes: usize,
    max_response_bytes: usize,
}

impl Config {
    fn from_env() -> Result<Self, String> {
        let listen = env_value("GATEWAY_LISTEN", "127.0.0.1:8124")?
            .parse()
            .map_err(|_| "GATEWAY_LISTEN must be an IP address and port".to_owned())?;
        let upstream = parse_origin(&env_value("RUNTIME_URL", "http://127.0.0.1:8123")?)
            .map_err(|error| format!("RUNTIME_URL {error}"))?;
        let allowed_origins = env_value(
            "GATEWAY_ALLOWED_ORIGINS",
            "http://127.0.0.1:5173,http://localhost:5173",
        )?
        .split(',')
        .filter(|origin| !origin.trim().is_empty())
        .map(|origin| {
            let url = parse_origin(origin.trim())
                .map_err(|error| format!("GATEWAY_ALLOWED_ORIGINS {error}"))?;
            HeaderValue::from_str(&url.origin().ascii_serialization())
                .map_err(|_| "GATEWAY_ALLOWED_ORIGINS contains an invalid origin".to_owned())
        })
        .collect::<Result<Vec<_>, _>>()?;

        Ok(Self {
            listen,
            upstream,
            timeout: Duration::from_millis(env_number("GATEWAY_TIMEOUT_MS", 600_000, 86_400_000)?),
            allowed_origins,
            max_request_bytes: env_number(
                "GATEWAY_MAX_REQUEST_BYTES",
                8 * 1024 * 1024,
                64 * 1024 * 1024,
            )? as usize,
            max_response_bytes: env_number(
                "GATEWAY_MAX_RESPONSE_BYTES",
                64 * 1024 * 1024,
                256 * 1024 * 1024,
            )? as usize,
        })
    }
}

fn env_value(name: &str, default: &str) -> Result<String, String> {
    match env::var(name) {
        Ok(value) => Ok(value),
        Err(env::VarError::NotPresent) => Ok(default.to_owned()),
        Err(env::VarError::NotUnicode(_)) => Err(format!("{name} must contain valid Unicode")),
    }
}

fn env_number(name: &str, default: u64, max: u64) -> Result<u64, String> {
    env_value(name, &default.to_string())?
        .parse::<u64>()
        .ok()
        .filter(|value| (1..=max).contains(value))
        .ok_or_else(|| format!("{name} must be an integer between 1 and {max}"))
}

fn parse_origin(value: &str) -> Result<Url, &'static str> {
    let url = Url::parse(value).map_err(|_| "must be an absolute HTTP(S) origin")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("must be an HTTP(S) origin with only a host and optional port");
    }
    Ok(url)
}

#[derive(Clone)]
struct Gateway {
    config: Arc<Config>,
    client: Client,
    in_flight: Arc<Semaphore>,
}

#[derive(Debug)]
enum GatewayError {
    InvalidOrigin,
    InvalidPreflight,
    InvalidRpc,
    InvalidBody,
    RequestTooLarge,
    RequestTimeout,
    Busy,
    UpstreamDisconnected,
    UpstreamTimeout,
    ResponseTooLarge,
    NotFound,
    MethodNotAllowed,
}

impl IntoResponse for GatewayError {
    fn into_response(self) -> Response {
        let (status, error) = match self {
            Self::InvalidOrigin => (StatusCode::FORBIDDEN, "Request origin is not allowed"),
            Self::InvalidPreflight => (StatusCode::BAD_REQUEST, "Invalid CORS preflight request"),
            Self::InvalidRpc => (
                StatusCode::BAD_REQUEST,
                "RPC body must be a JSON object with a nonempty string method",
            ),
            Self::InvalidBody => (StatusCode::BAD_REQUEST, "Could not read request body"),
            Self::RequestTooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body exceeds gateway limit",
            ),
            Self::RequestTimeout => (StatusCode::REQUEST_TIMEOUT, "Request body timed out"),
            Self::Busy => (
                StatusCode::SERVICE_UNAVAILABLE,
                "Gateway is at request capacity",
            ),
            Self::UpstreamDisconnected => (
                StatusCode::BAD_GATEWAY,
                "Could not receive runtime response",
            ),
            Self::UpstreamTimeout => (StatusCode::GATEWAY_TIMEOUT, "Runtime response timed out"),
            Self::ResponseTooLarge => (
                StatusCode::BAD_GATEWAY,
                "Runtime response exceeds gateway limit",
            ),
            Self::NotFound => (StatusCode::NOT_FOUND, "Gateway route not found"),
            Self::MethodNotAllowed => (
                StatusCode::METHOD_NOT_ALLOWED,
                "Request method is not allowed",
            ),
        };
        (status, Json(json!({ "ok": false, "error": error }))).into_response()
    }
}

fn app(config: Config) -> Result<Router, reqwest::Error> {
    let client = Client::builder()
        .connect_timeout(config.timeout.min(Duration::from_secs(5)))
        .timeout(config.timeout)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_proxy()
        .build()?;
    let gateway = Gateway {
        config: Arc::new(config),
        client,
        in_flight: Arc::new(Semaphore::new(MAX_IN_FLIGHT)),
    };

    Ok(Router::new()
        .route("/health", any(forward))
        .route("/rpc", any(forward))
        .fallback(|| async { GatewayError::NotFound })
        .layer(middleware::from_fn_with_state(
            gateway.clone(),
            check_origin,
        ))
        .with_state(gateway))
}

async fn check_origin(State(gateway): State<Gateway>, request: Request, next: Next) -> Response {
    let mut origins = request.headers().get_all(header::ORIGIN).iter();
    let origin = origins.next().cloned();
    if origins.next().is_some()
        || origin
            .as_ref()
            .is_some_and(|origin| !gateway.config.allowed_origins.contains(origin))
    {
        return GatewayError::InvalidOrigin.into_response();
    }

    let mut response = next.run(request).await;
    response
        .headers_mut()
        .append(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = origin {
        response
            .headers_mut()
            .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    response
}

#[derive(Deserialize)]
struct RpcEnvelope {
    method: String,
}

async fn forward(
    State(gateway): State<Gateway>,
    request: Request,
) -> Result<Response, GatewayError> {
    let expected_method = match request.uri().path() {
        "/health" => Method::GET,
        "/rpc" => Method::POST,
        _ => return Err(GatewayError::NotFound),
    };
    if request.method() == Method::OPTIONS {
        return preflight(request.headers(), &expected_method);
    }
    if request.method() != expected_method {
        let mut response = GatewayError::MethodNotAllowed.into_response();
        response.headers_mut().insert(
            header::ALLOW,
            HeaderValue::from_str(&format!("{expected_method}, OPTIONS")).unwrap(),
        );
        return Ok(response);
    }
    let _permit = gateway
        .in_flight
        .try_acquire()
        .map_err(|_| GatewayError::Busy)?;
    let (parts, body) = request.into_parts();
    let body = timeout(
        REQUEST_BODY_TIMEOUT,
        to_bytes(body, gateway.config.max_request_bytes),
    )
    .await
    .map_err(|_| GatewayError::RequestTimeout)?
    .map_err(|error| {
        if error
            .source()
            .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
        {
            GatewayError::RequestTooLarge
        } else {
            GatewayError::InvalidBody
        }
    })?;

    if parts.method == Method::POST {
        let envelope: RpcEnvelope =
            serde_json::from_slice(&body).map_err(|_| GatewayError::InvalidRpc)?;
        if envelope.method.is_empty() {
            return Err(GatewayError::InvalidRpc);
        }
    }

    let mut target = gateway.config.upstream.clone();
    target.set_path(parts.uri.path());
    target.set_query(parts.uri.query());
    let mut headers = end_to_end_headers(parts.headers);
    headers.remove(header::HOST);
    headers.remove(header::ORIGIN);
    headers.remove(header::CONTENT_LENGTH);
    let mut upstream = gateway
        .client
        .request(parts.method, target)
        .headers(headers)
        .body(body)
        .send()
        .await
        .map_err(upstream_error)?;

    if upstream
        .content_length()
        .is_some_and(|length| length > gateway.config.max_response_bytes as u64)
    {
        return Err(GatewayError::ResponseTooLarge);
    }
    let status = upstream.status();
    let headers = end_to_end_headers(upstream.headers().clone());
    let mut body = Vec::new();
    while let Some(chunk) = upstream.chunk().await.map_err(upstream_error)? {
        if chunk.len() > gateway.config.max_response_bytes.saturating_sub(body.len()) {
            return Err(GatewayError::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }

    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    Ok(response)
}

fn preflight(headers: &HeaderMap, expected_method: &Method) -> Result<Response, GatewayError> {
    if !headers.contains_key(header::ORIGIN)
        || headers
            .get(header::ACCESS_CONTROL_REQUEST_METHOD)
            .and_then(|method| method.to_str().ok())
            != Some(expected_method.as_str())
    {
        return Err(GatewayError::InvalidPreflight);
    }
    if let Some(requested) = headers.get(header::ACCESS_CONTROL_REQUEST_HEADERS) {
        let requested = requested
            .to_str()
            .map_err(|_| GatewayError::InvalidPreflight)?;
        if requested.split(',').any(|name| {
            !matches!(
                name.trim().to_ascii_lowercase().as_str(),
                "content-type" | "authorization"
            )
        }) {
            return Err(GatewayError::InvalidPreflight);
        }
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_str(expected_method.as_str()).unwrap(),
    );
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("content-type, authorization"),
    );
    response.headers_mut().append(
        header::VARY,
        HeaderValue::from_static("Access-Control-Request-Method, Access-Control-Request-Headers"),
    );
    Ok(response)
}

fn end_to_end_headers(mut headers: HeaderMap) -> HeaderMap {
    let connection_headers: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| HeaderName::from_bytes(name.trim().as_bytes()).ok())
        .collect();
    for name in connection_headers {
        headers.remove(name);
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(name);
    }
    let cors_headers: Vec<_> = headers
        .keys()
        .filter(|name| name.as_str().starts_with("access-control-"))
        .cloned()
        .collect();
    for name in cors_headers {
        headers.remove(name);
    }
    headers
}

fn upstream_error(error: reqwest::Error) -> GatewayError {
    let result = if error.is_timeout() {
        GatewayError::UpstreamTimeout
    } else {
        GatewayError::UpstreamDisconnected
    };
    warn!(error = %error.without_url(), "runtime transport error");
    result
}

async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(error) = tokio::signal::ctrl_c().await {
            warn!(%error, "could not receive Ctrl+C");
        }
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("could not register SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(windows)]
    let terminate = async {
        tokio::signal::windows::ctrl_break()
            .expect("could not register Ctrl+Break handler")
            .recv()
            .await;
    };
    #[cfg(not(any(unix, windows)))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    info!("gateway is draining active requests");
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().json().init();
    let config = Config::from_env()?;
    let listener = TcpListener::bind(config.listen).await?;
    info!(listen = %listener.local_addr()?, upstream = %config.upstream, "gateway listening");
    axum::serve(listener, app(config)?)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        sync::oneshot,
        task::JoinHandle,
        time::sleep,
    };

    struct Server {
        url: String,
        task: JoinHandle<()>,
    }

    impl Drop for Server {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn serve(router: Router) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Server { url, task }
    }

    fn config(upstream: &str) -> Config {
        Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            upstream: parse_origin(upstream).unwrap(),
            timeout: Duration::from_secs(5),
            allowed_origins: vec![HeaderValue::from_static("http://localhost:5173")],
            max_request_bytes: 1024,
            max_response_bytes: 1024,
        }
    }

    fn client() -> Client {
        Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    }

    #[tokio::test]
    async fn forwards_raw_rpc_bytes_status_and_health() {
        const REQUEST: &str =
            "{ \"method\": \"runtime.status\", \"params\": { \"value\": 1.00 } }\n";
        const RESPONSE: &str = "{ \"ok\": false, \"error\": \"原始业务错误\" }\n";
        let upstream = serve(
            Router::new()
                .route(
                    "/rpc",
                    any(|request: Request| async move {
                        assert_eq!(request.uri().query(), Some("trace=1"));
                        assert_eq!(request.headers()[header::AUTHORIZATION], "Bearer test");
                        let body = to_bytes(request.into_body(), 1024).await.unwrap();
                        assert_eq!(body.as_ref(), REQUEST.as_bytes());
                        (
                            StatusCode::CONFLICT,
                            [
                                (header::CONTENT_TYPE, "application/json; charset=utf-8"),
                                (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
                                (header::ETAG, "\"rpc-1\""),
                            ],
                            RESPONSE,
                        )
                    }),
                )
                .route("/health", any(|| async { "{\"status\":\"ok\"}" })),
        )
        .await;
        let gateway = serve(app(config(&upstream.url)).unwrap()).await;
        let response = client()
            .post(format!("{}/rpc?trace=1", gateway.url))
            .header(header::ORIGIN, "http://localhost:5173")
            .header(header::AUTHORIZATION, "Bearer test")
            .body(REQUEST)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "application/json; charset=utf-8"
        );
        assert_eq!(response.headers()[header::ETAG], "\"rpc-1\"");
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "http://localhost:5173"
        );
        assert_eq!(
            response.bytes().await.unwrap().as_ref(),
            RESPONSE.as_bytes()
        );

        let response = client()
            .get(format!("{}/health", gateway.url))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none()
        );
        assert_eq!(response.text().await.unwrap(), "{\"status\":\"ok\"}");
    }

    #[tokio::test]
    async fn rejects_invalid_requests_and_origins_before_forwarding() {
        let gateway = serve(app(config("http://127.0.0.1:1")).unwrap()).await;
        let client = client();
        for body in [
            "null",
            "[]",
            "{}",
            "{",
            "{\"method\":42}",
            "{\"method\":\"\"}",
        ] {
            let response = client
                .post(format!("{}/rpc", gateway.url))
                .body(body)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "body {body}");
            let error: serde_json::Value =
                serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
            assert_eq!(error["ok"], false);
            assert!(error["error"].is_string());
        }
        let response = client
            .post(format!("{}/rpc", gateway.url))
            .body(" ".repeat(1025))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

        for origin in [
            "null",
            "http://evil.example",
            "http://localhost:5173.evil.example",
        ] {
            let response = client
                .get(format!("{}/health", gateway.url))
                .header(header::ORIGIN, origin)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert!(
                response
                    .headers()
                    .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                    .is_none()
            );
        }
        let mut origins = HeaderMap::new();
        origins.append(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:5173"),
        );
        origins.append(
            header::ORIGIN,
            HeaderValue::from_static("http://evil.example"),
        );
        let response = client
            .get(format!("{}/health", gateway.url))
            .headers(origins)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            client
                .get(format!("{}/rpc", gateway.url))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
        assert_eq!(
            client
                .get(format!("{}/proxy?target=http://example.com", gateway.url))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn validates_cors_preflights() {
        let gateway = serve(app(config("http://127.0.0.1:1")).unwrap()).await;
        let client = client();
        let preflight = || {
            client
                .request(Method::OPTIONS, format!("{}/rpc", gateway.url))
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        };
        let response = preflight()
            .header(
                header::ACCESS_CONTROL_REQUEST_HEADERS,
                "Content-Type, Authorization",
            )
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "http://localhost:5173"
        );
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_METHODS],
            "POST"
        );
        let response = preflight()
            .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "X-Arbitrary")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let response = client
            .request(Method::OPTIONS, format!("{}/rpc", gateway.url))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn handles_disconnect_timeout_and_response_limit() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let unavailable = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let gateway = serve(app(config(&unavailable)).unwrap()).await;
        assert_eq!(
            client()
                .get(format!("{}/health", gateway.url))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_GATEWAY
        );

        let upstream = serve(Router::new().route(
            "/health",
            any(|| async {
                sleep(Duration::from_millis(250)).await;
                "{\"status\":\"ok\"}"
            }),
        ))
        .await;
        let mut settings = config(&upstream.url);
        settings.timeout = Duration::from_millis(30);
        let gateway = serve(app(settings).unwrap()).await;
        assert_eq!(
            client()
                .get(format!("{}/health", gateway.url))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::GATEWAY_TIMEOUT
        );

        let upstream =
            serve(Router::new().route("/health", any(|| async { " ".repeat(1025) }))).await;
        let gateway = serve(app(config(&upstream.url)).unwrap()).await;
        assert_eq!(
            client()
                .get(format!("{}/health", gateway.url))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_GATEWAY
        );
    }

    async fn raw_upstream(response: &'static [u8]) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            socket.read(&mut request).await.unwrap();
            socket.write_all(response).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        Server { url, task }
    }

    #[tokio::test]
    async fn handles_truncated_and_chunked_upstream_bodies() {
        let upstream = raw_upstream(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort").await;
        let gateway = serve(app(config(&upstream.url)).unwrap()).await;
        assert_eq!(
            client()
                .get(format!("{}/health", gateway.url))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_GATEWAY
        );

        let upstream = raw_upstream(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n20\r\n01234567890123456789012345678901\r\n0\r\n\r\n").await;
        let mut settings = config(&upstream.url);
        settings.max_response_bytes = 16;
        let gateway = serve(app(settings).unwrap()).await;
        assert_eq!(
            client()
                .get(format!("{}/health", gateway.url))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_GATEWAY
        );
    }

    #[tokio::test]
    async fn preserves_binary_responses_and_redirects() {
        let upstream = raw_upstream(b"HTTP/1.1 418 I'm a teapot\r\nContent-Length: 4\r\nContent-Encoding: gzip\r\nConnection: close, x-internal\r\nx-internal: value\r\n\r\n\x00\xff\x10\x80").await;
        let gateway = serve(app(config(&upstream.url)).unwrap()).await;
        let response = client()
            .get(format!("{}/health", gateway.url))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::IM_A_TEAPOT);
        assert_eq!(response.headers()[header::CONTENT_ENCODING], "gzip");
        assert!(response.headers().get("x-internal").is_none());
        assert_eq!(
            response.bytes().await.unwrap().as_ref(),
            b"\x00\xff\x10\x80"
        );

        let upstream = raw_upstream(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/target\r\nContent-Length: 0\r\n\r\n").await;
        let gateway = serve(app(config(&upstream.url)).unwrap()).await;
        let response = client()
            .get(format!("{}/health", gateway.url))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(
            response.headers()[header::LOCATION],
            "http://127.0.0.1:1/target"
        );
    }

    #[tokio::test]
    async fn bounds_concurrency_and_drains_an_active_request() {
        let active = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(Semaphore::new(0));
        let upstream = serve(Router::new().route(
            "/health",
            any({
                let active = active.clone();
                let release = release.clone();
                move || {
                    let active = active.clone();
                    let release = release.clone();
                    async move {
                        active.fetch_add(1, Ordering::SeqCst);
                        release.acquire().await.unwrap().forget();
                        "{\"status\":\"ok\"}"
                    }
                }
            }),
        ))
        .await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/health", listener.local_addr().unwrap());
        let router = app(config(&upstream.url)).unwrap();
        let (shutdown, stop) = oneshot::channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    stop.await.unwrap();
                })
                .await
                .unwrap();
        });
        let mut requests = Vec::new();
        for _ in 0..MAX_IN_FLIGHT {
            let url = url.clone();
            requests.push(tokio::spawn(async move {
                client().get(url).send().await.unwrap()
            }));
        }
        timeout(Duration::from_secs(3), async {
            while active.load(Ordering::SeqCst) < MAX_IN_FLIGHT {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            client().get(url).send().await.unwrap().status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        shutdown.send(()).unwrap();
        sleep(Duration::from_millis(20)).await;
        assert!(!server.is_finished());
        release.add_permits(MAX_IN_FLIGHT);
        for request in requests {
            assert_eq!(request.await.unwrap().status(), StatusCode::OK);
        }
        timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn validates_configured_origins() {
        for origin in [
            "ftp://localhost",
            "http://user:secret@localhost",
            "http://localhost/rpc",
            "http://localhost?target=other",
            "http://localhost#fragment",
            "*",
            "null",
        ] {
            assert!(parse_origin(origin).is_err(), "origin {origin}");
        }
        assert!(parse_origin("http://127.0.0.1:8123").is_ok());
        assert!(parse_origin("https://runtime.example").is_ok());
    }
}
