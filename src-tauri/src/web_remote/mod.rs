//! Embedded web remote-access server.
//!
//! Turns the desktop app into a second frontend for its own backend: a
//! browser on another device loads the same UI bundle and drives the same
//! running instance over HTTP + WebSocket. Default-off — nothing binds
//! until the user enables it. Under that kill switch there are two independent
//! ways in: the LAN listener (an axum server on `<scope>:<port>`, default 4377)
//! and the from-anywhere iroh relay transport. Each has its own switch, and a
//! failure to start one never keeps the other down.
//!
//! Module layout:
//! - [`mod@self`] — managed state, config persistence, lifecycle, commands.
//! - [`server`]   — axum router, static assets, `/api/*`, `/ws`.
//! - [`auth`]     — pairing tokens, sessions, WS tickets, origin checks.
//! - [`connect`]  — the one-command `codemux connect` remote-access bootstrap
//!   (sign in → persist relay config → install/drive a background service).
//! - [`account`]  — account-mode admission: verify the browser owns the same
//!   Codemux account the desktop is signed into, then mint a session.
//! - [`dispatch`] — invoke dispatch via synthesized `on_message` + channels.
//! - [`compress`] — negotiated application-level WS frame compression + the
//!   per-connection outbound byte accounting, both owned by the WS writer.
//! - [`events`]   — `listen_any` fan-out hub with per-event refcounting.
//! - [`iroh`]     — parallel from-anywhere transport (default-off): the `/ws`
//!   protocol carried inside an E2E-encrypted iroh QUIC bi-stream.
//! - [`endpoints`]— reachable-endpoint enumeration (loopback/LAN/tailnet).
//! - [`assets`]   — authenticated `/api/assets` file route (`convertFileSrc`).
//! - [`proxy`]    — auth-gated browser-pane WS + HTTP proxy to loopback daemons.
//! - [`snapshot`] — authenticated `/api/snapshot` bulk state bootstrap (versioned API).

pub mod account;
pub mod assets;
pub mod auth;
pub mod compress;
pub mod connect;
pub mod dispatch;
pub mod endpoints;
pub mod events;
pub mod iroh;
pub mod native_push;
mod policy;
pub(crate) mod push;
pub mod proxy;
pub mod registration;
pub mod serve;
pub mod server;
pub mod snapshot;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::{
    http::{header, HeaderValue},
    response::Response,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

fn private_response(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

pub const DEFAULT_PORT: u16 = 4377;
const CONFIG_KEY: &str = "web_remote.config";

pub const BIND_SCOPE_ALL: &str = "all";
pub const BIND_SCOPE_TAILSCALE: &str = "tailscale";
pub const BIND_SCOPE_LOOPBACK: &str = "loopback";

fn default_bind_scope() -> String {
    BIND_SCOPE_LOOPBACK.to_string()
}

fn is_valid_bind_scope(scope: &str) -> bool {
    matches!(
        scope,
        BIND_SCOPE_ALL | BIND_SCOPE_TAILSCALE | BIND_SCOPE_LOOPBACK
    )
}
const STATE_CHANGED_EVENT: &str = "web-remote-state-changed";
const UPDATE_REQUESTED_EVENT: &str = "web-remote-update-requested";

/// Serde default for `lan_enabled`: a config persisted before the transports
/// were split keeps its listener, because back then `enabled` *was* the
/// listener. (A fresh config starts with it off — see [`WebRemoteConfig::default`].)
fn legacy_lan_enabled() -> bool {
    true
}

/// Persisted, user-controlled configuration.
///
/// `enabled` is the **kill switch** for every way in. Underneath it, each
/// transport has its own switch and runs independently of the other:
/// `lan_enabled` owns the axum `/ws` listener (LAN / tailnet / loopback), and
/// `relay_mode_enabled` owns the iroh relay transport (app.codemux.org). A
/// failure to bind one never stops the other from coming up.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebRemoteConfig {
    pub enabled: bool,
    #[serde(default = "legacy_lan_enabled")]
    pub lan_enabled: bool,
    #[serde(default)]
    pub lan_explicitly_disabled: bool,
    pub port: u16,
    pub require_approval: bool,
    /// Which interfaces to bind: `all` (0.0.0.0) | `tailscale` | `loopback`.
    /// `#[serde(default)]` makes older configs without a scope safe by default.
    #[serde(default = "default_bind_scope")]
    pub bind_scope: String,
    #[serde(default)]
    pub allow_insecure_all_interfaces: bool,
    #[serde(default)]
    pub account_mode_enabled: bool,
    /// Approval opt-out for account-minted sessions. Account sessions default to
    /// **pending approval** even when `require_approval` is off (a desktop-side
    /// approve click is a cheap circuit-breaker against a compromised account);
    /// setting this to `true` is the explicit "trust browsers on my account
    /// without approval" opt-out that admits them immediately. `#[serde(default)]`
    /// so a legacy config loads as `false` (approval on).
    #[serde(default)]
    pub trust_account_browsers: bool,
    /// Master toggle for the from-anywhere **iroh transport** (Stage C). When on,
    /// the desktop binds an iroh endpoint so a browser can reach it by `node_id`
    /// over an E2E-encrypted QUIC stream (see [`iroh`]). Strictly additive and
    /// **default off** — the axum `/ws` transport is unchanged and stays the
    /// default; iroh runs in parallel only while the feature is enabled *and*
    /// this flag is set. `#[serde(default)]` so a config persisted before this
    /// field existed loads as `false`.
    #[serde(default)]
    pub relay_mode_enabled: bool,
}

impl Default for WebRemoteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            lan_enabled: false,
            lan_explicitly_disabled: false,
            port: DEFAULT_PORT,
            require_approval: false,
            bind_scope: default_bind_scope(),
            allow_insecure_all_interfaces: false,
            account_mode_enabled: false,
            trust_account_browsers: false,
            relay_mode_enabled: false,
        }
    }
}

pub(crate) fn account_session_approved(cfg: &WebRemoteConfig) -> bool {
    cfg.trust_account_browsers
}

#[derive(Debug, Clone, Default)]
struct UpdateAvailability {
    available: bool,
    version: Option<String>,
}

pub(crate) struct RunningServer {
    shutdown: tokio::sync::watch::Sender<bool>,
}

#[derive(Clone)]
pub(crate) struct ListenerLife(pub(crate) tokio::sync::watch::Receiver<bool>);

impl ListenerLife {
    pub(crate) fn live(&self) -> bool {
        !*self.0.borrow()
    }

    async fn stopped(&mut self) {
        let _ = self.0.wait_for(|stopped| *stopped).await;
    }
}

/// Everything shared across the server, its handlers, and the commands.
/// Lives behind an `Arc` inside the managed [`WebRemoteState`] and is
/// constructed before the Tauri app exists (the channel interceptor in
/// `lib.rs` needs [`Shared::channels`] at `Builder` time).
pub(crate) struct Shared {
    pub config: Mutex<WebRemoteConfig>,
    config_hydrated: AtomicBool,
    save_lock: Mutex<()>,
    /// The settings are final: a managed service saved remote access off for
    /// an accepted `connect off`. Set while holding both the save lock and the
    /// config lock, in the same critical section as that save. Every change
    /// that could turn something on checks it while holding the config lock
    /// ([`live_config`]), every save checks it under the save lock, and no
    /// transport starts once it is set, so nothing done after the stop lands
    /// or runs.
    stopping: AtomicBool,
    pub runtime: Mutex<Option<RunningServer>>,
    bind_lock: tokio::sync::Mutex<()>,
    bind_error: Mutex<Option<String>>,
    bind_retry: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pub pairing: auth::PairingStore,
    pub tickets: auth::TicketStore,
    pub rate: auth::RateLimiter,
    pub connections: server::ConnectionRegistry,
    pub channels: Arc<dispatch::ChannelRouter>,
    pub events: events::EventHub,
    pub iroh: iroh::IrohManager,
    pub registration: registration::RegistrationManager,
    update: Mutex<UpdateAvailability>,
}

impl Default for Shared {
    fn default() -> Self {
        Self {
            config: Mutex::new(WebRemoteConfig::default()),
            config_hydrated: AtomicBool::new(false),
            save_lock: Mutex::new(()),
            stopping: AtomicBool::new(false),
            runtime: Mutex::new(None),
            bind_lock: tokio::sync::Mutex::new(()),
            bind_error: Mutex::new(None),
            bind_retry: Mutex::new(None),
            pairing: auth::PairingStore::default(),
            tickets: auth::TicketStore::default(),
            rate: auth::RateLimiter::default(),
            connections: server::ConnectionRegistry::default(),
            channels: Arc::new(dispatch::ChannelRouter::default()),
            events: events::EventHub::default(),
            iroh: iroh::IrohManager::default(),
            registration: registration::RegistrationManager::default(),
            update: Mutex::new(UpdateAvailability::default()),
        }
    }
}

#[derive(Default)]
pub struct WebRemoteState {
    inner: Arc<Shared>,
}

impl WebRemoteState {
    pub fn channel_router(&self) -> Arc<dispatch::ChannelRouter> {
        self.inner.channels.clone()
    }

    pub(crate) fn shared(&self) -> Arc<Shared> {
        self.inner.clone()
    }

