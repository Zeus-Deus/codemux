//! Axum HTTP + WebSocket server for web remote access.
//!
//! Bound on `0.0.0.0:<port>` only while the feature is enabled. Serves
//! the frontend bundle from Tauri's embedded assets (falling back to the
//! on-disk `dist/` in dev) and exposes the `/api/*` control surface plus
//! the `/ws` transport the browser shim drives.
//!
//! HTTP surface:
//!
//! - `GET  /*`             — static bundle (public; all state is behind auth).
//! - `GET  /api/health`    — public version probe.
//! - `POST /api/pair`      — trade a one-time token for a session + cookie.
//! - `POST /api/ws-ticket` — trade a session for a 30s single-use WS ticket.
//! - `GET  /api/snapshot`  — authed bulk state bootstrap (versioned API).
//! - `GET  /ws?ticket=…`   — upgrade to the WebSocket transport.
//!
//! Origin is checked on every state-touching request; pairing is
//! rate-limited per IP.
//!
//! Bandwidth: the JSON APIs and the frontend bundle are served through a gzip
//! [`CompressionLayer`] (negotiated per request, so a client that sends no
//! `Accept-Encoding` gets the identical identity bytes), and a client can opt
//! its WebSocket into application-level frame compression with
//! `?compress=deflate` — see [`super::compress`].

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, Extension, Query, State,
    },
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tower_http::compression::CompressionLayer;

use tauri::{AppHandle, Manager, Runtime};

use crate::database::DatabaseStore;

use super::auth;
use super::compress::{self, FrameCompressor, WireStats};
use super::{ListenerLife, Shared, WebRemoteState};

pub const SESSION_COOKIE: &str = "cmux_web_session";
const PING_INTERVAL_SECS: u64 = 30;
const LIVENESS_PROBE_CMD: &str = "__codemux_ping";
const SECRET_SUBMISSION_PROBE_CMD: &str = "__codemux_can_submit_secrets";

/// Most outbound bytes one connection may have queued but not yet written.
///
/// Producers (PTY channels above all) never wait on the socket, so a client on
/// a slow or stalled link would otherwise grow host memory without limit. Past
/// this budget the connection is dropped; the client reconnects and resyncs.
/// It must stay well above the largest legitimate burst, or the resync would
/// itself trip the budget and loop: each terminal attach replays its whole
/// `pending_output` ring (up to 256 MiB, see `OUTPUT_BUFFER_BYTE_LIMIT` in
/// `terminal/mod.rs`) at once, ahead of its reply. The web shim sends terminal
/// attaches one at a time, each after the previous reply (`PTY_ATTACH_COMMAND`
/// in `src/remote/shim.ts`), so at most one ring is in flight; the rest of the
/// budget is headroom for live traffic.
const MAX_OUTBOUND_QUEUED_BYTES: usize = 512 * 1024 * 1024;

#[derive(Clone)]
pub struct OutboundTx {
    tx: mpsc::UnboundedSender<Message>,
    budget: Arc<OutboundBudget>,
}

struct OutboundBudget {
    queued: AtomicUsize,
    limit: usize,
    overflowed: AtomicBool,
    close: watch::Sender<bool>,
    account_session_id: Option<String>,
}

impl OutboundBudget {
    fn is_closed(&self) -> bool {
        *self.close.borrow()
    }

    fn authorized(&self, approved: impl FnOnce(&str) -> bool) -> bool {
        if self.is_closed() {
            return false;
        }
        self.account_session_id.as_deref().is_none_or(|id| {
            if !approved(id) {
                self.close.send_replace(true);
            }
            !self.is_closed()
        })
    }
}

pub struct OutboundRx {
    rx: mpsc::UnboundedReceiver<Message>,
    budget: Arc<OutboundBudget>,
}

fn queued_size(msg: &Message) -> usize {
    match msg {
        Message::Text(s) => s.len(),
        Message::Binary(b) | Message::Ping(b) | Message::Pong(b) => b.len(),
        Message::Close(_) => 0,
    }
}

pub(super) fn outbound_channel(
    close: watch::Sender<bool>,
    account_session_id: Option<&str>,
) -> (OutboundTx, OutboundRx) {
    outbound_channel_with_limit(close, account_session_id, MAX_OUTBOUND_QUEUED_BYTES)
}

fn outbound_channel_with_limit(
    close: watch::Sender<bool>,
    account_session_id: Option<&str>,
    limit: usize,
) -> (OutboundTx, OutboundRx) {
    let (tx, rx) = mpsc::unbounded_channel();
    let budget = Arc::new(OutboundBudget {
        queued: AtomicUsize::new(0),
        limit,
        overflowed: AtomicBool::new(false),
        close,
        account_session_id: account_session_id.map(str::to_owned),
    });
    (
        OutboundTx { tx, budget: budget.clone() },
        OutboundRx { rx, budget },
    )
}

impl OutboundTx {
    pub(super) fn is_closed(&self) -> bool {
        self.budget.is_closed()
    }

    pub(super) fn can_invoke<R: Runtime>(&self, app: &AppHandle<R>) -> bool {
        self.budget.authorized(|id| {
            auth::session_status(&app.state::<DatabaseStore>(), id).is_approved()
        })
    }

    pub fn send(&self, msg: Message) -> Result<(), mpsc::error::SendError<Message>> {
        let budget = &self.budget;
        if budget.overflowed.load(Ordering::Relaxed) {
            return Err(mpsc::error::SendError(msg));
        }
        let size = queued_size(&msg);
        let queued = budget.queued.fetch_add(size, Ordering::SeqCst) + size;
        if queued > budget.limit {
            budget.queued.fetch_sub(size, Ordering::SeqCst);
            if !budget.overflowed.swap(true, Ordering::SeqCst) {
                eprintln!(
                    "[codemux::web_remote] client fell {} MiB behind; dropping the connection so it resyncs",
                    queued / (1024 * 1024)
                );
                let _ = budget.close.send(true);
            }
            return Err(mpsc::error::SendError(msg));
        }
        self.tx.send(msg).inspect_err(|_| {
            budget.queued.fetch_sub(size, Ordering::SeqCst);
        })
    }
}

impl OutboundRx {
    pub(super) fn can_forward(&self, db: &DatabaseStore) -> bool {
        self.budget
            .authorized(|id| auth::session_status(db, id).is_approved())
    }

    pub async fn recv(&mut self) -> Option<Message> {
        let msg = self.rx.recv().await?;
        self.budget.queued.fetch_sub(queued_size(&msg), Ordering::SeqCst);
        Some(msg)
    }

    #[cfg(test)]
    pub fn try_recv(&mut self) -> Result<Message, mpsc::error::TryRecvError> {
        let msg = self.rx.try_recv()?;
        self.budget.queued.fetch_sub(queued_size(&msg), Ordering::SeqCst);
        Ok(msg)
    }
}

#[cfg(test)]
pub(super) fn test_outbound() -> (OutboundTx, OutboundRx) {
    outbound_channel(watch::channel(false).0, None)
}

type OrderedInvokeTx = mpsc::UnboundedSender<(u64, String, Value)>;

