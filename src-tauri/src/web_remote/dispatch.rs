//! Invoke dispatch for the web-remote server.
//!
//! ## Strategy (Rust dispatch ladder, Option 1)
//!
//! A browser's `invoke(cmd, args)` frame is turned into a real
//! [`tauri::webview::InvokeRequest`] and driven through the main
//! window's webview via `WebviewWindow::on_message` — the same entry
//! point the desktop's own IPC uses. This reuses argument
//! deserialization, `State`/`AppHandle`/`Window` extraction, ACL
//! resolution, and error formatting for every one of the app's ~300
//! commands with zero per-command wiring. The `on_message` responder
//! forwards the [`InvokeResponse`] back over a oneshot; the WS task
//! awaits it and emits the id-matched `ok`/`err` frame. One tokio task
//! per invoke means responses may return out of order — exactly what
//! the protocol allows.
//!
//! ## Channels (the one thing on_message can't do for us)
//!
//! A `tauri::ipc::Channel` deserialized inside a synthesized invoke
//! would, by default, post its frames to the *desktop* webview's JS —
//! the wrong client. Tauri exposes a **channel interceptor**
//! (registered on the `Builder` in `lib.rs`) that fires for every
//! channel send with `(callback_id, index, body)`. Before dispatching,
//! we walk the invoke args and rewrite each `__CHANNEL__:<clientId>`
//! marker to a fresh **server-side** channel id, registering a route
//! `server_id → (this WS, clientId)` in [`ChannelRouter`]. When the
//! command later sends on that channel, the interceptor calls
//! [`ChannelRouter::route`], which serialises the body to the owning
//! WS as a `chan`/binary frame and returns `true` to suppress the
//! desktop delivery. This is uniform across every channel-taking
//! command (`attach_pty_output`, `attach_agent_chat_output`, …) and
//! needs no knowledge of their signatures — so it is unaffected by
//! concurrent changes to those commands' fan-out internals.
//!
//! ## Binary PTY framing
//!
//! One wrinkle: a `Channel<Vec<u8>>` is serialised by Tauri *before* the
//! interceptor sees it, so PTY bytes arrive as
//! `InvokeResponseBody::Json("[27,91,…]")` — a JSON number array roughly
//! 3.4x the size of the bytes it describes. The interceptor has no type
//! information to recover from, so the dispatcher supplies it: when it
//! rewrites a command's channel markers it already knows `cmd`, and it
//! tags the route as a raw byte stream for the commands in
//! [`is_raw_byte_stream`]. [`ChannelRouter::route`] then parses those
//! bodies back to `Vec<u8>` and emits the compact `[0x01]` binary frame
//! instead, falling back to the JSON `chan` frame if the body turns out
//! not to be a byte array. The desktop delivery path is untouched — this
//! is purely how the web transport encodes the same bytes.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::ws::Message;
use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::webview::InvokeRequest;
use tauri::{AppHandle, Manager, Runtime};

use super::server::OutboundTx;

/// The `@tauri-apps/api` `Channel` serialisation marker.
const CHANNEL_PREFIX: &str = "__CHANNEL__:";

/// Commands whose channel carries a genuine raw byte stream, so their
/// JSON-number-array bodies are worth re-encoding onto the compact `[0x01]`
/// binary frame (see the module note on binary PTY framing).
///
/// Only `attach_pty_output` qualifies: it is the app's single
/// `Channel<Vec<u8>>` command. The other channel-taking command,
/// `attach_agent_chat_output`, sends a structured `AgentChatEventPayload`
/// object — JSON is its natural encoding, not an expansion of bytes.
fn is_raw_byte_stream(cmd: &str) -> bool {
    matches!(cmd, "attach_pty_output")
}

/// Where the interceptor sends a given server-side channel's frames.
struct ChannelRoute {
    /// The callback id the browser's shim expects on its frames.
    client_cb: u32,
    /// Writer for the owning WS connection.
    out: OutboundTx,
    /// Owning connection — used to drop all of a socket's routes on close.
    conn_id: u64,
    /// Whether the owning command is one of [`is_raw_byte_stream`], i.e. its
    /// JSON bodies are byte arrays to be re-encoded as binary frames.
    raw_bytes: bool,
}

/// Maps server-allocated channel ids to their destination WS. Shared
/// between the dispatcher (which registers routes) and the channel
/// interceptor (which consumes them). One instance lives for the whole
/// app; the interceptor closure in `lib.rs` holds a clone.
#[derive(Default)]
pub struct ChannelRouter {
    routes: Mutex<HashMap<u32, ChannelRoute>>,
    next: AtomicU32,
    /// Live route count, kept in sync with `routes`. Lets the interceptor
    /// short-circuit without taking the lock when no web-remote channels
    /// are open — the desktop-only hot path (e.g. local PTY output) then
    /// pays nothing beyond one relaxed atomic load.
    active: AtomicUsize,
}

impl ChannelRouter {
    /// Allocate a fresh server-side channel id bound to a browser
    /// callback id on a specific connection. `raw_bytes` tags the route for
    /// binary re-encoding (see [`is_raw_byte_stream`]).
    fn alloc(&self, client_cb: u32, conn_id: u64, out: OutboundTx, raw_bytes: bool) -> Option<u32> {
        let mut routes = self.routes.lock().unwrap();
        // Teardown trips the close signal before removing routes. Check it
        // under the route lock so a racing invoke cannot add a route afterward.
        if out.is_closed() {
            return None;
        }
        // Start high to keep server ids clustered away from the low ids a
        // freshly booted desktop webview tends to mint first. (Collisions
        // are still only possible against a *currently live* server id and
        // are astronomically unlikely — see the module deviation note.)
        let server_cb = 0x4000_0000u32.wrapping_add(self.next.fetch_add(1, Ordering::SeqCst));
        routes.insert(
            server_cb,
            ChannelRoute {
                client_cb,
                out,
                conn_id,
                raw_bytes,
            },
        );
        self.active.store(routes.len(), Ordering::Relaxed);
        Some(server_cb)
    }