    /// Live WebSocket connections right now (raw socket count).
    ///
    /// Exposed for the background loops in `lib.rs`, which gate work on the
    /// desktop window being on screen. That gate is only sound when the
    /// desktop webview is the ONLY consumer: a minimized window with a paired
    /// browser attached still has a renderer waiting for updates, and pausing
    /// there stops the remote page rather than saving idle work.
    pub fn active_connection_count(&self) -> usize {
        self.inner.connections.active_count()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct WebRemoteStatus {
    pub enabled: bool,
    pub running: bool,
    pub lan_enabled: bool,
    pub port: u16,
    pub require_approval: bool,
    pub bind_scope: String,
    pub active_connections: usize,
    pub connected_sessions: usize,
    pub sessions: Vec<SessionView>,
    pub update_available: bool,
    pub update_version: Option<String>,
    pub account_mode_enabled: bool,
    pub trust_account_browsers: bool,
    pub account_signed_in: bool,
    pub relay_mode_enabled: bool,
    /// The device's stable iroh `node_id` (a browser dials this), when relay
    /// mode has ever been enabled (the identity key is persisted). `None`
    /// otherwise. This is the address a later stage registers with the control
    /// plane; here it is surfaced so the desktop can display/copy it.
    pub iroh_node_id: Option<String>,
    pub device_registered: bool,
    pub device_id: Option<String>,
    pub bind_error: Option<String>,
    /// Whether the from-anywhere iroh endpoint is actually up right now — as
    /// opposed to `relay_mode_enabled`, which is only the persisted intent.
    /// Independent of `running`: relay mode does not need the LAN listener.
    pub relay_running: bool,
    pub registration_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionView {
    pub id: String,
    pub name: Option<String>,
    pub user_agent: Option<String>,
    pub created_at: String,
    pub last_seen_at: Option<String>,
    pub approved: bool,
    pub connected: bool,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairingInfo {
    pub url_path: String,
    pub token: String,
    pub expires_at: String,
}

pub(crate) fn mint_pairing(shared: &Arc<Shared>, suggested_name: Option<String>) -> PairingInfo {
    let (token, _ttl) = shared.pairing.issue_named(suggested_name);
    let expires_at = (chrono::Utc::now()
        + chrono::Duration::seconds(auth::PAIRING_TTL.as_secs() as i64))
    .to_rfc3339();
    PairingInfo {
        url_path: format!("/#pair={token}"),
        token,
        expires_at,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ControlPairing {
    pub pairing_url: String,
    pub host: String,
    pub port: u16,
    pub token: String,
    pub expires_at: String,
    pub secure: bool,
    pub endpoint_kind: String,
}

/// Pure core of [`control_pair`], taking the shared state directly so it is
/// unit-testable without a Tauri `AppHandle`. Errors when remote access is
/// not enabled — the server must be bound for the URL to be reachable.
pub(crate) fn control_pair_from(
    shared: &Arc<Shared>,
    suggested_name: Option<String>,
) -> Result<ControlPairing, String> {
    let (enabled, lan_enabled, port, scope) = {
        let cfg = shared.config.lock().unwrap();
        (cfg.enabled, cfg.lan_enabled, cfg.port, cfg.bind_scope.clone())
    };
    if !enabled {
        return Err("Remote access is not enabled — enable it in Settings first".to_string());
    }
    if !lan_enabled {
        return Err(
            "Access on your network is off — turn on \"On my network\" in Settings, or run `codemux remote enable`"
                .to_string(),
        );
    }
    if shared.runtime.lock().unwrap().is_none() {
        if let Some(e) = shared.bind_error.lock().unwrap().clone() {
            return Err(format!(
                "The remote-access server isn't listening: {e} (it keeps retrying in the background)"
            ));
        }
    }
    let info = mint_pairing(shared, suggested_name);
    let eps = endpoints_for_scope(port, &scope);
    let chosen = eps
        .iter()
        .find(|e| e.recommended)
        .or_else(|| eps.first())
        .cloned()
        .ok_or_else(|| "No reachable endpoint found".to_string())?;
    Ok(ControlPairing {
        pairing_url: format!("{}{}", chosen.url, info.url_path),
        host: chosen.host,
        port,
        token: info.token,
        expires_at: info.expires_at,
        secure: chosen.secure,
        endpoint_kind: chosen.kind,
    })
}

pub fn control_pair<R: Runtime>(
    app: &AppHandle<R>,
    suggested_name: Option<String>,
) -> Result<ControlPairing, String> {
    let shared = app.state::<WebRemoteState>().shared();
    ensure_config_hydrated(app, &shared);
    control_pair_from(&shared, suggested_name)
}

#[derive(Debug, Clone, Serialize)]
pub struct ControlEnableResult {
    pub status: WebRemoteStatus,
    pub endpoint_url: Option<String>,
    pub endpoint_host: Option<String>,
    pub endpoint_kind: Option<String>,
    pub endpoint_secure: bool,
    pub already_running: bool,
}

fn apply_enable_request(
    cfg: &mut WebRemoteConfig,
    scope: Option<String>,
    port: Option<u16>,
) -> Result<(), String> {
    if let Some(ref s) = scope {
        if !is_valid_bind_scope(s) {
            return Err(format!("Unknown access scope: {s}"));
        }
    }
    cfg.enabled = true;
    cfg.lan_enabled = true;
    cfg.lan_explicitly_disabled = false;
    if let Some(p) = port {
        cfg.port = p;
    }
    if let Some(s) = scope {
        cfg.allow_insecure_all_interfaces = s == BIND_SCOPE_ALL;
        cfg.bind_scope = s;
    }
    Ok(())
}

pub fn keeps_lan_disabled(
    relay_mode_enabled: bool,
    lan_enabled: bool,
    lan_explicitly_disabled: bool,
    has_lan_flags: bool,
) -> bool {
    !has_lan_flags && !lan_enabled && (relay_mode_enabled || lan_explicitly_disabled)
}

fn endpoints_for_scope(port: u16, scope: &str) -> Vec<endpoints::Endpoint> {
    filter_endpoints_for_scope(endpoints::list(port), scope)
}

fn filter_endpoints_for_scope(
    endpoints: Vec<endpoints::Endpoint>,
    scope: &str,
) -> Vec<endpoints::Endpoint> {
    let has_ipv4_tailnet = endpoints.iter().any(|endpoint| {
        endpoint.kind == "tailnet" && matches!(endpoint.host.parse::<IpAddr>(), Ok(IpAddr::V4(_)))
    });
    let mut filtered: Vec<_> = endpoints
        .into_iter()
        .filter(|endpoint| match scope {
            BIND_SCOPE_ALL => {
                !matches!(endpoint.host.parse::<IpAddr>(), Ok(IpAddr::V6(_)))
                    && (endpoint.kind != "magicdns" || has_ipv4_tailnet)
            }
            BIND_SCOPE_TAILSCALE => matches!(endpoint.kind.as_str(), "loopback" | "tailnet" | "magicdns"),
            _ => endpoint.kind == "loopback",
        })
        .collect();
    endpoints::mark_recommended(&mut filtered);
    filtered
}

fn recommended_endpoint(port: u16, scope: &str) -> Option<endpoints::Endpoint> {
    let eps = endpoints_for_scope(port, scope);
    eps.iter()
        .find(|e| e.recommended)
        .or_else(|| eps.first())
        .cloned()
}

pub async fn control_enable<R: Runtime>(
    app: &AppHandle<R>,
    scope: Option<String>,
    port: Option<u16>,
) -> Result<ControlEnableResult, String> {
    enable_request(app, scope, port, false).await
}

pub async fn control_enable_as_configured<R: Runtime>(
    app: &AppHandle<R>,
    scope: Option<String>,
    port: Option<u16>,
    keep_lan_disabled: bool,
) -> Result<ControlEnableResult, String> {
    enable_request(app, scope, port, keep_lan_disabled).await
}

pub async fn control_connect<R: Runtime>(
    app: &AppHandle<R>,
    scope: Option<String>,
    port: Option<u16>,
) -> Result<ControlEnableResult, String> {
    let db = app.state::<crate::database::DatabaseStore>().inner();
    control_connect_with_account(app, scope, port, |key, value| db.set_setting(key, value))
        .await
        .map(|((), result, _)| result)
}

pub(crate) async fn control_connect_with_account<R: Runtime, A>(
    app: &AppHandle<R>,
    scope: Option<String>,
    port: Option<u16>,
    save: impl FnOnce(&str, &str) -> Result<A, String>,
) -> Result<(A, ControlEnableResult, ConnectRelay), String> {
    let shared = app.state::<WebRemoteState>().shared();
    ensure_config_hydrated(app, &shared);
    let driver = AppTransports { app, shared: &shared };
    let was_bound = shared.runtime.lock().unwrap().is_some();
    let db = app.state::<crate::database::DatabaseStore>();
    let write = |cfg: &WebRemoteConfig| save_config_to_db(&db, cfg);
    let first = |cfg: &WebRemoteConfig| {
        db.require_persistent_storage()?;
        let value = serde_json::to_string(cfg).map_err(|e| format!("serialize config: {e}"))?;
        save(CONFIG_KEY, &value)
    };
    let connected = live_connect_with(&shared, &driver, write, first, was_bound, scope, port).await;
    emit_state_changed(app);
    let (account, relay) = connected?;
    let status = build_status(app, &shared);
    Ok((account, enable_result(status, false), relay))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ListenAddress {
    port: u16,
    bind_scope: String,
    allow_insecure_all_interfaces: bool,
}

impl ListenAddress {
    fn of(cfg: &WebRemoteConfig) -> Self {
        Self { port: cfg.port, bind_scope: cfg.bind_scope.clone(), allow_insecure_all_interfaces: cfg.allow_insecure_all_interfaces }
    }

    fn apply(&self, cfg: &mut WebRemoteConfig) {
        cfg.port = self.port;
        cfg.bind_scope = self.bind_scope.clone();
        cfg.allow_insecure_all_interfaces = self.allow_insecure_all_interfaces;
    }
}

async fn live_connect_with<D: TransportDriver, A>(
    shared: &Shared,
    driver: &D,
    write: impl Fn(&WebRemoteConfig) -> Result<(), String>,
    first: impl FnOnce(&WebRemoteConfig) -> Result<A, String>,
    was_bound: bool,
    scope: Option<String>,
    port: Option<u16>,
) -> Result<(A, ConnectRelay), String> {
    let ((previous, requested), account) = commit_with(
        shared,
        |cfg| {
            let before = ListenAddress::of(cfg);
            connect::apply_connect_request(cfg, scope, port)?;
            Ok((before, ListenAddress::of(cfg)))
        },
        first,
    )?;
    let rebind = was_bound && previous != requested;
    let relay = reconcile_after_connect(shared, driver, &write, rebind, previous, requested)
        .await
        .map_err(|error| format!("{error} {CONNECT_SAVED_NOTE}"))?;
    Ok((account, relay))
}

pub(crate) const CONNECT_SAVED_NOTE: &str = "The sign-in and remote-access settings this `connect` saved stay in place; run `codemux connect status` to check, or `codemux connect off` to turn remote access off.";

async fn reconcile_after_connect<D: TransportDriver>(
    shared: &Shared,
    driver: &D,
    write: &impl Fn(&WebRemoteConfig) -> Result<(), String>,
    rebind: bool,
    previous: ListenAddress,
    requested: ListenAddress,
) -> Result<ConnectRelay, String> {
    if rebind {
        driver.stop_lan();
    }
    let (lan, relay) = reconcile_transports_outcome_with(shared, driver).await;
    let Err(error) = lan else {
        return Ok(ConnectRelay::of(&relay, relay_wanted_now(shared)));
    };
    if !rebind {
        return Err(format!(
            "The network listener could not bind port {}: {error}. Codemux keeps retrying.",
            requested.port
        ));
    }
    let rollback = commit_checked(shared, write, |cfg| {
        let restored = ListenAddress::of(cfg) == requested;
        if restored {
            previous.apply(cfg);
        }
        Ok(((restored, restored && lan_wanted(cfg)), restored))
    });
    let (restored, restart) = match rollback {
        Ok(outcome) => outcome,
        Err(save) => {
            return Err(format!(
                "The network listener could not move to port {}: {error}. Restoring port {} could not be saved: {save}.",
                requested.port, previous.port
            ));
        }
    };
    if !restored {
        return Err(format!(
            "The network listener could not bind port {}: {error}. The address was changed again meanwhile and is left as saved.",
            requested.port
        ));
    }
    if !restart {
        return Err(format!(
            "The network listener could not move to port {}: {error}. Port {} is kept, and the listener stays off as it is now set.",
            requested.port, previous.port
        ));
    }
    match driver.start_lan().await {
        Ok(()) => Err(format!(
            "The network listener could not move to port {}: {error}. It stays on port {}.",
            requested.port, previous.port
        )),
        Err(again) => Err(format!(
            "The network listener could not move to port {}: {error}. Port {} is kept, but could not be bound again either: {again}. Codemux keeps retrying.",
            requested.port, previous.port
        )),
    }
}

pub(crate) const STOPPING: &str = "Codemux is stopping for `codemux connect off`; remote access is saved as off and can't be changed now.";

fn ensure_not_stopping(shared: &Shared) -> Result<(), String> {
    if shared.stopping.load(Ordering::Acquire) {
        return Err(STOPPING.into());
    }
    Ok(())
}

fn live_config(shared: &Shared) -> Result<std::sync::MutexGuard<'_, WebRemoteConfig>, String> {
    let cfg = shared.config.lock().unwrap();
    ensure_not_stopping(shared)?;
    Ok(cfg)
}

fn commit_checked<T>(
    shared: &Shared,
    write: impl FnOnce(&WebRemoteConfig) -> Result<(), String>,
    decide: impl FnOnce(&mut WebRemoteConfig) -> Result<(T, bool), String>,
) -> Result<T, String> {
    commit_checked_then(shared, write, decide, false)
}

fn commit_with<T, W>(
    shared: &Shared,
    decide: impl FnOnce(&mut WebRemoteConfig) -> Result<T, String>,
    save: impl FnOnce(&WebRemoteConfig) -> Result<W, String>,
) -> Result<(T, W), String> {
    let _save = shared.save_lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut live = live_config(shared)?;
    let mut next = live.clone();
    let decided = decide(&mut next)?;
    let saved = save(&next)?;
    *live = next;
    Ok((decided, saved))
}

/// [`commit_checked`]; with `finalize`, a successful save also makes the
/// settings final in the same critical section. A failed save never does.
fn commit_checked_then<T>(
    shared: &Shared,
    write: impl FnOnce(&WebRemoteConfig) -> Result<(), String>,
    decide: impl FnOnce(&mut WebRemoteConfig) -> Result<(T, bool), String>,
    finalize: bool,
) -> Result<T, String> {
    let _save = shared.save_lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut live = live_config(shared)?;
    let mut next = live.clone();
    let (result, changed) = decide(&mut next)?;
    if changed || finalize {
        write(&next).map_err(|error| format!("could not save the remote-access settings: {error}"))?;
        *live = next;
    }
    if finalize {
        shared.stopping.store(true, Ordering::Release);
    }
    Ok(result)
}

fn enable_result(status: WebRemoteStatus, already_running: bool) -> ControlEnableResult {
    let ep = recommended_endpoint(status.port, &status.bind_scope);
    ControlEnableResult {
        endpoint_url: ep.as_ref().map(|e| e.url.clone()),
        endpoint_host: ep.as_ref().map(|e| e.host.clone()),
        endpoint_kind: ep.as_ref().map(|e| e.kind.clone()),
        endpoint_secure: ep.as_ref().map(|e| e.secure).unwrap_or(false),
        status,
        already_running,
    }
}

async fn enable_request<R: Runtime>(
    app: &AppHandle<R>,
    scope: Option<String>,
    port: Option<u16>,
    keep_lan_disabled: bool,
) -> Result<ControlEnableResult, String> {
    let shared = app.state::<WebRemoteState>().shared();
    ensure_not_stopping(&shared)?;
    ensure_config_hydrated(app, &shared);
    let already_enabled = lan_wanted(&shared.config.lock().unwrap());
    let already_bound = shared.runtime.lock().unwrap().is_some();
    let lan_disabled = keep_lan_disabled && scope.is_none() && port.is_none();

    let (status, already_running) = if lan_disabled {
        let relay_was_up = shared.iroh.accepting();
        (enable_core(app, &shared).await?, relay_was_up)
    } else if already_enabled {
        if scope.is_some() || port.is_some() {
            let change = ConfigChange {
                port,
                bind_scope: scope,
                ..ConfigChange::default()
            };
            let changed = set_config_core(app, &shared, change).await;
            if already_bound {
                (changed?, false)
            } else {
                if let Err(e) = changed {
                    let bind_failed = shared.bind_error.lock().unwrap().as_deref() == Some(e.as_str());
                    if !(bind_failed && shared.config.lock().unwrap().relay_mode_enabled) {
                        return Err(e);
                    }
                }
                (enable_core(app, &shared).await?, false)
            }
        } else if already_bound {
            (build_status(app, &shared), true)
        } else {
            (enable_core(app, &shared).await?, false)
        }
    } else {
        let previous = {
            let mut cfg = live_config(&shared)?;
            let previous = cfg.clone();
            apply_enable_request(&mut cfg, scope, port)?;
            previous
        };
        match enable_core(app, &shared).await {
            Ok(status) => (status, false),
            Err(e) => {
                if let Ok(mut cfg) = live_config(&shared) {
                    cfg.enabled = previous.enabled;
                    cfg.lan_enabled = previous.lan_enabled;
                    cfg.lan_explicitly_disabled = previous.lan_explicitly_disabled;
                    cfg.port = previous.port;
                    cfg.bind_scope = previous.bind_scope;
                    cfg.allow_insecure_all_interfaces = previous.allow_insecure_all_interfaces;
                }
                persist_config(app, &shared);
                emit_state_changed(app);
                return Err(e);
            }
        }
    };

    Ok(enable_result(status, already_running))
}

pub async fn control_set_relay<R: Runtime>(
    app: &AppHandle<R>,
    enabled: bool,
) -> Result<WebRemoteStatus, String> {
    commit_live_config(app, |cfg| {
        apply_config_change(cfg, ConfigChange { relay_mode_enabled: Some(enabled), ..ConfigChange::default() });
        Ok(((), true))
    })?;
    let shared = app.state::<WebRemoteState>().shared();
    let synced = sync_relay(app, &shared).await;
    emit_state_changed(app);
    let synced = synced.map_err(|error| format!("Relay mode is saved as {}, but {error}. Run the command again.", if enabled { "on" } else { "off" }))?;
    if !enabled && synced != RelaySync::Stopped {
        return Err(RELAY_OFF_SUPERSEDED.into());
    }
    Ok(build_status(app, &shared))
}

pub(crate) const RELAY_OFF_SUPERSEDED: &str = "A newer change (another `codemux connect`, or Settings) turned relay back on before this `connect off` took effect, so relay stays on. Run `codemux connect off` again to turn it off.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RelaySync {
    Stopped,
    Started { accepting: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConnectRelay {
    Started,
    Starting,
    Superseded,
}

impl ConnectRelay {
    fn of(synced: &Result<RelaySync, String>, still_wanted: bool) -> Self {
        match synced {
            Ok(RelaySync::Started { accepting: true }) => Self::Started,
            Ok(RelaySync::Stopped) => Self::Superseded,
            _ if still_wanted => Self::Starting,
            _ => Self::Superseded,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Started => "started",
            Self::Starting => "starting",
            Self::Superseded => "superseded",
        }
    }
}

/// Bring the relay transport to the saved switch as it is now, as one relay
/// transition (see `IrohManager::transition`): transitions run one at a
/// time, so an earlier stop is always finished before this one reads the
/// slot, and an older "off" can never act after a newer "on". The whole
/// transition, waiting for its turn included, has one deadline
/// (`iroh::TRANSITION_DEADLINE`, 10 s); past it, it fails as busy. Turning
/// off returns once the endpoint is fully stopped: registration and the
/// accept loop have ended and the endpoint has closed; one that does not
/// finish within `iroh::STOP_WAIT` (5 s) is an error. Starting reports a
/// bind failure as the registration error, retried by the supervisor, not
/// as an error.
///
/// Invariant: while relay is wanted (and shutdown has not begun), the
/// registration supervisor runs. It is started first, outside the deadline,
/// so a start that times out waiting for its turn, or fails, is still
/// retried by the supervisor without another command.
pub(crate) async fn sync_relay<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) -> Result<RelaySync, String> {
    ensure_relay_supervised(app, shared);
    let synced = tokio::time::timeout(iroh::transition_deadline(shared), async {
        let transition = shared.iroh.transition().await?;
        if !relay_wanted_now(shared) {
            stop_relay_locked(shared, &transition).await?;
            return if shared.iroh.fully_stopped() {
                Ok(RelaySync::Stopped)
            } else {
                Err(iroh::RELAY_STILL_STOPPING.to_string())
            };
        }
        if let Err(e) = iroh::start_locked(app, shared, &transition).await {
            log::warn!("[codemux::web_remote] relay transport start failed: {e}");
            shared.registration.note_transport_error(&e);
        }
        Ok(RelaySync::Started { accepting: shared.iroh.accepting() })
    })
    .await
    .unwrap_or_else(|_| Err(iroh::RELAY_BUSY.into()));
    if let Err(error) = &synced {
        if relay_wanted_now(shared) {
            shared.registration.note_transport_error(error);
        }
    }
    ensure_relay_supervised(app, shared);
    synced
}

fn relay_wanted_now(shared: &Shared) -> bool {
    relay_wanted(&shared.config.lock().unwrap()) && !shared.stopping.load(Ordering::Acquire)
}

fn ensure_relay_supervised<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) {
    if relay_wanted_now(shared) && !shared.iroh.shutting_down() {
        registration::start(app, shared);
    }
}

async fn stop_relay_locked(shared: &Arc<Shared>, transition: &iroh::RelayTransition<'_>) -> Result<(), String> {
    shared.connections.close_transport(server::Transport::Relay);
    if let Some(refresh) = registration::stop_taking(shared) {
        let _ = refresh.await;
    }
    iroh::stop_locked(shared, transition).await
}

/// Stop the relay for process shutdown without waiting for a transition:
/// transitions still queued then do nothing, the current endpoint is told
/// to stop now, and its teardown is waited for once, at most
/// `iroh::STOP_WAIT` (5 s).
pub(crate) async fn shutdown_relay(shared: &Arc<Shared>) -> Result<(), String> {
    shared.connections.close_transport(server::Transport::Relay);
    registration::stop(shared);
    iroh::shutdown(shared).await
}

/// Disable web remote access from the same-machine control socket (the
/// `codemux remote disable` CLI over SSH). Shares the exact [`disable_core`]
/// path the Tauri command uses: severs live sockets, tears the iroh endpoint
/// down, stops registration, and emits `web-remote-state-changed`.
pub fn control_disable<R: Runtime>(app: &AppHandle<R>) -> Result<WebRemoteStatus, String> {
    let shared = app.state::<WebRemoteState>().shared();
    disable_core(app, &shared)
}

fn build_status<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) -> WebRemoteStatus {
    ensure_config_hydrated(app, shared);
    let cfg = shared.config.lock().unwrap().clone();
    let running = shared.runtime.lock().unwrap().is_some();
    let active_connections = shared.connections.active_count();
    let db = app.state::<crate::database::DatabaseStore>();
    let sessions: Vec<SessionView> = db
        .web_remote_list_sessions()
        .into_iter()
        .map(|s| SessionView {
            connected: shared.connections.session_live(&s.id),
            id: s.id,
            name: s.name,
            user_agent: s.user_agent,
            created_at: s.created_at,
            last_seen_at: s.last_seen_at,
            approved: s.approved,
            source: s.source,
        })
        .collect();
    let connected_sessions = sessions.iter().filter(|s| s.connected).count();
    let account_signed_in = crate::auth::load_cached_user(&db).is_some();
    let update = shared.update.lock().unwrap().clone();
    let iroh_node_id = shared.iroh.node_id();
    let registration = shared.registration.status();
    WebRemoteStatus {
        enabled: cfg.enabled,
        running,
        lan_enabled: cfg.lan_enabled,
        port: cfg.port,
        require_approval: cfg.require_approval,
        bind_scope: cfg.bind_scope.clone(),
        active_connections,
        connected_sessions,
        sessions,
        update_available: update.available,
        update_version: update.version,
        account_mode_enabled: cfg.account_mode_enabled,
        trust_account_browsers: cfg.trust_account_browsers,
        account_signed_in,
        relay_mode_enabled: cfg.relay_mode_enabled,
        iroh_node_id,
        device_registered: registration.registered,
        device_id: registration.device_id,
        bind_error: if lan_wanted(&cfg) && !running {
            shared.bind_error.lock().unwrap().clone()
        } else {
            None
        },
        relay_running: shared.iroh.accepting(),
        registration_error: if registration.registered || !relay_wanted(&cfg) {
            None
        } else {
            registration.last_error
        },
    }
}

pub(crate) fn emit_state_changed<R: Runtime>(app: &AppHandle<R>) {
    let shared = app.state::<WebRemoteState>().shared();
    let status = build_status(app, &shared);
    let _ = app.emit(STATE_CHANGED_EVENT, status);
}

fn persist_config<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) {
    debug_assert!(
        shared.config_hydrated.load(Ordering::SeqCst),
        "persist_config before ensure_config_hydrated would clobber persisted fields"
    );
    let db = app.state::<crate::database::DatabaseStore>();
    save_snapshot(shared, |cfg| {
        if let Err(error) = save_config_to_db(&db, cfg) {
            eprintln!("[web-remote] could not save the remote-access settings: {error}");
        }
    });
}

fn save_snapshot(shared: &Shared, write: impl FnOnce(&WebRemoteConfig)) {
    let _save = shared.save_lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if shared.stopping.load(Ordering::Acquire) {
        eprintln!("[web-remote] {STOPPING} A change was not saved.");
        return;
    }
    let cfg = shared.config.lock().unwrap().clone();
    write(&cfg);
}

/// Read the persisted config into `shared.config` exactly once, before anything
/// reads or mutates it. Idempotent and cheap after the first call.
///
/// The GUI reaches this through [`restore_on_boot`] in the Tauri `setup` hook.
/// Anything that can run *without* that hook — headless `codemux serve`, whose
/// startup path binds the server itself — hydrates through the same door, so
/// there is no ordering in which a caller can persist a config it never loaded.
/// See [`Shared::config_hydrated`].
pub(crate) fn ensure_config_hydrated<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) {
    hydrate_config_from(shared, &app.state::<crate::database::DatabaseStore>());
}

/// Read, decide and change the hydrated config in one critical section,
/// saved before it is made live: if the save fails, nothing changes and the
/// error is returned, so a caller never acts on a change that is not on
/// disk. `decide` reports whether it changed anything.
pub(crate) fn commit_live_config<R: Runtime, T>(
    app: &AppHandle<R>,
    decide: impl FnOnce(&mut WebRemoteConfig) -> Result<(T, bool), String>,
) -> Result<T, String> {
    commit_live_config_then(app, decide, false)
}

pub(crate) fn commit_final_live_config<R: Runtime, T>(
    app: &AppHandle<R>,
    decide: impl FnOnce(&mut WebRemoteConfig) -> Result<(T, bool), String>,
) -> Result<T, String> {
    commit_live_config_then(app, decide, true)
}

fn commit_live_config_then<R: Runtime, T>(
    app: &AppHandle<R>,
    decide: impl FnOnce(&mut WebRemoteConfig) -> Result<(T, bool), String>,
    finalize: bool,
) -> Result<T, String> {
    let shared = app.state::<WebRemoteState>().shared();
    ensure_config_hydrated(app, &shared);
    let db = app.state::<crate::database::DatabaseStore>();
    let result = commit_checked_then(&shared, |cfg| save_config_to_db(&db, cfg), decide, finalize)?;
    emit_state_changed(app);
    Ok(result)
}

#[cfg(test)]
pub(crate) fn config_snapshot<R: Runtime>(app: &AppHandle<R>) -> WebRemoteConfig {
    let shared = app.state::<WebRemoteState>().shared();
    ensure_config_hydrated(app, &shared);
    let config = shared.config.lock().unwrap().clone();
    config
}

/// [`ensure_config_hydrated`] against a `DatabaseStore` directly, so the
/// invariant is unit-testable without an `AppHandle`. The load happens under
/// the config lock so a concurrent mutation can neither be lost nor observe a
/// half-hydrated config.
pub(crate) fn hydrate_config_from(shared: &Arc<Shared>, db: &crate::database::DatabaseStore) {
    let mut cfg = shared.config.lock().unwrap();
    if shared.config_hydrated.swap(true, Ordering::SeqCst) {
        return;
    }
    *cfg = load_config_from_db(db);
}

pub fn load_config_from_db(db: &crate::database::DatabaseStore) -> WebRemoteConfig {
    let mut cfg: WebRemoteConfig = db.get_setting(CONFIG_KEY)
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default();
    // Older releases stored `all` without recording a deliberate plaintext
    // network opt-in. Never reopen that listener just because it was persisted.
    if (cfg.bind_scope == BIND_SCOPE_ALL && !cfg.allow_insecure_all_interfaces)
        || !is_valid_bind_scope(&cfg.bind_scope)
    {
        cfg.bind_scope = BIND_SCOPE_LOOPBACK.to_string();
        cfg.allow_insecure_all_interfaces = false;
    }
    cfg
}

pub fn save_config_to_db(
    db: &crate::database::DatabaseStore,
    cfg: &WebRemoteConfig,
) -> Result<(), String> {
    let json = serde_json::to_string(cfg).map_err(|e| format!("serialize config: {e}"))?;
    db.set_setting(CONFIG_KEY, &json)
}

pub fn update_config_headless<F>(
    db: &crate::database::DatabaseStore,
    mutate: F,
) -> Result<WebRemoteConfig, String>
where
    F: FnOnce(&mut WebRemoteConfig) -> Result<(), String>,
{
    let mut cfg = load_config_from_db(db);
    mutate(&mut cfg)?;
    save_config_to_db(db, &cfg)?;
    Ok(cfg)
}

/// Resolve the socket addresses to bind for a given `scope` + `port`, taking
/// the discovered tailnet IPs as an argument so the decision is pure and
/// unit-testable. See [`bind_addrs`] for the production entry point.
///
/// - `loopback`  → `127.0.0.1:port` only.
/// - `tailscale` → every tailnet address **plus** loopback, so the port is
///   reachable over the mesh VPN and locally but not on the LAN. Errors when
///   `tailnet` is empty — it must NEVER silently fall back to all interfaces
///   (that would re-expose the port on the hostile network the scope exists
///   to hide from).
/// - `all` → `0.0.0.0:port` (every interface, explicit opt-in only).
/// - Unknown scopes fail closed.
fn bind_addrs_from(scope: &str, port: u16, tailnet: Vec<IpAddr>) -> Result<Vec<SocketAddr>, String> {
    match scope {
        BIND_SCOPE_LOOPBACK => Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)]),
        BIND_SCOPE_TAILSCALE => {
            if tailnet.is_empty() {
                return Err(
                    "No Tailscale address found — connect Tailscale or choose a different access scope"
                        .to_string(),
                );
            }
            let mut addrs = vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)];
            for ip in tailnet {
                addrs.push(SocketAddr::new(ip, port));
            }
            Ok(addrs)
        }
        BIND_SCOPE_ALL => Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), port)]),
        _ => Err(format!("Unknown access scope: {scope}")),
    }
}