/// Commands that MUST be applied in client-send order. Terminal input
/// (`write_to_pty`) carries keystrokes: dispatching each on its own task
/// (as every other invoke is) lets two writes from one client race and
/// scramble the bytes reaching the PTY — the desktop's in-process IPC never
/// reorders them, and the web transport must match that. These are routed
/// through the per-connection [`OrderedInvokeTx`] instead.
fn is_ordered_invoke(cmd: &str) -> bool {
    matches!(cmd, "write_to_pty")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Lan,
    Relay,
}

struct ConnInfo {
    session_id: String,
    transport: Transport,
    out: Option<OutboundTx>,
    /// Set `true` to force this socket closed (revocation / keepalive death /
    /// outbound overflow).
    close: watch::Sender<bool>,
}

/// Tracks control connections and browser streams so revocation can close
/// both. Connection status and control authority count only the former.
#[derive(Default)]
pub struct ConnectionRegistry {
    conns: Mutex<HashMap<u64, ConnInfo>>,
    next: AtomicU64,
    plaintext: Mutex<std::collections::HashSet<u64>>,
}

impl ConnectionRegistry {
    /// Register a live socket for a session. `pub(super)` so the iroh transport
    /// ([`super::iroh`]) registers its bi-streams in this same registry, giving
    /// revocation / `close_all` reach over iroh sessions too.
    pub(super) fn register(
        &self,
        session_id: &str,
        transport: Transport,
        out: OutboundTx,
        close: watch::Sender<bool>,
    ) -> u64 {
        self.register_connection(session_id, transport, Some(out), close)
    }

    pub(super) fn register_browser_proxy(
        &self,
        session_id: &str,
        close: watch::Sender<bool>,
    ) -> u64 {
        self.register_connection(session_id, Transport::Lan, None, close)
    }

    fn register_connection(
        &self,
        session_id: &str,
        transport: Transport,
        out: Option<OutboundTx>,
        close: watch::Sender<bool>,
    ) -> u64 {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        self.conns.lock().unwrap().insert(
            id,
            ConnInfo {
                session_id: session_id.to_string(),
                transport,
                out,
                close,
            },
        );
        id
    }

    pub(super) fn unregister(&self, id: u64) {
        self.conns.lock().unwrap().remove(&id);
        self.plaintext.lock().unwrap().remove(&id);
    }

    #[cfg(test)]
    pub(crate) fn connect_for_test(&self, session_id: &str) -> u64 {
        let close = watch::channel(false).0;
        let (out, _) = outbound_channel(close.clone(), None);
        self.register(session_id, Transport::Lan, out, close)
    }

    #[cfg(test)]
    pub(crate) fn disconnect_for_test(&self, id: u64) {
        self.unregister(id);
    }

    pub(super) fn mark_plaintext(&self, id: u64) {
        self.plaintext.lock().unwrap().insert(id);
    }

    pub(super) fn allows_secret_submission(&self, id: u64) -> bool {
        let conns = self.conns.lock().unwrap();
        conns
            .get(&id)
            .is_some_and(|conn| conn.out.is_some() && !*conn.close.borrow())
            && !self.plaintext.lock().unwrap().contains(&id)
    }

    pub(super) fn session_for_connection(&self, id: u64) -> Option<String> {
        self.conns
            .lock()
            .unwrap()
            .get(&id)
            .filter(|c| c.out.is_some())
            .map(|c| c.session_id.clone())
    }

    pub fn active_count(&self) -> usize {
        self.conns
            .lock()
            .unwrap()
            .values()
            .filter(|c| c.out.is_some())
            .count()
    }

    pub fn session_live(&self, session_id: &str) -> bool {
        self.conns
            .lock()
            .unwrap()
            .values()
            .any(|c| c.session_id == session_id && c.out.is_some())
    }

    pub fn close_session(&self, session_id: &str) -> usize {
        self.close_matching(|c| c.session_id == session_id)
    }

    /// Force *every* live socket closed. Used when the whole server is
    /// disabled (or rebinding to a new port) so a device that is already
    /// connected loses control immediately — turning the master switch off is
    /// a security action, and graceful shutdown alone would let existing
    /// WebSockets linger indefinitely (they never close on their own). Same
    /// mechanism as [`close_session`].
    pub fn close_all(&self) -> usize {
        self.close_matching(|_| true)
    }

    pub fn close_transport(&self, transport: Transport) -> usize {
        self.close_matching(|c| c.transport == transport)
    }

    fn close_matching(&self, matches: impl Fn(&ConnInfo) -> bool) -> usize {
        let conns = self.conns.lock().unwrap();
        let mut closed = 0;
        for c in conns.values().filter(|c| matches(c)) {
            if let Some(out) = &c.out {
                let _ = out.send(Message::Close(None));
            }
            let _ = c.close.send(true);
            closed += 1;
        }
        closed
    }
}

pub async fn bind(addr: SocketAddr) -> Result<TcpListener, String> {
    TcpListener::bind(addr)
        .await
        .map_err(|e| format!("bind {addr}: {e}"))
}

pub fn router<R: Runtime>(app: AppHandle<R>) -> Router {
    let compressible = Router::new()
        .route("/api/health", get(health::<R>))
        .route("/api/pair", post(pair::<R>))
        .route("/api/pair-account", post(pair_account::<R>))
        .route("/api/ws-ticket", post(ws_ticket::<R>))
        .route("/api/withdraw", post(withdraw::<R>))
        .route("/api/snapshot", get(super::snapshot::serve::<R>))
        .route("/api/assets", get(super::assets::serve::<R>))
        .fallback(static_asset::<R>)
        .layer(compression_layer());

    Router::new()
        .route("/proxy/browser/:port/ws", get(super::proxy::ws_proxy::<R>))
        .route("/proxy/browser/:port/api/*rest", any(super::proxy::http_forward::<R>))
        .route("/ws", get(ws_upgrade::<R>))
        .merge(crate::automations::webhook_http::router::<R>())
        .merge(compressible)
        .with_state(app)
}

/// gzip-only response compression for the JSON APIs and the frontend bundle.
///
/// gzip alone (no brotli/zstd) keeps the dependency tree and the CPU cost small
/// while covering every browser. tower-http's default predicate does the rest:
/// it skips responses under 32 bytes, anything `image/*` (except SVG), SSE
/// streams, and anything that already carries a `Content-Encoding` — so the
/// JPEG/PNG files `/api/assets` streams are never re-compressed and keep the
/// explicit `Content-Length` that route sets. `Vary: Accept-Encoding` is
/// appended to every response the predicate calls *compressible*, whether or
/// not this particular request accepted gzip (the layer adds it before the
/// identity early-return), which is what keeps caches correct. Responses that
/// are actually compressed additionally lose `Content-Length` in favour of a
/// chunked body.
fn compression_layer() -> CompressionLayer {
    CompressionLayer::new().gzip(true)
}

async fn health<R: Runtime>(
    State(app): State<AppHandle<R>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let version = app.package_info().version.to_string();
    let account_mode_enabled = account_transport(peer, &headers) != AccountTransport::Insecure && app
        .state::<WebRemoteState>()
        .shared()
        .config
        .lock()
        .unwrap()
        .account_mode_enabled;
    Json(json!({
        "ok": true,
        "version": version,
        "account_mode_enabled": account_mode_enabled,
    }))
    .into_response()
}