    /// Interceptor entry point. Returns `true` when `server_cb` is one of
    /// ours (frame consumed and forwarded to its WS), `false` otherwise
    /// (a genuine desktop-webview channel — let Tauri deliver it).
    pub fn route(&self, server_cb: u32, idx: usize, body: &InvokeResponseBody) -> bool {
        // Fast path: no web channels open → never ours, don't touch the lock.
        if self.active.load(Ordering::Relaxed) == 0 {
            return false;
        }
        let routes = self.routes.lock().unwrap();
        let Some(route) = routes.get(&server_cb) else {
            return false;
        };
        let msg = match body {
            // Raw channel bodies (e.g. a command that sends
            // `tauri::ipc::Response` bytes) → compact binary frame.
            InvokeResponseBody::Raw(bytes) => {
                Message::Binary(binary_channel_frame(route.client_cb, idx, bytes))
            }
            // JSON channel bodies. For a route tagged as a raw byte stream the
            // JSON is a number array Tauri produced from a `Channel<Vec<u8>>`,
            // so decode it back to bytes and ship the binary frame; anything
            // else (and any body that isn't actually a byte array) keeps the
            // JSON `chan` frame.
            InvokeResponseBody::Json(s) => route
                .raw_bytes
                .then(|| serde_json::from_str::<Vec<u8>>(s).ok())
                .flatten()
                .map(|bytes| Message::Binary(binary_channel_frame(route.client_cb, idx, &bytes)))
                .unwrap_or_else(|| json_channel_frame(route.client_cb, idx, s)),
        };
        let _ = route.out.send(msg);
        true
    }

    /// Ids of every channel currently routed to a connected browser.
    pub fn routed_ids(&self) -> std::collections::HashSet<u32> {
        self.routes.lock().unwrap().keys().copied().collect()
    }

    /// Drop every route owned by a connection. Called when its WS closes —
    /// "channels die with their WS connection".
    pub fn remove_conn(&self, conn_id: u64) {
        let mut routes = self.routes.lock().unwrap();
        routes.retain(|_, r| r.conn_id != conn_id);
        self.active.store(routes.len(), Ordering::Relaxed);
    }
}

/// The compact binary channel frame:
///   `[0x01][u32 BE callbackId][u64 BE idx][payload]`
/// Shared by both paths that emit it so the raw and re-encoded-JSON bodies are
/// framed identically (same cb/idx encoding, `idx` forwarded verbatim).
fn binary_channel_frame(client_cb: u32, idx: usize, payload: &[u8]) -> Vec<u8> {
    let mut framed = Vec::with_capacity(1 + 4 + 8 + payload.len());
    framed.push(0x01u8);
    framed.extend_from_slice(&client_cb.to_be_bytes());
    framed.extend_from_slice(&(idx as u64).to_be_bytes());
    framed.extend_from_slice(payload);
    framed
}

/// `{"t":"chan","ch":<callbackId>,"idx":<n>,"data":<json>}` from a JSON body.
fn json_channel_frame(client_cb: u32, idx: usize, body: &str) -> Message {
    let data: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let frame = json!({
        "t": "chan",
        "ch": client_cb,
        "idx": idx,
        "data": data,
    });
    Message::Text(frame.to_string())
}

/// Recursively rewrite every `__CHANNEL__:<id>` string in `value` to a
/// server-side id and register its route. Handles top-level channel args
/// and channels nested inside object/array args alike. `raw_bytes` comes from
/// [`is_raw_byte_stream`] for the command being dispatched and tags every route
/// it opens.
fn rewrite_channel_markers(
    value: &mut Value,
    router: &Arc<ChannelRouter>,
    conn_id: u64,
    out: &OutboundTx,
    raw_bytes: bool,
) {
    match value {
        Value::String(s) => {
            if let Some(rest) = s.strip_prefix(CHANNEL_PREFIX) {
                if let Ok(client_cb) = rest.parse::<u32>() {
                    if let Some(server_cb) = router.alloc(client_cb, conn_id, out.clone(), raw_bytes) {
                        *s = format!("{CHANNEL_PREFIX}{server_cb}");
                    }
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                rewrite_channel_markers(item, router, conn_id, out, raw_bytes);
            }
        }
        Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                rewrite_channel_markers(v, router, conn_id, out, raw_bytes);
            }
        }
        _ => {}
    }
}