fn bind_addrs(scope: &str, port: u16) -> Result<Vec<SocketAddr>, String> {
    bind_addrs_from(scope, port, endpoints::tailnet_ips())
}

async fn start_server<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) -> Result<(), String> {
    let _bind = shared.bind_lock.lock().await;
    ensure_not_stopping(shared)?;
    if shared.runtime.lock().unwrap().is_some() {
        return Ok(());
    }
    match bind_listeners(app, shared).await {
        Ok(()) => {
            *shared.bind_error.lock().unwrap() = None;
            Ok(())
        }
        Err(e) => {
            let previous = shared.bind_error.lock().unwrap().replace(e.clone());
            if previous.as_deref() != Some(e.as_str()) {
                log::warn!("[codemux::web_remote] LAN listener bind failed: {e}");
            }
            Err(e)
        }
    }
}

async fn bind_listeners<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) -> Result<(), String> {
    let (port, scope) = {
        let cfg = shared.config.lock().unwrap();
        if cfg.bind_scope == BIND_SCOPE_ALL && !cfg.allow_insecure_all_interfaces {
            return Err("Plain HTTP on all interfaces requires an explicit access-scope opt-in".into());
        }
        (cfg.port, cfg.bind_scope.clone())
    };
    let addrs = bind_addrs(&scope, port)?;

    let mut listeners = Vec::with_capacity(addrs.len());
    for addr in &addrs {
        listeners.push(server::bind(*addr).await?);
    }

    let (shutdown_tx, _shutdown_rx) = tokio::sync::watch::channel(false);
    let servers: Vec<_> = listeners
        .into_iter()
        .map(|listener| (listener, shutdown_tx.subscribe()))
        .collect();

    // Remote access (or just the LAN listener) may have been turned off while
    // the bind was in flight (a background retry racing a disable). Disabling
    // is a security action, so never install a listener it has already torn
    // down. Check and install under one config-lock hold: every disable writes
    // the config before `stop_lan` takes the runtime, so either that stop sees
    // this install or this check sees the disable.
    {
        let cfg = shared.config.lock().unwrap();
        if !lan_wanted(&cfg) {
            return Err("the LAN listener was turned off".to_string());
        }
        *shared.runtime.lock().unwrap() = Some(RunningServer {
            shutdown: shutdown_tx,
        });
    }

    for (listener, mut shutdown_rx) in servers {
        let router = server::router(app.clone())
            .layer(axum::Extension(ListenerLife(shutdown_rx.clone())));
        tokio::spawn(async move {
            let service = router.into_make_service_with_connect_info::<std::net::SocketAddr>();
            let result = axum::serve(listener, service)
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.changed().await;
                })
                .await;
            if let Err(e) = result {
                log::warn!("[codemux::web_remote] server exited: {e}");
            }
        });
    }
    Ok(())
}

/// Stop the LAN listener: end any bind-retry loop, sever the sockets that
/// arrived over the listener, and clear its bind error. Relay sessions don't
/// ride this listener, so they are left alone — a phone on app.codemux.org
/// keeps working while the LAN port rebinds or is turned off.
///
/// Severing matters: `with_graceful_shutdown` only stops the listener accepting
/// *new* connections, and an already-open WebSocket would otherwise keep full
/// desktop control until it happened to reload.
fn stop_lan(shared: &Arc<Shared>) {
    stop_bind_retry(shared);
    shared.connections.close_transport(server::Transport::Lan);
    if let Some(running) = shared.runtime.lock().unwrap().take() {
        let _ = running.shutdown.send(true);
    }
    *shared.bind_error.lock().unwrap() = None;
}

fn lan_wanted(cfg: &WebRemoteConfig) -> bool {
    cfg.enabled && cfg.lan_enabled
}

async fn start_listener<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) -> Result<(), String> {
    let result = start_server(app, shared).await;
    if result.is_err() && lan_wanted(&shared.config.lock().unwrap()) {
        ensure_bind_retry(app, shared);
    }
    result
}

const BIND_RETRY_DELAYS_SECS: [u64; 5] = [2, 5, 10, 30, 60];