const TLS_PROXY_TOKEN_ENV: &str = "CODEMUX_WEB_REMOTE_TLS_PROXY_TOKEN";
const ALLOW_HTTP_ACCOUNT_PAIRING_ENV: &str = "CODEMUX_WEB_REMOTE_ALLOW_HTTP_ACCOUNT_PAIRING";
pub(crate) const TLS_PROXY_TOKEN_HEADER: &str = "x-codemux-proxy-token";
const TLS_PROXY_CLIENT_IP_HEADER: &str = "x-codemux-client-ip";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AccountTransport {
    Insecure,
    Loopback,
    HttpsProxy(IpAddr),
}

impl AccountTransport {
    fn pairing_ip(self, peer: IpAddr) -> IpAddr {
        match self {
            Self::HttpsProxy(client_ip) => client_ip,
            Self::Loopback | Self::Insecure => peer.to_canonical(),
        }
    }
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn classify_account_transport(
    peer: SocketAddr,
    headers: &HeaderMap,
    proxy_token: Option<&str>,
    allow_loopback_http: bool,
) -> AccountTransport {
    use AccountTransport::*;
    if !super::endpoints::is_local_peer(peer.ip()) {
        return Insecure;
    }
    let origin = single_header(headers, "origin");
    if headers.contains_key(header::ORIGIN) && (origin.is_none() || !auth::origin_ok(headers)) {
        return Insecure;
    }

    if let Some(expected) = proxy_token {
        let proxy_is_authenticated = expected.len() == 64
            && expected.bytes().all(|byte| byte.is_ascii_hexdigit())
            && single_header(headers, TLS_PROXY_TOKEN_HEADER).is_some_and(|provided| {
                auth::constant_time_eq(expected.as_bytes(), provided.as_bytes())
            });
        if !proxy_is_authenticated
            || single_header(headers, "x-forwarded-proto") != Some("https")
            || origin.is_some_and(|value| !value.starts_with("https://"))
        {
            return Insecure;
        }
        return single_header(headers, TLS_PROXY_CLIENT_IP_HEADER)
            .and_then(|value| value.parse::<IpAddr>().ok())
            .map(|ip| ip.to_canonical())
            .filter(|ip| {
                !ip.is_unspecified()
                    && !ip.is_multicast()
                    && *ip != IpAddr::V4(std::net::Ipv4Addr::BROADCAST)
            })
            .map_or(Insecure, HttpsProxy);
    }

    if !allow_loopback_http
        || [
            "forwarded", "via", "x-forwarded-for", "x-forwarded-host",
            "x-forwarded-proto", "x-real-ip", TLS_PROXY_TOKEN_HEADER,
            TLS_PROXY_CLIENT_IP_HEADER,
        ]
        .into_iter()
        .any(|header| headers.contains_key(header))
        || origin.is_some_and(|value| !value.starts_with("http://"))
    {
        return Insecure;
    }
    let Some(authority) = single_header(headers, "host")
        .and_then(|host| host.parse::<axum::http::uri::Authority>().ok())
    else {
        return Insecure;
    };
    let host = authority.host();
    if host.eq_ignore_ascii_case("localhost")
        || host.trim_start_matches('[').trim_end_matches(']').parse::<std::net::IpAddr>()
            .is_ok_and(super::endpoints::is_local_peer)
    {
        Loopback
    } else {
        Insecure
    }
}

fn account_transport(peer: SocketAddr, headers: &HeaderMap) -> AccountTransport {
    static CONFIG: std::sync::OnceLock<(Option<String>, bool)> = std::sync::OnceLock::new();
    let (token, allow_loopback_http) = CONFIG.get_or_init(|| {
        let token = std::env::var_os(TLS_PROXY_TOKEN_ENV)
            .map(|value| value.to_string_lossy().into_owned());
        let allow_loopback_http = std::env::var(ALLOW_HTTP_ACCOUNT_PAIRING_ENV).as_deref() == Ok("1");
        (token, allow_loopback_http)
    });
    classify_account_transport(peer, headers, token.as_deref(), *allow_loopback_http)
}

fn validated_https_origin(headers: &HeaderMap) -> Result<bool, Response> {
    if !auth::origin_ok(headers) {
        return Err(error(StatusCode::FORBIDDEN, "origin_mismatch"));
    }
    Ok(single_header(headers, header::ORIGIN.as_str())
        .and_then(|origin| origin.parse::<Uri>().ok())
        .is_some_and(|origin| {
            origin
                .scheme_str()
                .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https"))
        }))
}

fn pairing_response_headers(
    transport: AccountTransport,
    https_origin: bool,
    session_token: &str,
) -> HeaderMap {
    let secure = if https_origin || matches!(transport, AccountTransport::HttpsProxy(_)) {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!("{SESSION_COOKIE}={session_token}; HttpOnly; SameSite=Strict; Path=/{secure}");
    let mut out = HeaderMap::new();
    if let Ok(value) = cookie.parse() {
        out.insert(header::SET_COOKIE, value);
    }
    out.insert(header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    out
}

#[derive(Deserialize)]
struct PairBody {
    token: String,
    #[serde(default)]
    device_name: Option<String>,
}

async fn pair<R: Runtime>(
    State(app): State<AppHandle<R>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<PairBody>,
) -> Response {
    let https_origin = match validated_https_origin(&headers) {
        Ok(https) => https,
        Err(response) => return response,
    };
    let shared = app.state::<WebRemoteState>().shared();
    let transport = account_transport(peer, &headers);

    if !shared.rate.check_and_record(transport.pairing_ip(peer.ip())) {
        return error(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    }
    let consume = shared.pairing.consume_named(&body.token);
    if !consume.consumed {
        return error(StatusCode::UNAUTHORIZED, "invalid_or_expired_token");
    }

    let require_approval = shared.config.lock().unwrap().require_approval;
    let approved = !require_approval;
    let session_id = uuid::Uuid::new_v4().to_string();
    let session_token = auth::random_token();
    let token_hash = auth::sha256_hex(&session_token);
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let name = body
        .device_name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            consume
                .suggested_name
                .filter(|s| !s.trim().is_empty())
        });

    let insert = app.state::<crate::database::DatabaseStore>().web_remote_insert_session(
        &session_id,
        name.as_deref(),
        user_agent.as_deref(),
        &token_hash,
        approved,
    );
    if let Err(e) = insert {
        return error(StatusCode::INTERNAL_SERVER_ERROR, &e);
    }

    super::emit_state_changed(&app);

    // HttpOnly so JS can't read it; SameSite=Strict so a cross-site page
    // can't drive authed asset GETs with the stored cookie.
    let out_headers = pairing_response_headers(transport, https_origin, &session_token);
    (
        StatusCode::OK,
        out_headers,
        Json(json!({
            "session_id": session_id,
            "session_token": session_token,
            "approved": approved,
        })),
    )
        .into_response()
}

#[derive(Deserialize)]
struct PairAccountBody {
    email: String,
    /// The client-derived `codemux-api-*` AuthSecret (base64), NOT a raw
    /// password — the browser stretched it locally so the password never leaves
    /// it. See [`super::account`].
    auth_secret: String,
    #[serde(default)]
    device_name: Option<String>,
}

async fn pair_account<R: Runtime>(
    State(app): State<AppHandle<R>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<PairAccountBody>,
) -> Response {
    let https_origin = match validated_https_origin(&headers) {
        Ok(https) => https,
        Err(response) => return response,
    };
    let transport = account_transport(peer, &headers);
    if transport == AccountTransport::Insecure || !headers.contains_key(header::ORIGIN) {
        return error(StatusCode::FORBIDDEN, "account_secure_transport_required");
    }
    let shared = app.state::<WebRemoteState>().shared();

    if !shared.rate.check_and_record(transport.pairing_ip(peer.ip())) {
        return error(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    }

    let email = body.email.trim().to_string();
    if email.is_empty() || body.auth_secret.is_empty() {
        return error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let db = app.state::<crate::database::DatabaseStore>();
    let outcome = match super::account::verify_and_mint(
        &db,
        &shared,
        &email,
        body.auth_secret,
        body.device_name,
        user_agent,
    )
    .await
    {
        Ok(o) => o,
        Err(e) => return account_pair_error_response(e),
    };

    super::emit_state_changed(&app);

    let out_headers = pairing_response_headers(transport, https_origin, &outcome.session_token);
    (
        StatusCode::OK,
        out_headers,
        Json(json!({
            "session_id": outcome.session_id,
            "session_token": outcome.session_token,
            "approved": outcome.approved,
        })),
    )
        .into_response()
}

fn account_pair_error_response(err: super::account::AccountPairError) -> Response {
    use super::account::AccountPairError as E;
    match err {
        E::Disabled => error(StatusCode::FORBIDDEN, "account_mode_disabled"),
        E::DesktopSignedOut => error(StatusCode::FORBIDDEN, "account_signed_out"),
        E::AuthFailed => error(StatusCode::UNAUTHORIZED, "account_auth_failed"),
        E::Mismatch => error(StatusCode::FORBIDDEN, "account_mismatch"),
        E::SessionChanged => error(StatusCode::CONFLICT, "account_session_changed"),
        E::Internal(reason) => {
            eprintln!("[codemux::web_remote] account pairing failed: {reason}");
            error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
        }
    }
}

async fn ws_ticket<R: Runtime>(State(app): State<AppHandle<R>>, headers: HeaderMap) -> Response {
    if !auth::origin_ok(&headers) {
        return error(StatusCode::FORBIDDEN, "origin_mismatch");
    }
    let token = match extract_session_token(&headers) {
        Some(t) => t,
        None => return error(StatusCode::UNAUTHORIZED, "missing_credentials"),
    };

    let session = match auth::authenticate(&app.state::<crate::database::DatabaseStore>(), &token) {
        Some(s) => s,
        None => return error(StatusCode::UNAUTHORIZED, "invalid_session"),
    };
    if !session.approved {
        return error(StatusCode::FORBIDDEN, "pending_approval");
    }
    app.state::<crate::database::DatabaseStore>()
        .web_remote_touch_session(&session.id);

    let ticket = app.state::<WebRemoteState>().shared().tickets.issue(&session.id);
    ([(header::CACHE_CONTROL, "no-store")], Json(json!({ "ticket": ticket }))).into_response()
}

async fn withdraw<R: Runtime>(State(app): State<AppHandle<R>>, headers: HeaderMap) -> Response {
    if !auth::origin_ok(&headers) {
        return error(StatusCode::FORBIDDEN, "origin_mismatch");
    }
    let token = match extract_session_token(&headers) {
        Some(t) => t,
        None => return error(StatusCode::UNAUTHORIZED, "missing_credentials"),
    };
    let db = app.state::<crate::database::DatabaseStore>();
    let session = match auth::authenticate(&db, &token) {
        Some(s) => s,
        None => return error(StatusCode::UNAUTHORIZED, "invalid_session"),
    };
    let withdrawn = match db.web_remote_delete_pending_session(&session.id) {
        Ok(w) => w,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, &e),
    };
    if withdrawn {
        app.state::<WebRemoteState>().shared().connections.close_session(&session.id);
        super::emit_state_changed(&app);
    }
    Json(json!({ "approved": !withdrawn })).into_response()
}

async fn ws_upgrade<R: Runtime>(
    State(app): State<AppHandle<R>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    life: Option<Extension<ListenerLife>>,
    Query(params): Query<HashMap<String, String>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !auth::origin_ok(&headers) {
        return (StatusCode::FORBIDDEN, "origin mismatch").into_response();
    }
    let Some(Extension(life)) = life.filter(|Extension(life)| life.live()) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let ticket = match params.get("ticket") {
        Some(t) => t.clone(),
        None => return (StatusCode::BAD_REQUEST, "missing ticket").into_response(),
    };
    let compress_frames = compress::negotiated(params.get("compress").map(String::as_str));

    let shared = app.state::<WebRemoteState>().shared();
    let session_id = match shared.tickets.consume(&ticket) {
        Some(id) => id,
        None => return (StatusCode::UNAUTHORIZED, "invalid or expired ticket").into_response(),
    };

    // Re-validate at upgrade time: the session may have been revoked (or
    // its approval withdrawn) in the 30s the ticket was valid.
    if !session_active(&app, &session_id) {
        return (StatusCode::FORBIDDEN, "session not active").into_response();
    }

    let app_for_socket = app.clone();
    let plaintext = !headers.contains_key(header::ORIGIN)
        || account_transport(peer, &headers) == AccountTransport::Insecure;
    ws.on_upgrade(move |socket| {
        handle_socket(app_for_socket, session_id, socket, compress_frames, plaintext, life)
    })
}

pub(crate) fn session_active<R: Runtime>(app: &AppHandle<R>, session_id: &str) -> bool {
    auth::active_session(&app.state::<crate::database::DatabaseStore>(), session_id)
        .is_some_and(|session| session.approved)
}

async fn static_asset<R: Runtime>(State(app): State<AppHandle<R>>, uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let rel = if path.is_empty() { "index.html" } else { path };

    if let Some((bytes, mime, csp)) = resolve_asset(&app, rel) {
        return asset_response(bytes, &mime, csp);
    }
    if !rel.contains('.') {
        if let Some((bytes, mime, csp)) = resolve_asset(&app, "index.html") {
            return asset_response(bytes, &mime, csp);
        }
    }
    (StatusCode::NOT_FOUND, "not found").into_response()
}

fn resolve_asset<R: Runtime>(app: &AppHandle<R>, rel: &str) -> Option<(Vec<u8>, String, Option<String>)> {
    if let Some(asset) = app.asset_resolver().get(rel.to_string()) {
        return Some((asset.bytes, asset.mime_type, asset.csp_header));
    }
    #[cfg(debug_assertions)]
    {
        if let Some((bytes, mime)) = dev_dist_fallback(rel) {
            return Some((bytes, mime, None));
        }
    }
    None
}

fn asset_response(bytes: Vec<u8>, mime: &str, csp: Option<String>) -> Response {
    let mut headers = HeaderMap::new();
    if let Ok(v) = mime.parse() {
        headers.insert(header::CONTENT_TYPE, v);
    }
    if let Some(csp) = csp {
        if let Ok(v) = csp.parse() {
            headers.insert(header::CONTENT_SECURITY_POLICY, v);
        }
    }
    (StatusCode::OK, headers, bytes).into_response()
}

/// Dev-only: read the source-tree `dist/` so `npm run tauri:dev` (which
/// does not embed assets) can still serve the bundle. Compiled out of
/// release builds, where `asset_resolver` returns the embedded copy.
#[cfg(debug_assertions)]
fn dev_dist_fallback(rel: &str) -> Option<(Vec<u8>, String)> {
    let base = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist");
    let base = base.canonicalize().ok()?;
    let full = base.join(rel).canonicalize().ok()?;
    if !full.starts_with(&base) {
        return None;
    }
    let bytes = std::fs::read(&full).ok()?;
    let mime = mime_for(&full);
    Some((bytes, mime))
}

#[cfg(debug_assertions)]
fn mime_for(path: &std::path::Path) -> String {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
    .to_string()
}

async fn handle_socket<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
    socket: WebSocket,
    compress_frames: bool,
    plaintext: bool,
    mut life: ListenerLife,
) {
    let shared = app.state::<WebRemoteState>().shared();

    let (mut sink, mut stream) = socket.split();
    let (close_tx, mut close_rx) = watch::channel(false);
    let db = app.state::<DatabaseStore>();
    let Some(account) = auth::AccountSessionGuard::new(&db, &session_id) else {
        return;
    };
    let (out_tx, mut out_rx) = outbound_channel(close_tx.clone(), account.account_session_id());
    let conn_id = shared
        .connections
        .register(&session_id, Transport::Lan, out_tx.clone(), close_tx.clone());
    // Register before the final check so explicit device revocation can
    // either see this connection or be observed in the database here. A
    // listener stopped during the upgrade drops the socket the same way.
    if !life.live() || !auth::session_status(&db, &session_id).is_approved() {
        shared.connections.unregister(conn_id);
        return;
    }
    db.web_remote_touch_session(&session_id);
    if plaintext {
        shared.connections.mark_plaintext(conn_id);
    }
    super::emit_state_changed(&app);

    let stats = Arc::new(WireStats::default());
    let writer = {
        let app = app.clone();
        let stats = stats.clone();
        tokio::spawn(async move {
            let db = app.state::<DatabaseStore>();
            let mut compressor = compress_frames.then(FrameCompressor::new);
            while let Some(msg) = out_rx.recv().await {
                let msg = compress::encode_and_account(compressor.as_mut(), &stats, msg);
                if !out_rx.can_forward(&db) {
                    break;
                }
                let is_close = matches!(msg, Message::Close(_));
                if sink.send(msg).await.is_err() {
                    break;
                }
                if is_close {
                    break;
                }
            }
            let _ = sink.close().await;
        })
    };

    // Ordered dispatch lane: terminal input (`write_to_pty`) must reach the
    // PTY in the exact order the client sent it. Every other invoke keeps
    // dispatching on its own task (out-of-order responses are fine), but the
    // ordered commands are drained one-at-a-time by this single task, in
    // arrival order, so a burst of keystrokes can never be scrambled by the
    // task-per-invoke concurrency below.
    let (ordered_tx, mut ordered_rx) = mpsc::unbounded_channel::<(u64, String, Value)>();
    let ordered_task = {
        let app = app.clone();
        let router = shared.channels.clone();
        let out = out_tx.clone();
        tokio::spawn(async move {
            while let Some((id, cmd, args)) = ordered_rx.recv().await {
                super::dispatch::dispatch_invoke(&app, &router, conn_id, &out, id, cmd, args).await;
                if out.is_closed() {
                    break;
                }
            }
        })
    };

    let awaiting_pongs = Arc::new(AtomicU32::new(0));
    let pinger = {
        let out = out_tx.clone();
        let awaiting = awaiting_pongs.clone();
        let close = close_tx.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(PING_INTERVAL_SECS));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if awaiting.load(Ordering::SeqCst) >= 2 {
                    let _ = close.send(true);
                    break;
                }
                awaiting.fetch_add(1, Ordering::SeqCst);
                if out.send(Message::Ping(Vec::new())).is_err() {
                    break;
                }
            }
        })
    };

    // Reader: dispatch client frames until close/error/revocation.
    let account_expired = account.expired();
    tokio::pin!(account_expired);
    loop {
        tokio::select! {
            biased;
            _ = life.stopped() => break,
            _ = &mut account_expired => break,
            changed = close_rx.changed() => {
                if changed.is_err() || *close_rx.borrow() {
                    break;
                }
            }
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        if !account.active() {
                            break;
                        }
                        handle_text_frame(&app, &shared, conn_id, &out_tx, &ordered_tx, &txt);
                    }
                    Some(Ok(Message::Pong(_))) => {
                        awaiting_pongs.store(0, Ordering::SeqCst);
                    }
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Binary(_))) => {}
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                }
            }
        }
    }

    close_tx.send_replace(true);
    shared.connections.unregister(conn_id);
    shared.channels.remove_conn(conn_id);
    shared.events.remove_conn(&app, conn_id);
    pinger.abort();
    ordered_task.abort();
    drop(out_tx);
    writer.abort();

    if compress::stats_enabled() {
        eprintln!(
            "[codemux::web_remote] conn {conn_id} closed (compress={compress_frames}) out: {}",
            stats.summary()
        );
    }
    super::emit_state_changed(&app);
}