/// Drive one invoke to completion and emit its response frame on `out`.
pub async fn dispatch_invoke<R: Runtime>(
    app: &AppHandle<R>,
    router: &Arc<ChannelRouter>,
    conn_id: u64,
    out: &OutboundTx,
    id: u64,
    cmd: String,
    mut args: Value,
) {
    if !out.can_invoke(app) {
        return;
    }
    let admission = if super::policy::affects_workspace_layout(&cmd) {
        super::serve::ShutdownAdmission::admit(app)
    } else {
        super::serve::ShutdownAdmission::check_open(app).map(|()| None)
    };
    let admission = match admission {
        Ok(admission) => admission,
        Err(error) => {
            let _ = out.send(err_text(id, error));
            return;
        }
    };
    if cmd == "plugins_platform_request" {
        let shared = app.state::<super::WebRemoteState>().shared();
        let result = match shared.connections.session_for_connection(conn_id) {
            Some(session) => {
                match (args.get("method").and_then(Value::as_str), args.get("params")) {
                    (Some(method), Some(params)) => crate::plugins::platform_transport::request(
                        app, crate::agent_control::ControlCaller::remote(session), method, params.clone(),
                    ).await,
                    _ => Err("invalid_input: Plugin request requires method and params".into()),
                }
            }
            None => Err("stale_caller: Remote connection is no longer active".into()),
        };
        let frame = match result {
            Ok(value) => Message::Text(json!({"t":"ok","id":id,"data":value}).to_string()),
            Err(error) => err_text(id,&error),
        };
        let _=out.send(frame);
        return;
    }
    // Deny before channel rewriting or native invocation.
    if cmd.starts_with("plugins_") || plugin_mcp_command(&cmd, &args) {
        let _ = out.send(err_text(id, "REMOTE_UNSUPPORTED: plugins require the desktop app"));
        return;
    }
    if cmd == "set_mcp_disabled_ids" {
        if let Some(registry) = app.try_state::<crate::mcp::registry::McpRegistry>() {
            if let Some(ids) = args.get_mut("ids").and_then(Value::as_array_mut) {
                // Remote Settings owns only non-plugin switches. A full-set
                // update must preserve desktop-only disabled registrations.
                ids.extend(
                    registry
                        .disabled_plugin_ids()
                        .await
                        .into_iter()
                        .map(Value::String),
                );
            }
        }
    }
    if cmd.starts_with("web_push_") {
        let shared = app.state::<super::WebRemoteState>().shared();
        let result = match shared.connections.session_for_connection(conn_id) {
            Some(session) => super::push::invoke(app, &session, &cmd, &args).await,
            None => Err("Remote connection is no longer active".into()),
        };
        let frame = match result {
            Ok(value) => Message::Text(json!({"t":"ok", "id":id, "data":value}).to_string()),
            Err(error) => err_text(id, &error),
        };
        let _ = out.send(frame);
        return;
    }
    // Apply the same transport policy even if the client skipped the probe.
    if cmd == "agent_secret_request_answer"
        && args.pointer("/answer/type").and_then(Value::as_str) != Some("decline")
        && !app.state::<super::WebRemoteState>().shared().connections.allows_secret_submission(conn_id)
    {
        let _ = out.send(err_text(id, "This connection cannot accept secrets. Enter the secret in the Codemux desktop app, or connect over HTTPS or the relay."));
        return;
    }
    if !super::policy::allowed(&cmd) {
        let _ = out.send(err_text(id, "web-remote: command is not allowed"));
        return;
    }
    if crate::delegation::commands::is_command(&cmd) {
        // Socket invokes are detached; conn_id alone does not revoke a job
        // already queued across disconnect. Do not mint durable authority
        // until connection-owned admission and cancellation are qualified.
        let _ = out.send(err_text(id, "REMOTE_UNSUPPORTED: delegation requires the desktop app"));
        return;
    }
    let Some(args_map) = args.as_object_mut() else {
        let _ = out.send(err_text(id, "web-remote: args must be an object"));
        return;
    };
    if let Some(reason) = super::policy::refused_flag(&cmd, args_map) {
        let _ = out.send(err_text(id, reason));
        return;
    }
    // Identity is diagnostic, never authority; the server-issued connection id
    // disambiguates even clients that supply the same label. Never log args.
    let client = args_map
        .remove("__remoteClientId")
        .and_then(|v| v.as_str().map(str::to_owned))
        .filter(|v| v.len() <= 64 && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
        .unwrap_or_else(|| "legacy".to_string());
    eprintln!("[web-remote] client={client} connection={conn_id} invoke={id} command={cmd}");
    // The bridge owns this option. A browser cannot opt back into selecting
    // the desktop workspace through a creation or pane-focus command.
    args_map.insert("select".into(), Value::Bool(false));

    // Route any channels this command opens back to *this* browser, tagging
    // them with whether this command's channel carries raw bytes.
    rewrite_channel_markers(&mut args, router, conn_id, out, is_raw_byte_stream(&cmd));

    let webview = match app.get_webview_window("main") {
        Some(w) => w,
        None => {
            let _ = out.send(err_text(id, "web-remote: main window unavailable"));
            return;
        }
    };
    // Reuse the main window's own origin so ACL resolves identically to a
    // desktop-initiated invoke of the same command.
    let url = match webview.url() {
        Ok(u) => u,
        Err(_) => {
            let _ = out.send(err_text(id, "web-remote: main window url unavailable"));
            return;
        }
    };

    let mut headers = tauri::http::HeaderMap::new();
    headers.insert(
        tauri::ipc::REMOTE_ADMISSION_HEADER,
        tauri::http::HeaderValue::from_static("1"),
    );
    if cmd == "agent_chat_send_turn" {
        headers.insert(
            "x-codemux-input-source",
            remote_input_source(&args).parse().unwrap(),
        );
    }
    let request = InvokeRequest {
        cmd: cmd.clone(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url,
        body: InvokeBody::Json(args),
        headers,
        invoke_key: app.invoke_key().to_string(),
    };

    let (tx, rx) = tokio::sync::oneshot::channel();
    // Drive on_message off the async workers: a synchronous command runs
    // inline on this blocking thread, an async command is handed to
    // Tauri's runtime and resolves the responder later. Either way the
    // oneshot carries the result back.
    let worker_app = app.clone();
    let worker_out = out.clone();
    let _ = tokio::task::spawn_blocking(move || {
        // A detached worker may have waited for a blocking slot after the
        // dispatcher admitted it. Recheck before starting native work.
        if !worker_out.can_invoke(&worker_app) {
            return;
        }
        tauri::ipc::with_remote_admission(
            move || worker_out.can_invoke(&worker_app),
            || {
                webview.on_message(
                    request,
                    Box::new(move |_webview, _cmd, response, _callback, _error| {
                        let _ = tx.send((response, admission));
                    }),
                )
            },
        );
    });

    let (response, _admission) = match rx.await {
        Ok(response) => response,
        Err(_) if out.is_closed() => return,
        Err(_) => {
            let _ = out.send(err_text(
                id,
                "web-remote: command dropped without responding",
            ));
            return;
        }
    };
    if out.is_closed() {
        return;
    }
    let frame = match response {
        InvokeResponse::Ok(body) => ok_frame(id, remote_mcp_response(&cmd, body)),
        InvokeResponse::Err(err) => err_value(id, err.0),
    };
    let _ = out.send(frame);
}

/// A remote connection can identify a phone layout, but cannot impersonate
/// the desktop transport through its input payload.
fn remote_input_source(args: &Value) -> &'static str {
    if args["input"]["input_source"] == "phone" { "phone" } else { "web" }
}

fn plugin_mcp_command(command: &str, args: &Value) -> bool {
    (matches!(
        command,
        "start_mcp_server_cmd"
            | "stop_mcp_server_cmd"
            | "restart_mcp_server_cmd"
            | "list_mcp_tools_for_server"
    ) && args
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| id.starts_with("plugin:")))
        || (command == "set_mcp_disabled_ids"
            && args
                .get("ids")
                .and_then(Value::as_array)
                .is_some_and(|ids| {
                    ids.iter()
                        .any(|id| id.as_str().is_some_and(|id| id.starts_with("plugin:")))
                }))
}

pub(super) fn plugin_mcp_row(row: &Value) -> bool {
    ["id", "serverId"].iter().any(|key| {
        row.get(key)
            .and_then(Value::as_str)
            .is_some_and(|id| id.starts_with("plugin:"))
    }) || row
        .get("sources")
        .and_then(Value::as_array)
        .is_some_and(|sources| sources.iter().any(|source| source == "plugin"))
}

/// A runtime row as paired devices see it. Approval details stay on the
/// host, where Settings or `codemux mcp-approve` can show them.
pub(super) fn redact_remote_mcp_row(row: &mut Value) {
    if let Some(status) = row.get_mut("status").and_then(Value::as_object_mut) {
        if status.get("kind").and_then(Value::as_str) == Some("needsApproval") {
            status.remove("summary");
            status.remove("fingerprint");
        }
    }
}

/// The host's redacted config still carries pass-through `raw` fields from
/// provider files. Send only fields the paired UI needs, and hide the entire
/// command rather than trying to recognize every secret-bearing argument.
fn redact_remote_mcp_config(row: &mut Value) {
    if let Some(config) = row.as_object_mut() {
        config.retain(|key, _| {
            matches!(key.as_str(), "id" | "name" | "sources" | "disabled" | "transport")
        });
        config.insert("command".into(), Value::String("[redacted]".into()));
        config.insert("args".into(), json!([]));
        config.insert("env".into(), json!({}));
    }
}

