//! Browser-pane proxy for the web-remote server.
//!
//! The embedded browser pane is a screenshot-driven Chromium session served by
//! a per-workspace `agent-browser` daemon bound to `127.0.0.1:<port>` (ports
//! 9223–9299; see `src-tauri/src/agent_browser.rs`). The desktop pane talks to
//! that daemon directly: a WebSocket for the screencast + input events, and HTTP
//! `/api/status` / `/api/command` for liveness probes and evals
//! (`src/components/browser/{BrowserPane,stream-protocol}.ts`).
//!
//! A remote browser can't reach those loopback daemons, so this module bridges
//! them through the authenticated web-remote origin:
//!
//! - `GET /proxy/browser/:port/ws` upgrades the client socket and pipes it,
//!   frame-for-frame (binary-safe, backpressure-aware), to `ws://127.0.0.1:<port>`.
//! - `ANY /proxy/browser/:port/api/*rest` forwards the daemon's HTTP endpoints.
//!
//! ## The single-segment HTTP constraint
//!
//! The daemon reads each HTTP request with ONE peek and only sees the first
//! TCP segment (~1.4 KB); a request that spans segments looks like it has an
//! empty body. The HTTP forwarder therefore
//! rebuilds a MINIMAL request — request line, `Host`, and (only with a body)
//! `Content-Type` / `Content-Length`, plus `Connection: close` — and writes it
//! in a single `write_all`. Every inbound header (cookies, the session bearer,
//! `User-Agent`, `Accept*`, and all hop-by-hop headers) is dropped, both to
//! respect the size budget and to never leak the paired session's credentials
//! to the daemon.
//!
//! ## Port validation
//!
//! `:port` is validated strictly against the agent-browser range before any
//! connection is attempted; anything else is rejected. That keeps the proxy
//! from being turned into a general-purpose request forwarder against
//! arbitrary loopback ports.

use std::time::Duration;