/// Route one text frame from the client per the WS protocol contract.
///
/// This is the single control-frame dispatcher shared by every transport that
/// carries the `/ws` protocol: the axum WebSocket reader loop above and the
/// iroh bi-stream bridge ([`super::iroh`]) both feed decoded JSON control frames
/// here, so invoke / listen / unlisten behave identically no matter which
/// transport delivered the bytes.
pub(super) fn handle_text_frame<R: Runtime>(
    app: &AppHandle<R>,
    shared: &Arc<Shared>,
    conn_id: u64,
    out: &OutboundTx,
    ordered: &OrderedInvokeTx,
    txt: &str,
) {
    let value: Value = match serde_json::from_str(txt) {
        Ok(v) => v,
        Err(_) => return,
    };
    match value.get("t").and_then(|v| v.as_str()).unwrap_or("") {
        "invoke" => {
            let id = value.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
            let cmd = value
                .get("cmd")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args = value
                .get("args")
                .cloned()
                .unwrap_or_else(|| Value::Object(Default::default()));
            if cmd.is_empty() {
                let _ = out.send(Message::Text(
                    json!({ "t": "err", "id": id, "error": "missing cmd" }).to_string(),
                ));
                return;
            }
            // The client's liveness probe. Browsers never surface WS ping
            // frames to page JS (and the iroh path drops them), so the client
            // probes with an invoke instead. Answer it here, without a dispatch
            // task. Older servers reject it as a disallowed command, and the
            // client counts that `err` as proof of life too.
            if cmd == LIVENESS_PROBE_CMD {
                let _ = out.send(Message::Text(json!({ "t": "ok", "id": id, "data": null }).to_string()));
                return;
            }
            if cmd == SECRET_SUBMISSION_PROBE_CMD {
                let allowed = shared.connections.allows_secret_submission(conn_id);
                let _ = out.send(Message::Text(
                    json!({ "t": "ok", "id": id, "data": allowed }).to_string(),
                ));
                return;
            }
            if is_ordered_invoke(&cmd) {
                let _ = ordered.send((id, cmd, args));
                return;
            }
            // Task per invoke → out-of-order responses are fine (id-matched).
            let app = app.clone();
            let router = shared.channels.clone();
            let out = out.clone();
            tokio::spawn(async move {
                super::dispatch::dispatch_invoke(&app, &router, conn_id, &out, id, cmd, args).await;
            });
        }
        "listen" => {
            if let Some(event) = value.get("event").and_then(|v| v.as_str()) {
                shared.events.subscribe(app, conn_id, event, out.clone());
            }
        }
        "unlisten" => {
            if let Some(event) = value.get("event").and_then(|v| v.as_str()) {
                shared.events.unsubscribe(app, conn_id, event);
            }
        }
        _ => {}
    }
}