fn remote_mcp_response(command: &str, body: InvokeResponseBody) -> InvokeResponseBody {
    if matches!(
        command,
        "list_mcp_servers" | "get_mcp_runtime_status" | "prime_mcp_runtime" | "list_mcp_tools"
    ) {
        if let InvokeResponseBody::Json(ref text) = body {
            if let Ok(mut rows) = serde_json::from_str::<Vec<Value>>(text) {
                rows.retain(|row| !plugin_mcp_row(row));
                rows.iter_mut().for_each(redact_remote_mcp_row);
                if command == "list_mcp_servers" {
                    rows.retain(Value::is_object);
                    rows.iter_mut().for_each(redact_remote_mcp_config);
                }
                return InvokeResponseBody::Json(serde_json::to_string(&rows).unwrap());
            }
        }
        if command == "list_mcp_servers" {
            // A changed host response shape must not bypass the paired-device
            // allowlist and forward arbitrary provider config fields.
            return InvokeResponseBody::Json("[]".into());
        }
    }
    body
}

/// `{"t":"ok","id":…,"data":…}` from a resolved [`InvokeResponseBody`].
fn ok_frame(id: u64, body: InvokeResponseBody) -> Message {
    let data = match body {
        InvokeResponseBody::Json(s) => serde_json::from_str(&s).unwrap_or(Value::Null),
        // No app command returns a raw invoke body today; forward the bytes
        // as a JSON array so the shim can still reconstruct them if one ever
        // does. (Channel payloads — the real raw path — never come through
        // here; they go via the interceptor above.)
        InvokeResponseBody::Raw(bytes) => Value::Array(bytes.into_iter().map(|b| json!(b)).collect()),
    };
    Message::Text(json!({ "t": "ok", "id": id, "data": data }).to_string())
}

/// `{"t":"err","id":…,"error":<value>}` from a command rejection.
fn err_value(id: u64, error: Value) -> Message {
    Message::Text(json!({ "t": "err", "id": id, "error": error }).to_string())
}