fn bind_retry_delay(attempt: usize) -> std::time::Duration {
    let idx = attempt.min(BIND_RETRY_DELAYS_SECS.len() - 1);
    std::time::Duration::from_secs(BIND_RETRY_DELAYS_SECS[idx])
}

fn ensure_bind_retry<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) {
    let mut slot = shared.bind_retry.lock().unwrap();
    if slot.as_ref().is_some_and(|h| !h.inner().is_finished()) {
        return;
    }
    let app = app.clone();
    let task_shared = shared.clone();
    *slot = Some(tauri::async_runtime::spawn(async move {
        bind_retry_loop(app, task_shared).await;
    }));
}

fn stop_bind_retry(shared: &Arc<Shared>) {
    if let Some(handle) = shared.bind_retry.lock().unwrap().take() {
        handle.abort();
    }
}

async fn bind_retry_loop<R: Runtime>(app: AppHandle<R>, shared: Arc<Shared>) {
    let mut attempt = 0usize;
    loop {
        tokio::time::sleep(bind_retry_delay(attempt)).await;
        attempt += 1;
        if !lan_wanted(&shared.config.lock().unwrap()) || shared.runtime.lock().unwrap().is_some() {
            return;
        }
        let before = shared.bind_error.lock().unwrap().clone();
        match start_server(&app, &shared).await {
            Ok(()) => {
                log::info!(
                    "[codemux::web_remote] LAN listener bound after {attempt} retr{}",
                    if attempt == 1 { "y" } else { "ies" }
                );
                emit_state_changed(&app);
                return;
            }
            Err(e) => {
                if before.as_deref() != Some(e.as_str()) {
                    emit_state_changed(&app);
                }
            }
        }
    }
}

pub(crate) fn relay_wanted(cfg: &WebRemoteConfig) -> bool {
    cfg.enabled && cfg.relay_mode_enabled
}

fn stop_relay(shared: &Arc<Shared>) {
    shared.connections.close_transport(server::Transport::Relay);
    registration::stop(shared);
    iroh::stop(shared);
}

fn desired_transports(cfg: &WebRemoteConfig) -> (bool, bool) {
    (lan_wanted(cfg), relay_wanted(cfg))
}

/// The start/stop seam [`reconcile_transports_with`] drives. Production is
/// [`AppTransports`]; tests substitute a scripted driver so the "one transport
/// failing never blocks the other" rule is checked without binding sockets.
/// Starts must be idempotent (already running → `Ok`).
trait TransportDriver {
    async fn start_lan(&self) -> Result<(), String>;
    fn stop_lan(&self);
    async fn start_relay(&self) -> Result<RelaySync, String>;
    async fn stop_relay(&self) -> Result<RelaySync, String>;
}

struct AppTransports<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    shared: &'a Arc<Shared>,
}

impl<R: Runtime> TransportDriver for AppTransports<'_, R> {
    async fn start_lan(&self) -> Result<(), String> {
        start_listener(self.app, self.shared).await
    }

    fn stop_lan(&self) {
        stop_lan(self.shared);
    }

    async fn start_relay(&self) -> Result<RelaySync, String> {
        sync_relay(self.app, self.shared).await
    }

    async fn stop_relay(&self) -> Result<RelaySync, String> {
        sync_relay(self.app, self.shared).await
    }
}

async fn reconcile_transports_with<D: TransportDriver>(shared: &Shared, driver: &D) -> Result<(), String> {
    reconcile_transports_outcome_with(shared, driver).await.0
}

async fn reconcile_transports_outcome_with<D: TransportDriver>(
    shared: &Shared,
    driver: &D,
) -> (Result<(), String>, Result<RelaySync, String>) {
    let (want_lan, want_relay) = desired_transports(&shared.config.lock().unwrap());
    let lan = if want_lan {
        driver.start_lan().await
    } else {
        driver.stop_lan();
        Ok(())
    };
    let relay = if want_relay {
        driver.start_relay().await
    } else {
        driver.stop_relay().await
    };
    (lan, relay)
}

async fn reconcile_transports<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) -> Result<(), String> {
    reconcile_transports_with(shared, &AppTransports { app, shared }).await
}

/// Load persisted config on boot and, if remote access was left on, bring each
/// wanted transport back up. Called once from the Tauri `setup` hook — which
/// the headless `codemux serve` app runs too (see `crate::build_headless_app`).
/// A bind failure (port taken) is never fatal: it is recorded as the status's
/// `bind_error`, retried in the background, and does not hold back the relay
/// transport, which needs no LAN listener.
pub fn restore_on_boot<R: Runtime>(app: &AppHandle<R>) {
    let shared = app.state::<WebRemoteState>().shared();
    ensure_config_hydrated(app, &shared);
    // Every process begins with account browser access suspended. Verify the
    // stored host token before admitting any existing browser session, even
    // when the GUI is absent (as in `codemux serve`).
    let verifying_app = app.clone();
    tauri::async_runtime::spawn(async move {
        crate::commands::auth::verify_stored_account_for_remote(&verifying_app).await;
    });
    let enabled = shared.config.lock().unwrap().enabled;
    if crate::app_mode(app) == crate::AppMode::ServeHeadless {
        return;
    }
    #[cfg(debug_assertions)]
    if std::env::var("CODEMUX_WEB_REMOTE_E2E").ok().as_deref() == Some("1") {
        return;
    }
    if !enabled {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let shared = app.state::<WebRemoteState>().shared();
        let _ = reconcile_transports(&app, &shared).await;
        emit_state_changed(&app);
    });
}

#[cfg(debug_assertions)]
pub fn e2e_autostart<R: Runtime>(app: &AppHandle<R>) {
    if std::env::var("CODEMUX_WEB_REMOTE_E2E").ok().as_deref() != Some("1") {
        return;
    }
    let port = std::env::var("CODEMUX_WEB_REMOTE_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    let pairing_file = std::env::var("CODEMUX_WEB_REMOTE_E2E_PAIRING_FILE").ok();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let shared = app.state::<WebRemoteState>().shared();
        ensure_config_hydrated(&app, &shared);
        if let Ok(mut cfg) = live_config(&shared) {
            cfg.enabled = true;
            cfg.lan_enabled = true;
            cfg.lan_explicitly_disabled = false;
            cfg.port = port;
            cfg.require_approval = false;
        }
        persist_config(&app, &shared);
        if let Err(e) = start_server(&app, &shared).await {
            eprintln!("[codemux::web_remote] e2e autostart bind failed: {e}");
            return;
        }
        let (token, _ttl) = shared.pairing.issue();
        let url = format!("http://127.0.0.1:{port}/#pair={token}");
        if let Some(path) = pairing_file {
            if let Err(e) = write_pairing_file(&path, &url) {
                eprintln!("[codemux::web_remote] e2e autostart: writing pairing file failed: {e}");
            }
        }
        emit_state_changed(&app);
        eprintln!(
            "[codemux::web_remote] e2e autostart: server bound on {port}; pairing url published"
        );
    });
}