fn extract_session_token(headers: &HeaderMap) -> Option<String> {
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(tok) = auth.strip_prefix("Bearer ") {
            let t = tok.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    let cookie_header = headers.get(header::COOKIE).and_then(|v| v.to_str().ok())?;
    let prefix = format!("{SESSION_COOKIE}=");
    for part in cookie_header.split(';') {
        if let Some(val) = part.trim().strip_prefix(&prefix) {
            if !val.is_empty() {
                return Some(val.to_string());
            }
        }
    }
    None
}

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({ "error": code }))).into_response()
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum GateError {
    Origin,
    MissingCreds,
    InvalidSession,
    Pending,
}

pub(super) fn authorize_headers(
    db: &crate::database::DatabaseStore,
    headers: &HeaderMap,
) -> Result<auth::AuthedSession, GateError> {
    if !auth::origin_ok(headers) {
        return Err(GateError::Origin);
    }
    let token = extract_session_token(headers).ok_or(GateError::MissingCreds)?;
    let session = auth::authenticate(db, &token).ok_or(GateError::InvalidSession)?;
    if !session.approved {
        return Err(GateError::Pending);
    }
    Ok(session)
}

fn gate_error_response(err: GateError) -> Response {
    match err {
        GateError::Origin => error(StatusCode::FORBIDDEN, "origin_mismatch"),
        GateError::MissingCreds => error(StatusCode::UNAUTHORIZED, "missing_credentials"),
        GateError::InvalidSession => error(StatusCode::UNAUTHORIZED, "invalid_session"),
        GateError::Pending => error(StatusCode::FORBIDDEN, "pending_approval"),
    }
}