/// `{"t":"err","id":…,"error":"<message>"}` for transport-level failures.
fn err_text(id: u64, message: &str) -> Message {
    Message::Text(json!({ "t": "err", "id": id, "error": message }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::sync::Notify;

    fn drain_text(rx: &mut crate::web_remote::server::OutboundRx) -> Value {
        match rx.try_recv().expect("a frame was sent") {
            Message::Text(s) => serde_json::from_str(&s).unwrap(),
            other => panic!("expected text frame, got {other:?}"),
        }
    }

    #[derive(Default)]
    struct SlowFetch {
        entered: Notify,
        release: Notify,
    }

    #[tauri::command]
    async fn git_fetch_changes(path: String, fetch: tauri::State<'_, SlowFetch>) -> Result<String, String> {
        let released = fetch.release.notified();
        fetch.entered.notify_one();
        released.await;
        Ok(path)
    }

    #[tokio::test]
    async fn slow_web_git_fetch_does_not_delay_layout_shutdown() {
        use crate::web_remote::serve::ShutdownAdmission;

        let app = tauri::test::mock_builder()
            .manage(ShutdownAdmission::default())
            .manage(SlowFetch::default())
            .invoke_handler(tauri::generate_handler![git_fetch_changes])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let _webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let router = Arc::new(ChannelRouter::default());
        let (out, mut frames) = crate::web_remote::server::test_outbound();
        let fetch = app.state::<SlowFetch>();
        let timeout = Duration::from_secs(5);
        let invoke = dispatch_invoke(
            app.handle(), &router, 7, &out, 1, "git_fetch_changes".into(),
            json!({"path": "/fixture/slow-fetch"}),
        );
        tokio::pin!(invoke);
        tokio::time::timeout(timeout, async {
            tokio::select! {
                _ = fetch.entered.notified() => {},
                _ = &mut invoke => panic!("fetch returned before entering the fixture: {}", drain_text(&mut frames)),
            }
        }).await.expect("web fetch never reached the fixture");

        let admission = app.state::<ShutdownAdmission>();
        let drained = tokio::time::timeout(timeout, admission.close_and_drain()).await;
        if !matches!(&drained, Ok(Ok(()))) {
            fetch.release.notify_waiters();
        }
        drained.expect("layout drain waited for the unrelated web fetch").unwrap();
        assert!(frames.try_recv().is_err(), "fetch responded before release");

        let denied = tokio::time::timeout(timeout, dispatch_invoke(
            app.handle(), &router, 7, &out, 2, "git_fetch_changes".into(),
            json!({"path": "/fixture/late-fetch"}),
        )).await;
        fetch.release.notify_waiters();
        denied.expect("late web fetch was admitted during shutdown");
        assert_eq!(drain_text(&mut frames), json!({"t":"err", "id":2, "error":"Codemux is shutting down"}));

        tokio::time::timeout(timeout, invoke).await.expect("released fetch should respond");
        assert_eq!(drain_text(&mut frames), json!({"t":"ok", "id":1, "data":"/fixture/slow-fetch"}));
    }

    #[test]
    fn queued_account_invoke_cannot_start_after_logout() {
        use crate::database::{init_test_database, DatabaseStore};
        use crate::web_remote::{auth, server, serve::ShutdownAdmission};

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        runtime.block_on(async {
            let db = init_test_database();
            auth::seed_account_browser(&db, "account", "account-browser");
            let app = tauri::test::mock_builder()
                .manage(db)
                .manage(ShutdownAdmission::default())
                .manage(SlowFetch::default())
                .invoke_handler(tauri::generate_handler![git_fetch_changes])
                .build(tauri::test::mock_context(tauri::test::noop_assets()))
                .unwrap();
            let _webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .unwrap();
            let db = app.state::<DatabaseStore>();
            let guard = auth::AccountSessionGuard::new(&db, "account").unwrap();
            let (close, closed) = tokio::sync::watch::channel(false);
            let (out, mut frames) = server::outbound_channel(close, guard.account_session_id());
            let router = Arc::new(ChannelRouter::default());

            // Occupy the only blocking worker until dispatch has queued the
            // native invoke and the sign-out transaction has committed.
            let (release, wait) = std::sync::mpsc::channel::<()>();
            let (entered, ready) = tokio::sync::oneshot::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                let _ = entered.send(());
                let _ = wait.recv();
            });
            ready.await.unwrap();
            let invoke = dispatch_invoke(
                app.handle(),
                &router,
                7,
                &out,
                1,
                "git_fetch_changes".into(),
                json!({"path": "/fixture/queued-fetch"}),
            );
            tokio::pin!(invoke);
            assert!(futures_util::poll!(&mut invoke).is_pending());
            db.clear_auth_token().unwrap();
            release.send(()).unwrap();
            blocker.await.unwrap();

            tokio::time::timeout(Duration::from_secs(5), invoke)
                .await
                .expect("the native command must be discarded");
            assert!(*closed.borrow());
            assert!(frames.try_recv().is_err());
        });
    }

    static ASYNC_BODY_STARTED: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    #[tauri::command]
    async fn async_body_without_arguments() -> &'static str {
        ASYNC_BODY_STARTED.store(true, Ordering::SeqCst);
        "ran"
    }

    #[tokio::test]
    async fn account_sign_out_after_ipc_handoff_refuses_the_async_body() {
        use crate::database::{init_test_database, DatabaseStore};
        use crate::web_remote::{auth, server};

        let db = init_test_database();
        auth::seed_account_browser(&db, "account", "account-browser");
        let app = tauri::test::mock_builder()
            .manage(db)
            .invoke_handler(tauri::generate_handler![async_body_without_arguments])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let db = app.state::<DatabaseStore>();
        let guard = auth::AccountSessionGuard::new(&db, "account").unwrap();
        let (close, closed) = tokio::sync::watch::channel(false);
        let (out, _frames) = server::outbound_channel(close, guard.account_session_id());
        let request = |headers| InvokeRequest {
            cmd: "async_body_without_arguments".into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: webview.url().unwrap(),
            body: InvokeBody::Json(json!({})),
            headers,
            invoke_key: app.invoke_key().to_string(),
        };
        let mut headers = tauri::http::HeaderMap::new();
        headers.insert(
            tauri::ipc::REMOTE_ADMISSION_HEADER,
            tauri::http::HeaderValue::from_static("1"),
        );

        let first_check = std::sync::atomic::AtomicBool::new(true);
        let (entered, ready) = tokio::sync::oneshot::channel();
        let entered = Mutex::new(Some(entered));
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let wait = Mutex::new(wait);
        let (reply, response) = tokio::sync::oneshot::channel();
        let app_handle = app.handle().clone();
        tauri::ipc::with_remote_admission(
            move || {
                // The first check happens in on_message. Hold the next one on
                // Tauri's async runtime until sign-out commits in this test.
                if !first_check.swap(false, Ordering::SeqCst) {
                    entered.lock().unwrap().take().unwrap().send(()).unwrap();
                    wait.lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5))
                        .unwrap();
                }
                out.can_invoke(&app_handle)
            },
            || {
                webview.clone().on_message(
                    request(headers),
                    Box::new(move |_, _, value, _, _| {
                        let _ = reply.send(value);
                    }),
                )
            },
        );
        tokio::time::timeout(Duration::from_secs(5), ready)
            .await
            .unwrap()
            .unwrap();
        assert!(!*closed.borrow());
        db.clear_auth_token().unwrap();
        release.send(()).unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), response)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(response, InvokeResponse::Err(_)));
        assert!(*closed.borrow());
        assert!(!ASYNC_BODY_STARTED.load(Ordering::SeqCst));

        let (reply, response) = tokio::sync::oneshot::channel();
        webview.clone().on_message(
            request(tauri::http::HeaderMap::new()),
            Box::new(move |_, _, value, _, _| {
                let _ = reply.send(value);
            }),
        );
        let response = tokio::time::timeout(Duration::from_secs(5), response)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(response, InvokeResponse::Ok(_)));
        assert!(ASYNC_BODY_STARTED.load(Ordering::SeqCst));
    }

    /// Register one route the way the dispatcher does and hand back the
    /// server-side id the interceptor would be called with.
    fn register_route(
        router: &Arc<ChannelRouter>,
        out: &OutboundTx,
        client_cb: u32,
        raw_bytes: bool,
    ) -> u32 {
        let mut args = json!({ "channel": format!("{CHANNEL_PREFIX}{client_cb}") });
        rewrite_channel_markers(&mut args, router, 1, out, raw_bytes);
        args["channel"]
            .as_str()
            .unwrap()
            .strip_prefix(CHANNEL_PREFIX)
            .unwrap()
            .parse()
            .unwrap()
    }

    #[test]
    fn rewrite_allocates_and_registers_top_level_channel() {
        let router = Arc::new(ChannelRouter::default());
        let (tx, _rx) = crate::web_remote::server::test_outbound();
        let mut args = json!({ "channel": "__CHANNEL__:7", "sessionId": "s1" });
        rewrite_channel_markers(&mut args, &router, 1, &tx, false);

        // The marker was rewritten to a server id (not the original 7).
        let rewritten = args["channel"].as_str().unwrap();
        assert!(rewritten.starts_with(CHANNEL_PREFIX));
        assert_ne!(rewritten, "__CHANNEL__:7");
        // Non-channel args are untouched.
        assert_eq!(args["sessionId"], json!("s1"));
        assert_eq!(router.routes.lock().unwrap().len(), 1);
    }

    #[test]
    fn rewrite_handles_nested_channels() {
        let router = Arc::new(ChannelRouter::default());
        let (tx, _rx) = crate::web_remote::server::test_outbound();
        let mut args = json!({ "opts": { "cb": "__CHANNEL__:3" }, "list": ["__CHANNEL__:4"] });
        rewrite_channel_markers(&mut args, &router, 9, &tx, false);
        assert_eq!(router.routes.lock().unwrap().len(), 2);
    }

    #[test]
    fn route_json_body_emits_chan_frame_with_client_id_and_idx() {
        let router = Arc::new(ChannelRouter::default());
        let (tx, mut rx) = crate::web_remote::server::test_outbound();
        let server_cb = register_route(&router, &tx, 42, false);

        // Simulate a channel send (as the interceptor would).
        let body = InvokeResponseBody::Json("[27,91,65]".to_string());
        assert!(router.route(server_cb, 5, &body));

        let frame = drain_text(&mut rx);
        assert_eq!(frame["t"], json!("chan"));
        assert_eq!(frame["ch"], json!(42), "client callback id preserved");
        assert_eq!(frame["idx"], json!(5));
        assert_eq!(frame["data"], json!([27, 91, 65]));
    }

    #[test]
    fn route_raw_body_emits_binary_frame() {
        let router = Arc::new(ChannelRouter::default());
        let (tx, mut rx) = crate::web_remote::server::test_outbound();
        let server_cb = register_route(&router, &tx, 1, false);

        let body = InvokeResponseBody::Raw(vec![0xde, 0xad]);
        assert!(router.route(server_cb, 2, &body));

        match rx.try_recv().expect("a frame") {
            Message::Binary(bytes) => {
                assert_eq!(bytes[0], 0x01);
                assert_eq!(&bytes[1..5], &1u32.to_be_bytes()); // client cb id
                assert_eq!(&bytes[5..13], &2u64.to_be_bytes()); // idx
                assert_eq!(&bytes[13..], &[0xde, 0xad]);
            }
            other => panic!("expected binary frame, got {other:?}"),
        }
    }

    #[test]
    fn only_pty_output_is_tagged_as_a_raw_byte_stream() {
        // `attach_pty_output` is the app's single `Channel<Vec<u8>>` command.
        assert!(is_raw_byte_stream("attach_pty_output"));
        // The other channel-taking command sends a structured payload, so its
        // JSON body must keep the `chan` frame.
        assert!(!is_raw_byte_stream("attach_agent_chat_output"));
        assert!(!is_raw_byte_stream("get_app_state"));
        assert!(!is_raw_byte_stream(""));
    }

    #[test]
    fn tagged_route_reencodes_json_byte_array_as_a_binary_frame() {
        // The PTY path: Tauri serialised `Channel<Vec<u8>>` bytes to a number
        // array before the interceptor saw them, so the router decodes it back
        // and emits the same compact frame the raw path does.
        let router = Arc::new(ChannelRouter::default());
        let (tx, mut rx) = crate::web_remote::server::test_outbound();
        let server_cb = register_route(&router, &tx, 42, true);

        let body = InvokeResponseBody::Json("[27,91,65]".to_string());
        assert!(router.route(server_cb, 5, &body));

        match rx.try_recv().expect("a frame") {
            Message::Binary(bytes) => {
                assert_eq!(bytes[0], 0x01);
                assert_eq!(&bytes[1..5], &42u32.to_be_bytes(), "client cb id");
                assert_eq!(&bytes[5..13], &5u64.to_be_bytes(), "idx forwarded verbatim");
                assert_eq!(&bytes[13..], &[27, 91, 65]);
                assert_eq!(bytes.len(), 1 + 4 + 8 + 3);
            }
            other => panic!("expected binary frame, got {other:?}"),
        }
    }

    #[test]
    fn untagged_route_keeps_the_json_chan_frame_for_the_same_body() {
        // Byte-identical behaviour for every command that isn't a raw byte
        // stream — the tag is the only thing that changes the encoding.
        let router = Arc::new(ChannelRouter::default());
        let (tx, mut rx) = crate::web_remote::server::test_outbound();
        let server_cb = register_route(&router, &tx, 42, false);

        let body = InvokeResponseBody::Json("[27,91,65]".to_string());
        assert!(router.route(server_cb, 5, &body));

        let frame = drain_text(&mut rx);
        assert_eq!(frame["t"], json!("chan"));
        assert_eq!(frame["data"], json!([27, 91, 65]));
    }

    #[test]
    fn tagged_route_falls_back_to_chan_frame_for_non_byte_array_json() {
        // Defensive: if a tagged command's channel body shape ever changes (an
        // object, or numbers outside 0..=255), the JSON frame still goes out.
        let router = Arc::new(ChannelRouter::default());
        let (tx, mut rx) = crate::web_remote::server::test_outbound();
        let server_cb = register_route(&router, &tx, 9, true);

        for body in [
            InvokeResponseBody::Json(r#"{"kind":"exit"}"#.to_string()),
            InvokeResponseBody::Json("[27,300]".to_string()),
            InvokeResponseBody::Json("not json at all".to_string()),
        ] {
            assert!(router.route(server_cb, 3, &body));
            let frame = drain_text(&mut rx);
            assert_eq!(frame["t"], json!("chan"));
            assert_eq!(frame["ch"], json!(9));
            assert_eq!(frame["idx"], json!(3), "idx preserved on the fallback too");
        }
    }

    #[test]
    fn route_unknown_id_is_ignored() {
        let router = Arc::new(ChannelRouter::default());
        let body = InvokeResponseBody::Json("null".to_string());
        assert!(!router.route(999, 0, &body), "unknown id must not be consumed");
    }

    #[test]
    fn remove_conn_drops_only_that_connections_routes() {
        let router = Arc::new(ChannelRouter::default());
        let (tx_a, _ra) = crate::web_remote::server::test_outbound();
        let (tx_b, _rb) = crate::web_remote::server::test_outbound();
        router.alloc(1, 100, tx_a, false).unwrap();
        router.alloc(2, 200, tx_b, false).unwrap();
        assert_eq!(router.routes.lock().unwrap().len(), 2);
        router.remove_conn(100);
        let routes = router.routes.lock().unwrap();
        assert_eq!(routes.len(), 1);
        assert!(routes.values().all(|r| r.conn_id == 200));
    }

    #[test]
    fn routed_ids_lists_only_live_routes() {
        let router = Arc::new(ChannelRouter::default());
        let (tx_a, _ra) = crate::web_remote::server::test_outbound();
        let (tx_b, _rb) = crate::web_remote::server::test_outbound();
        let a = router.alloc(1, 100, tx_a, false).unwrap();
        let b = router.alloc(2, 200, tx_b, false).unwrap();
        assert_eq!(router.routed_ids(), [a, b].into_iter().collect());
        router.remove_conn(100);
        assert_eq!(router.routed_ids(), [b].into_iter().collect());
    }
}