#[cfg(debug_assertions)]
fn write_pairing_file(path: &str, url: &str) -> std::io::Result<()> {
    std::fs::write(path, format!("{url}\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

pub fn e2e_local_remote_enabled() -> bool {
    e2e_local_remote_gate(
        cfg!(debug_assertions),
        std::env::var("CODEMUX_E2E_LOCAL_REMOTE").ok().as_deref(),
    )
}

fn e2e_local_remote_gate(debug_build: bool, env: Option<&str>) -> bool {
    debug_build && env == Some("1")
}

#[tauri::command]
pub fn web_remote_e2e_local_mode() -> bool {
    e2e_local_remote_enabled()
}

#[tauri::command]
pub fn web_remote_status<R: Runtime>(app: AppHandle<R>) -> WebRemoteStatus {
    let shared = app.state::<WebRemoteState>().shared();
    build_status(&app, &shared)
}

async fn enable_core<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) -> Result<WebRemoteStatus, String> {
    ensure_not_stopping(shared)?;
    ensure_config_hydrated(app, shared);
    live_config(shared)?.enabled = true;
    persist_config(app, shared);
    if let Err(e) = reconcile_transports(app, shared).await {
        if !shared.config.lock().unwrap().relay_mode_enabled {
            shared.config.lock().unwrap().enabled = false;
            stop_lan(shared);
            persist_config(app, shared);
            emit_state_changed(app);
            return Err(e);
        }
    }
    emit_state_changed(app);
    Ok(build_status(app, shared))
}

#[tauri::command]
pub async fn web_remote_enable<R: Runtime>(app: AppHandle<R>) -> Result<WebRemoteStatus, String> {
    let shared = app.state::<WebRemoteState>().shared();
    enable_core(&app, &shared).await
}

fn mark_disabled(cfg: &mut WebRemoteConfig) {
    cfg.enabled = false;
}

fn disable_core<R: Runtime>(app: &AppHandle<R>, shared: &Arc<Shared>) -> Result<WebRemoteStatus, String> {
    ensure_config_hydrated(app, shared);
    mark_disabled(&mut shared.config.lock().unwrap());
    persist_config(app, shared);
    stop_lan(shared);
    stop_relay(shared);
    shared.connections.close_all();
    emit_state_changed(app);
    Ok(build_status(app, shared))
}

#[tauri::command]
pub fn web_remote_disable<R: Runtime>(app: AppHandle<R>) -> Result<WebRemoteStatus, String> {
    let shared = app.state::<WebRemoteState>().shared();
    disable_core(&app, &shared)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn web_remote_set_config<R: Runtime>(
    app: AppHandle<R>,
    port: Option<u16>,
    require_approval: Option<bool>,
    bind_scope: Option<String>,
    account_mode_enabled: Option<bool>,
    trust_account_browsers: Option<bool>,
    relay_mode_enabled: Option<bool>,
    lan_enabled: Option<bool>,
) -> Result<WebRemoteStatus, String> {
    let shared = app.state::<WebRemoteState>().shared();
    let change = ConfigChange {
        port,
        require_approval,
        bind_scope,
        account_mode_enabled,
        trust_account_browsers,
        relay_mode_enabled,
        lan_enabled,
    };
    set_config_core(&app, &shared, change).await
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ConfigChange {
    pub port: Option<u16>,
    pub require_approval: Option<bool>,
    pub bind_scope: Option<String>,
    pub account_mode_enabled: Option<bool>,
    pub trust_account_browsers: Option<bool>,
    pub relay_mode_enabled: Option<bool>,
    pub lan_enabled: Option<bool>,
}

fn apply_config_change(cfg: &mut WebRemoteConfig, change: ConfigChange) -> bool {
    let old_port = cfg.port;
    let old_scope = cfg.bind_scope.clone();
    if let Some(p) = change.port {
        cfg.port = p;
    }
    if let Some(r) = change.require_approval {
        cfg.require_approval = r;
    }
    if let Some(s) = change.bind_scope {
        cfg.allow_insecure_all_interfaces = s == BIND_SCOPE_ALL;
        cfg.bind_scope = s;
    }
    if let Some(a) = change.account_mode_enabled {
        cfg.account_mode_enabled = a;
    }
    if let Some(t) = change.trust_account_browsers {
        cfg.trust_account_browsers = t;
    }
    if let Some(r) = change.relay_mode_enabled {
        if cfg.relay_mode_enabled && !r && !cfg.lan_enabled {
            cfg.lan_explicitly_disabled = true;
        }
        cfg.relay_mode_enabled = r;
    }
    if let Some(l) = change.lan_enabled {
        cfg.lan_enabled = l;
        cfg.lan_explicitly_disabled = !l;
    }
    cfg.port != old_port || cfg.bind_scope != old_scope
}

async fn set_config_core<R: Runtime>(
    app: &AppHandle<R>,
    shared: &Arc<Shared>,
    change: ConfigChange,
) -> Result<WebRemoteStatus, String> {
    ensure_not_stopping(shared)?;
    ensure_config_hydrated(app, shared);

    if let Some(ref s) = change.bind_scope {
        if !is_valid_bind_scope(s) {
            return Err(format!("Unknown access scope: {s}"));
        }
    }

    let (old_port, old_scope, old_all_opt_in, address_changed, switches_changed) = {
        let mut cfg = live_config(shared)?;
        let (old_port, old_scope, old_all_opt_in) = (cfg.port, cfg.bind_scope.clone(), cfg.allow_insecure_all_interfaces);
        let (old_lan, old_relay) = (cfg.lan_enabled, cfg.relay_mode_enabled);
        let address_changed = apply_config_change(&mut cfg, change);
        let switches_changed = cfg.lan_enabled != old_lan || cfg.relay_mode_enabled != old_relay;
        (old_port, old_scope, old_all_opt_in, address_changed, switches_changed)
    };
    persist_config(app, shared);

    let (lan_on, running) = (
        lan_wanted(&shared.config.lock().unwrap()),
        shared.runtime.lock().unwrap().is_some(),
    );
    if running && lan_on && address_changed {
        stop_lan(shared);
        if let Err(e) = start_server(app, shared).await {
            if let Ok(mut cfg) = live_config(shared) {
                cfg.port = old_port;
                cfg.bind_scope = old_scope;
                cfg.allow_insecure_all_interfaces = old_all_opt_in;
            }
            persist_config(app, shared);
            if let Err(rebind) = start_listener(app, shared).await {
                eprintln!("[web-remote] could not rebind the previous address: {rebind}");
            }
            emit_state_changed(app);
            return Err(e);
        }
    } else if lan_on && !running && address_changed {
        if let Err(e) = start_listener(app, shared).await {
            emit_state_changed(app);
            return Err(e);
        }
    }

    if switches_changed {
        let _ = reconcile_transports(app, shared).await;
    }

    emit_state_changed(app);
    Ok(build_status(app, shared))
}

#[tauri::command]
pub async fn web_remote_retry<R: Runtime>(app: AppHandle<R>) -> Result<WebRemoteStatus, String> {
    let shared = app.state::<WebRemoteState>().shared();
    ensure_config_hydrated(&app, &shared);
    if !shared.config.lock().unwrap().enabled {
        return Err("Remote access is off".to_string());
    }
    let bind = if lan_wanted(&shared.config.lock().unwrap()) {
        start_listener(&app, &shared).await
    } else {
        Ok(())
    };
    if relay_wanted(&shared.config.lock().unwrap()) && !shared.registration.status().registered {
        registration::stop(&shared);
        let _ = sync_relay(&app, &shared).await;
    }
    emit_state_changed(&app);
    bind.map(|()| build_status(&app, &shared))
}

#[tauri::command]
pub fn web_remote_create_pairing<R: Runtime>(app: AppHandle<R>) -> PairingInfo {
    let shared = app.state::<WebRemoteState>().shared();
    mint_pairing(&shared, None)
}

#[tauri::command]
pub fn web_remote_list_endpoints<R: Runtime>(app: AppHandle<R>) -> Vec<endpoints::Endpoint> {
    let shared = app.state::<WebRemoteState>().shared();
    ensure_config_hydrated(&app, &shared);
    let (port, scope, relay_mode_enabled) = {
        let cfg = shared.config.lock().unwrap();
        (cfg.port, cfg.bind_scope.clone(), cfg.relay_mode_enabled)
    };
    let mut list = endpoints_for_scope(port, &scope);
    // Surface the from-anywhere iroh endpoint (host = the device's node_id) only
    // when relay mode is on and a stable identity exists. Appended last so it
    // never displaces the HTTP endpoints' "recommended" hint.
    if relay_mode_enabled {
        if let Some(node_id) = shared.iroh.node_id() {
            list.push(endpoints::iroh_endpoint(&node_id));
        }
    }
    list
}

#[tauri::command]
pub fn web_remote_iroh_node_id<R: Runtime>(app: AppHandle<R>) -> Option<String> {
    app.state::<WebRemoteState>().shared().iroh.node_id()
}

#[tauri::command]
pub fn web_remote_registration_status<R: Runtime>(app: AppHandle<R>) -> registration::RegistrationStatus {
    app.state::<WebRemoteState>().shared().registration.status()
}

#[tauri::command]
pub fn web_remote_list_sessions<R: Runtime>(app: AppHandle<R>) -> Vec<SessionView> {
    let shared = app.state::<WebRemoteState>().shared();
    build_status(&app, &shared).sessions
}

#[tauri::command]
pub fn web_remote_revoke_session<R: Runtime>(app: AppHandle<R>, session_id: String) -> Result<WebRemoteStatus, String> {
    let shared = app.state::<WebRemoteState>().shared();
    app.state::<crate::database::DatabaseStore>()
        .web_remote_revoke_session(&session_id)?;
    shared.connections.close_session(&session_id);
    emit_state_changed(&app);
    Ok(build_status(&app, &shared))
}

#[tauri::command]
pub fn web_remote_approve_session<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
) -> Result<WebRemoteStatus, String> {
    let shared = app.state::<WebRemoteState>().shared();
    app.state::<crate::database::DatabaseStore>()
        .web_remote_set_session_approved(&session_id, true)?;
    emit_state_changed(&app);
    Ok(build_status(&app, &shared))
}

#[tauri::command]
pub fn web_remote_reject_session<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
) -> Result<WebRemoteStatus, String> {
    let shared = app.state::<WebRemoteState>().shared();
    app.state::<crate::database::DatabaseStore>()
        .web_remote_reject_session(&session_id)?;
    shared.connections.close_session(&session_id);
    emit_state_changed(&app);
    Ok(build_status(&app, &shared))
}

#[derive(Debug, Serialize)]
pub struct BlockedRelayBrowser {
    id: String,
    name: Option<String>,
}

#[tauri::command]
pub fn web_remote_list_blocked_relay_browsers<R: Runtime>(
    app: AppHandle<R>,
) -> Result<Vec<BlockedRelayBrowser>, String> {
    let db = app.state::<crate::database::DatabaseStore>();
    let Some(auth_record) = db.load_auth_token() else {
        return Ok(Vec::new());
    };
    let Some(account_id) = crate::auth::active_account_id_from_record(&auth_record) else {
        return Ok(Vec::new());
    };
    db.web_remote_blocked_relay_browsers(&account_id, &auth_record)
        .map(|rows| {
            rows.into_iter()
                .map(|(id, name)| BlockedRelayBrowser { id, name })
                .collect()
        })
}

#[tauri::command]
pub fn web_remote_restore_relay_browser<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
) -> Result<WebRemoteStatus, String> {
    let db = app.state::<crate::database::DatabaseStore>();
    let auth_record = db.load_auth_token().ok_or("Sign in to manage relay browsers.")?;
    let account_id = crate::auth::active_account_id_from_record(&auth_record)
        .ok_or("Sign in to manage relay browsers.")?;
    if !db.web_remote_restore_relay_browser(&session_id, &account_id, &auth_record)? {
        return Err("The blocked relay browser is no longer available for this account.".into());
    }

    let shared = app.state::<WebRemoteState>().shared();
    emit_state_changed(&app);
    Ok(build_status(&app, &shared))
}

#[tauri::command]
pub fn web_remote_publish_update_available<R: Runtime>(
    app: AppHandle<R>,
    available: bool,
    version: Option<String>,
) {
    let shared = app.state::<WebRemoteState>().shared();
    {
        let mut update = shared.update.lock().unwrap();
        update.available = available;
        update.version = if available { version } else { None };
    }
    emit_state_changed(&app);
}

#[tauri::command]
pub fn web_remote_request_update<R: Runtime>(app: AppHandle<R>) {
    let _ = app.emit(UPDATE_REQUESTED_EVENT, ());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn e2e_local_remote_gate_requires_a_debug_build_and_the_env_flag() {
        assert!(e2e_local_remote_gate(true, Some("1")));
        assert!(!e2e_local_remote_gate(false, Some("1")));
        assert!(!e2e_local_remote_gate(true, None));
        assert!(!e2e_local_remote_gate(true, Some("0")));
        assert!(!e2e_local_remote_gate(true, Some("true")));
    }

    #[test]
    fn config_default_is_off_on_4377() {
        let cfg = WebRemoteConfig::default();
        assert!(!cfg.enabled);
        assert_eq!(cfg.port, DEFAULT_PORT);
        assert!(!cfg.require_approval);
        assert_eq!(cfg.bind_scope, BIND_SCOPE_LOOPBACK, "default scope stays on this machine");
        assert!(!cfg.allow_insecure_all_interfaces);
        assert!(!cfg.account_mode_enabled, "account mode default off");
        assert!(!cfg.trust_account_browsers, "account browsers not trusted by default (approval on)");
    }

    #[test]
    fn config_without_bind_scope_deserializes_to_loopback() {
        let legacy = r#"{"enabled":true,"port":4377,"require_approval":false}"#;
        let cfg: WebRemoteConfig = serde_json::from_str(legacy).unwrap();
        assert_eq!(cfg.bind_scope, BIND_SCOPE_LOOPBACK);
        assert!(cfg.enabled);
    }

    #[test]
    fn config_without_account_fields_deserializes_to_defaults() {
        // A config persisted before account mode existed must load with account
        // mode off and approval on, never fail — `#[serde(default)]`.
        let legacy = r#"{"enabled":true,"port":4377,"require_approval":false,"bind_scope":"all"}"#;
        let cfg: WebRemoteConfig = serde_json::from_str(legacy).unwrap();
        assert!(!cfg.account_mode_enabled);
        assert!(!cfg.trust_account_browsers);
        assert!(!cfg.relay_mode_enabled, "legacy config loads relay mode off");
    }

    #[test]
    fn mark_disabled_turns_the_switch_off() {
        let mut cfg = WebRemoteConfig {
            enabled: true,
            ..WebRemoteConfig::default()
        };
        mark_disabled(&mut cfg);
        assert!(!cfg.enabled, "disable clears the master switch");
    }

    #[test]
    fn account_config_roundtrips_through_json() {
        let cfg = WebRemoteConfig {
            account_mode_enabled: true,
            trust_account_browsers: true,
            relay_mode_enabled: true,
            ..WebRemoteConfig::default()
        };
        let back: WebRemoteConfig =
            serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
        assert!(back.account_mode_enabled);
        assert!(back.trust_account_browsers);
        assert!(back.relay_mode_enabled, "relay mode round-trips through JSON");
    }

    #[test]
    fn account_session_approval_follows_trust_opt_out() {
        let mut cfg = WebRemoteConfig {
            require_approval: false,
            ..WebRemoteConfig::default()
        };
        assert!(
            !account_session_approved(&cfg),
            "account session pends by default despite require_approval=off"
        );
        cfg.trust_account_browsers = true;
        assert!(account_session_approved(&cfg));
    }

    #[test]
    fn status_serializes_in_snake_case() {
        let status = WebRemoteStatus {
            enabled: true,
            running: false,
            lan_enabled: true,
            port: DEFAULT_PORT,
            require_approval: false,
            bind_scope: BIND_SCOPE_TAILSCALE.to_string(),
            active_connections: 3,
            connected_sessions: 2,
            sessions: vec![],
            update_available: true,
            update_version: Some("1.2.3".to_string()),
            account_mode_enabled: true,
            trust_account_browsers: false,
            account_signed_in: true,
            relay_mode_enabled: true,
            iroh_node_id: Some("node".to_string()),
            device_registered: false,
            device_id: None,
            bind_error: Some("No Tailscale address found".to_string()),
            relay_running: true,
            registration_error: Some("device registration returned 503".to_string()),
        };
        let v = serde_json::to_value(&status).unwrap();
        for (key, expected) in [
            ("account_mode_enabled", serde_json::json!(true)),
            ("trust_account_browsers", serde_json::json!(false)),
            ("account_signed_in", serde_json::json!(true)),
            ("bind_scope", serde_json::json!("tailscale")),
            ("lan_enabled", serde_json::json!(true)),
            ("bind_error", serde_json::json!("No Tailscale address found")),
            ("relay_running", serde_json::json!(true)),
            ("registration_error", serde_json::json!("device registration returned 503")),
            ("active_connections", serde_json::json!(3)),
            ("connected_sessions", serde_json::json!(2)),
            ("update_available", serde_json::json!(true)),
            ("update_version", serde_json::json!("1.2.3")),
        ] {
            assert_eq!(v[key], expected, "{key}");
        }
        for camel in ["accountModeEnabled", "bindScope", "bindError", "connectedSessions", "updateAvailable"] {
            assert!(v.get(camel).is_none(), "no camelCase leakage: {camel}");
        }
    }

    #[test]
    fn bind_scope_all_and_loopback_bind_one_address_and_unknown_fails_closed() {
        let addrs = bind_addrs_from(BIND_SCOPE_ALL, 4377, vec![]).unwrap();
        assert_eq!(addrs, vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 4377)]);
        let addrs = bind_addrs_from(BIND_SCOPE_LOOPBACK, 4377, vec![]).unwrap();
        assert_eq!(addrs, vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 4377)]);
        assert!(bind_addrs_from("wat", 4377, vec![]).is_err());
    }

    #[test]
    fn endpoint_list_only_advertises_bound_scope() {
        let endpoint = |kind: &str| {
            let host = match kind {
                "loopback" => "127.0.0.1",
                "lan" => "192.168.1.5",
                "public" => "203.0.114.9",
                "tailnet" => "100.64.0.1",
                "magicdns" => "box.ts.net",
                _ => unreachable!(),
            };
            endpoints::Endpoint {
                kind: kind.to_string(),
                group: kind.to_string(),
                host: host.to_string(),
                port: DEFAULT_PORT,
                url: format!("http://{host}:{}", DEFAULT_PORT),
                secure: kind == "loopback",
                recommended: false,
                label: kind.to_string(),
            }
        };
        let all = vec![endpoint("loopback"), endpoint("lan"), endpoint("public"), endpoint("tailnet"), endpoint("magicdns")];
        let kinds = |scope| filter_endpoints_for_scope(all.clone(), scope)
            .into_iter()
            .map(|e| e.kind)
            .collect::<Vec<_>>();
        assert_eq!(kinds(BIND_SCOPE_LOOPBACK), ["loopback"]);
        assert_eq!(kinds(BIND_SCOPE_TAILSCALE), ["loopback", "tailnet", "magicdns"]);
        assert_eq!(kinds(BIND_SCOPE_ALL), ["loopback", "lan", "public", "tailnet", "magicdns"]);
        assert_eq!(kinds("unknown"), ["loopback"]);
    }

    #[test]
    fn all_scope_omits_ipv6_and_recommends_a_reachable_ipv4_address() {
        let endpoint = |kind: &str, group: &str, host: &str, recommended: bool| endpoints::Endpoint {
            kind: kind.into(),
            group: group.into(),
            host: host.into(),
            port: DEFAULT_PORT,
            url: format!("http://{host}:{DEFAULT_PORT}"),
            secure: kind == "loopback",
            recommended,
            label: String::new(),
        };
        let candidates = vec![
            endpoint("loopback", "this_device", "127.0.0.1", false),
            endpoint("public", "public_internet", "2001:db8::1", true),
            endpoint("tailnet", "tailscale", "fd7a::1", false),
            endpoint("magicdns", "tailscale", "box.ts.net", false),
            endpoint("lan", "local_network", "192.168.1.5", false),
        ];
        let all = filter_endpoints_for_scope(candidates.clone(), BIND_SCOPE_ALL);
        assert_eq!(
            all.iter().map(|e| e.host.as_str()).collect::<Vec<_>>(),
            ["127.0.0.1", "192.168.1.5"]
        );
        assert_eq!(
            all.iter()
                .filter(|e| e.recommended)
                .map(|e| e.host.as_str())
                .collect::<Vec<_>>(),
            ["192.168.1.5"]
        );

        let tailnet = filter_endpoints_for_scope(candidates, BIND_SCOPE_TAILSCALE);
        assert!(tailnet.iter().any(|e| e.host == "fd7a::1"));
    }

    #[test]
    fn bind_scope_tailscale_without_address_fails_and_never_falls_back() {
        let err = bind_addrs_from(BIND_SCOPE_TAILSCALE, 4377, vec![]).unwrap_err();
        assert!(err.contains("No Tailscale address found"), "clear error: {err}");
    }

    #[test]
    fn bind_scope_tailscale_binds_tailnet_plus_loopback() {
        let tailnet: IpAddr = "100.101.102.103".parse().unwrap();
        let addrs = bind_addrs_from(BIND_SCOPE_TAILSCALE, 4377, vec![tailnet]).unwrap();
        assert!(addrs.contains(&SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 4377)));
        assert!(addrs.contains(&SocketAddr::new(tailnet, 4377)));
        assert_eq!(addrs.len(), 2, "exactly loopback + the one tailnet address");
    }

    #[test]
    fn control_pair_errors_when_disabled() {
        let shared = Arc::new(Shared::default());
        let err = control_pair_from(&shared, None).unwrap_err();
        assert!(
            err.contains("Remote access is not enabled"),
            "clear error: {err}"
        );
        assert_eq!(shared.pairing.live_count(), 0, "no token minted on the error path");
    }

    #[test]
    fn control_pair_when_enabled_mints_a_usable_single_use_token() {
        let shared = Arc::new(Shared::default());
        {
            let mut cfg = shared.config.lock().unwrap();
            cfg.enabled = true;
            cfg.lan_enabled = true;
        }

        let res = control_pair_from(&shared, Some("Phone".to_string())).unwrap();
        assert!(res.pairing_url.starts_with("http://"), "url: {}", res.pairing_url);
        assert!(
            res.pairing_url.ends_with(&format!("/#pair={}", res.token)),
            "url embeds the token: {}",
            res.pairing_url
        );
        assert_eq!(res.port, DEFAULT_PORT);

        let first = shared.pairing.consume_named(&res.token);
        assert!(first.consumed, "minted token pairs successfully");
        assert_eq!(
            first.suggested_name.as_deref(),
            Some("Phone"),
            "the --name label rides along as the fallback device name"
        );
        assert!(
            !shared.pairing.consume(&res.token),
            "token is single-use — a second pair attempt fails"
        );
    }

    #[test]
    fn control_pair_refuses_while_the_listener_failed_to_bind() {
        let shared = Arc::new(Shared::default());
        {
            let mut cfg = shared.config.lock().unwrap();
            cfg.enabled = true;
            cfg.lan_enabled = true;
        }
        *shared.bind_error.lock().unwrap() = Some("Address already in use".to_string());
        let err = control_pair_from(&shared, None).unwrap_err();
        assert!(err.contains("isn't listening"), "clear error: {err}");
        assert!(err.contains("Address already in use"), "names the cause: {err}");
        assert_eq!(shared.pairing.live_count(), 0, "no token minted on the error path");
    }

    #[test]
    fn relay_is_wanted_whenever_enabled_with_relay_mode_regardless_of_the_listener() {
        let mut cfg = WebRemoteConfig {
            enabled: true,
            relay_mode_enabled: true,
            ..WebRemoteConfig::default()
        };
        assert!(relay_wanted(&cfg));
        cfg.relay_mode_enabled = false;
        assert!(!relay_wanted(&cfg), "relay mode off → no relay");
        cfg.relay_mode_enabled = true;
        cfg.enabled = false;
        assert!(!relay_wanted(&cfg), "the master switch still kills every transport");
    }

    #[test]
    fn bind_retry_backs_off_then_holds_at_a_minute() {
        assert_eq!(bind_retry_delay(0), std::time::Duration::from_secs(2));
        assert_eq!(bind_retry_delay(1), std::time::Duration::from_secs(5));
        assert_eq!(bind_retry_delay(4), std::time::Duration::from_secs(60));
        assert_eq!(bind_retry_delay(1000), std::time::Duration::from_secs(60));
    }

    #[test]
    fn apply_enable_request_flips_on_and_persists_scope_and_port() {
        let mut cfg = WebRemoteConfig::default();
        assert!(!cfg.enabled);
        apply_enable_request(
            &mut cfg,
            Some(BIND_SCOPE_LOOPBACK.to_string()),
            Some(5000),
        )
        .unwrap();
        assert!(cfg.enabled, "enable flips the master switch on");
        assert_eq!(cfg.bind_scope, BIND_SCOPE_LOOPBACK);
        assert_eq!(cfg.port, 5000);
    }

    #[test]
    fn all_interfaces_requires_an_explicit_selection_and_survives_restart() {
        let db = crate::database::DatabaseStore::new_in_memory();
        let mut cfg = load_config_from_db(&db);
        apply_enable_request(&mut cfg, Some(BIND_SCOPE_ALL.to_string()), None).unwrap();
        assert!(cfg.allow_insecure_all_interfaces);
        save_config_to_db(&db, &cfg).unwrap();
        let restored = load_config_from_db(&db);
        assert_eq!(restored.bind_scope, BIND_SCOPE_ALL);
        assert!(restored.allow_insecure_all_interfaces);

        apply_enable_request(&mut cfg, Some(BIND_SCOPE_LOOPBACK.to_string()), None).unwrap();
        assert!(!cfg.allow_insecure_all_interfaces);
    }

    #[test]
    fn apply_enable_request_without_flags_keeps_current_scope_and_port() {
        let mut cfg = WebRemoteConfig {
            port: 4400,
            bind_scope: BIND_SCOPE_TAILSCALE.to_string(),
            ..WebRemoteConfig::default()
        };
        apply_enable_request(&mut cfg, None, None).unwrap();
        assert!(cfg.enabled);
        assert_eq!(cfg.port, 4400, "port unchanged when no --port given");
        assert_eq!(cfg.bind_scope, BIND_SCOPE_TAILSCALE, "scope unchanged");
    }

    #[test]
    fn apply_enable_request_rejects_unknown_scope_and_leaves_config_untouched() {
        let mut cfg = WebRemoteConfig::default();
        let err = apply_enable_request(&mut cfg, Some("wat".to_string()), None).unwrap_err();
        assert!(err.contains("Unknown access scope"), "clear error: {err}");
        assert!(!cfg.enabled, "an invalid request never flips enable on");
        assert_eq!(cfg.bind_scope, BIND_SCOPE_LOOPBACK);
    }

    #[test]
    fn enable_requesting_tailscale_without_tailnet_would_fail_to_bind() {
        let mut cfg = WebRemoteConfig::default();
        apply_enable_request(&mut cfg, Some(BIND_SCOPE_TAILSCALE.to_string()), None).unwrap();
        assert_eq!(cfg.bind_scope, BIND_SCOPE_TAILSCALE);
        let err = bind_addrs_from(&cfg.bind_scope, cfg.port, vec![]).unwrap_err();
        assert!(
            err.contains("No Tailscale address found"),
            "enable propagates the bind error: {err}"
        );
    }

    #[test]
    fn enable_scope_strings_parse_as_valid_bind_scopes() {
        assert!(is_valid_bind_scope(BIND_SCOPE_ALL));
        assert!(is_valid_bind_scope(BIND_SCOPE_TAILSCALE));
        assert!(is_valid_bind_scope(BIND_SCOPE_LOOPBACK));
        assert!(!is_valid_bind_scope("wan"));
        assert!(!is_valid_bind_scope(""));
    }

    fn seed_connect_config(db: &crate::database::DatabaseStore) {
        update_config_headless(db, |cfg| {
            cfg.enabled = true;
            cfg.port = 4399;
            cfg.bind_scope = BIND_SCOPE_LOOPBACK.to_string();
            cfg.relay_mode_enabled = true;
            Ok(())
        })
        .expect("seed config");
    }

    #[test]
    fn legacy_all_interfaces_config_loads_on_loopback() {
        let db = crate::database::DatabaseStore::new_in_memory();
        db.set_setting(
            CONFIG_KEY,
            r#"{"enabled":true,"lan_enabled":true,"port":4377,"require_approval":false,"bind_scope":"all"}"#,
        ).unwrap();
        let cfg = load_config_from_db(&db);
        assert_eq!(cfg.bind_scope, BIND_SCOPE_LOOPBACK);
        assert!(!cfg.allow_insecure_all_interfaces);
        assert!(cfg.enabled && cfg.lan_enabled);
        let shared = Arc::new(Shared::default());
        hydrate_config_from(&shared, &db);
        assert_eq!(shared.config.lock().unwrap().bind_scope, BIND_SCOPE_LOOPBACK);
    }

    #[test]
    fn enable_after_hydration_leaves_untouched_fields_alone() {
        let db = crate::database::DatabaseStore::new_in_memory();
        seed_connect_config(&db);

        let shared = Arc::new(Shared::default());
        assert!(
            !shared.config.lock().unwrap().relay_mode_enabled,
            "precondition: the pre-boot in-memory config knows nothing"
        );

        hydrate_config_from(&shared, &db);
        shared.config.lock().unwrap().enabled = true;
        let live = shared.config.lock().unwrap().clone();
        save_config_to_db(&db, &live).unwrap();

        let back = load_config_from_db(&db);
        assert!(back.enabled, "the field the caller did change is written");
        assert!(
            back.relay_mode_enabled,
            "a field the caller never touched must survive the write-back"
        );
        assert_eq!(back.port, 4399, "so must the port");
        assert_eq!(back.bind_scope, BIND_SCOPE_LOOPBACK);
    }

    #[test]
    fn hydration_runs_once_and_never_overwrites_live_state() {
        let db = crate::database::DatabaseStore::new_in_memory();
        seed_connect_config(&db);

        let shared = Arc::new(Shared::default());
        hydrate_config_from(&shared, &db);
        assert_eq!(shared.config.lock().unwrap().port, 4399);

        shared.config.lock().unwrap().port = 5000;
        hydrate_config_from(&shared, &db);
        assert_eq!(
            shared.config.lock().unwrap().port,
            5000,
            "a second hydrate must be a no-op"
        );
    }

    #[test]
    fn hydration_of_an_unconfigured_machine_yields_the_defaults() {
        let db = crate::database::DatabaseStore::new_in_memory();
        let shared = Arc::new(Shared::default());
        hydrate_config_from(&shared, &db);
        let cfg = shared.config.lock().unwrap().clone();
        assert!(!cfg.enabled);
        assert_eq!(cfg.port, DEFAULT_PORT);
        assert_eq!(cfg.bind_scope, BIND_SCOPE_LOOPBACK);
        assert!(!cfg.relay_mode_enabled);
    }

    /// A [`TransportDriver`] that records calls and fails the LAN start on
    /// request, so the reconcile rules are checked without binding sockets or
    /// an iroh endpoint.
    #[derive(Default)]
    struct ScriptedDriver {
        lan_fails_with: Option<String>,
        calls: Mutex<Vec<&'static str>>,
    }

    impl ScriptedDriver {
        fn calls(&self) -> Vec<&'static str> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl TransportDriver for ScriptedDriver {
        async fn start_lan(&self) -> Result<(), String> {
            self.calls.lock().unwrap().push("start_lan");
            self.lan_fails_with.clone().map_or(Ok(()), Err)
        }
        fn stop_lan(&self) {
            self.calls.lock().unwrap().push("stop_lan");
        }
        async fn start_relay(&self) -> Result<RelaySync, String> {
            self.calls.lock().unwrap().push("start_relay");
            Ok(RelaySync::Started { accepting: true })
        }
        async fn stop_relay(&self) -> Result<RelaySync, String> {
            self.calls.lock().unwrap().push("stop_relay");
            Ok(RelaySync::Stopped)
        }
    }

    fn shared_with(cfg: WebRemoteConfig) -> Shared {
        let shared = Shared::default();
        *shared.config.lock().unwrap() = cfg;
        shared
    }

    fn saved_ok(_: &WebRemoteConfig) -> Result<(), String> {
        Ok(())
    }


    #[tokio::test]
    async fn a_change_whose_save_fails_is_not_made() {
        let off = WebRemoteConfig {
            enabled: true,
            lan_enabled: false,
            lan_explicitly_disabled: true,
            relay_mode_enabled: false,
            ..WebRemoteConfig::default()
        };
        let shared = shared_with(off.clone());
        let driver = ScriptedDriver::default();
        let disk_full = |_: &WebRemoteConfig| -> Result<(), String> { Err("disk full".into()) };
        let error = live_connect_with(&shared, &driver, disk_full, disk_full, false, None, None).await.unwrap_err();
        assert!(error.contains("disk full"), "{error}");
        let cfg = shared.config.lock().unwrap().clone();
        assert!(!cfg.relay_mode_enabled, "relay was not switched on in memory");
        assert_eq!(serde_json::to_value(&cfg).unwrap(), serde_json::to_value(&off).unwrap(), "nothing changed");
        assert!(driver.calls().is_empty(), "no transport was started on an unsaved change");

        let dir = tempfile::tempdir().unwrap();
        let db = crate::database::init_test_file_database(&dir.path().join("codemux.db"));
        db.set_setting(CONFIG_KEY, "{}").unwrap();
        db.execute_batch_for_test(
            "CREATE TEMP TRIGGER fail_remote_settings BEFORE UPDATE ON settings
             WHEN NEW.key = 'web_remote.config' BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        );
        let revision = db.auth_session_revision().unwrap();
        let prepared = crate::auth::cli_login::PreparedConnectSignIn::from_request(serde_json::json!({
            "revision": revision,
            "token": "new-sign-in",
            "expires_at": "2099-01-01T00:00:00Z",
            "user": {"id": "u1", "email": "owner@example.com", "name": null, "image": null},
        }))
        .unwrap();
        let shared = shared_with(off.clone());
        let driver = ScriptedDriver::default();
        let error = live_connect_with(&shared, &driver, saved_ok, |cfg: &WebRemoteConfig| {
            let value = serde_json::to_string(cfg).unwrap();
            crate::auth::cli_login::commit_connect_sign_in_with_setting(&db, prepared, (CONFIG_KEY, &value))
        }, false, None, None)
        .await
        .unwrap_err();
        assert!(error.contains("injected"), "{error}");
        assert!(crate::auth::load_token(&db).is_none(), "the session rolled back");
        assert_eq!(db.auth_session_revision().unwrap(), revision, "and so did its revision");
        assert_eq!(db.get_setting(CONFIG_KEY).as_deref(), Some("{}"), "the settings row is unchanged");
        assert!(!shared.config.lock().unwrap().relay_mode_enabled, "nothing became live");
        assert!(driver.calls().is_empty(), "no transport was started");

        let wrote = std::cell::Cell::new(false);
        let unchanged = commit_checked(&shared, |_| { wrote.set(true); Ok(()) }, |_| Ok(((), false)));
        assert!(unchanged.is_ok() && !wrote.get());
    }

    struct PausingDriver {
        calls: Mutex<Vec<&'static str>>,
        relay_started: tokio::sync::Notify,
        release_relay: tokio::sync::Notify,
    }

    impl TransportDriver for PausingDriver {
        async fn start_lan(&self) -> Result<(), String> {
            self.calls.lock().unwrap().push("start_lan");
            Ok(())
        }
        fn stop_lan(&self) {
            self.calls.lock().unwrap().push("stop_lan");
        }
        async fn start_relay(&self) -> Result<RelaySync, String> {
            self.calls.lock().unwrap().push("start_relay");
            self.relay_started.notify_one();
            self.release_relay.notified().await;
            Ok(RelaySync::Started { accepting: true })
        }
        async fn stop_relay(&self) -> Result<RelaySync, String> {
            self.calls.lock().unwrap().push("stop_relay");
            Ok(RelaySync::Stopped)
        }
    }

    #[tokio::test]
    async fn live_connect_does_not_undo_a_lan_off_change_made_while_the_relay_starts() {
        let shared = shared_with(WebRemoteConfig {
            enabled: true,
            lan_enabled: true,
            relay_mode_enabled: false,
            ..WebRemoteConfig::default()
        });
        let driver = PausingDriver {
            calls: Mutex::new(Vec::new()),
            relay_started: tokio::sync::Notify::new(),
            release_relay: tokio::sync::Notify::new(),
        };
        let settings = async {
            driver.relay_started.notified().await;
            apply_config_change(&mut shared.config.lock().unwrap(), ConfigChange {
                lan_enabled: Some(false),
                ..ConfigChange::default()
            });
            driver.stop_lan();
            driver.release_relay.notify_one();
        };
        let (connected, ()) = tokio::join!(live_connect_with(&shared, &driver, saved_ok, saved_ok, false, None, None), settings);
        connected.unwrap();

        let cfg = shared.config.lock().unwrap().clone();
        assert!(cfg.relay_mode_enabled, "connect turned the relay on");
        assert!(!cfg.lan_enabled && cfg.lan_explicitly_disabled, "the later LAN-off choice stands: {cfg:?}");
        let calls = driver.calls.lock().unwrap().clone();
        assert_eq!(calls, vec!["start_lan", "start_relay", "stop_lan"], "nothing reopened the listener");
    }

    #[tokio::test]
    async fn live_connect_decides_lan_on_the_saved_switches() {
        let off = || shared_with(WebRemoteConfig {
            enabled: true,
            lan_enabled: false,
            lan_explicitly_disabled: true,
            relay_mode_enabled: false,
            ..WebRemoteConfig::default()
        });
        let shared = off();
        let driver = ScriptedDriver::default();
        let saved = std::cell::Cell::new(false);
        live_connect_with(&shared, &driver, saved_ok, |_: &WebRemoteConfig| { saved.set(true); Ok(()) }, false, None, None).await.unwrap();
        assert!(saved.get(), "the decision is persisted before the transports follow");
        let cfg = shared.config.lock().unwrap().clone();
        assert!(cfg.relay_mode_enabled && !cfg.lan_enabled && cfg.lan_explicitly_disabled, "{cfg:?}");
        assert_eq!(driver.calls(), vec!["stop_lan", "start_relay"]);
        let shared = off();
        let driver = ScriptedDriver::default();
        live_connect_with(&shared, &driver, saved_ok, saved_ok, false, None, Some(4399)).await.unwrap();
        let cfg = shared.config.lock().unwrap().clone();
        assert!(cfg.lan_enabled && !cfg.lan_explicitly_disabled && cfg.port == 4399, "{cfg:?}");
        assert_eq!(driver.calls(), vec!["start_lan", "start_relay"]);
        let shared = off();
        let error = live_connect_with(&shared, &ScriptedDriver::default(), saved_ok, |_: &WebRemoteConfig| -> Result<(), String> { panic!("nothing is saved") }, false, Some("moon".into()), None).await;
        assert!(error.is_err());
        assert!(!shared.config.lock().unwrap().relay_mode_enabled);
    }

    struct TakenPortDriver<'a> {
        shared: &'a Shared,
        taken: u16,
        calls: Mutex<Vec<String>>,
    }

    impl TransportDriver for TakenPortDriver<'_> {
        async fn start_lan(&self) -> Result<(), String> {
            let port = self.shared.config.lock().unwrap().port;
            self.calls.lock().unwrap().push(format!("start_lan {port}"));
            if port == self.taken { Err(format!("bind 127.0.0.1:{port}: Address already in use")) } else { Ok(()) }
        }
        fn stop_lan(&self) {
            self.calls.lock().unwrap().push("stop_lan".into());
        }
        async fn start_relay(&self) -> Result<RelaySync, String> {
            self.calls.lock().unwrap().push("start_relay".into());
            Ok(RelaySync::Started { accepting: true })
        }
        async fn stop_relay(&self) -> Result<RelaySync, String> {
            self.calls.lock().unwrap().push("stop_relay".into());
            Ok(RelaySync::Stopped)
        }
    }

    #[tokio::test]
    async fn a_failed_live_rebind_keeps_the_working_listener_and_says_why() {
        let running = || shared_with(WebRemoteConfig {
            enabled: true,
            lan_enabled: true,
            relay_mode_enabled: false,
            port: 4377,
            ..WebRemoteConfig::default()
        });
        let shared = running();
        let driver = TakenPortDriver { shared: &shared, taken: 4399, calls: Mutex::new(Vec::new()) };
        let saves = std::cell::Cell::new(0);
        let error = live_connect_with(&shared, &driver, |_: &WebRemoteConfig| { saves.set(saves.get() + 1); Ok(()) }, |_: &WebRemoteConfig| { saves.set(saves.get() + 1); Ok(()) }, true, None, Some(4399))
            .await
            .unwrap_err();
        assert!(error.contains("4399") && error.contains("stays on port 4377"), "{error}");
        let cfg = shared.config.lock().unwrap().clone();
        assert_eq!(cfg.port, 4377, "the last working address is kept");
        assert!(cfg.relay_mode_enabled && cfg.lan_enabled, "relay stays on: {cfg:?}");
        assert_eq!(saves.get(), 2, "the restore is saved too");
        assert_eq!(*driver.calls.lock().unwrap(), ["stop_lan", "start_lan 4399", "start_relay", "start_lan 4377"]);

        let shared = running();
        struct MovedMeanwhile<'a>(TakenPortDriver<'a>);
        impl TransportDriver for MovedMeanwhile<'_> {
            async fn start_lan(&self) -> Result<(), String> {
                let result = self.0.start_lan().await;
                self.0.shared.config.lock().unwrap().port = 4500;
                result
            }
            fn stop_lan(&self) { self.0.stop_lan() }
            async fn start_relay(&self) -> Result<RelaySync, String> { self.0.start_relay().await }
            async fn stop_relay(&self) -> Result<RelaySync, String> { self.0.stop_relay().await }
        }
        let driver = MovedMeanwhile(TakenPortDriver { shared: &shared, taken: 4399, calls: Mutex::new(Vec::new()) });
        let error = live_connect_with(&shared, &driver, saved_ok, saved_ok, true, None, Some(4399)).await.unwrap_err();
        assert!(error.contains("changed again meanwhile"), "{error}");
        assert_eq!(shared.config.lock().unwrap().port, 4500);
    }

    #[tokio::test]
    async fn a_failed_rebind_saves_the_old_address_when_both_transports_are_turned_off() {
        let shared = shared_with(WebRemoteConfig {
            enabled: true,
            lan_enabled: true,
            relay_mode_enabled: false,
            port: 4377,
            ..WebRemoteConfig::default()
        });
        struct OffMeanwhile<'a>(TakenPortDriver<'a>);
        impl TransportDriver for OffMeanwhile<'_> {
            async fn start_lan(&self) -> Result<(), String> {
                let result = self.0.start_lan().await;
                apply_config_change(&mut self.0.shared.config.lock().unwrap(), ConfigChange {
                    lan_enabled: Some(false),
                    relay_mode_enabled: Some(false),
                    ..ConfigChange::default()
                });
                result
            }
            fn stop_lan(&self) { self.0.stop_lan() }
            async fn start_relay(&self) -> Result<RelaySync, String> { self.0.stop_relay().await }
            async fn stop_relay(&self) -> Result<RelaySync, String> { self.0.stop_relay().await }
        }
        let driver = OffMeanwhile(TakenPortDriver { shared: &shared, taken: 4399, calls: Mutex::new(Vec::new()) });
        let saved = Mutex::new(Vec::new());
        let error = live_connect_with(&shared, &driver, |cfg: &WebRemoteConfig| { saved.lock().unwrap().push(cfg.clone()); Ok(()) }, |cfg: &WebRemoteConfig| { saved.lock().unwrap().push(cfg.clone()); Ok(()) }, true, None, Some(4399))
            .await
            .unwrap_err();
        assert!(error.contains("Port 4377 is kept") && error.contains("stays off"), "{error}");
        assert!(error.starts_with("The network listener could not move to port 4399:"), "{error}");
        let saved = saved.lock().unwrap();
        let last = saved.last().expect("the rollback was saved");
        assert_eq!(last.port, 4377, "the failed address is not left on disk");
        assert!(!last.lan_enabled && last.lan_explicitly_disabled, "the LAN-off choice is saved too: {last:?}");
        assert!(!last.relay_mode_enabled, "the relay-off choice is saved too: {last:?}");
        assert_eq!(saved.len(), 2);
        assert_eq!(desired_transports(&shared.config.lock().unwrap()), (false, false));
        assert_eq!(*driver.0.calls.lock().unwrap(), ["stop_lan", "start_lan 4399", "stop_relay"], "the listener was not restarted");
    }

    #[test]
    fn nothing_saves_over_an_accepted_stop() {
        let shared = std::sync::Arc::new(shared_with(WebRemoteConfig {
            enabled: true,
            lan_enabled: true,
            relay_mode_enabled: true,
            ..WebRemoteConfig::default()
        }));
        let disk = std::sync::Arc::new(Mutex::new(Vec::<WebRemoteConfig>::new()));
        let record = |disk: &std::sync::Arc<Mutex<Vec<WebRemoteConfig>>>| {
            let disk = disk.clone();
            move |cfg: &WebRemoteConfig| -> Result<(), String> {
                disk.lock().unwrap().push(cfg.clone());
                Ok(())
            }
        };
        let (changed, resume) = (std::sync::mpsc::channel::<()>(), std::sync::mpsc::channel::<()>());
        let settings = {
            let (shared, disk) = (shared.clone(), disk.clone());
            let (changed, resume) = (changed.0, resume.1);
            std::thread::spawn(move || {
                apply_config_change(&mut shared.config.lock().unwrap(), ConfigChange {
                    relay_mode_enabled: Some(true),
                    lan_enabled: Some(true),
                    ..ConfigChange::default()
                });
                changed.send(()).unwrap();
                resume.recv().unwrap();
                save_snapshot(&shared, |cfg| disk.lock().unwrap().push(cfg.clone()));
            })
        };
        changed.1.recv().unwrap();
        commit_checked_then(&shared, record(&disk), |cfg| {
            connect::apply_managed_disconnect_request(cfg);
            Ok(((), true))
        }, true)
        .unwrap();
        resume.0.send(()).unwrap();
        settings.join().unwrap();

        let connect = commit_checked(&shared, record(&disk), |cfg| {
            connect::apply_connect_request(cfg, None, None)?;
            Ok(((), true))
        });
        assert_eq!(connect.unwrap_err(), STOPPING);
        assert_eq!(ensure_not_stopping(&shared).unwrap_err(), STOPPING);

        let disk = disk.lock().unwrap();
        assert_eq!(disk.len(), 1, "only the stop's off state was written: {disk:?}");
        assert!(!disk[0].relay_mode_enabled && !disk[0].lan_enabled && disk[0].lan_explicitly_disabled);
    }

    #[tokio::test]
    async fn a_connect_reaching_its_change_after_the_stop_does_nothing() {
        let shared = shared_with(WebRemoteConfig { enabled: true, ..WebRemoteConfig::default() });
        commit_checked_then(&shared, saved_ok, |cfg| {
            connect::apply_managed_disconnect_request(cfg);
            Ok(((), true))
        }, true)
        .unwrap();
        let driver = ScriptedDriver::default();
        let error = live_connect_with(&shared, &driver, saved_ok, |_: &WebRemoteConfig| -> Result<(), String> {
            panic!("no account is saved after the stop")
        }, false, None, None)
        .await
        .unwrap_err();
        assert_eq!(error, STOPPING);
        assert!(!shared.config.lock().unwrap().relay_mode_enabled);
        assert!(driver.calls().is_empty(), "nothing was started");
        assert!(live_config(&shared).is_err());
    }

    #[test]
    fn a_failed_off_save_leaves_the_settings_changeable() {
        let shared = shared_with(WebRemoteConfig { enabled: true, relay_mode_enabled: true, ..WebRemoteConfig::default() });
        let failed = commit_checked_then(&shared, |_| Err("disk full".into()), |cfg| {
            connect::apply_managed_disconnect_request(cfg);
            Ok(((), true))
        }, true);
        assert!(failed.unwrap_err().contains("disk full"));
        assert!(ensure_not_stopping(&shared).is_ok(), "the stop was not agreed to");
        assert!(shared.config.lock().unwrap().relay_mode_enabled, "nothing changed");
        let wrote = std::cell::Cell::new(false);
        save_snapshot(&shared, |_| wrote.set(true));
        assert!(wrote.get(), "later saves still work");
    }

    #[test]
    fn a_stale_save_cannot_land_over_a_newer_one() {
        let shared = std::sync::Arc::new(shared_with(WebRemoteConfig {
            enabled: true,
            lan_enabled: false,
            lan_explicitly_disabled: true,
            port: 4399,
            ..WebRemoteConfig::default()
        }));
        let disk = std::sync::Arc::new(Mutex::new(Vec::<WebRemoteConfig>::new()));
        let (snapshot_taken, resume) = (std::sync::mpsc::channel(), std::sync::mpsc::channel::<()>());
        let settings = {
            let (shared, disk) = (shared.clone(), disk.clone());
            let (taken, resume) = (snapshot_taken.0, resume.1);
            std::thread::spawn(move || {
                save_snapshot(&shared, |cfg| {
                    taken.send(()).unwrap();
                    resume.recv().unwrap();
                    disk.lock().unwrap().push(cfg.clone());
                });
            })
        };
        snapshot_taken.1.recv().unwrap();
        let rollback = {
            let (shared, disk) = (shared.clone(), disk.clone());
            std::thread::spawn(move || {
                shared.config.lock().unwrap().port = 4377;
                save_snapshot(&shared, |cfg| disk.lock().unwrap().push(cfg.clone()));
            })
        };
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(disk.lock().unwrap().is_empty(), "the rollback waits for the save already under way");
        resume.0.send(()).unwrap();
        settings.join().unwrap();
        rollback.join().unwrap();
        let disk = disk.lock().unwrap();
        let last = disk.last().unwrap();
        assert_eq!(disk.len(), 2);
        assert_eq!(last.port, 4377, "the restored address is what stays saved");
        assert!(!last.lan_enabled && last.lan_explicitly_disabled, "and so does LAN-off");
    }

    #[tokio::test]
    async fn a_listener_that_cannot_bind_is_reported_not_swallowed() {
        let shared = shared_with(WebRemoteConfig {
            enabled: false,
            lan_enabled: false,
            relay_mode_enabled: false,
            port: 4399,
            ..WebRemoteConfig::default()
        });
        let driver = TakenPortDriver { shared: &shared, taken: 4399, calls: Mutex::new(Vec::new()) };
        let error = live_connect_with(&shared, &driver, saved_ok, saved_ok, false, None, None).await.unwrap_err();
        assert!(error.starts_with("The network listener could not bind port 4399:"), "{error}");
        assert!(error.ends_with(CONNECT_SAVED_NOTE), "a post-commit error says what stays saved: {error}");
        assert!(shared.config.lock().unwrap().relay_mode_enabled);
    }

    #[tokio::test]
    async fn relay_starts_even_when_the_lan_listener_fails_to_bind() {
        let shared = shared_with(WebRemoteConfig {
            enabled: true,
            lan_enabled: true,
            relay_mode_enabled: true,
            ..WebRemoteConfig::default()
        });
        let driver = ScriptedDriver {
            lan_fails_with: Some("bind 0.0.0.0:4377: Address already in use".into()),
            ..ScriptedDriver::default()
        };

        let lan = reconcile_transports_with(&shared, &driver).await;

        assert_eq!(driver.calls(), vec!["start_lan", "start_relay"]);
        assert_eq!(lan.unwrap_err(), "bind 0.0.0.0:4377: Address already in use");
        assert!(
            shared.config.lock().unwrap().enabled,
            "reconciling never flips the kill switch off behind the user's back"
        );
    }

    #[tokio::test]
    async fn relay_only_setup_never_opens_the_lan_listener() {
        let shared = shared_with(WebRemoteConfig {
            enabled: true,
            lan_enabled: false,
            relay_mode_enabled: true,
            ..WebRemoteConfig::default()
        });
        let driver = ScriptedDriver::default();

        assert!(reconcile_transports_with(&shared, &driver).await.is_ok());

        assert_eq!(driver.calls(), vec!["stop_lan", "start_relay"]);
    }

    #[tokio::test]
    async fn the_kill_switch_stops_both_transports() {
        let shared = shared_with(WebRemoteConfig {
            enabled: false,
            lan_enabled: true,
            relay_mode_enabled: true,
            ..WebRemoteConfig::default()
        });
        let driver = ScriptedDriver::default();

        assert!(reconcile_transports_with(&shared, &driver).await.is_ok());

        assert_eq!(driver.calls(), vec!["stop_lan", "stop_relay"]);
    }

    #[test]
    fn desired_transports_follow_their_own_switch_under_the_kill_switch() {
        let cfg = |enabled, lan_enabled, relay_mode_enabled| WebRemoteConfig {
            enabled,
            lan_enabled,
            relay_mode_enabled,
            ..WebRemoteConfig::default()
        };
        assert_eq!(desired_transports(&cfg(false, true, true)), (false, false));
        assert_eq!(desired_transports(&cfg(true, true, false)), (true, false));
        assert_eq!(desired_transports(&cfg(true, false, true)), (false, true));
        assert_eq!(desired_transports(&cfg(true, true, true)), (true, true));
    }

    #[test]
    fn config_without_lan_enabled_keeps_its_listener() {
        let legacy = r#"{"enabled":true,"port":4377,"require_approval":false,"bind_scope":"all","relay_mode_enabled":true}"#;
        let cfg: WebRemoteConfig = serde_json::from_str(legacy).unwrap();
        assert!(cfg.lan_enabled);
        assert!(!cfg.lan_explicitly_disabled);
        assert!(!WebRemoteConfig::default().lan_enabled);
    }

    #[test]
    fn apply_enable_request_turns_the_lan_listener_on() {
        let mut cfg = WebRemoteConfig {
            lan_enabled: false,
            lan_explicitly_disabled: true,
            ..WebRemoteConfig::default()
        };
        apply_enable_request(&mut cfg, None, None).unwrap();
        assert!(cfg.enabled && cfg.lan_enabled);
        assert!(!cfg.lan_explicitly_disabled);
    }

    #[test]
    fn serve_and_connect_keep_an_explicit_lan_off_choice_without_lan_flags() {
        assert!(keeps_lan_disabled(true, false, false, false), "legacy relay-only is kept");
        assert!(!keeps_lan_disabled(true, false, false, true), "a --scope/--port flag opens it");
        assert!(keeps_lan_disabled(false, false, true, false), "LAN-off survives relay-off");
        assert!(!keeps_lan_disabled(false, false, true, true));
        assert!(!keeps_lan_disabled(false, false, false, false));
        assert!(!keeps_lan_disabled(true, true, false, false), "an on listener stays on");
        assert!(!keeps_lan_disabled(false, true, true, false));
    }

    #[test]
    fn control_pair_errors_when_the_lan_listener_is_off() {
        let shared = Arc::new(Shared::default());
        {
            let mut cfg = shared.config.lock().unwrap();
            cfg.enabled = true;
            cfg.lan_enabled = false;
        }
        let err = control_pair_from(&shared, None).unwrap_err();
        assert!(err.contains("On my network"), "clear error: {err}");
        assert_eq!(shared.pairing.live_count(), 0);
    }

    #[test]
    fn config_change_reports_address_changes_only() {
        let mut cfg = WebRemoteConfig::default();
        let toggles = ConfigChange {
            lan_enabled: Some(false),
            relay_mode_enabled: Some(true),
            require_approval: Some(true),
            ..ConfigChange::default()
        };
        assert!(!apply_config_change(&mut cfg, toggles), "switches never rebind");
        assert!(!cfg.lan_enabled && cfg.relay_mode_enabled && cfg.require_approval);
        assert!(cfg.lan_explicitly_disabled);

        apply_config_change(&mut cfg, ConfigChange {
            lan_enabled: Some(true),
            ..ConfigChange::default()
        });
        assert!(cfg.lan_enabled && !cfg.lan_explicitly_disabled);

        let mut legacy_relay_only = WebRemoteConfig {
            enabled: true,
            relay_mode_enabled: true,
            ..WebRemoteConfig::default()
        };
        apply_config_change(&mut legacy_relay_only, ConfigChange {
            relay_mode_enabled: Some(false),
            ..ConfigChange::default()
        });
        assert!(legacy_relay_only.lan_explicitly_disabled);

        let same_port = ConfigChange {
            port: Some(cfg.port),
            ..ConfigChange::default()
        };
        assert!(!apply_config_change(&mut cfg, same_port));

        let scope = ConfigChange {
            bind_scope: Some(BIND_SCOPE_TAILSCALE.into()),
            ..ConfigChange::default()
        };
        assert!(apply_config_change(&mut cfg, scope));
    }

    #[test]
    fn shared_channel_router_is_shared_by_clone() {
        let state = WebRemoteState::default();
        let a = state.channel_router();
        let b = state.shared().channels.clone();
        assert!(Arc::ptr_eq(&a, &b), "interceptor + dispatcher share one router");
    }

    async fn relay_app() -> (tauri::App<tauri::test::MockRuntime>, Arc<Shared>, tempfile::TempDir) {
        let (app, shared, dir) = relay_app_not_started();
        sync_relay(app.handle(), &shared).await.unwrap();
        assert!(shared.iroh.accepting(), "the relay starts");
        (app, shared, dir)
    }

    fn relay_app_not_started() -> (tauri::App<tauri::test::MockRuntime>, Arc<Shared>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::database::init_test_file_database(&dir.path().join("codemux.db"));
        update_config_headless(&db, |cfg| {
            cfg.enabled = true;
            cfg.lan_enabled = false;
            cfg.relay_mode_enabled = true;
            Ok(())
        })
        .unwrap();
        let app = tauri::test::mock_app();
        app.manage(db);
        app.manage(WebRemoteState::default());
        let shared = app.state::<WebRemoteState>().shared();
        shared.iroh.test_hooks().local_bind.store(true, Ordering::Release);
        ensure_config_hydrated(app.handle(), &shared);
        (app, shared, dir)
    }

    fn pause_teardowns(shared: &Shared) -> Arc<tokio::sync::Semaphore> {
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *shared.iroh.test_hooks().teardown_gate.lock().unwrap() = Some(gate.clone());
        gate
    }

    async fn until(what: &str, done: impl Fn() -> bool) {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !done() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting until {what}"));
    }

    fn relay_settings(enabled: bool) -> ConfigChange {
        ConfigChange { relay_mode_enabled: Some(enabled), ..ConfigChange::default() }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_second_relay_off_waits_for_a_first_stop_still_under_way() {
        let (app, shared, _dir) = relay_app().await;
        let gate = pause_teardowns(&shared);
        let settings = tokio::spawn({
            let (app, shared) = (app.handle().clone(), shared.clone());
            async move { set_config_core(&app, &shared, relay_settings(false)).await }
        });
        until("the first stop has begun", || shared.iroh.is_stopping()).await;
        let socket = tokio::spawn({
            let app = app.handle().clone();
            async move { control_set_relay(&app, false).await }
        });
        let waited = tokio::time::timeout(std::time::Duration::from_millis(300), async {
            while !socket.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(waited.is_err(), "the second stop acknowledged before the first finished");
        assert!(shared.iroh.is_stopping());

        gate.add_permits(1);
        let status = socket.await.unwrap().expect("relay off once the stop finished");
        assert!(!status.relay_running && !status.relay_mode_enabled, "{status:?}");
        assert!(shared.iroh.fully_stopped(), "stopped, not just stopping");
        settings.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_newer_relay_on_wins_over_an_older_paused_relay_off() {
        let (app, shared, _dir) = relay_app().await;
        let gate = pause_teardowns(&shared);
        let off = tokio::spawn({
            let app = app.handle().clone();
            async move { control_set_relay(&app, false).await }
        });
        until("the older stop has begun", || shared.iroh.is_stopping()).await;
        let on = tokio::spawn({
            let app = app.handle().clone();
            async move { control_set_relay(&app, true).await }
        });
        until("the newer on is saved", || shared.config.lock().unwrap().relay_mode_enabled).await;
        assert!(shared.iroh.is_stopping(), "the endpoint marked for shutdown is not reused");

        gate.add_permits(1);
        let _ = off.await.unwrap();
        let status = on.await.unwrap().expect("relay on");
        assert!(status.relay_mode_enabled && status.relay_running, "{status:?}");
        assert!(shared.iroh.accepting(), "a new endpoint runs");
        let db = app.state::<crate::database::DatabaseStore>();
        assert!(load_config_from_db(&db).relay_mode_enabled, "saved on");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_settings_and_socket_relay_toggles_end_on_the_saved_switch() {
        let (app, shared, _dir) = relay_app().await;
        for round in 0..6 {
            let mut changes = Vec::new();
            for step in 0..4 {
                let enabled = (round + step) % 2 == 0;
                let (app, shared) = (app.handle().clone(), shared.clone());
                changes.push(tokio::spawn(async move {
                    if step % 2 == 0 {
                        set_config_core(&app, &shared, relay_settings(enabled)).await.map(|_| ())
                    } else {
                        control_set_relay(&app, enabled).await.map(|_| ())
                    }
                }));
            }
            for change in changes {
                match change.await.unwrap() {
                    Ok(()) => {}
                    Err(error) => assert_eq!(error, RELAY_OFF_SUPERSEDED, "round {round}"),
                }
            }
            let saved = load_config_from_db(&app.state::<crate::database::DatabaseStore>()).relay_mode_enabled;
            assert_eq!(saved, shared.config.lock().unwrap().relay_mode_enabled, "round {round}");
            assert_eq!(shared.iroh.accepting(), saved, "round {round}: the relay follows the final saved switch");
            assert_eq!(shared.iroh.fully_stopped(), !saved, "round {round}: nothing is left stopping");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stop_past_its_deadline_is_not_accepting_and_is_neither_replaced_nor_advertised() {
        let (app, shared, _dir) = relay_app().await;
        shared.iroh.test_hooks().short_deadlines.store(true, Ordering::Release);
        let gate = pause_teardowns(&shared);
        let off = control_set_relay(app.handle(), false).await.unwrap_err();
        assert!(off.contains(iroh::RELAY_STILL_STOPPING), "{off}");
        assert!(!shared.iroh.accepting() && !shared.iroh.fully_stopped(), "stopping: neither up nor gone");
        assert!(!build_status(app.handle(), &shared).relay_running);

        let on = control_set_relay(app.handle(), true).await.expect("relay on is saved");
        assert!(on.relay_mode_enabled && !on.relay_running, "{on:?}");
        let note = connect::relay_starting_note(&serde_json::to_value(&on).unwrap());
        assert!(note.contains(iroh::PREVIOUS_RELAY_STILL_STOPPING), "{note}");
        assert!(!shared.iroh.accepting());
        let registration = shared.registration.status();
        assert!(!registration.registered, "{registration:?}");
        assert!(registration.last_error.as_deref().is_some_and(|error| error.contains(iroh::PREVIOUS_RELAY_STILL_STOPPING)), "{registration:?}");

        gate.add_permits(1);
        until("the old endpoint has closed", || !shared.iroh.is_stopping()).await;
        sync_relay(app.handle(), &shared).await.unwrap();
        assert!(shared.iroh.accepting() && build_status(app.handle(), &shared).relay_running);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn relay_shutdown_does_not_queue_behind_a_stalled_stop() {
        let (app, shared, _dir) = relay_app().await;
        shared.iroh.test_hooks().short_deadlines.store(true, Ordering::Release);
        let gate = pause_teardowns(&shared);
        let stalled = tokio::spawn({
            let app = app.handle().clone();
            async move { control_set_relay(&app, false).await }
        });
        until("the stop has stalled", || shared.iroh.is_stopping()).await;
        let mut queued: Vec<_> = (0..4)
            .map(|change| {
                let app = app.handle().clone();
                tokio::spawn(async move { control_set_relay(&app, change % 2 == 0).await })
            })
            .collect();
        queued.push(stalled);

        let started = std::time::Instant::now();
        let stopped = shutdown_relay(&shared).await;
        let took = started.elapsed();
        assert_eq!(stopped.unwrap_err(), iroh::RELAY_STILL_STOPPING, "its one wait ran out");
        assert!(took < iroh::TEST_TRANSITION_DEADLINE, "shutdown waited {took:?}, more than its one stop wait");
        let all = tokio::time::timeout(2 * iroh::TEST_TRANSITION_DEADLINE, async {
            for change in queued {
                let _ = change.await.unwrap();
            }
        })
        .await;
        assert!(all.is_ok(), "a queued change outlived its deadline");
        assert!(!shared.iroh.accepting());
        assert_eq!(sync_relay(app.handle(), &shared).await.unwrap_err(), iroh::RELAY_SHUTTING_DOWN);
        gate.add_permits(1);
        until("the stalled teardown ends", || shared.iroh.fully_stopped()).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_relay_off_is_confirmed_only_by_its_own_finished_stop() {
        let (app, shared, _dir) = relay_app().await;
        shared.iroh.test_hooks().short_deadlines.store(true, Ordering::Release);
        let gate = pause_teardowns(&shared);
        stop_relay(&shared);
        assert!(shared.iroh.is_stopping());

        let held = shared.iroh.transition().await.unwrap();
        let off = tokio::spawn({
            let app = app.handle().clone();
            async move { control_set_relay(&app, false).await }
        });
        until("the off is saved", || !shared.config.lock().unwrap().relay_mode_enabled).await;
        commit_live_config(app.handle(), |cfg| {
            apply_config_change(cfg, relay_settings(true));
            Ok(((), true))
        })
        .unwrap();
        drop(held);
        assert_eq!(off.await.unwrap().unwrap_err(), RELAY_OFF_SUPERSEDED);

        let pending = control_set_relay(app.handle(), false).await.unwrap_err();
        assert!(pending.contains(iroh::RELAY_STILL_STOPPING) || pending.contains(iroh::RELAY_BUSY), "{pending}");
        assert!(!shared.iroh.fully_stopped());

        gate.add_permits(1);
        until("the old endpoint has closed", || !shared.iroh.is_stopping()).await;
        let stopped = control_set_relay(app.handle(), false).await.expect("confirmed");
        assert!(!stopped.relay_running && shared.iroh.fully_stopped(), "{stopped:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_first_relay_start_that_times_out_is_retried_without_another_command() {
        let (app, shared, _dir) = relay_app_not_started();
        shared.iroh.test_hooks().short_deadlines.store(true, Ordering::Release);
        let held = shared.iroh.transition().await.unwrap();
        assert_eq!(sync_relay(app.handle(), &shared).await.unwrap_err(), iroh::RELAY_BUSY);
        assert!(!shared.iroh.accepting());
        let registration = shared.registration.status();
        assert!(registration.last_error.as_deref().is_some_and(|error| error.contains(iroh::RELAY_BUSY)), "{registration:?}");

        drop(held);
        until("the supervisor started the relay", || shared.iroh.accepting()).await;
        assert!(build_status(app.handle(), &shared).relay_running);
    }
}