pub(super) fn require_session<R: Runtime>(
    app: &AppHandle<R>,
    headers: &HeaderMap,
) -> Result<auth::AuthedSession, Response> {
    authorize_headers(&app.state::<crate::database::DatabaseStore>(), headers)
        .map_err(gate_error_response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    #[test]
    fn pairing_cookie_https_origin_sets_secure_without_proxy_authentication() {
        let peer = "127.0.0.1:12345".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "remote.example".parse().unwrap());
        headers.insert(header::ORIGIN, "https://remote.example".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());

        let transport = classify_account_transport(peer, &headers, None, false);
        assert_eq!(transport, AccountTransport::Insecure);
        let https_origin = validated_https_origin(&headers).unwrap();
        let response = pairing_response_headers(transport, https_origin, "session");
        assert!(response[header::SET_COOKIE].to_str().unwrap().ends_with("; Secure"));
    }

    #[test]
    fn pairing_cookie_http_origin_ignores_forwarded_proto() {
        let peer = "127.0.0.1:12345".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "remote.example".parse().unwrap());
        headers.insert(header::ORIGIN, "http://remote.example".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());

        let transport = classify_account_transport(peer, &headers, None, false);
        assert_eq!(transport, AccountTransport::Insecure);
        let https_origin = validated_https_origin(&headers).unwrap();
        let response = pairing_response_headers(transport, https_origin, "session");
        assert!(!response[header::SET_COOKIE].to_str().unwrap().contains("; Secure"));
    }

    #[test]
    fn pairing_cookie_authenticated_proxy_sets_secure_without_origin() {
        let peer = "127.0.0.1:12345".parse().unwrap();
        let token = "a".repeat(64);
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "remote.example".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        headers.insert(TLS_PROXY_TOKEN_HEADER, token.parse().unwrap());
        headers.insert(TLS_PROXY_CLIENT_IP_HEADER, "192.0.2.20".parse().unwrap());

        let transport = classify_account_transport(peer, &headers, Some(&token), false);
        assert!(matches!(transport, AccountTransport::HttpsProxy(_)));
        let https_origin = validated_https_origin(&headers).unwrap();
        assert!(!https_origin);
        let response = pairing_response_headers(transport, https_origin, "session");
        assert!(response[header::SET_COOKIE].to_str().unwrap().ends_with("; Secure"));
        assert_eq!(response[header::CACHE_CONTROL], "no-store");
    }

    #[test]
    fn pairing_cookie_mismatched_https_origin_is_rejected() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "remote.example".parse().unwrap());
        headers.insert(header::ORIGIN, "https://other.example".parse().unwrap());

        let response = validated_https_origin(&headers).unwrap_err();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(response.headers().get(header::SET_COOKIE).is_none());
    }

    #[test]
    fn direct_http_account_pairing_requires_an_explicit_loopback_opt_in() {
        use AccountTransport::*;
        let local: SocketAddr = "127.0.0.1:12345".parse().unwrap();
        let lan: SocketAddr = "192.0.2.12:12345".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "[::1]:4377".parse().unwrap());
        assert_eq!(classify_account_transport(local, &headers, None, false), Insecure);
        assert_eq!(classify_account_transport(local, &headers, None, true), Loopback);
        assert_eq!(classify_account_transport(lan, &headers, None, true), Insecure);
        let token = "a".repeat(64);
        assert_eq!(classify_account_transport(local, &headers, Some(&token), true), Insecure);

        headers.insert(TLS_PROXY_CLIENT_IP_HEADER, "192.0.2.20".parse().unwrap());
        let transport = classify_account_transport(local, &headers, None, true);
        assert_eq!(transport, Insecure);
        assert_eq!(transport.pairing_ip(local.ip()), local.ip());
    }

    #[test]
    fn https_proxy_requires_authentication_and_one_valid_client_ip() {
        use AccountTransport::*;
        let local: SocketAddr = "127.0.0.1:12345".parse().unwrap();
        let lan: SocketAddr = "192.0.2.12:12345".parse().unwrap();
        let token = "a".repeat(64);
        let ip: IpAddr = "192.0.2.20".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "remote.example".parse().unwrap());
        headers.insert(header::ORIGIN, "https://remote.example".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        headers.insert(TLS_PROXY_TOKEN_HEADER, token.parse().unwrap());
        let classify = |headers: &HeaderMap| classify_account_transport(local, headers, Some(&token), false);
        assert_eq!(classify(&headers), Insecure, "a proxy must assert a client address");

        for invalid in ["not-an-address", "192.0.2.20, 192.0.2.21", "192.0.2.20:8000", "0.0.0.0", "ff02::1"] {
            headers.insert(TLS_PROXY_CLIENT_IP_HEADER, invalid.parse().unwrap());
            assert_eq!(classify(&headers), Insecure, "{invalid}");
        }
        headers.insert(TLS_PROXY_CLIENT_IP_HEADER, "::ffff:192.0.2.20".parse().unwrap());
        headers.append(TLS_PROXY_CLIENT_IP_HEADER, "192.0.2.21".parse().unwrap());
        assert_eq!(classify(&headers), Insecure, "duplicate address headers are ambiguous");
        headers.insert(TLS_PROXY_CLIENT_IP_HEADER, "::ffff:192.0.2.20".parse().unwrap());
        headers.insert(TLS_PROXY_TOKEN_HEADER, "untrusted".parse().unwrap());
        assert_eq!(classify(&headers), Insecure);
        headers.insert(TLS_PROXY_TOKEN_HEADER, token.parse().unwrap());
        assert_eq!(classify_account_transport(local, &headers, None, true), Insecure);
        assert_eq!(classify_account_transport(lan, &headers, Some(&token), false), Insecure);

        let first = classify(&headers);
        assert_eq!(first, HttpsProxy(ip));
        let quotas = auth::RateLimiter::default();
        for _ in 0..auth::RATE_LIMIT_MAX {
            assert!(quotas.check_and_record(first.pairing_ip(local.ip())));
        }
        headers.insert(TLS_PROXY_CLIENT_IP_HEADER, "192.0.2.20".parse().unwrap());
        assert!(!quotas.check_and_record(classify(&headers).pairing_ip(local.ip())));
        headers.insert(TLS_PROXY_CLIENT_IP_HEADER, "2001:db8::21".parse().unwrap());
        assert!(quotas.check_and_record(classify(&headers).pairing_ip(local.ip())));
        assert!(quotas.check_and_record(Insecure.pairing_ip(local.ip())));

        headers.append("x-forwarded-proto", "http".parse().unwrap());
        assert_eq!(classify(&headers), Insecure);
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        headers.insert(header::ORIGIN, "http://remote.example".parse().unwrap());
        assert_eq!(classify(&headers), Insecure);
    }

    #[test]
    fn secret_submission_probe_follows_the_live_socket_policy() {
        let app = tauri::test::mock_app();
        let shared = Arc::new(Shared::default());
        let (out, mut replies) = test_outbound();
        let (ordered, _ordered_rx) = mpsc::unbounded_channel();
        let (close, _close_rx) = watch::channel(false);
        let conn = shared.connections.register("fixture", Transport::Lan, out.clone(), close);
        let probe = json!({ "t": "invoke", "cmd": SECRET_SUBMISSION_PROBE_CMD, "id": 1 }).to_string();
        let mut secret_allowed = || {
            handle_text_frame(app.handle(), &shared, conn, &out, &ordered, &probe);
            let Message::Text(reply) = replies.try_recv().unwrap() else {
                panic!("expected a capability response");
            };
            serde_json::from_str::<Value>(&reply).unwrap()["data"] == true
        };
        assert!(secret_allowed());
        shared.connections.mark_plaintext(conn);
        assert!(!secret_allowed());
        shared.connections.unregister(conn);
        assert!(!secret_allowed());
    }

    #[test]
    fn connection_registry_close_session_signals_and_frames() {
        let reg = ConnectionRegistry::default();
        let (out_tx, mut out_rx) = test_outbound();
        let (close_tx, close_rx) = watch::channel(false);
        let id = reg.register("sess-1", Transport::Lan, out_tx, close_tx);

        assert_eq!(reg.active_count(), 1);
        assert!(reg.session_live("sess-1"));
        assert!(!reg.session_live("other"));

        let closed = reg.close_session("sess-1");
        assert_eq!(closed, 1);
        assert!(matches!(out_rx.try_recv(), Ok(Message::Close(_))));
        assert!(*close_rx.borrow(), "close signal must be tripped");

        reg.unregister(id);
        assert_eq!(reg.active_count(), 0);
        assert!(!reg.session_live("sess-1"));
    }

    #[test]
    fn outbound_queue_overflow_drops_the_connection() {
        let (close_tx, close_rx) = watch::channel(false);
        let (out, mut rx) = outbound_channel_with_limit(close_tx, None, 10);

        out.send(Message::Binary(vec![0; 6])).unwrap();
        assert!(matches!(rx.try_recv(), Ok(Message::Binary(_))));
        out.send(Message::Binary(vec![0; 6])).unwrap();
        out.send(Message::Text("abcd".into())).unwrap();
        assert!(!*close_rx.borrow());

        assert!(out.send(Message::Text("x".into())).is_err());
        assert!(*close_rx.borrow(), "overflow trips the close signal");

        assert!(rx.try_recv().is_ok());
        assert!(rx.try_recv().is_ok());
        assert!(out.send(Message::Text("x".into())).is_err());
    }

    #[tokio::test]
    async fn queued_account_frames_are_blocked_after_logout() {
        let db = crate::database::init_test_database();
        auth::seed_account_browser(&db, "account", "account-browser");
        let guard = auth::AccountSessionGuard::new(&db, "account").unwrap();
        let (close, closed) = watch::channel(false);
        let (out, mut rx) = outbound_channel(close, guard.account_session_id());
        let (_, paired) = test_outbound();
        assert!(rx.can_forward(&db));

        out.send(Message::Text("queued before logout".into())).unwrap();
        db.clear_auth_token().unwrap();
        assert!(rx.recv().await.is_some());
        assert!(!rx.can_forward(&db), "the writer must drop the queued frame");
        assert!(*closed.borrow(), "the writer signals connection teardown");
        assert!(paired.can_forward(&db), "code-paired writers do not depend on account auth");
    }

    #[test]
    fn close_session_only_targets_matching_session() {
        let reg = ConnectionRegistry::default();
        let (tx_a, mut rx_a) = test_outbound();
        let (ctx_a, _cra) = watch::channel(false);
        let (tx_b, mut rx_b) = test_outbound();
        let (ctx_b, crb) = watch::channel(false);
        reg.register("A", Transport::Lan, tx_a, ctx_a);
        reg.register("B", Transport::Relay, tx_b, ctx_b);

        assert_eq!(reg.close_session("A"), 1);
        assert!(matches!(rx_a.try_recv(), Ok(Message::Close(_))));
        assert!(rx_b.try_recv().is_err());
        assert!(!*crb.borrow());
    }

    #[test]
    fn close_all_severs_every_connection() {
        let reg = ConnectionRegistry::default();
        let (tx_a, mut rx_a) = test_outbound();
        let (ctx_a, cra) = watch::channel(false);
        let (tx_b, mut rx_b) = test_outbound();
        let (ctx_b, crb) = watch::channel(false);
        reg.register("A", Transport::Lan, tx_a, ctx_a);
        reg.register("B", Transport::Relay, tx_b, ctx_b);

        assert_eq!(reg.close_all(), 2);
        assert!(matches!(rx_a.try_recv(), Ok(Message::Close(_))));
        assert!(matches!(rx_b.try_recv(), Ok(Message::Close(_))));
        assert!(*cra.borrow(), "A's close signal tripped");
        assert!(*crb.borrow(), "B's close signal tripped");
    }

    #[test]
    fn close_transport_severs_only_that_transport() {
        let reg = ConnectionRegistry::default();
        let (tx_lan, mut rx_lan) = test_outbound();
        let (ctx_lan, cr_lan) = watch::channel(false);
        let (tx_relay, mut rx_relay) = test_outbound();
        let (ctx_relay, cr_relay) = watch::channel(false);
        reg.register("A", Transport::Lan, tx_lan, ctx_lan);
        reg.register("B", Transport::Relay, tx_relay, ctx_relay);

        assert_eq!(reg.close_transport(Transport::Lan), 1);
        assert!(matches!(rx_lan.try_recv(), Ok(Message::Close(_))));
        assert!(*cr_lan.borrow(), "the LAN socket is signalled closed");
        assert!(rx_relay.try_recv().is_err(), "the relay socket gets no Close frame");
        assert!(!*cr_relay.borrow(), "the relay socket stays open");

        assert_eq!(reg.close_transport(Transport::Relay), 1);
        assert!(matches!(rx_relay.try_recv(), Ok(Message::Close(_))));
    }

    #[test]
    fn browser_proxy_connections_follow_session_and_lan_lifecycles() {
        let registry = ConnectionRegistry::default();
        let (close_phone, phone_closed) = watch::channel(false);
        let (close_tablet, tablet_closed) = watch::channel(false);
        let phone = registry.register_browser_proxy("phone", close_phone);
        let tablet = registry.register_browser_proxy("tablet", close_tablet);
        let (out_relay, _relay_out) = test_outbound();
        let (close_relay, relay_closed) = watch::channel(false);
        registry.register("relay", Transport::Relay, out_relay, close_relay);

        assert_eq!(registry.active_count(), 1);
        assert!(!registry.session_live("phone"));
        assert!(registry.session_for_connection(phone).is_none());

        assert_eq!(registry.close_session("phone"), 1);
        assert!(*phone_closed.borrow());
        assert!(!*tablet_closed.borrow());
        registry.unregister(phone);

        assert_eq!(registry.close_transport(Transport::Lan), 1);
        assert!(*tablet_closed.borrow());
        assert!(!*relay_closed.borrow());
        registry.unregister(tablet);
        assert_eq!(registry.close_all(), 1);
        assert!(*relay_closed.borrow());
    }

    fn insert_session(db: &crate::database::DatabaseStore, approved: bool) -> String {
        let token = auth::random_token();
        let hash = auth::sha256_hex(&token);
        db.web_remote_insert_session("gate-sess", Some("Phone"), None, &hash, approved)
            .unwrap();
        token
    }

    #[test]
    fn gate_and_account_pair_errors_map_to_expected_http_status() {
        // The asset + proxy routes rely on these exact codes: 401 when no/bad
        // credentials, 403 for cross-origin or pending-approval.
        for (error, status) in [
            (GateError::MissingCreds, StatusCode::UNAUTHORIZED),
            (GateError::InvalidSession, StatusCode::UNAUTHORIZED),
            (GateError::Origin, StatusCode::FORBIDDEN),
            (GateError::Pending, StatusCode::FORBIDDEN),
        ] {
            let label = format!("{error:?}");
            assert_eq!(gate_error_response(error).status(), status, "{label}");
        }
        use super::super::account::AccountPairError as E;
        for (error, status) in [
            (E::Disabled, StatusCode::FORBIDDEN),
            (E::DesktopSignedOut, StatusCode::FORBIDDEN),
            (E::Mismatch, StatusCode::FORBIDDEN),
            (E::AuthFailed, StatusCode::UNAUTHORIZED),
            (E::SessionChanged, StatusCode::CONFLICT),
            (E::Internal("x".into()), StatusCode::INTERNAL_SERVER_ERROR),
        ] {
            assert_eq!(account_pair_error_response(error).status(), status);
        }
    }

    #[test]
    fn authorize_rejects_missing_and_unknown_credentials() {
        let db = crate::database::init_test_database();
        insert_session(&db, true);
        assert_eq!(authorize_headers(&db, &HeaderMap::new()).unwrap_err(), GateError::MissingCreds);
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, "Bearer deadbeef".parse().unwrap());
        assert_eq!(authorize_headers(&db, &h).unwrap_err(), GateError::InvalidSession);
    }

    #[test]
    fn authorize_accepts_bearer_and_cookie() {
        let db = crate::database::init_test_database();
        let token = insert_session(&db, true);

        let mut bearer = HeaderMap::new();
        bearer.insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        let s = authorize_headers(&db, &bearer).expect("bearer authenticates");
        assert_eq!(s.id, "gate-sess");

        let mut cookie = HeaderMap::new();
        cookie.insert(
            header::COOKIE,
            format!("{SESSION_COOKIE}={token}").parse().unwrap(),
        );
        let s = authorize_headers(&db, &cookie).expect("cookie authenticates");
        assert_eq!(s.id, "gate-sess");
    }

    #[test]
    fn authorize_rejects_pending_and_cross_origin() {
        let db = crate::database::init_test_database();
        let token = insert_session(&db, false);

        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        assert_eq!(authorize_headers(&db, &h).unwrap_err(), GateError::Pending);

        let mut x = HeaderMap::new();
        x.insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        x.insert(header::ORIGIN, "http://evil.example".parse().unwrap());
        x.insert(header::HOST, "192.168.1.5:4377".parse().unwrap());
        assert_eq!(authorize_headers(&db, &x).unwrap_err(), GateError::Origin);
    }

    #[test]
    fn extract_token_prefers_bearer_then_cookie() {
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, "Bearer abc123".parse().unwrap());
        assert_eq!(extract_session_token(&h).as_deref(), Some("abc123"));

        let mut h = HeaderMap::new();
        h.insert(
            header::COOKIE,
            format!("foo=bar; {SESSION_COOKIE}=zzz; baz=qux")
                .parse()
                .unwrap(),
        );
        assert_eq!(extract_session_token(&h).as_deref(), Some("zzz"));

        assert_eq!(extract_session_token(&HeaderMap::new()), None);
    }

    #[test]
    fn terminal_input_is_routed_to_the_ordered_lane() {
        assert!(is_ordered_invoke("write_to_pty"));

        // Everything else stays on the concurrent path (out-of-order responses
        // are fine and head-of-line blocking is avoided). Spot-check a few,
        // including PTY commands whose ordering is not correctness-critical.
        assert!(!is_ordered_invoke("get_app_state"));
        assert!(!is_ordered_invoke("resize_pty"));
        assert!(!is_ordered_invoke("attach_pty_output"));
        assert!(!is_ordered_invoke(""));
    }

    #[test]
    fn compress_query_param_decides_the_connection_encoding() {
        let param = |q: &[(&str, &str)]| -> bool {
            let params: HashMap<String, String> = q
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            compress::negotiated(params.get("compress").map(String::as_str))
        };
        assert!(param(&[("ticket", "abc"), ("compress", "deflate")]));
        assert!(!param(&[("ticket", "abc")]), "absent param → plain frames");
        assert!(!param(&[("ticket", "abc"), ("compress", "")]));
        assert!(!param(&[("ticket", "abc"), ("compress", "gzip")]));
        assert!(!param(&[("ticket", "abc"), ("compress", "1")]));
    }

    #[tokio::test]
    async fn ordered_lane_preserves_client_send_order() {
        let (tx, mut rx) = mpsc::unbounded_channel::<(u64, String, Value)>();
        let seq = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        for (i, ch) in seq.chars().enumerate() {
            tx.send((i as u64, "write_to_pty".into(), json!({ "data": ch.to_string() })))
                .unwrap();
        }
        drop(tx);

        let mut got = String::new();
        while let Some((_, _, args)) = rx.recv().await {
            got.push_str(args["data"].as_str().unwrap());
        }
        assert_eq!(got, seq, "ordered lane must preserve client send order");
    }
}