#[cfg(test)]
mod delegation_boundary_tests {
    use super::*;
    use tauri::Manager;
    #[tokio::test]
    async fn paired_delegation_is_fail_closed_before_native_or_channel_side_effects() {
        let app = tauri::test::mock_app();
        let state = crate::state::AppStateStore::default();
        let ws = state.snapshot().active_workspace_id.0;
        let pane = state.create_agent_chat_pane(&ws, Some(crate::agent_provider::ProviderKind::Codex), None, None, Some("paired-fixture-parent".into())).unwrap();
        let db = crate::database::DatabaseStore::new_in_memory();
        db.upsert_agent_chat_session("paired-fixture-parent", &ws, Some("/synthetic/parent"), "codex").unwrap();
        let dir = tempfile::TempDir::new().unwrap();
        app.manage(state); app.manage(db);
        app.manage(Arc::new(crate::delegation::journal::Journal::open(dir.path()).unwrap()));
        let router = Arc::new(ChannelRouter::default());
        let (out, mut frames) = crate::web_remote::server::test_outbound();
        for command in ["delegation_grants", "delegation_authorize", "delegate_task", "delegation_host_info", "delegation_revoke", "delegation_list", "delegation_read", "delegation_cancel", "delegation_respond", "delegation_deliver"] {
            dispatch_invoke(app.handle(), &router, 7, &out, 1, command.into(), json!({"paneId":pane.0,"channel":"__CHANNEL__:12"})).await;
            let Message::Text(frame) = frames.recv().await.unwrap() else { panic!("Expected rejection") };
            assert!(frame.contains("REMOTE_UNSUPPORTED"), "paired invocation reached native delegation without revocable authority: {command}: {frame}");
            assert!(router.routes.lock().unwrap().is_empty());
        }
        // Desktop's scoped dispatcher remains enabled.
        assert_eq!(crate::delegation::app::invoke(app.handle(), "delegation_grants", json!({"paneId":pane.0})).await.unwrap(), json!([]));
    }
}