use axum::{
    body::Bytes,
    extract::{
        ws::{Message as AxumMessage, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    http::{header, HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Extension,
};
use futures_util::{SinkExt, StreamExt};
use tauri::{AppHandle, Manager, Runtime};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message as TungMessage;

use super::{ListenerLife, WebRemoteState};

/// Lowest agent-browser stream port. Sourced from the public constant so the
/// proxy range tracks the allocator's floor automatically.
const BROWSER_PORT_MIN: u16 = crate::agent_browser::DEFAULT_STREAM_PORT; // 9223
/// Highest agent-browser stream port. Mirrors the (private)
/// `agent_browser::MAX_STREAM_PORT`; kept in sync by this constant + the
/// `port_range_low_bound_tracks_agent_browser` test's floor assertion.
const BROWSER_PORT_MAX: u16 = 9299;

/// Whether `port` is inside the agent-browser stream-port range.
fn port_in_range(port: u16) -> bool {
    (BROWSER_PORT_MIN..=BROWSER_PORT_MAX).contains(&port)
}

/// Whether `s` contains an ASCII control character (CR, LF, NUL, …). axum
/// percent-decodes the wildcard `rest` path segment, so a `%0d%0a` would
/// otherwise be written verbatim into the raw HTTP request line built in
/// [`forward`] — smuggling extra headers or a second request line into the
/// loopback daemon. A legitimate daemon path (`status`, `command`) never
/// carries a control character, so rejecting them closes the injection with
/// no false positives.
fn has_control_char(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

// ── WebSocket proxy ─────────────────────────────────────────────────

/// `GET /proxy/browser/:port/ws` — upgrade and bridge to the daemon socket.
pub(super) async fn ws_proxy<R: Runtime>(
    State(app): State<AppHandle<R>>,
    life: Option<Extension<ListenerLife>>,
    Path(port): Path<u16>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let session = match super::server::require_session(&app, &headers) {
        Ok(session) => session,
        Err(resp) => return resp,
    };
    let Some(Extension(mut life)) = life.filter(|Extension(life)| life.live()) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    if !port_in_range(port) {
        return (StatusCode::BAD_REQUEST, "port out of range").into_response();
    }
    ws.on_upgrade(move |socket| async move {
        let shared = app.state::<WebRemoteState>().shared();
        let (close, mut closed) = watch::channel(false);
        let connection = shared.connections.register_browser_proxy(&session.id, close);
        // Register before checking again so a revocation during the upgrade
        // is either visible here or can signal this bridge to close.
        let db = app.state::<crate::database::DatabaseStore>();
        if let Some(account) = super::auth::AccountSessionGuard::new(&db, &session.id) {
            tokio::select! {
                biased;
                _ = closed.changed() => {}
                _ = life.stopped() => {}
                _ = account.expired() => {}
                _ = bridge_ws(socket, port, &account) => {}
            }
        }
        shared.connections.unregister(connection);
    })
}

/// Bidirectionally pipe an upgraded client socket to the loopback daemon at
/// `port`. Both directions await each send, so a slow peer stalls the reader
/// on the other side (TCP backpressure) instead of buffering unboundedly.
async fn bridge_ws(client: WebSocket, port: u16, account: &super::auth::AccountSessionGuard<'_>) {
    let url = format!("ws://127.0.0.1:{port}");
    let daemon = match tokio_tungstenite::connect_async(&url).await {
        Ok((ws, _)) => ws,
        Err(_) => {
            // Daemon not up (pane still launching / already closed). Close the
            // client cleanly; the pane's reconnect loop retries.
            let mut client = client;
            let _ = client.send(AxumMessage::Close(None)).await;
            return;
        }
    };

    let (mut client_tx, mut client_rx) = client.split();
    let (mut daemon_tx, mut daemon_rx) = daemon.split();

    // Client → daemon.
    let c2d = async move {
        while let Some(Ok(msg)) = client_rx.next().await {
            if !account.active() {
                break;
            }
            let closing = matches!(msg, AxumMessage::Close(_));
            if let Some(out) = axum_to_tungstenite(msg) {
                if daemon_tx.send(out).await.is_err() {
                    break;
                }
            }
            if closing {
                break;
            }
        }
        let _ = daemon_tx.close().await;
    };

    // Daemon → client.
    let d2c = async move {
        while let Some(Ok(msg)) = daemon_rx.next().await {
            let closing = matches!(msg, TungMessage::Close(_));
            if let Some(out) = tungstenite_to_axum(msg) {
                if !account.active() || client_tx.send(out).await.is_err() {
                    break;
                }
            }
            if closing {
                break;
            }
        }
        let _ = client_tx.close().await;
    };

    // First direction to end (peer closed / errored) tears the other down when
    // its future is dropped, closing both halves.
    tokio::select! {
        _ = c2d => {}
        _ = d2c => {}
    }
}

/// Convert an axum client frame into the daemon-side frame type. Binary-safe:
/// screencast bytes and JSON input frames pass through unchanged.
fn axum_to_tungstenite(msg: AxumMessage) -> Option<TungMessage> {
    Some(match msg {
        AxumMessage::Text(t) => TungMessage::Text(t.into()),
        AxumMessage::Binary(b) => TungMessage::Binary(b.into()),
        AxumMessage::Ping(b) => TungMessage::Ping(b.into()),
        AxumMessage::Pong(b) => TungMessage::Pong(b.into()),
        AxumMessage::Close(_) => TungMessage::Close(None),
    })
}

/// Convert a daemon frame back into an axum client frame.
fn tungstenite_to_axum(msg: TungMessage) -> Option<AxumMessage> {
    Some(match msg {
        TungMessage::Text(t) => AxumMessage::Text(t.as_str().to_owned()),
        TungMessage::Binary(b) => AxumMessage::Binary(b.to_vec()),
        TungMessage::Ping(b) => AxumMessage::Ping(b.to_vec()),
        TungMessage::Pong(b) => AxumMessage::Pong(b.to_vec()),
        TungMessage::Close(_) => AxumMessage::Close(None),
        // Raw frames are an internal tungstenite detail; nothing to forward.
        TungMessage::Frame(_) => return None,
    })
}

// ── HTTP forward ────────────────────────────────────────────────────

/// `ANY /proxy/browser/:port/api/*rest` — forward the daemon's HTTP endpoints
/// (`/api/status`, `/api/command`) with a minimal, credential-free request.
pub(super) async fn http_forward<R: Runtime>(
    State(app): State<AppHandle<R>>,
    life: Option<Extension<ListenerLife>>,
    Path((port, rest)): Path<(u16, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    // Every outcome, including auth failure and revocation, is private.
    let response = async {
        let session = match super::server::require_session(&app, &headers) {
            Ok(session) => session,
            Err(resp) => return resp,
        };
        if !port_in_range(port) {
            return (StatusCode::BAD_REQUEST, "port out of range").into_response();
        }
        // Reject a percent-decoded CR/LF (or other control char) in the path before
        // it reaches the raw request line — no header/request smuggling to the
        // daemon. (`uri.query()` stays percent-encoded, so it needs no such guard.)
        if has_control_char(&rest) {
            return (StatusCode::BAD_REQUEST, "invalid path").into_response();
        }
        let Some(Extension(life)) = life else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        let shared = app.state::<WebRemoteState>().shared();
        let check_access = || {
            if !life.live() || !super::lan_wanted(&shared.config.lock().unwrap()) {
                return Err(StatusCode::SERVICE_UNAVAILABLE);
            }
            if !super::server::session_active(&app, &session.id) {
                return Err(StatusCode::UNAUTHORIZED);
            }
            Ok(())
        };
        let mut shutdown = life.clone();
        let upstream = tokio::select! {
            biased;
            _ = shutdown.stopped() => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
            result = forward(port, &method, &rest, uri.query(), &headers, &body, &check_access) => result,
        };
        // The daemon response, including its entire body, is buffered upstream.
        // Release it only if the original session still has access.
        match check_access().and(upstream) {
            Ok(resp) => resp,
            Err(StatusCode::BAD_GATEWAY) => (StatusCode::BAD_GATEWAY, "daemon unreachable").into_response(),
            Err(status) => status.into_response(),
        }
    }
    .await;
    super::private_response(response)
}

/// Open a raw TCP connection to the daemon, write a minimal single-segment
/// request, and translate the response back into an axum `Response`.
async fn forward(
    port: u16,
    method: &Method,
    rest: &str,
    query: Option<&str>,
    headers: &HeaderMap,
    body: &[u8],
    check_access: impl Fn() -> Result<(), StatusCode>,
) -> Result<Response, StatusCode> {
    let target = match query {
        Some(q) if !q.is_empty() => format!("/api/{rest}?{q}"),
        _ => format!("/api/{rest}"),
    };

    // Minimal request head. Deliberately NO cookies/authorization/user-agent/
    // accept — see the module note on the single-segment constraint and on
    // never leaking the paired session's credentials to the daemon.
    let mut head = format!(
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n",
        method.as_str(),
        target,
        port
    );
    if !body.is_empty() {
        if let Some(ct) = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) {
            head.push_str("Content-Type: ");
            head.push_str(ct);
            head.push_str("\r\n");
        }
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("Connection: close\r\n\r\n");

    let mut wire = head.into_bytes();
    wire.extend_from_slice(body);

    check_access()?;
    let upstream_error = StatusCode::BAD_GATEWAY;
    let mut stream = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .map_err(|_| upstream_error)?
    .map_err(|_| upstream_error)?;

    check_access()?;
    // One write_all → the whole request lands in a single loopback segment,
    // satisfying the daemon's single-peek read.
    stream.write_all(&wire).await.map_err(|_| upstream_error)?;
    let _ = stream.flush().await;

    let raw = tokio::time::timeout(Duration::from_secs(30), read_response(&mut stream, method))
        .await
        .map_err(|_| upstream_error)?
        .map_err(|_| upstream_error)?;

    let parsed = parse_http_response(&raw, method).ok_or(upstream_error)?;
    let mut builder = axum::response::Response::builder().status(parsed.status);
    if let Some(ct) = parsed.content_type {
        builder = builder.header(header::CONTENT_TYPE, ct);
    }
    builder
        .body(axum::body::Body::from(parsed.body))
        .map_err(|_| upstream_error)
}

/// Read a full HTTP/1.1 response off `stream`.
///
/// Headers are read first; then, if the response carries a `Content-Length`,
/// exactly that many body bytes are read and reading STOPS (so a daemon that
/// ignores our `Connection: close` and keeps the socket open can't wedge us).
/// Without a `Content-Length` — chunked or close-delimited — it reads to EOF.
/// The caller requests `Connection: close`; its 30s timeout bounds a server
/// that ignores that request. Incomplete bodies are rejected, not forwarded.
async fn read_response<R: AsyncRead + Unpin>(stream: &mut R, method: &Method) -> Result<Vec<u8>, ()> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];

    // 1. Read until the header terminator.
    let header_end = loop {
        if let Some(pos) = find_subsequence(&buf, b"\r\n\r\n") {
            break pos;
        }
        let n = stream.read(&mut chunk).await.map_err(|_| ())?;
        if n == 0 {
            return Err(()); // closed before a complete header block
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > (1 << 20) {
            return Err(()); // 1 MiB header cap — nothing legitimate is bigger
        }
    };
    let body_start = header_end + 4;
    let head = String::from_utf8_lossy(&buf[..header_end]);
    let code = head.split_whitespace().nth(1).ok_or(())?
        .parse::<u16>().map_err(|_| ())?;
    let status = StatusCode::from_u16(code).map_err(|_| ())?;
    // HEAD and 304 can carry representation length/encoding metadata without
    // sending that representation. Bodyless responses end at their headers.
    if !response_has_body(method, status) {
        buf.truncate(body_start);
        return Ok(buf);
    }

    // 2. Prefer an explicit Content-Length; fall back to close-delimited.
    let content_length = {
        let head = String::from_utf8_lossy(&buf[..header_end]);
        let mut length = None;
        for line in head.split("\r\n").skip(1) {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            if name.trim().eq_ignore_ascii_case("content-length") {
                for value in value.split(',') {
                    let parsed = value.trim().parse::<usize>().map_err(|_| ())?;
                    if length.is_some_and(|previous| previous != parsed) {
                        return Err(());
                    }
                    length = Some(parsed);
                }
            }
        }
        length
    };

    match content_length {
        Some(len) => {
            let end = body_start.checked_add(len).ok_or(())?;
            while buf.len() < end {
                let n = stream.read(&mut chunk).await.map_err(|_| ())?;
                if n == 0 {
                    return Err(());
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            buf.truncate(end);
        }
        None => loop {
            let n = stream.read(&mut chunk).await.map_err(|_| ())?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.len() > (16 << 20) {
                return Err(()); // never return a silently truncated response
            }
        },
    }
    Ok(buf)
}

fn response_has_body(method: &Method, status: StatusCode) -> bool {
    method != Method::HEAD
        && !status.is_informational()
        && status != StatusCode::NO_CONTENT
        && status != StatusCode::NOT_MODIFIED
}

struct ParsedResponse {
    status: StatusCode,
    content_type: Option<String>,
    body: Vec<u8>,
}

/// Parse a raw HTTP/1.1 response into status + content-type + decoded body.
/// Handles the `Transfer-Encoding: chunked` case; otherwise the body is taken
/// verbatim (Content-Length or connection-close delimited).
fn parse_http_response(raw: &[u8], method: &Method) -> Option<ParsedResponse> {
    let sep = find_subsequence(raw, b"\r\n\r\n")?;
    let head = &raw[..sep];
    let body_raw = &raw[sep + 4..];

    let head_str = String::from_utf8_lossy(head);
    let mut lines = head_str.split("\r\n");
    let status_line = lines.next()?;
    // "HTTP/1.1 200 OK" → the second whitespace token is the numeric status.
    let code: u16 = status_line.split_whitespace().nth(1)?.parse().ok()?;
    let status = StatusCode::from_u16(code).ok()?;

    let mut content_type = None;
    let mut chunked = false;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let value = value.trim();
            match name.trim().to_ascii_lowercase().as_str() {
                "content-type" => content_type = Some(value.to_string()),
                "transfer-encoding" if value.to_ascii_lowercase().contains("chunked") => {
                    chunked = true;
                }
                _ => {}
            }
        }
    }

    let body = if !response_has_body(method, status) {
        Vec::new()
    } else if chunked {
        dechunk(body_raw)?
    } else {
        body_raw.to_vec()
    };
    Some(ParsedResponse {
        status,
        content_type,
        body,
    })
}

/// Position of the first occurrence of `needle` in `hay`.
fn find_subsequence(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Decode an HTTP/1.1 chunked-transfer body.
fn dechunk(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let nl = find_subsequence(data, b"\r\n")?;
        // The size line may carry a `;ext` suffix; only the hex prefix counts.
        let size_line = std::str::from_utf8(&data[..nl]).ok()?;
        let size_hex = size_line.split(';').next()?.trim();
        let size = usize::from_str_radix(size_hex, 16).ok()?;
        data = &data[nl + 2..];
        if size == 0 {
            // The final chunk is followed by an empty line or a complete
            // trailer section. A missing terminator means a truncated body.
            return (data.starts_with(b"\r\n")
                || find_subsequence(data, b"\r\n\r\n").is_some())
                .then_some(out);
        }
        let next = size.checked_add(2)?;
        if data.len() < next || &data[size..next] != b"\r\n" {
            return None;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[next..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web_remote::{auth, server};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::{tungstenite, WebSocketStream};

    async fn bind_test_daemon() -> TcpListener {
        // Keep the successful bind for the whole test. Only connect the proxy
        // to this listener, even if a real daemon already owns another port.
        for port in (BROWSER_PORT_MIN..=BROWSER_PORT_MAX).rev() {
            match TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => return listener,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => continue,
                Err(e) => panic!("binding loopback test daemon on {port}: {e}"),
            }
        }
        panic!("no free loopback port in the browser daemon range");
    }

    #[tokio::test]
    async fn browser_proxy_responses_are_private_on_success_and_errors() {
        let app = tauri::test::mock_app();
        let db = crate::database::DatabaseStore::new_in_memory();
        db.web_remote_insert_session("proxy-test", None, None, &auth::sha256_hex("token"), true)
            .unwrap();
        app.manage(db);
        app.manage(WebRemoteState::default());
        {
            let shared = app.state::<WebRemoteState>().shared();
            let mut config = shared.config.lock().unwrap();
            config.enabled = true;
            config.lan_enabled = true;
        }
        let (_shutdown, rx) = watch::channel(false);
        let life = ListenerLife(rx);

        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            format!("{}=token", server::SESSION_COOKIE).parse().unwrap(),
        );

        let daemon = bind_test_daemon().await;
        let port = daemon.local_addr().unwrap().port();
        let daemon_task = tokio::spawn(async move {
            for raw in [
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true}".as_slice(),
                b"HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{\"secret\":true}",
            ] {
                let (mut socket, _) = daemon.accept().await.unwrap();
                let mut request = [0u8; 4096];
                let n = socket.read(&mut request).await.unwrap();
                assert!(n > 0);
                socket.write_all(raw).await.unwrap();
            }
        });

        for (rest, method, expected_status) in [
            ("status", Method::GET, StatusCode::OK),
            ("command", Method::POST, StatusCode::FORBIDDEN),
        ] {
            let response = http_forward(
                State(app.handle().clone()),
                Some(Extension(life.clone())),
                Path((port, rest.to_owned())),
                method,
                format!("/proxy/browser/{port}/api/{rest}").parse().unwrap(),
                headers.clone(),
                Bytes::new(),
            )
            .await;
            assert_eq!(response.status(), expected_status);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "private, no-store");
            assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        }
        daemon_task.await.unwrap();

        for (port, rest, request_headers, expected_status) in [
            (port, "status", HeaderMap::new(), StatusCode::UNAUTHORIZED),
            (0, "status", headers.clone(), StatusCode::BAD_REQUEST),
            (port, "status\r\nInjected: true", headers, StatusCode::BAD_REQUEST),
        ] {
            let response = http_forward(
                State(app.handle().clone()),
                Some(Extension(life.clone())),
                Path((port, rest.to_owned())),
                Method::GET,
                format!("/proxy/browser/{port}/api/status").parse().unwrap(),
                request_headers,
                Bytes::new(),
            )
            .await;
            assert_eq!(response.status(), expected_status);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "private, no-store");
            assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        }
    }

    type TestSocket = WebSocketStream<TcpStream>;

    async fn open_bridge(
        proxy: std::net::SocketAddr,
        daemon: &TcpListener,
        token: &str,
    ) -> (TestSocket, TestSocket) {
        use tungstenite::client::IntoClientRequest;

        let port = daemon.local_addr().unwrap().port();
        let mut request = format!("ws://{proxy}/proxy/browser/{port}/ws")
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            header::COOKIE,
            format!("{}={token}", server::SESSION_COOKIE)
                .parse()
                .unwrap(),
        );
        let (client, _) =
            tokio_tungstenite::client_async(request, TcpStream::connect(proxy).await.unwrap())
                .await
                .expect("authorized browser upgrade");
        let (stream, _) = daemon.accept().await.unwrap();
        let upstream = tokio_tungstenite::accept_async(stream).await.unwrap();
        (client, upstream)
    }

    async fn forward_frame(from: &mut TestSocket, to: &mut TestSocket, text: &str) {
        let frame = TungMessage::text(text);
        from.send(frame.clone()).await.unwrap();
        assert_eq!(to.next().await.unwrap().unwrap(), frame);
    }

    async fn assert_peer_closed(socket: &mut TestSocket) {
        use std::io::ErrorKind;
        use tungstenite::{error::ProtocolError, Error};

        match socket.next().await {
            None | Some(Ok(TungMessage::Close(_))) => {}
            // Cancelling the bridge drops its TCP sockets without a close handshake.
            Some(Err(Error::Protocol(ProtocolError::ResetWithoutClosingHandshake))) => {}
            Some(Err(Error::Io(e)))
                if matches!(
                    e.kind(),
                    ErrorKind::ConnectionReset
                        | ErrorKind::ConnectionAborted
                        | ErrorKind::UnexpectedEof
                ) => {}
            other => panic!("expected the bridge to close the socket, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn active_bridges_close_on_session_revocation_and_listener_shutdown() {
        tokio::time::timeout(Duration::from_secs(10), async {
            let app = tauri::test::mock_app();
            let db = crate::database::DatabaseStore::new_in_memory();
            for id in ["phone", "tablet"] {
                db.web_remote_insert_session(id, None, None, &auth::sha256_hex(id), true)
                    .unwrap();
            }
            auth::seed_account_browser(&db, "account", "account-browser");
            app.manage(db);
            app.manage(WebRemoteState::default());
            let shared = app.state::<WebRemoteState>().shared();

            let daemon = bind_test_daemon().await;
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy = listener.local_addr().unwrap();
            let (shutdown, rx) = watch::channel(false);
            let mut life = ListenerLife(rx);
            let router = server::router(app.handle().clone()).layer(Extension(life.clone()));
            let server = tokio::spawn(async move {
                axum::serve(listener, router)
                    .with_graceful_shutdown(async move { life.stopped().await })
                    .await
                    .unwrap();
            });

            let (mut phone, mut phone_daemon) = open_bridge(proxy, &daemon, "phone").await;
            let (mut tablet, mut tablet_daemon) = open_bridge(proxy, &daemon, "tablet").await;
            let (mut account, mut account_daemon) = open_bridge(proxy, &daemon, "account-browser").await;
            forward_frame(&mut phone, &mut phone_daemon, "phone input").await;
            forward_frame(&mut tablet, &mut tablet_daemon, "tablet input").await;
            forward_frame(&mut account_daemon, &mut account, "before sign-out").await;

            // A separate process can sign out by updating SQLite alone.
            app.state::<crate::database::DatabaseStore>().clear_auth_token().unwrap();
            account_daemon.send(TungMessage::text("after sign-out")).await.unwrap();
            assert_peer_closed(&mut account).await;
            assert_peer_closed(&mut account_daemon).await;
            forward_frame(&mut tablet_daemon, &mut tablet, "code-paired after sign-out").await;

            crate::web_remote::web_remote_revoke_session(app.handle().clone(), "phone".into())
                .unwrap();
            assert_peer_closed(&mut phone).await;
            assert_peer_closed(&mut phone_daemon).await;
            assert_eq!(
                shared.connections.close_session("phone"),
                0,
                "revoked bridge still registered"
            );
            forward_frame(&mut tablet_daemon, &mut tablet, "tablet still connected").await;

            shutdown.send(true).unwrap();
            assert_peer_closed(&mut tablet).await;
            assert_peer_closed(&mut tablet_daemon).await;
            assert_eq!(
                shared.connections.close_all(),
                0,
                "stopped listener left a registration"
            );
            server.await.unwrap();
        })
        .await
        .expect("loopback bridges must respond to revocation and listener shutdown");
    }

    #[tokio::test]
    async fn listener_shutdown_before_upgrade_is_still_observed() {
        let (shutdown, receiver) = watch::channel(false);
        let mut life = ListenerLife(receiver);
        assert!(life.live());

        shutdown.send(true).unwrap();
        assert!(!life.live());
        tokio::time::timeout(Duration::from_secs(1), life.stopped())
            .await
            .expect("an upgrade on the old listener must observe its shutdown");
    }

    #[tokio::test]
    async fn http_proxy_drops_a_pending_account_response_after_logout() {
        use axum::{body::Body, http::Request};
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tower::ServiceExt;

        tokio::time::timeout(Duration::from_secs(10), async {
            let app = tauri::test::mock_app();
            let db = crate::database::DatabaseStore::new_in_memory();
            auth::seed_account_browser(&db, "account", "account-browser");
            db.web_remote_insert_session("paired", None, None, &auth::sha256_hex("paired-browser"), true)
                .unwrap();
            app.manage(db);
            app.manage(WebRemoteState::default());
            let shared = app.state::<WebRemoteState>().shared();
            {
                let mut config = shared.config.lock().unwrap();
                config.enabled = true;
                config.lan_enabled = true;
            }

            let daemon = bind_test_daemon().await;
            let port = daemon.local_addr().unwrap().port();
            let (_shutdown, rx) = watch::channel(false);
            let router = server::router(app.handle().clone()).layer(Extension(ListenerLife(rx)));
            let request = |token: &str| {
                Request::builder()
                    .uri(format!("/proxy/browser/{port}/api/status"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap()
            };

            let db = app.state::<crate::database::DatabaseStore>();
            let daemon_replies = async {
                for sign_out in [true, false] {
                    let (stream, _) = daemon.accept().await.unwrap();
                    let mut stream = BufReader::new(stream);
                    let mut request_line = String::new();
                    stream.read_line(&mut request_line).await.unwrap();
                    assert_eq!(request_line, "GET /api/status HTTP/1.1\r\n");
                    if sign_out {
                        db.clear_auth_token().unwrap();
                    }
                    stream
                        .get_mut()
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 20\r\n\r\nmock daemon response")
                        .await
                        .unwrap();
                }
            };
            let proxy_requests = async {
                let revoked = router.clone().oneshot(request("account-browser")).await.unwrap();
                assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);
                assert!(axum::body::to_bytes(revoked.into_body(), 1024).await.unwrap().is_empty());

                let paired = router.clone().oneshot(request("paired-browser")).await.unwrap();
                assert_eq!(paired.status(), StatusCode::OK);
                assert_eq!(paired.headers()[header::CONTENT_TYPE], "text/plain");
                let body = axum::body::to_bytes(paired.into_body(), 1024).await.unwrap();
                assert_eq!(body.as_ref(), b"mock daemon response");
            };
            tokio::join!(daemon_replies, proxy_requests);

            shared.config.lock().unwrap().lan_enabled = false;
            let disabled = router.oneshot(request("paired-browser")).await.unwrap();
            assert_eq!(disabled.status(), StatusCode::SERVICE_UNAVAILABLE);
        })
        .await
        .expect("loopback HTTP proxy requests must complete");
    }

    #[test]
    fn port_range_accepts_in_range_and_rejects_out() {
        // Endpoints and interior of the agent-browser range are accepted.
        assert!(port_in_range(9223));
        assert!(port_in_range(9260));
        assert!(port_in_range(9299));
        // Anything outside is rejected — no SSRF to arbitrary loopback ports.
        assert!(!port_in_range(9222));
        assert!(!port_in_range(9300));
        assert!(!port_in_range(0));
        assert!(!port_in_range(80));
        assert!(!port_in_range(4377)); // the web-remote server's own port
    }

    #[test]
    fn rest_path_control_chars_are_rejected() {
        // A percent-decoded CRLF in the wildcard path must be rejected so it
        // can't be smuggled into the raw request line sent to the daemon.
        assert!(has_control_char("status\r\nX-Injected: evil"));
        assert!(has_control_char("a\nb"));
        assert!(has_control_char("a\rb"));
        assert!(has_control_char("nul\0byte"));
        // Legitimate daemon paths carry no control characters.
        assert!(!has_control_char("status"));
        assert!(!has_control_char("command"));
        assert!(!has_control_char("eval/deep/path"));
    }

    #[test]
    fn port_range_low_bound_tracks_agent_browser() {
        assert_eq!(BROWSER_PORT_MIN, crate::agent_browser::DEFAULT_STREAM_PORT);
        assert!(BROWSER_PORT_MAX > BROWSER_PORT_MIN);
    }

    #[test]
    fn parse_response_extracts_status_type_and_body() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}";
        let parsed = parse_http_response(raw, &Method::GET).expect("parses");
        assert_eq!(parsed.status, StatusCode::OK);
        assert_eq!(parsed.content_type.as_deref(), Some("application/json"));
        assert_eq!(parsed.body, b"{\"ok\":true}");
    }

    #[test]
    fn parse_response_preserves_error_status() {
        let raw = b"HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\n\r\nnope";
        let parsed = parse_http_response(raw, &Method::GET).expect("parses");
        assert_eq!(parsed.status, StatusCode::NOT_FOUND);
        assert_eq!(parsed.body, b"nope");
    }

    #[test]
    fn parse_response_decodes_chunked_body() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        let parsed = parse_http_response(raw, &Method::GET).expect("parses");
        assert_eq!(parsed.status, StatusCode::OK);
        assert_eq!(parsed.body, b"hello world");
    }

    #[test]
    fn parse_response_decodes_chunk_extensions_and_trailers() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;source=test\r\nhello\r\n0\r\nX-Trace: complete\r\n\r\n";
        assert_eq!(parse_http_response(raw, &Method::GET).unwrap().body, b"hello");
    }

    #[test]
    fn parse_response_rejects_incomplete_or_malformed_chunks() {
        for body in [
            b"5\r\nhel".as_slice(),
            b"5\r\nhello\r\n",
            b"5\r\nhelloXX0\r\n\r\n",
            b"not-hex\r\nhello\r\n0\r\n\r\n",
            b"0\r\n",
        ] {
            let mut raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
            raw.extend_from_slice(body);
            assert!(
                parse_http_response(&raw, &Method::GET).is_none(),
                "accepted malformed chunk body {body:?}"
            );
        }
    }

    #[test]
    fn parse_response_rejects_garbage() {
        assert!(parse_http_response(b"not http at all", &Method::GET).is_none());
    }

    // Feed `raw` through a duplex pipe (writer drops → EOF) and read it back.
    async fn read_via_pipe(raw: &'static [u8]) -> Result<Vec<u8>, ()> {
        read_via_pipe_with_method(raw, &Method::GET).await
    }

    async fn read_via_pipe_with_method(raw: &'static [u8], method: &Method) -> Result<Vec<u8>, ()> {
        use tokio::io::AsyncWriteExt;
        let (mut w, mut r) = tokio::io::duplex(32);
        tokio::spawn(async move {
            let _ = w.write_all(raw).await;
            // drop `w` → EOF on `r`
        });
        read_response(&mut r, method).await
    }

    #[tokio::test]
    async fn read_response_uses_content_length_and_stops() {
        // Trailing bytes after the declared body must NOT be returned (and the
        // read must not block waiting for a close that may never come).
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhelloEXTRA";
        let out = read_via_pipe(raw).await.expect("reads");
        let parsed = parse_http_response(&out, &Method::GET).expect("parses");
        assert_eq!(parsed.body, b"hello");
    }

    #[tokio::test]
    async fn read_response_falls_back_to_eof_when_unframed() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nno length here";
        let out = read_via_pipe(raw).await.expect("reads");
        let parsed = parse_http_response(&out, &Method::GET).expect("parses");
        assert_eq!(parsed.body, b"no length here");
    }

    #[tokio::test]
    async fn read_response_errors_on_truncated_headers() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: text/pla"; // no header terminator
        assert!(read_via_pipe(raw).await.is_err());
    }

    #[tokio::test]
    async fn read_response_preserves_head_content_length_metadata() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 123\r\n\r\n";
        let response = read_via_pipe_with_method(raw, &Method::HEAD).await.unwrap();
        let parsed = parse_http_response(&response, &Method::HEAD).unwrap();
        assert_eq!(parsed.status, StatusCode::OK);
        assert!(parsed.body.is_empty());
    }

    #[tokio::test]
    async fn read_response_preserves_not_modified_content_length_metadata() {
        let raw = b"HTTP/1.1 304 Not Modified\r\nContent-Length: 123\r\n\r\n";
        let response = read_via_pipe(raw).await.unwrap();
        let parsed = parse_http_response(&response, &Method::GET).unwrap();
        assert_eq!(parsed.status, StatusCode::NOT_MODIFIED);
        assert!(parsed.body.is_empty());
    }

    #[tokio::test]
    async fn read_response_preserves_bodyless_transfer_encoding_metadata() {
        for (raw, method) in [
            (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".as_slice(), Method::HEAD),
            (b"HTTP/1.1 304 Not Modified\r\nTransfer-Encoding: chunked\r\n\r\n", Method::GET),
        ] {
            let response = read_via_pipe_with_method(raw, &method).await.unwrap();
            assert!(parse_http_response(&response, &method).unwrap().body.is_empty());
        }
    }

    #[tokio::test]
    async fn read_response_finishes_no_content_without_waiting_for_close() {
        let (mut writer, mut reader) = tokio::io::duplex(128);
        writer.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").await.unwrap();
        let response = tokio::time::timeout(
            Duration::from_secs(1),
            read_response(&mut reader, &Method::GET),
        ).await.expect("204 ends at its headers, even on a persistent connection").unwrap();
        let parsed = parse_http_response(&response, &Method::GET).unwrap();
        assert_eq!(parsed.status, StatusCode::NO_CONTENT);
        assert!(parsed.body.is_empty());
        drop(writer);
    }

    #[tokio::test]
    async fn read_response_rejects_truncated_content_length_body() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort";
        assert!(read_via_pipe(raw).await.is_err());
    }

    #[tokio::test]
    async fn read_response_rejects_overflowing_content_length() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 18446744073709551615\r\n\r\n";
        assert!(read_via_pipe(raw).await.is_err());
    }

    #[tokio::test]
    async fn read_response_rejects_invalid_content_length() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: invalid\r\n\r\nhello";
        assert!(read_via_pipe(raw).await.is_err());
    }

    #[tokio::test]
    async fn read_response_rejects_conflicting_content_lengths() {
        for raw in [
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 10\r\n\r\nhello".as_slice(),
            b"HTTP/1.1 200 OK\r\nContent-Length: 5, 10\r\n\r\nhello",
        ] {
            assert!(read_via_pipe(raw).await.is_err());
        }
    }

    #[tokio::test]
    async fn read_response_accepts_repeated_identical_content_lengths() {
        for raw in [
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\nhello".as_slice(),
            b"HTTP/1.1 200 OK\r\nContent-Length: 5, 5\r\n\r\nhello",
        ] {
            let response = read_via_pipe(raw).await.unwrap();
            assert_eq!(parse_http_response(&response, &Method::GET).unwrap().body, b"hello");
        }
    }

    #[tokio::test]
    async fn read_response_rejects_unframed_body_beyond_existing_safety_cap() {
        let (mut writer, mut reader) = tokio::io::duplex(8192);
        let producer = tokio::spawn(async move {
            let _ = writer.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await;
            let _ = writer.write_all(&vec![b'x'; (16 << 20) + 1]).await;
        });
        let result = read_response(&mut reader, &Method::GET).await;
        drop(reader);
        producer.await.unwrap();
        assert!(result.is_err());
    }

    #[test]
    fn ws_frame_conversions_are_binary_safe() {
        // Binary (screencast) bytes survive the axum → daemon hop unchanged.
        match axum_to_tungstenite(AxumMessage::Binary(vec![0, 1, 2, 255])).unwrap() {
            TungMessage::Binary(b) => assert_eq!(b.as_ref(), &[0, 1, 2, 255]),
            other => panic!("expected binary, got {other:?}"),
        }
        // Text (JSON input) survives the daemon → axum hop unchanged.
        match tungstenite_to_axum(TungMessage::Text("{\"t\":\"resize\"}".into())).unwrap() {
            AxumMessage::Text(s) => assert_eq!(s, "{\"t\":\"resize\"}"),
            other => panic!("expected text, got {other:?}"),
        }
        // Close maps to Close in both directions.
        assert!(matches!(
            axum_to_tungstenite(AxumMessage::Close(None)),
            Some(TungMessage::Close(None))
        ));
        assert!(matches!(
            tungstenite_to_axum(TungMessage::Close(None)),
            Some(AxumMessage::Close(None))
        ));
    }
}