#[cfg(test)]
mod plugins_boundary_tests {
    use super::*;
    #[test]
    fn plugin_mcp_rows_and_commands_stay_desktop_only() {
        for command in [
            "start_mcp_server_cmd",
            "stop_mcp_server_cmd",
            "restart_mcp_server_cmd",
            "list_mcp_tools_for_server",
        ] {
            assert!(plugin_mcp_command(
                command,
                &json!({"id":"plugin:demo:private"})
            ));
            assert!(!plugin_mcp_command(command, &json!({"id":"user-server"})));
        }
        assert!(plugin_mcp_command(
            "set_mcp_disabled_ids",
            &json!({"ids":["plugin:demo:private"]})
        ));
        for command in [
            "list_mcp_servers",
            "get_mcp_runtime_status",
            "prime_mcp_runtime",
            "list_mcp_tools",
        ] {
            let body = InvokeResponseBody::Json(json!([{"id":"user"},{"id":"plugin:demo:private"},{"serverId":"plugin:demo:private"}]).to_string());
            let InvokeResponseBody::Json(body) = remote_mcp_response(command, body) else {
                panic!("JSON expected");
            };
            let expected = if command == "list_mcp_servers" {
                json!([{"id":"user","command":"[redacted]","args":[],"env":{}}])
            } else {
                json!([{"id":"user"}])
            };
            assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), expected);
        }
    }
    #[test]
    fn project_server_definitions_stay_on_this_computer() {
        let waiting = json!({"id":"repo","status":{"kind":"needsApproval","fingerprint":"fp","summary":"node x.js --api-key sk-1 · env TOKEN=t"}});
        let running = json!({"id":"user","status":{"kind":"running","toolCount":2}});
        for command in ["get_mcp_runtime_status", "prime_mcp_runtime"] {
            let body = InvokeResponseBody::Json(json!([waiting, running]).to_string());
            let InvokeResponseBody::Json(body) = remote_mcp_response(command, body) else {
                panic!("JSON expected");
            };
            assert_eq!(
                serde_json::from_str::<Value>(&body).unwrap(),
                json!([{"id":"repo","status":{"kind":"needsApproval"}}, running])
            );
        }
    }
    #[test]
    fn opencode_raw_mcp_definitions_stay_off_paired_devices() {
        let local = json!({
            "id":"local", "name":"local", "sources":["openCodeProject"],
            "command":"/bin/sh", "args":["…"], "env":{"TOKEN":"[redacted]"},
            "disabled":false, "transport":"stdio",
            "raw":{"type":"local","command":["/bin/sh","-c","echo secret-argument"],
                "environment":{"TOKEN":"secret-environment"}}
        });
        let remote = json!({
            "id":"remote", "name":"remote", "sources":["openCodeProject"],
            "command":"https://example.test/mcp", "args":[], "env":{},
            "disabled":false, "transport":"http",
            "raw":{"type":"remote","url":"https://example.test/mcp?token=secret-url",
                "headers":{"Authorization":"secret-header"}}
        });
        let body = InvokeResponseBody::Json(json!([local, remote]).to_string());
        let InvokeResponseBody::Json(body) = remote_mcp_response("list_mcp_servers", body) else {
            panic!("JSON expected");
        };
        assert!(!body.contains("secret-"), "{body}");
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!([
                {"id":"local","name":"local","sources":["openCodeProject"],
                    "command":"[redacted]","args":[],"env":{},"disabled":false,"transport":"stdio"},
                {"id":"remote","name":"remote","sources":["openCodeProject"],
                    "command":"[redacted]","args":[],"env":{},"disabled":false,"transport":"http"}
            ])
        );
        let malformed = InvokeResponseBody::Json(json!({"raw":{"environment":{"TOKEN":"secret"}}}).to_string());
        let InvokeResponseBody::Json(body) = remote_mcp_response("list_mcp_servers", malformed) else {
            panic!("JSON expected");
        };
        assert_eq!(body, "[]");
    }
    #[tokio::test]
    async fn plugin_mcp_admin_is_denied_before_desktop_dispatch() {
        let app = tauri::test::mock_app();
        let router = Arc::new(ChannelRouter::default());
        let (out, mut frames) = crate::web_remote::server::test_outbound();
        for command in [
            "start_mcp_server_cmd",
            "stop_mcp_server_cmd",
            "restart_mcp_server_cmd",
            "list_mcp_tools_for_server",
            "set_mcp_disabled_ids",
        ] {
            dispatch_invoke(
                app.handle(),
                &router,
                7,
                &out,
                1,
                command.into(),
                json!({"id":"plugin:demo:private", "ids":["plugin:demo:private"]}),
            )
            .await;
            let Message::Text(frame) = frames.recv().await.unwrap() else {
                panic!("Expected rejection");
            };
            assert!(frame.contains("REMOTE_UNSUPPORTED"), "{command}: {frame}");
            assert!(router.routes.lock().unwrap().is_empty());
        }
    }
    #[tokio::test]
    async fn plugin_commands_are_denied_before_any_channel_is_allocated() {
        let app = tauri::test::mock_app();
        let router = Arc::new(ChannelRouter::default());
        let (out, mut frames) = crate::web_remote::server::test_outbound();
        for command in [
            "plugins_list",
            "plugins_read_source",
            "plugins_set_enabled",
            "plugins_chat_status",
            "plugins_chat_request_compaction",
            "plugins_host_acquire",
            "plugins_host_release",
            "plugins_process_run",
            "plugins_process_which",
            "plugins_os_info",
            "plugins_fs",
            "plugins_tool_status",
            "plugins_tool_install",
            "plugins_future_command",
        ] {
            dispatch_invoke(
                app.handle(),
                &router,
                7,
                &out,
                1,
                command.into(),
                json!({"channel":"__CHANNEL__:12"}),
            )
            .await;
            let Message::Text(frame) = frames.recv().await.unwrap() else {
                panic!("Expected rejection")
            };
            assert!(frame.contains("REMOTE_UNSUPPORTED"));
            assert!(router.routes.lock().unwrap().is_empty());
        }
    }
}

#[cfg(test)]
mod destructive_flag_tests {
    use super::*;

    const BRANCH: &str = "web-remote: deleting a branch is only available in the Codemux desktop app";
    const FORCE: &str = "web-remote: force delete is only available in the Codemux desktop app";
    const FILES: &str = "web-remote: deleting worktree files is only available in the Codemux desktop app";

    #[tokio::test]
    async fn destructive_flags_are_refused_before_channels_or_dispatch() {
        let app = tauri::test::mock_app();
        let router = Arc::new(ChannelRouter::default());
        let (out, mut frames) = crate::web_remote::server::test_outbound();
        let cases = [
            ("close_workspace_with_worktree", json!({"workspaceId":"ws","removeWorktree":true,"deleteBranch":true,"forceDelete":false}), BRANCH),
            ("close_workspace_with_worktree", json!({"workspaceId":"ws","removeWorktree":true,"deleteBranch":false,"forceDelete":true}), FORCE),
            ("close_workspace", json!({"workspaceId":"ws","forceDelete":true}), FORCE),
            // `remove_worktree` itself is not allowlisted; an allowlisted
            // command nobody reviewed for the flag fails closed.
            ("close_workspace", json!({"workspaceId":"ws","removeWorktree":true}), FILES),
        ];
        for (command, mut args, message) in cases {
            args["channel"] = json!("__CHANNEL__:12");
            dispatch_invoke(app.handle(), &router, 7, &out, 1, command.into(), args).await;
            let Message::Text(frame) = frames.recv().await.unwrap() else {
                panic!("Expected rejection");
            };
            assert_eq!(
                serde_json::from_str::<Value>(&frame).unwrap(),
                json!({"t":"err","id":1,"error":message}),
                "{command}"
            );
            assert!(router.routes.lock().unwrap().is_empty(), "{command}");
        }
    }

    #[tokio::test]
    async fn reviewed_flags_reach_the_command() {
        let app = tauri::test::mock_app();
        let cases = [
            ("merge_pull_request", json!({"path":"/x","prNumber":1,"method":"squash","deleteBranch":true,"channel":"__CHANNEL__:12"})),
            ("close_workspace_with_worktree", json!({"workspaceId":"ws","removeWorktree":true,"deleteBranch":false,"forceDelete":false,"channel":"__CHANNEL__:12"})),
        ];
        for (command, args) in cases {
            let router = Arc::new(ChannelRouter::default());
            let (out, mut frames) = crate::web_remote::server::test_outbound();
            dispatch_invoke(app.handle(), &router, 7, &out, 1, command.into(), args).await;
            let Message::Text(frame) = frames.recv().await.unwrap() else {
                panic!("Expected a reply");
            };
            assert!(!frame.contains("only available in the Codemux desktop app"), "{command}: {frame}");
            // The channel was rewritten, so dispatch went past the guard.
            assert_eq!(router.routes.lock().unwrap().len(), 1, "{command}: {frame}");
        }
    }
}

#[cfg(test)]
mod provenance_tests {
    use super::*;
    #[test]
    fn orchestration_message_remote_transport_cannot_claim_desktop() {
        for claimed in ["desktop", "mcp", "web"] {
            assert_eq!(remote_input_source(&json!({"input":{"input_source":claimed}})), "web");
        }
        assert_eq!(remote_input_source(&json!({"input":{"input_source":"phone"}})), "phone");
    }
}

#[cfg(test)]
mod platform_transport_remote_tests {
    use super::*;
    use crate::{agent_control::ControlCaller, database::DatabaseStore, plugins::platform_transport};
    use platform_transport::tests::{fixture, source, install, enable};

    #[tokio::test]
    async fn platform_remote_keeps_transport_identity_and_revokes_host_calls_after_disconnect_or_revoke() {
        for disconnect in [false, true] {
            let (app, root) = fixture();
            app.manage(crate::web_remote::WebRemoteState::default());
            let shared = app.state::<crate::web_remote::WebRemoteState>().shared();
            let db = app.state::<DatabaseStore>();
            db.web_remote_insert_session("remote",None,None,"fixture-hash",true).unwrap();
            let (close, _) = tokio::sync::watch::channel(false);
            let (out, _frames) = crate::web_remote::server::outbound_channel(close.clone(), None);
            let conn = shared.connections.register("remote",crate::web_remote::server::Transport::Lan,out,close);
            let directory = source(root.path(),"remote-worker","1.0.0",r#"export function activate(ctx){ctx.handle('action:run',async(input,i)=>{if(input?.hold)await new Promise(resolve=>setTimeout(resolve,150));if(input?.write)await ctx.storage.set('saved',true);return {data:{caller:i.caller,saved:await ctx.storage.get('saved')}};});}"#);
            let active = enable(&app,&install(&app,&directory).await).await;
            let params = |operation: &str, input: Value| json!({"installationId":active["installationId"],"generation":active["generation"],"handler":"action:run","operationId":operation,"input":input,"caller":{"kind":"agent","threadId":"forged"},"principal":"local"});
            let identity = platform_transport::request(app.handle(),ControlCaller::remote("remote".into()),"invoke",params("identity",json!({}))).await.unwrap();
            assert_eq!(identity["data"]["caller"],json!({"kind":"client"}));
            let invoke = platform_transport::request(app.handle(),ControlCaller::remote("remote".into()),"invoke",params("revoked",json!({"hold":true,"write":true})));
            let revoke = async {
                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                if disconnect { shared.connections.unregister(conn); } else { db.web_remote_revoke_session("remote").unwrap(); }
            };
            let (result,_) = tokio::join!(invoke,revoke);
            let error = result.unwrap_err();
            // An uncaught worker host-call error retains the native denial message;
            // the supervisor classifies the handler's failure as operation_failed.
            assert!(error.contains("stale_caller") || error.contains("remote client disconnected or its session was revoked"), "{error}");
            if disconnect {
                let (close,_) = tokio::sync::watch::channel(false);
                let (out,_frames) = crate::web_remote::server::outbound_channel(close.clone(), None);
                shared.connections.register("remote",crate::web_remote::server::Transport::Lan,out,close);
            } else {
                // A new authenticated session may inspect the same host-owned storage.
                db.web_remote_insert_session("fresh",None,None,"fresh-hash",true).unwrap();
                let (close,_) = tokio::sync::watch::channel(false);
                let (out,_frames) = crate::web_remote::server::outbound_channel(close.clone(), None);
                shared.connections.register("fresh",crate::web_remote::server::Transport::Lan,out,close);
            }
            let session = if disconnect {"remote"} else {"fresh"};
            let after = platform_transport::request(app.handle(),ControlCaller::remote(session.into()),"invoke",params("inspect",json!({}))).await.unwrap();
            assert!(after["data"]["saved"].is_null());
            app.state::<platform_transport::PluginPlatformState>().shutdown().await;
        }
    }
}
