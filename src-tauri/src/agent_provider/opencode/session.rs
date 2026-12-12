//! Per-thread OpenCode chat session.
//!
//! Owns the OpenCode-side session id, a `reqwest`-backed HTTP client,
//! and a long-lived SSE listener task. Each Codemux thread maps to
//! one [`OpenCodeSession`]; the [`super::OpenCodeAgentProvider`] holds
//! the registry of live sessions.
//!
//! Lifecycle:
//!
//! 1. [`start`](OpenCodeSession::start) — bring up the OpenCode HTTP
//!    server (if not already), `POST /session`, spin up the SSE
//!    listener filtered by the new session id.
//! 2. [`send_turn`](OpenCodeSession::send_turn) — assign a fresh
//!    Codemux turn id, swap it into the SSE listener's
//!    [`EventContext`], then `POST /session/{id}/prompt_async`.
//! 3. [`interrupt`](OpenCodeSession::interrupt) —
//!    `POST /session/{id}/abort`.
//! 4. [`respond_to_request`](OpenCodeSession::respond_to_request) —
//!    `POST /session/{id}/permissions/{permID}` with the user's
//!    decision.
//! 5. [`shutdown`](OpenCodeSession::shutdown) — fence admitted input,
//!    interrupt this attachment and confirm idle before emitting `Closed`.

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tokio::sync::{broadcast, Mutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::agent_provider::errors::ProviderError;
use crate::agent_provider::events::ProviderRuntimeEvent;
use crate::agent_provider::types::{
    ApprovalDecision, ImageInput, ProviderKind, ProviderSessionId, RequestId, SessionStatus,
    ThreadId, TurnId,
};
use crate::mcp::registry::McpRegistry;

use super::client::{
    OpenCodeClient, OpenCodeClientConfig, OpenCodeModelCost, OpenCodeProviderEntry,
};
use super::manager::{OpenCodeServerHandle, OpenCodeServerManager};
use super::protocol::{PermissionRespondRequest, SessionCreateRequest, SessionResponse};
use super::sse::{spawn_sse_listener, SsePeer, SseRouter};
use super::translate::{
    approval_decision_to_permission_reply, build_prompt_async_request, EventContext,
    OpenCodeUsageState,
};

const NATIVE_SHUTDOWN_GRACE: std::time::Duration = std::time::Duration::from_secs(3);
type NativeAdmission = tokio::sync::watch::Receiver<Option<Result<(), String>>>;

/// Detached requests keep responsibility for native masked admission after
/// their caller stops waiting. Closing an HTTP connection is not a server ACK.
#[derive(Clone)]
struct NativeAdmissionPeer {
    http: reqwest::Client,
    base: String,
    password: String,
    session: String,
    inputs: Arc<Mutex<HashSet<String>>>,
}

impl NativeAdmissionPeer {
    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{}", self.base, path))
            .basic_auth("opencode", Some(&self.password))
    }

    async fn acknowledged(request: reqwest::RequestBuilder) -> Result<Vec<u8>, String> {
        let response = request
            .send()
            .await
            .map_err(|e| format!("native_admission_unconfirmed: {e}"))?;
        let status = response.status();
        let body = response
            .bytes()
            .await
            .map_err(|e| format!("native_response_unconfirmed: {e}"))?;
        if !status.is_success() {
            return Err(format!(
                "native_http_status_{}: {}",
                status.as_u16(),
                String::from_utf8_lossy(&body)
            ));
        }
        Ok(body.to_vec())
    }

    async fn interrupt(&self) -> Result<(), String> {
        Self::acknowledged(self.request(
            reqwest::Method::POST,
            &format!("/api/session/{}/interrupt?resume=false", self.session),
        ))
        .await
        .map(|_| ())
    }

    async fn finish(&self) -> Result<(), String> {
        // Only cancel this attachment's acknowledged inputs. Other sessions
        // and the durable conversation are never deleted.
        let body = Self::acknowledged(self.request(
            reqwest::Method::GET,
            &format!("/api/session/{}/inbox", self.session),
        ))
        .await?;
        let value: serde_json::Value = serde_json::from_slice(&body)
            .map_err(|e| format!("native_inbox_decode_failed: {e}"))?;
        let pending = value["data"]
            .as_array()
            .ok_or("native_inbox_missing_data")?;
        let owned = self.inputs.lock().await.clone();
        for item in pending {
            let id = item["id"].as_str().ok_or("native_inbox_missing_identity")?;
            if owned.contains(id) {
                Self::acknowledged(self.request(
                    reqwest::Method::DELETE,
                    &format!(
                        "/api/session/{}/inbox/{}",
                        self.session,
                        urlencoding::encode(id)
                    ),
                ))
                .await?;
            }
        }
        self.interrupt().await?;
        // Interrupt acknowledges cancellation before coordinator settlement.
        Self::acknowledged(self.request(
            reqwest::Method::POST,
            &format!("/api/experimental/session/{}/wait", self.session),
        ))
        .await?;
        Ok(())
    }
}

async fn await_native_result(mut request: NativeAdmission) -> Result<(), String> {
    loop {
        if let Some(result) = request.borrow().clone() {
            return result;
        }
        request
            .changed()
            .await
            .map_err(|_| "native_admission_owner_lost".to_string())?;
    }
}

async fn await_native_admissions(requests: Vec<NativeAdmission>) -> Result<(), String> {
    for request in requests {
        if let Err(error) = await_native_result(request).await {
            // A complete HTTP error response still proves that this handler
            // finished. Cancel/interrupt/idle must succeed before closing it.
            if !error.starts_with("native_http_status_") {
                return Err(error);
            }
        }
    }
    Ok(())
}

/// Live handle to an OpenCode session bound to one Codemux thread.
pub struct OpenCodeSession {
    pub thread_id: ThreadId,
    pub provider_session_id: ProviderSessionId,
    /// Cached model identifier in `providerID/modelID` form. Updated
    /// by `set_model`. The chat send path uses this when no per-turn
    /// override is supplied.
    pub current_model: Mutex<Option<String>>,
    /// Session-level reasoning variant (OpenCode's per-prompt effort
    /// selector — `low`/`medium`/`high`/`max`/…). Seeded from the
    /// session's initial effort; the send path uses it when no per-turn
    /// effort override is supplied.
    pub current_variant: Mutex<Option<String>>,
    /// OpenCode primary agent selected by the Plan pill: `plan` while it is
    /// on, `build` once it is turned off, `None` to leave a fresh session on
    /// its default. A resumed native session starts at `build`: it keeps its
    /// last agent, and a Plan pill does not survive the rebuild unless the
    /// provider re-seeds it.
    pub agent: Mutex<Option<&'static str>>,
    /// Native agent last acknowledged by `POST /agent`; `None` when unknown
    /// (fresh or resumed sessions), so the first selection is always sent.
    applied_agent: Mutex<Option<&'static str>>,
    ask_turn: AtomicBool,
    ask_permissions_may_be_installed: AtomicBool,
    /// A native switch queued OpenCode's mode reminder (a steer) that the
    /// next prompt should be batched with.
    reminder_pending: AtomicBool,
    server_handle: OpenCodeServerHandle,
    mcp: Option<crate::agent_provider::acp::mcp::ChatMcp>,
    directory: Option<std::path::PathBuf>,
    http: reqwest::Client,
    /// Routing context shared with the SSE listener — the listener
    /// reads it on each event so updates land before the next
    /// `prompt_async` triggers a new burst of SSE traffic.
    event_ctx: Arc<Mutex<EventContext>>,
    /// Subagent routing state shared with the SSE listener: the
    /// watched-session set and the permission-id → session map. The
    /// reply path reads the latter so a subagent's approval targets the
    /// child session id rather than the root.
    router: Arc<Mutex<SseRouter>>,
    /// Per-session token accounting, shared with the SSE listener that
    /// feeds it. The session itself only touches it on a model swap, to
    /// invalidate the window the previous model's catalogue entry
    /// supplied (see [`OpenCodeUsageState::model_changed`]).
    usage: Arc<Mutex<OpenCodeUsageState>>,
    sse_handle: Mutex<Option<JoinHandle<()>>>,
    event_tx: broadcast::Sender<ProviderRuntimeEvent>,
    /// Set by the SSE listener when it gives up on an unreachable server.
    /// [`is_dead`](OpenCodeSession::is_dead) reports it so the provider's
    /// `has_session` treats the corpse as absent and the next send rebuilds
    /// a fresh session via `ensure_live_session`.
    dead: Arc<AtomicBool>,
    closing: tokio::sync::watch::Sender<bool>,
    ready: tokio::sync::watch::Receiver<bool>,
    outbound: Mutex<()>,
    queued: Mutex<VecDeque<(String, crate::agent_provider::SendTurnInput)>>,
    /// Holds the queue after a user Stop until an explicit send.
    queue_hold: std::sync::Mutex<crate::agent_provider::queue_hold::QueueHold>,
    queue_worker: Mutex<Option<JoinHandle<()>>>,
    native_requests: Mutex<Vec<JoinHandle<()>>>,
    native_admissions: Mutex<Vec<NativeAdmission>>,
    native_teardown: Mutex<Option<NativeAdmission>>,
    native_inputs: Arc<Mutex<HashSet<String>>>,
    teardown_requested: AtomicBool,
    teardown_complete: AtomicBool,
    handed_off: AtomicBool,
}

impl OpenCodeSession {
    /// Bring up a session. Spawns the HTTP server (if absent), creates
    /// the OpenCode-side session, kicks off the SSE listener, and
    /// emits `SessionConfigured` on the provider's broadcast channel.
    pub async fn start(
        manager: Arc<OpenCodeServerManager>,
        mcp_registry: Option<McpRegistry>,
        thread_id: ThreadId,
        initial_model: Option<String>,
        initial_variant: Option<String>,
        resume_session_id: Option<String>,
        event_tx: broadcast::Sender<ProviderRuntimeEvent>,
        // Usage state carried over from a previous session object that
        // used this same OpenCode session id, when there is one. `None`
        // starts fresh. See `OpenCodeAgentProvider::usage_states`.
        carried_usage: Option<Arc<Mutex<OpenCodeUsageState>>>,
        directory: Option<std::path::PathBuf>,
        workspace_id: Option<String>,
    ) -> Result<Arc<Self>, ProviderError> {
        let server_handle = manager.ensure_running().await.map_err(|err| {
            if err == "opencode_not_installed" {
                ProviderError::NotInstalled {
                    provider: ProviderKind::OpenCode,
                    hint:
                        "Install OpenCode (https://opencode.ai/) and ensure `opencode` is on PATH."
                            .into(),
                }
            } else {
                ProviderError::ProcessError {
                    message: "failed to start OpenCode server".into(),
                    source: Some(err),
                }
            }
        })?;

        let mut headers = reqwest::header::HeaderMap::new();
        if let Some(directory) = directory.as_ref() {
            headers.insert(
                "x-opencode-directory",
                reqwest::header::HeaderValue::from_str(&urlencoding::encode(
                    &directory.to_string_lossy(),
                ))
                .map_err(|error| ProviderError::ValidationError {
                    message: error.to_string(),
                })?,
            );
        }
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .build()
            .map_err(|err| ProviderError::ProcessError {
                message: "failed to build HTTP client".into(),
                source: Some(err.to_string()),
            })?;

        // Codemux tools are best-effort: a failure surfaces as a
        // RuntimeWarning instead of killing the session. Each chat registers
        // its own `codemux_<id>` server on the shared OpenCode server, and the
        // gateway accepts a call only when OpenCode names this chat's session
        // in it. OpenCode 1 never names the session, so it gets no server.
        let mcp = match mcp_registry {
            Some(_) if server_handle.api == super::api::OpenCodeApi::Legacy => {
                // The prefix makes the transcript show it (runtime-notice.ts).
                let _ = event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
                    thread_id: Some(thread_id.clone()),
                    message: format!("collaboration-unavailable: This chat runs without Codemux tools. {LEGACY_COLLABORATION}."),
                    original_payload: None,
                });
                None
            }
            Some(registry) => match attach_chat_mcp(
                &http,
                &server_handle,
                directory.as_deref(),
                registry,
                &thread_id,
                workspace_id,
            )
            .await
            {
                Ok(chat) => Some(chat),
                Err(error) => {
                    eprintln!("[codemux::opencode] shared MCP gateway attach failed: {error}");
                    let _ = event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
                        thread_id: Some(thread_id.clone()),
                        message: format!(
                            "Codemux MCP servers are unavailable in this OpenCode session \
                             (gateway attach failed: {error})."
                        ),
                        original_payload: None,
                    });
                    None
                }
            },
            None => None,
        };

        // Best-effort resume: readopt the persisted server-side session id when
        // it still exists on the OpenCode server (it persists sessions on disk,
        // so a rebuilt session — even after a server restart — can keep its
        // conversation context). We probe `GET /session/{id}/message?limit=1`:
        // a success means the session is addressable, so we skip `POST /session`
        // and reuse the id; a 404 / error means it is stale, so we fall through
        // to creating a fresh session (the visible transcript still hydrates
        // from the DB, so the user keeps their history either way).
        let base = server_handle.base_url.trim_end_matches('/').to_string();
        let native_v2 = server_handle.api == super::api::OpenCodeApi::V2;
        let mut resuming_ask = false;
        let resumed_id = match &resume_session_id {
            Some(id) if native_v2 => {
                let response = http
                    .get(format!("{base}/api/session/{}", urlencoding::encode(id)))
                    .basic_auth("opencode", Some(&server_handle.server_password))
                    .timeout(std::time::Duration::from_secs(15))
                    .send()
                    .await
                    .map_err(|e| ProviderError::RpcError {
                        message: format!("session_resume_send_failed: {e}"),
                    })?;
                if response.status() == reqwest::StatusCode::NOT_FOUND {
                    None
                } else {
                    let response =
                        response
                            .error_for_status()
                            .map_err(|e| ProviderError::RpcError {
                                message: format!("session_resume_failed: {e}"),
                            })?;
                    let value: serde_json::Value =
                        response.json().await.map_err(|e| ProviderError::RpcError {
                            message: format!("session_resume_decode_failed: {e}"),
                        })?;
                    if value["data"]["id"].as_str() != Some(id) {
                        return Err(ProviderError::RpcError {
                            message: "session_resume_identity_mismatch".into(),
                        });
                    }
                    if let (Some(expected), Some(actual)) = (
                        directory.as_ref(),
                        value["data"]["location"]["directory"].as_str(),
                    ) {
                        if expected.to_string_lossy() != actual {
                            return Err(ProviderError::ValidationError {
                                message:
                                    "OpenCode resume directory differs from the persisted session"
                                        .into(),
                            });
                        }
                    }
                    resuming_ask = value["data"]["permissions"].as_array()
                        .is_some_and(|rules| ask_rule_start(rules) < rules.len());
                    Some(id.clone())
                }
            }
            Some(id)
                if session_is_addressable(&http, &base, &server_handle.server_password, id)
                    .await =>
            {
                Some(id.clone())
            }
            _ => None,
        };
        // Captured before `resumed_id` is consumed below: whether this
        // build readopted an existing OpenCode session decides whether the
        // carried usage state applies.
        let did_resume = resumed_id.is_some();
        let session_id = match resumed_id {
            Some(id) => id,
            None => {
                let create_url = format!(
                    "{base}{}",
                    server_handle.api.route("/session", "/api/session")
                );
                let body = if native_v2 {
                    let cwd = directory
                        .clone()
                        .map(Ok)
                        .unwrap_or_else(std::env::current_dir)
                        .map_err(|e| ProviderError::ValidationError {
                            message: e.to_string(),
                        })?;
                    if !cwd.is_absolute() {
                        return Err(ProviderError::ValidationError {
                            message: "OpenCode session cwd must be absolute".into(),
                        });
                    }
                    super::v2::create_body(
                        &cwd.to_string_lossy(),
                        initial_model.as_deref(),
                        initial_variant.as_deref(),
                    )
                    .map_err(|message| ProviderError::ValidationError { message })?
                } else {
                    serde_json::to_value(SessionCreateRequest::default()).unwrap()
                };
                let response = http
                    .post(&create_url)
                    .basic_auth("opencode", Some(&server_handle.server_password))
                    .json(&body)
                    .send()
                    .await
                    .map_err(|err| ProviderError::RpcError {
                        message: format!("session_create_send_failed: {err}"),
                    })?;

                let status = response.status();
                if !status.is_success() {
                    return Err(ProviderError::RpcError {
                        message: format!("session_create_http_status_{}", status.as_u16()),
                    });
                }
                let value: serde_json::Value =
                    response
                        .json()
                        .await
                        .map_err(|err| ProviderError::RpcError {
                            message: format!("session_create_decode_failed: {err}"),
                        })?;
                let session_resp: SessionResponse = serde_json::from_value(if native_v2 {
                    value["data"].clone()
                } else {
                    value
                })
                .map_err(|err| ProviderError::RpcError {
                    message: format!("session_create_decode_failed: {err}"),
                })?;
                session_resp.id
            }
        };
        let provider_session_id = ProviderSessionId(session_id.clone());

        if let Some(mcp) = &mcp {
            mcp.session.bind_session(&provider_session_id.0);
            if let Err(error) =
                grant_session_tools(&http, &server_handle, &provider_session_id.0, &mcp.name).await
            {
                eprintln!("[codemux::opencode] MCP tool grant failed: {error}");
                let _ = event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
                    thread_id: Some(thread_id.clone()),
                    message: format!(
                        "Codemux MCP servers are unavailable in this OpenCode session ({error})."
                    ),
                    original_payload: None,
                });
            }
        }
        let initial_turn = TurnId(format!("turn_{}", Uuid::new_v4()));
        let event_ctx = Arc::new(Mutex::new(EventContext {
            thread_id: thread_id.clone(),
            turn_id: initial_turn,
            provider_session_id: provider_session_id.clone(),
            turn_active: false,
            context_window_tokens: None,
            model_cost: None,
        }));
        // Best-effort: the numeric context window lives only in the
        // upstream provider catalogue, so resolve it off the hot path.
        // Failure is non-fatal — the meter simply renders a bare token
        // count until (or unless) a number lands.
        spawn_context_window_probe(
            server_handle.base_url.clone(),
            server_handle.server_password.clone(),
            initial_model.clone(),
            server_handle.api,
            event_ctx.clone(),
        );

        // Shared liveness flag: the SSE listener flips it when it exhausts
        // its reconnect budget (server gone), which makes `has_session`
        // report the session dead so the next send auto-resumes through
        // `ensure_live_session` rather than POSTing to a corpse.
        let dead = Arc::new(AtomicBool::new(false));
        let router = Arc::new(Mutex::new(SseRouter::new(session_id.clone())));
        // Reuse the carried state when this rebuild readopted the same
        // OpenCode session id; a genuinely new session starts clean.
        let usage = match carried_usage {
            Some(carried) if did_resume => carried,
            _ => Arc::new(Mutex::new(OpenCodeUsageState::default())),
        };
        let queue_events = event_tx.subscribe();
        let (ready_tx, ready) =
            tokio::sync::watch::channel(server_handle.api == super::api::OpenCodeApi::Legacy);
        let peer = SsePeer {
            api: server_handle.api,
            ready: ready_tx,
            directory: directory.clone(),
            session_id: session_id.clone(),
            event_ctx: event_ctx.clone(),
            router: router.clone(),
            dead: dead.clone(),
            // Written by the listener task (this session spawns exactly
            // one); the session keeps a handle so `set_model` can
            // invalidate the previous model's context window.
            usage: usage.clone(),
        };
        let sse_handle = spawn_sse_listener(
            server_handle.base_url.clone(),
            server_handle.server_password.clone(),
            peer,
            event_tx.clone(),
        );

        let _ = event_tx.send(ProviderRuntimeEvent::SessionConfigured {
            thread_id: thread_id.clone(),
            provider_session_id: provider_session_id.clone(),
        });
        // Persist the server-side session id (via the command layer's
        // `ResumeCursorUpdated` handler) so a later live rebuild after a dead
        // SSE listener can readopt it and keep the conversation context.
        // OpenCode never emits this on its own (no SDK cursor notification), so
        // the adapter surfaces it here on every session start — fresh or
        // resumed — mirroring the `{"resume": id}` shape Claude/Codex use.
        // This event heals the row on rebuilds; the *initial* session's cursor
        // is persisted synchronously by `agent_chat_start_session` from the
        // `ProviderSession.resume_cursor` the provider returns, because this
        // event races the row upsert across the bridge task.
        let _ = event_tx.send(ProviderRuntimeEvent::ResumeCursorUpdated {
            thread_id: thread_id.clone(),
            resume_cursor: super::agent::resume_cursor_for(&provider_session_id),
        });

        let session = Arc::new(Self {
            thread_id,
            provider_session_id,
            current_model: Mutex::new(initial_model),
            current_variant: Mutex::new(initial_variant),
            agent: Mutex::new((native_v2 && did_resume).then_some("build")),
            applied_agent: Mutex::new(None),
            ask_turn: AtomicBool::new(resuming_ask),
            ask_permissions_may_be_installed: AtomicBool::new(resuming_ask),
            reminder_pending: AtomicBool::new(false),
            server_handle,
            mcp,
            directory,
            http,
            event_ctx,
            router,
            usage,
            sse_handle: Mutex::new(Some(sse_handle)),
            event_tx,
            dead,
            closing: tokio::sync::watch::channel(false).0,
            ready,
            outbound: Mutex::new(()),
            queued: Mutex::new(VecDeque::new()),
            queue_hold: Default::default(),
            queue_worker: Mutex::new(None),
            native_requests: Mutex::new(Vec::new()),
            native_admissions: Mutex::new(Vec::new()),
            native_teardown: Mutex::new(None),
            native_inputs: Arc::new(Mutex::new(HashSet::new())),
            teardown_requested: AtomicBool::new(false),
            teardown_complete: AtomicBool::new(false),
            handed_off: AtomicBool::new(false),
        });
        if native_v2 {
            if let Err(error) = session.wait_ready().await {
                let _ = session.shutdown().await;
                return Err(error);
            }
            // A resumed conversation keeps its native history, while explicit
            // picker choices still require a successful native model ACK.
            let model = session.current_model.lock().await.clone();
            let variant = session.current_variant.lock().await.clone();
            if did_resume || (model.is_none() && variant.is_some()) {
                let selected = match model {
                    Some(model) => Some(model),
                    None if variant.is_some() => Some(session.default_native_model().await?),
                    _ => None,
                };
                if let Some(model) = selected {
                    if let Err(error) = session.apply_native_model(&model, variant.as_deref()).await
                    {
                        let _ = session.shutdown().await;
                        return Err(error);
                    }
                    *session.current_model.lock().await = Some(model);
                }
            }
        }
        let active = session.event_ctx.lock().await.turn_active;
        let status = if active {
            SessionStatus::Running {
                active_turn: session.event_ctx.lock().await.turn_id.clone(),
            }
        } else {
            SessionStatus::Ready
        };
        let _ = session
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: session.thread_id.clone(),
                status,
            });
        session.start_queue_worker(queue_events).await;
        Ok(session)
    }

    async fn start_queue_worker(
        self: &Arc<Self>,
        mut events: broadcast::Receiver<ProviderRuntimeEvent>,
    ) {
        let weak = Arc::downgrade(self);
        let handle = tokio::spawn(async move {
            loop {
                let event = match events.recv().await {
                    Ok(event) => event,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        if let Some(session) = weak.upgrade() {
                            session.drain_queue().await;
                        }
                        continue;
                    }
                    Err(_) => break,
                };
                let Some(session) = weak.upgrade() else { break };
                match event {
                    ProviderRuntimeEvent::RequestOpened { thread_id, request_id, request_kind, .. }
                        if thread_id == session.thread_id
                            && request_kind == "tool_permission"
                            && session.ask_turn.load(Ordering::SeqCst) =>
                    {
                        if let Err(error) = session.respond_to_request(request_id, ApprovalDecision::Deny {
                            message: "Ask mode only permits read-only tools.".into(),
                        }).await {
                            log::warn!("Could not decline an Ask mode permission request: {error}");
                        }
                    }
                    ProviderRuntimeEvent::TurnCompleted {
                        thread_id, turn_id, ..
                    } if thread_id == session.thread_id => {
                        if let Some(mcp) = &session.mcp {
                            mcp.session.authority.finish(&turn_id.0);
                        }
                    }
                    ProviderRuntimeEvent::SessionStateChanged {
                        thread_id,
                        status: SessionStatus::Ready,
                    } if thread_id == session.thread_id => session.drain_queue().await,
                    ProviderRuntimeEvent::SessionStateChanged {
                        thread_id,
                        status: SessionStatus::Closed | SessionStatus::Error { .. },
                    } if thread_id == session.thread_id => session.cancel_all_queued().await,
                    _ => {}
                }
            }
        });
        *self.queue_worker.lock().await = Some(handle);
    }

    pub async fn enqueue_or_send(
        &self,
        input: crate::agent_provider::SendTurnInput,
    ) -> Result<crate::agent_provider::TurnStartResult, ProviderError> {
        let _outbound = self.outbound.lock().await;
        if self.is_dead() {
            return Err(ProviderError::SessionClosed {
                thread_id: self.thread_id.clone(),
            });
        }
        let turn_active = self.turn_active().await;
        // A message sent by hand after a Stop goes first; the held queue
        // follows it once it starts.
        let held = input.releases_queue_hold() && self.queue_hold().goes_first();
        if turn_active {
            let result = self.queue_input(input, None).await?;
            if held {
                // Still settling the stopped turn: queue it ahead instead.
                let mut queue = self.queued.lock().await;
                if let Some(item) = queue.pop_back() {
                    self.queue_hold().release_with(&item.0);
                    queue.push_front(item);
                    let _ = self.event_tx.send(crate::agent_provider::queue_edit::reordered(&queue, &self.thread_id));
                }
            }
            return Ok(result);
        }
        if !held && !self.queued.lock().await.is_empty() {
            let result = self.queue_input(input, None).await?;
            // Refused items can leave an idle, nonempty queue. No running
            // turn will emit Ready, so this enqueue must schedule its drain.
            drop(_outbound);
            self.drain_queue().await;
            return Ok(result);
        }
        let was_held = input.releases_queue_hold() && self.queue_hold().take();
        let result = self.dispatch_input(input, false, None).await;
        self.restore_hold_unless_started(was_held, &result).await;
        result
    }

    fn queue_hold(&self) -> std::sync::MutexGuard<'_, crate::agent_provider::queue_hold::QueueHold> {
        self.queue_hold.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Keep queued turns queued after a user Stop; see `queue_hold`.
    pub fn hold_queue(&self) {
        self.queue_hold().hold();
    }

    async fn queue_input(
        &self,
        input: crate::agent_provider::SendTurnInput,
        existing_id: Option<String>,
    ) -> Result<crate::agent_provider::TurnStartResult, ProviderError> {
        let is_existing = existing_id.is_some();
        let id = existing_id.unwrap_or_else(|| format!("opencode-queued-{}", Uuid::new_v4()));
        if let Some(checkpoint) = &input.turn_checkpoint { checkpoint.queued(&id)?; }
        let text = input
            .display_text
            .clone()
            .unwrap_or_else(|| input.text.clone());
        let client_nonce = input.client_nonce.clone();
        let mut queue = self.queued.lock().await;
        if is_existing {
            queue.retain(|(key, _)| key != &id);
            queue.push_front((id.clone(), input));
        } else {
            queue.push_back((id.clone(), input));
            let _ = self.event_tx.send(ProviderRuntimeEvent::TurnQueued {
                provenance: crate::agent_provider::message::MessageProvenance::queued_turn(),
                thread_id: self.thread_id.clone(),
                queued_id: id.clone(),
                client_nonce,
                text,
            });
        }
        Ok(crate::agent_provider::TurnStartResult {
            turn_id: TurnId(String::new()),
            queued_id: Some(id),
            steered: false,
        })
    }

    pub async fn steer_turn(
        &self,
        input: crate::agent_provider::SendTurnInput,
    ) -> Result<crate::agent_provider::TurnStartResult, ProviderError> {
        let _outbound = self.outbound.lock().await;
        let was_held = input.releases_queue_hold() && self.queue_hold().take();
        let result = self.dispatch_input(input, true, None).await;
        self.restore_hold_unless_started(was_held, &result).await;
        result
    }

    /// A send that started a new turn is a message sent by hand, which
    /// releases a queue held by Stop. Guidance or a failure restores the hold
    /// taken before it (a Stop meanwhile holds it anyway). A send deferred
    /// into the queue is still sent by hand: it goes first through the
    /// restored hold, unless a Stop arrived meanwhile.
    async fn restore_hold_unless_started(
        &self,
        was_held: bool,
        result: &Result<crate::agent_provider::TurnStartResult, ProviderError>,
    ) {
        match result {
            Ok(deferred) if was_held && deferred.queued_id.is_some() => {
                let id = deferred.queued_id.as_deref().unwrap_or_default();
                let mut queue = self.queued.lock().await;
                let mut hold = self.queue_hold();
                if !hold.settle_take(was_held, false) {
                    // A Stop arrived meanwhile and holds the queue.
                    return;
                }
                if let Some(index) = queue.iter().position(|(key, _)| key == id) {
                    let item = queue.remove(index).unwrap();
                    queue.push_front(item);
                    if index > 0 {
                        let _ = self.event_tx.send(crate::agent_provider::queue_edit::reordered(&queue, &self.thread_id));
                    }
                }
                hold.release_with(id);
            }
            _ => {
                let started = matches!(result, Ok(started) if !started.steered && started.queued_id.is_none());
                self.queue_hold().settle_take(was_held, started);
            }
        }
    }

    async fn dispatch_input(
        &self,
        input: crate::agent_provider::SendTurnInput,
        steer: bool,
        queued_id: Option<String>,
    ) -> Result<crate::agent_provider::TurnStartResult, ProviderError> {
        if self.is_dead() {
            return Err(ProviderError::SessionClosed {
                thread_id: self.thread_id.clone(),
            });
        }
        let steered = steer && self.event_ctx.lock().await.turn_active;
        if steered {
            input.require_steerable_mode()?;
        }
        let checkpoint = input.turn_checkpoint.as_ref().filter(|_| !steered);
        if let Some(checkpoint) = checkpoint {
            checkpoint.prepare().await;
        }
        let result = self
            .post_turn(
                input.is_ask(),
                input.text.clone(),
                input.images.clone(),
                input.model_override.clone(),
                input.effort_override.clone(),
                steered,
                input.turn_checkpoint.clone(),
            )
            .await;
        match result {
            Ok(Some(turn_id)) => {
                if let Some(checkpoint) = checkpoint {
                    checkpoint.commit().await;
                }
                Ok(crate::agent_provider::TurnStartResult {
                    turn_id,
                    queued_id: None,
                    steered,
                })
            }
            Ok(None) => {
                if let Some(checkpoint) = checkpoint {
                    checkpoint.defer().await;
                }
                // A background execution can resume while model preparation
                // awaits its ACK. Preserve this input for the next idle turn.
                self.queue_input(input, queued_id).await
            }
            Err(error) => {
                if let Some(checkpoint) = checkpoint {
                    checkpoint.abort().await;
                }
                Err(error)
            }
        }
    }

    async fn drain_queue(&self) {
        let _outbound = self.outbound.lock().await;
        if self.is_dead() {
            self.cancel_all_queued().await;
            return;
        }
        while !self.turn_active().await {
            if let Err(error) = self.set_ask_permissions(false).await {
                log::warn!("Could not restore the chat permission rules: {error}");
            } else {
                self.ask_turn.store(false, Ordering::SeqCst);
            }
            let mut queue = self.queued.lock().await;
            let next = queue.iter().position(|(id,input)| self.queue_hold().can_select(id, input.queued_delivery_state()));
            let Some((id, input)) = next.and_then(|i|queue.remove(i)) else { return; };
            drop(queue);
            let text = input
                .display_text
                .clone()
                .unwrap_or_else(|| input.text.clone());
            let retained_input = input.clone();
            if input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Disposed {
                let _ = self.event_tx.send(ProviderRuntimeEvent::QueuedTurnCancelled {thread_id:self.thread_id.clone(),queued_id:id});
                continue;
            }
            match self.dispatch_input(input, false, Some(id.clone())).await {
                Ok(result) if result.queued_id.is_some() => return,
                Ok(result) => {
                    self.queue_hold().settle(&id, true);
                    let _ = self
                        .event_tx
                        .send(ProviderRuntimeEvent::QueuedTurnDispatched {
                            steered: false,
                            thread_id: self.thread_id.clone(),
                            queued_id: id,
                            turn_id: result.turn_id,
                            text,
                        });
                    return;
                }
                Err(error) => {
                    self.queue_hold().settle(&id, false);
                    match retained_input.queued_delivery_state() {
                        crate::agent_provider::types::QueuedDeliveryState::Held => {
                            self.queued.lock().await.push_front((id, retained_input));
                            self.queue_hold().hold();
                            return;
                        }
                        crate::agent_provider::types::QueuedDeliveryState::Blocked => {
                            self.queued.lock().await.push_front((id, retained_input));
                            continue;
                        }
                        crate::agent_provider::types::QueuedDeliveryState::Disposed => {
                            log::debug!("Disposed queued wake {id}");
                            let _ = self.event_tx.send(ProviderRuntimeEvent::QueuedTurnCancelled { thread_id: self.thread_id.clone(), queued_id: id });
                            continue;
                        }
                        crate::agent_provider::types::QueuedDeliveryState::Ready => {}
                    }
                    let _ = self.event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
                        thread_id: Some(self.thread_id.clone()),
                        message: format!("Queued message failed: {error}"),
                        original_payload: None,
                    });
                    let _ = self
                        .event_tx
                        .send(ProviderRuntimeEvent::QueuedTurnCancelled {
                            thread_id: self.thread_id.clone(),
                            queued_id: id,
                        });
                }
            }
        }
    }

    pub async fn cancel_queued(&self, id: &str) -> bool {
        let _outbound = self.outbound.lock().await;
        let mut queue = self.queued.lock().await;
        let Some(index) = queue.iter().position(|(key, _)| key == id) else {
            return false;
        };
        queue.remove(index);
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::QueuedTurnCancelled {
                thread_id: self.thread_id.clone(),
                queued_id: id.into(),
            });
        true
    }

    /// Holds `outbound` like a cancel or steer does, so an item a steer is
    /// delivering cannot change on the way.
    pub async fn edit_queued(&self, id: &str, text: &str) -> Result<bool, ProviderError> {
        let _outbound = self.outbound.lock().await;
        let mut queue = self.queued.lock().await;
        let Some(text) = crate::agent_provider::queue_edit::edit(&mut queue, &self.thread_id, id, text)? else {
            return Ok(false);
        };
        let _ = self.event_tx.send(ProviderRuntimeEvent::QueuedTurnEdited {
            thread_id: self.thread_id.clone(),
            queued_id: id.into(),
            text,
        });
        Ok(true)
    }

    pub async fn move_queued(&self, id: &str, before: Option<&str>) -> Result<bool, ProviderError> {
        let _outbound = self.outbound.lock().await;
        let mut queue = self.queued.lock().await;
        let moved = {
            let hold = self.queue_hold();
            crate::agent_provider::queue_edit::move_before(&mut queue, &self.thread_id, id, before, hold.pinned())?
        };
        let Some(queued_ids) = moved else { return Ok(false) };
        let _ = self.event_tx.send(ProviderRuntimeEvent::QueuedTurnsReordered {
            thread_id: self.thread_id.clone(),
            queued_ids,
        });
        Ok(true)
    }

    async fn cancel_all_queued(&self) {
        for (id, _) in self.queued.lock().await.drain(..) {
            let _ = self
                .event_tx
                .send(ProviderRuntimeEvent::QueuedTurnCancelled {
                    thread_id: self.thread_id.clone(),
                    queued_id: id,
                });
        }
    }

    pub async fn send_queued_now(&self, id: &str, steer: bool) -> Result<(), ProviderError> {
        let outbound = self.outbound.lock().await;
        let input = self
            .queued
            .lock()
            .await
            .iter()
            .find(|(key, _)| key == id)
            .map(|(_, input)| input.clone());
        let Some(input) = input else { return Ok(()) };
        input.authorize_queue_promotion()?;
        if steer {
            let text = input
                .display_text
                .clone()
                .unwrap_or_else(|| input.text.clone());
            let was_held = self.queue_hold().take();
            let result = self.dispatch_input(input, true, Some(id.into())).await;
            self.restore_hold_unless_started(was_held, &result).await;
            let result = result?;
            if result.queued_id.is_some() {
                return Ok(());
            }
            self.queued.lock().await.retain(|(key, _)| key != id);
            let _ = self
                .event_tx
                .send(ProviderRuntimeEvent::QueuedTurnDispatched {
                    steered: result.steered,
                    thread_id: self.thread_id.clone(),
                    queued_id: id.into(),
                    turn_id: result.turn_id,
                    text,
                });
        } else {
            // Keep the queue unchanged if the abort fails. The outbound lock
            // prevents the completion worker from draining before promotion.
            // Mark the release first so a Stop during the abort clears it.
            let previous_release = self.queue_hold().release_with(id);
            if self.turn_active().await {
                if let Err(error) = self.until_closed(self.interrupt()).await {
                    self.queue_hold().revert_release(id, previous_release);
                    return Err(error);
                }
            }
            let mut queue = self.queued.lock().await;
            if let Some(index) = queue.iter().position(|(key, _)| key == id) {
                let item = queue.remove(index).unwrap();
                queue.push_front(item);
                if index > 0 {
                    let _ = self.event_tx.send(crate::agent_provider::queue_edit::reordered(&queue, &self.thread_id));
                }
            }
        }
        drop(outbound);
        self.drain_queue().await;
        Ok(())
    }

    async fn wait_ready(&self) -> Result<(), ProviderError> {
        if self.server_handle.api == super::api::OpenCodeApi::Legacy {
            return Ok(());
        }
        let mut ready = self.ready.clone();
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            while !*ready.borrow_and_update() {
                ready.changed().await.map_err(|_| ProviderError::RpcError {
                    message: "OpenCode event stream closed before readiness".into(),
                })?;
            }
            Ok(())
        })
        .await
        .map_err(|_| ProviderError::Timeout {
            operation: "OpenCode server.connected handshake".into(),
            elapsed_ms: 15000,
        })?
    }

    async fn default_native_model(&self) -> Result<String, ProviderError> {
        let response = self
            .http
            .get(format!(
                "{}/api/model/default",
                self.server_handle.base_url.trim_end_matches('/')
            ))
            .basic_auth("opencode", Some(&self.server_handle.server_password))
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| ProviderError::RpcError {
                message: e.to_string(),
            })?
            .error_for_status()
            .map_err(|e| ProviderError::RpcError {
                message: e.to_string(),
            })?;
        let value: serde_json::Value =
            response.json().await.map_err(|e| ProviderError::RpcError {
                message: e.to_string(),
            })?;
        let data = &value["data"];
        match (data["providerID"].as_str(), data["id"].as_str()) {
            (Some(provider), Some(id)) => Ok(format!("{provider}/{id}")),
            _ => Err(ProviderError::ValidationError {
                message: "Select a model before choosing an OpenCode effort.".into(),
            }),
        }
    }

    async fn apply_native_model(
        &self,
        model: &str,
        variant: Option<&str>,
    ) -> Result<(), ProviderError> {
        let model = super::v2::model_ref(model, variant)
            .map_err(|message| ProviderError::ValidationError { message })?;
        let response = self
            .http
            .post(format!(
                "{}/api/session/{}/model",
                self.server_handle.base_url.trim_end_matches('/'),
                urlencoding::encode(&self.provider_session_id.0)
            ))
            .basic_auth("opencode", Some(&self.server_handle.server_password))
            .json(&serde_json::json!({"model":model}))
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| ProviderError::RpcError {
                message: format!("model_send_failed: {e}"),
            })?;
        if !response.status().is_success() {
            return Err(ProviderError::RpcError {
                message: format!("model_http_status_{}", response.status().as_u16()),
            });
        }
        Ok(())
    }

    async fn apply_native_agent(&self, agent: &str) -> Result<(), ProviderError> {
        let response = self
            .http
            .post(format!(
                "{}/api/session/{}/agent",
                self.server_handle.base_url.trim_end_matches('/'),
                urlencoding::encode(&self.provider_session_id.0)
            ))
            .basic_auth("opencode", Some(&self.server_handle.server_password))
            .json(&serde_json::json!({ "agent": agent }))
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| ProviderError::RpcError {
                message: format!("agent_send_failed: {e}"),
            })?;
        if !response.status().is_success() {
            return Err(ProviderError::RpcError {
                message: format!("agent_http_status_{}", response.status().as_u16()),
            });
        }
        Ok(())
    }

    /// Select the agent for the next turn. Native sessions switch now, so
    /// OpenCode's mode reminder is queued before the user's next prompt, the
    /// way its own agent switch works; a running turn continues in it.
    pub async fn select_agent(&self, agent: &'static str) -> Result<(), ProviderError> {
        self.until_closed(async {
            self.ensure_open()?;
            let _outbound = self.outbound.lock().await;
            // A rejected switch must leave the previous selection in force.
            if self.server_handle.api == super::api::OpenCodeApi::V2 {
                // A running turn continues in the new agent, so its Codemux
                // calls take the new policy: calls admitted under the old one
                // end, and none is admitted while the switch is in flight.
                // OpenCode 1 chats carry no Codemux tools.
                let mode = Self::gateway_mode(agent);
                let _transition = self
                    .mcp
                    .as_ref()
                    .filter(|mcp| mcp.session.caller().permission_mode.as_deref() != Some(mode))
                    .map(|mcp| mcp.session.authority.policy_transition());
                let switched = self.switch_native_agent(agent).await;
                self.settle_agent_switch(agent, &switched).await;
                switched?;
            }
            *self.agent.lock().await = Some(agent);
            Ok(())
        })
        .await
    }

    /// Publish a live switch's outcome to the gateway. A refused switch keeps
    /// the old policy. One whose answer was lost may still have landed, so a
    /// switch to Plan fails closed, and the next prompt re-reads the server's
    /// agent and applies the selected one (Build when none was selected)
    /// before it reopens the policy.
    async fn settle_agent_switch(&self, agent: &'static str, switched: &Result<bool, ProviderError>) {
        let ambiguous = matches!(switched, Err(ProviderError::RpcError { message })
            if message.starts_with("agent_send_failed"));
        if ambiguous {
            *self.applied_agent.lock().await = None;
            self.agent.lock().await.get_or_insert("build");
        }
        let mode = Self::gateway_mode(agent);
        if let Some(mcp) = &self.mcp {
            if switched.is_ok() || (ambiguous && mode == "plan") {
                mcp.session.set_mode(Some(mode.into()));
            }
        }
    }

    /// The Codemux gateway policy mode an OpenCode agent runs under.
    fn gateway_mode(agent: &str) -> &'static str {
        if agent == "plan" {
            "plan"
        } else {
            "default"
        }
    }

    /// Switch the native agent unless it is already applied. Returns whether
    /// OpenCode will queue a Plan mode reminder for the switch.
    async fn switch_native_agent(&self, agent: &'static str) -> Result<bool, ProviderError> {
        let mut previous = *self.applied_agent.lock().await;
        let unknown = previous.is_none();
        if unknown {
            // A resumed session keeps whatever agent it last ran; leaving a
            // native Plan queues a reminder too.
            previous = self.native_agent().await;
        }
        if previous == Some(agent) {
            *self.applied_agent.lock().await = Some(agent);
            return Ok(false);
        }
        if unknown && agent == "plan" {
            // OpenCode 2.0 starts a directory's Plan reminder listener lazily
            // and drops the switch that wakes it. Listing the directory's
            // agents starts it first.
            self.load_native_agents().await;
        }
        self.apply_native_agent(agent).await?;
        self.ensure_open()?;
        *self.applied_agent.lock().await = Some(agent);
        let reminder = agent == "plan" || previous == Some("plan");
        // A running turn takes the reminder at its next step.
        if reminder && !self.turn_active().await {
            self.reminder_pending.store(true, Ordering::Relaxed);
        }
        Ok(reminder)
    }

    /// The session's current native agent from its latest agent switch.
    /// `None` when unknown, never switched (its default agent) or custom.
    async fn native_agent(&self) -> Option<&'static str> {
        let response = self
            .http
            .get(format!(
                "{}/api/session/{}/message?type=agent-switched&order=desc&limit=1",
                self.server_handle.base_url.trim_end_matches('/'),
                urlencoding::encode(&self.provider_session_id.0)
            ))
            .basic_auth("opencode", Some(&self.server_handle.server_password))
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
            .ok()
            .filter(|response| response.status().is_success())?;
        let page: serde_json::Value = response.json().await.ok()?;
        match page["data"][0]["agent"].as_str()? {
            "plan" => Some("plan"),
            "build" => Some("build"),
            _ => None,
        }
    }

    /// Best-effort: the directory comes from the client's default header.
    async fn load_native_agents(&self) {
        let _ = self
            .http
            .get(format!(
                "{}/api/agent",
                self.server_handle.base_url.trim_end_matches('/')
            ))
            .basic_auth("opencode", Some(&self.server_handle.server_password))
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await;
    }

    /// Best-effort, bounded wait for the reminder an agent switch queues
    /// asynchronously; a prompt that overtakes it gets a second step that
    /// answers the late reminder alone. On timeout the prompt still goes out.
    async fn wait_for_native_reminder(&self) {
        let url = format!(
            "{}/api/session/{}/inbox",
            self.server_handle.base_url.trim_end_matches('/'),
            urlencoding::encode(&self.provider_session_id.0)
        );
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            let inbox = self
                .http
                .get(&url)
                .basic_auth("opencode", Some(&self.server_handle.server_password))
                .timeout(std::time::Duration::from_secs(2))
                .send()
                .await;
            let Ok(inbox) = inbox else { return };
            let Ok(inbox) = inbox.json::<serde_json::Value>().await else {
                return;
            };
            let queued = inbox["data"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["type"] == "synthetic"));
            if queued {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// Whether the SSE listener has declared this session's server
    /// unreachable (reconnect budget exhausted). A dead session is
    /// treated as absent by the provider so the next send auto-resumes.
    /// The token-accounting handle this session drives.
    ///
    /// Exposed so the provider can key it by OpenCode session id and hand
    /// it back to a later rebuild that readopts the same id — see
    /// `OpenCodeAgentProvider::usage_states`.
    pub fn usage_state(&self) -> Arc<Mutex<OpenCodeUsageState>> {
        Arc::clone(&self.usage)
    }

    pub fn is_dead(&self) -> bool {
        self.dead.load(Ordering::Relaxed)
    }

    /// Whether a turn is currently in flight on this session. Reads the
    /// Legacy agent rules can be overridden by permissions saved on an
    /// imported session. Refuse when those rules could re-enable tools.
    async fn check_legacy_ask_permissions(&self) -> Result<(), ProviderError> {
        let session = self.session_permissions_snapshot("/session").await?;
        if session["permission"].as_array().into_iter().flatten().any(|rule| {
            rule["action"] != "deny"
                && !rule["permission"].as_str().is_some_and(|action| ASK_READ_ACTIONS.contains(&action))
        }) {
            return Err(ProviderError::ValidationError {
                message: "This conversation's saved rules can override the read-only agent. Start a new chat for Ask.".into(),
            });
        }
        Ok(())
    }

    async fn session_permissions_snapshot(&self, path: &str) -> Result<serde_json::Value, ProviderError> {
        let peer = self.native_peer();
        peer.request(reqwest::Method::GET, &format!("{path}/{}", peer.session))
            .timeout(std::time::Duration::from_secs(15))
            .send().await.and_then(reqwest::Response::error_for_status)
            .map_err(ask_permission_error)?
            .json().await.map_err(ask_permission_error)
    }

    /// Keep the normal rules as the prefix of a durable overlay, so a
    /// readopted session can restore them even after an app/server exit.
    async fn set_ask_permissions(&self, ask: bool) -> Result<(), ProviderError> {
        if self.server_handle.api != super::api::OpenCodeApi::V2
            || (!ask && !self.ask_permissions_may_be_installed.load(Ordering::SeqCst))
        {
            return Ok(());
        }
        let session = self.session_permissions_snapshot("/api/session").await?;
        let current = session["data"]["permissions"].as_array().map(Vec::as_slice).unwrap_or_default();
        let mut rules = current[..ask_rule_start(current)].to_vec();
        if ask {
            let agent = session["data"]["agent"].as_str().unwrap_or("build");
            let agents: serde_json::Value = self.native_peer()
                .request(reqwest::Method::GET, "/api/agent")
                .timeout(std::time::Duration::from_secs(15))
                .send().await.and_then(reqwest::Response::error_for_status)
                .map_err(ask_permission_error)?
                .json().await.map_err(ask_permission_error)?;
            let agent_rules = agents["data"].as_array().into_iter().flatten()
                .find(|entry| entry["id"] == agent)
                .and_then(|entry| entry["permissions"].as_array())
                .ok_or_else(|| ProviderError::ValidationError {
                    message: "The active agent did not expose read-only tool permissions.".into(),
                })?;
            append_ask_rules(&mut rules, agent_rules);
            self.ask_permissions_may_be_installed.store(true, Ordering::SeqCst);
        }
        if rules != current {
            let peer = self.native_peer();
            peer.request(reqwest::Method::PATCH, &format!("/api/session/{}", peer.session))
                .timeout(std::time::Duration::from_secs(15))
                .json(&serde_json::json!({"permissions": rules}))
                .send().await.and_then(reqwest::Response::error_for_status)
                .map_err(ask_permission_error)?;
        }
        if !ask {
            self.ask_permissions_may_be_installed.store(false, Ordering::SeqCst);
        }
        Ok(())
    }

    /// SSE routing context's `turn_active` flag (armed on send, cleared when
    /// the turn settles). Cheap in-memory check — does not touch the server.
    pub async fn turn_active(&self) -> bool {
        let ctx = self.event_ctx.lock().await;
        ctx.turn_active
            || (self.server_handle.api == super::api::OpenCodeApi::V2
                && self
                    .router
                    .lock()
                    .await
                    .native
                    .has_pending_user_admission(&self.provider_session_id.0))
    }

    /// Send a user turn. Mints a new Codemux turn id, threads it into
    /// the SSE routing context, then `POST`s `prompt_async`.
    pub async fn send_turn(
        &self,
        text: String,
        images: Vec<ImageInput>,
        model_override: Option<String>,
        effort_override: Option<String>,
    ) -> Result<TurnId, ProviderError> {
        let _outbound = self.outbound.lock().await;
        self.post_turn(false, text, images, model_override, effort_override, false, None)
            .await?
            .ok_or_else(|| ProviderError::ValidationError {
                message: "OpenCode execution resumed before this turn could be admitted. Queue the prompt or steer the active turn.".into(),
            })
    }

    async fn post_turn(
        &self,
        ask: bool,
        text: String,
        images: Vec<ImageInput>,
        model_override: Option<String>,
        effort_override: Option<String>,
        steer: bool,
        checkpoint: Option<Arc<dyn crate::agent_provider::types::TurnDispatchCheckpoint>>,
    ) -> Result<Option<TurnId>, ProviderError> {
        self.until_closed(self.post_turn_open(
            ask,
            text,
            images,
            model_override,
            effort_override,
            steer,
            checkpoint,
        ))
        .await
    }

    async fn post_turn_open(
        &self,
        ask: bool,
        text: String,
        images: Vec<ImageInput>,
        model_override: Option<String>,
        effort_override: Option<String>,
        steer: bool,
        checkpoint: Option<Arc<dyn crate::agent_provider::types::TurnDispatchCheckpoint>>,
    ) -> Result<Option<TurnId>, ProviderError> {
        self.ensure_open()?;
        self.wait_ready().await?;
        self.ensure_open()?;
        let current_model = self.current_model.lock().await.clone();
        let model = match model_override {
            Some(m) => Some(m),
            None => current_model.clone(),
        };
        // Per-turn effort wins; otherwise fall back to the session's
        // variant. OpenCode's `variant` selects the model's reasoning
        // effort on each `prompt_async`.
        let variant = match effort_override {
            Some(v) => Some(v),
            None if self.server_handle.api == super::api::OpenCodeApi::V2
                && model != current_model =>
            {
                None
            }
            None => self.current_variant.lock().await.clone(),
        };
        let native = crate::agent_provider::slash_commands::leading_command(&text);
        if ask && native.is_some() {
            return Err(ProviderError::ValidationError {
                message: "Leave Ask mode to run a native command.".into(),
            });
        }
        if native.is_some() && steer {
            return Err(ProviderError::ValidationError {
                message: "Native commands cannot steer a running turn. Choose Queue or Interrupt and send.".into(),
            });
        }
        if matches!(native,Some(("compact",arguments)) if !arguments.is_empty() || !images.is_empty())
        {
            return Err(ProviderError::ValidationError {
                message: "OpenCode /compact accepts no arguments or images.".into(),
            });
        }
        let agent_text = match &self.mcp {
            Some(mcp) => mcp.prompt(&text),
            None => text.clone(),
        };
        let mut prompt =
            build_prompt_async_request(agent_text, model.as_deref(), variant.as_deref(), &images)
                .map_err(|err| ProviderError::ValidationError { message: err })?;
        let agent = *self.agent.lock().await;
        let native_v2 = self.server_handle.api == super::api::OpenCodeApi::V2;
        prompt.agent = if ask && !native_v2 {
            self.check_legacy_ask_permissions().await?;
            Some(super::server::LEGACY_ASK_AGENT.into())
        } else {
            agent.map(str::to_string)
        };
        let (endpoint, body) = if native_v2 {
            if let Some(checkpoint) = &checkpoint {
                checkpoint.verify_dispatch()?;
            }
            let selected_variant = variant.as_deref().filter(|v| !v.is_empty());
            if model != *self.current_model.lock().await
                || selected_variant != self.current_variant.lock().await.as_deref()
            {
                let selected_model = match model.clone() {
                    Some(model) => model,
                    None => self.default_native_model().await?,
                };
                self.apply_native_model(&selected_model, selected_variant)
                    .await?;
                self.ensure_open()?;
                *self.current_model.lock().await = Some(selected_model.clone());
                *self.current_variant.lock().await = selected_variant.map(str::to_string);
                self.refresh_model_context(selected_model).await;
            }
            // Normally applied when selected; this catches a rebuilt or
            // resumed session. Compaction is agent-agnostic.
            if let Some(agent) = agent.filter(|_| !steer && !matches!(native, Some(("compact", _))))
            {
                self.switch_native_agent(agent).await?;
            }
            // OpenCode runs pending steers before queued prompts, so a queued
            // prompt after a switch would first get a reply to the mode
            // reminder alone. Steering it batches both into one step. A
            // command's own execution takes the reminder instead.
            let reminder_pending =
                !steer && self.reminder_pending.swap(false, Ordering::Relaxed) && native.is_none();
            if reminder_pending {
                // OpenCode queues it asynchronously; a prompt sent right after
                // the toggle can still overtake it.
                self.wait_for_native_reminder().await;
                self.ensure_open()?;
            }
            let files: Vec<_> = prompt
                .parts
                .iter()
                .filter_map(|p| match p {
                    super::protocol::PartInput::File { url, filename, .. } => {
                        let mut file = serde_json::json!({"uri":url});
                        if let Some(name) = filename {
                            file["name"] = serde_json::json!(name);
                        }
                        Some(file)
                    }
                    _ => None,
                })
                .collect();
            match native {
                Some(("compact", arguments)) => {
                    if !arguments.is_empty() || !images.is_empty() {
                        return Err(ProviderError::ValidationError {
                            message: "OpenCode /compact accepts no arguments or images.".into(),
                        });
                    }
                    (
                        "compact",
                        serde_json::json!({"id":format!("msg_codemux_{}",Uuid::new_v4()),"delivery":"queue"}),
                    )
                }
                Some((name, arguments)) => {
                    let mut body =
                        serde_json::json!({"name":name,"text":arguments,"delivery":"queue"});
                    if !files.is_empty() {
                        body["files"] = serde_json::json!(files);
                    }
                    ("command", body)
                }
                None => {
                    let mut body = super::v2::prompt_body(&text, files, steer || reminder_pending);
                    body["id"] = serde_json::json!(format!("msg_codemux_{}", Uuid::new_v4()));
                    body["resume"] = serde_json::json!(false);
                    ("prompt", body)
                }
            }
        } else {
            match native {
                Some(("compact", arguments)) => {
                    if !arguments.is_empty() || !images.is_empty() {
                        return Err(ProviderError::ValidationError {
                            message: "OpenCode /compact accepts no arguments or images.".into(),
                        });
                    }
                    let model =
                        prompt
                            .model
                            .as_ref()
                            .ok_or_else(|| ProviderError::ValidationError {
                                message:
                                    "Select a model before compacting this OpenCode conversation."
                                        .into(),
                            })?;
                    (
                        "summarize",
                        serde_json::json!({ "providerID": model.provider_id, "modelID": model.model_id }),
                    )
                }
                Some((name, arguments)) => {
                    // /command expands native templates and accepts image file parts.
                    // Sending /name through prompt_async would only send literal prose.
                    let files: Vec<_> = prompt
                        .parts
                        .iter()
                        .filter(|part| matches!(part, super::protocol::PartInput::File { .. }))
                        .collect();
                    let mut body = serde_json::json!({
                        "command": name, "arguments": arguments, "parts": files,
                    });
                    // Optional Zod fields accept omission, not JSON null.
                    if let Some(model) = model.as_ref() {
                        body["model"] = serde_json::json!(model);
                    }
                    if let Some(variant) = prompt.variant.as_ref() {
                        body["variant"] = serde_json::json!(variant);
                    }
                    if let Some(agent) = agent {
                        body["agent"] = serde_json::json!(agent);
                    }
                    ("command", body)
                }
                None => ("prompt_async", serde_json::to_value(&prompt).unwrap()),
            }
        };
        if native_v2
            && !steer
            && self
                .router
                .lock()
                .await
                .native
                .awaiting_execution(&self.provider_session_id.0)
        {
            // The active snapshot can fall between a terminal commit and its
            // coordinator cleanup. Resolve that uncertainty with a read-only,
            // bounded probe; do not wait for idle or block the SSE listener.
            let response = self
                .http
                .get(format!(
                    "{}/api/session/active",
                    self.server_handle.base_url.trim_end_matches('/')
                ))
                .basic_auth("opencode", Some(&self.server_handle.server_password))
                .timeout(NATIVE_SHUTDOWN_GRACE)
                .send()
                .await
                .map_err(|e| ProviderError::RpcError {
                    message: format!("native_active_probe_failed: {e}"),
                })?
                .error_for_status()
                .map_err(|e| ProviderError::RpcError {
                    message: format!("native_active_probe_failed: {e}"),
                })?;
            let active: serde_json::Value =
                response.json().await.map_err(|e| ProviderError::RpcError {
                    message: format!("native_active_probe_decode_failed: {e}"),
                })?;
            let sessions = active["data"]
                .as_object()
                .ok_or_else(|| ProviderError::RpcError {
                    message: "native_active_probe_missing_data".into(),
                })?;
            if sessions.contains_key(&self.provider_session_id.0) {
                return Ok(None);
            }
            self.router
                .lock()
                .await
                .native
                .clear_deferred_execution(&self.provider_session_id.0);
        }
        if !steer {
            if (ask || self.ask_permissions_may_be_installed.load(Ordering::SeqCst))
                && self.turn_active().await
            {
                return Ok(None);
            }
            self.set_ask_permissions(ask).await?;
        }
        let turn_id = loop {
            // Model preparation can outlive the reconciled event stream.
            // Wait outside its locks, then fence the reservation commit too.
            self.wait_ready().await?;
            let mut ctx = self.event_ctx.lock().await;
            let mut router = if native_v2 {
                Some(self.router.lock().await)
            } else {
                None
            };
            let ready = *self.ready.borrow();
            self.ensure_open()?;
            if native_v2 && !ready {
                continue;
            }
            if native_v2
                && !steer
                && (ctx.turn_active
                    || router.as_ref().is_some_and(|router| {
                        router
                            .native
                            .awaiting_execution(&self.provider_session_id.0)
                            || router
                                .native
                                .has_pending_user_admission(&self.provider_session_id.0)
                    }))
            {
                return Ok(None);
            }
            if let Some(checkpoint) = &checkpoint {
                checkpoint.authorize_dispatch()?;
            }
            if !steer {
                self.ask_turn.store(ask, Ordering::SeqCst);
                ctx.turn_id = TurnId(format!("turn_{}", Uuid::new_v4()));
            }
            // Durable staging is not execution ownership. Native delivered
            // identity, rather than an unrelated Started, claims this User turn.
            ctx.turn_active = !(native_v2 && endpoint == "prompt" && !steer);
            if native_v2 && endpoint == "prompt" && !steer {
                if let (Some(router), Some(id)) = (router.as_mut(), body["id"].as_str()) {
                    router.native.remember_user_admission(
                        &self.provider_session_id.0,
                        id,
                        &ctx.turn_id.0,
                    );
                }
            }
            if !steer {
                if let Some(mcp) = &self.mcp {
                    let agent = (*self.agent.lock().await).unwrap_or("build");
                    mcp.session.set_mode(Some(if ask { "plan" } else { Self::gateway_mode(agent) }.into()));
                    mcp.session.begin(&ctx.turn_id.0, checkpoint.as_ref())?;
                }
            }
            break ctx.turn_id.clone();
        };
        if !steer {
            let _ = self
                .event_tx
                .send(ProviderRuntimeEvent::SessionStateChanged {
                    thread_id: self.thread_id.clone(),
                    status: SessionStatus::Running {
                        active_turn: turn_id.clone(),
                    },
                });
        }
        if native_v2 {
            return self
                .post_native_admission(endpoint, body, turn_id, steer)
                .await
                .map(Some);
        }
        let url = format!(
            "{}{}/session/{}/{}",
            self.server_handle.base_url.trim_end_matches('/'),
            if native_v2 { "/api" } else { "" },
            urlencoding::encode(&self.provider_session_id.0),
            endpoint
        );
        let request = self
            .http
            .post(&url)
            .basic_auth("opencode", Some(&self.server_handle.server_password))
            .json(&body);
        if endpoint != "prompt_async" && !(native_v2 && matches!(endpoint, "prompt" | "compact")) {
            // Native endpoints respond only after generation completes. Keep
            // the composer/queue responsive while SSE streams the actual turn.
            let context = self.event_ctx.clone();
            let events = self.event_tx.clone();
            let thread_id = self.thread_id.clone();
            let expected_turn = turn_id.clone();
            let dead = self.dead.clone();
            let handle = tokio::spawn(async move {
                let result = request
                    .timeout(std::time::Duration::from_secs(600))
                    .send()
                    .await;
                let failure = match result {
                    Ok(response) if response.status().is_success() => response
                        .bytes()
                        .await
                        .err()
                        .map(|error| format!("{endpoint}_response_failed: {error}")),
                    Ok(response) => {
                        let status = response.status();
                        let body = response.text().await.unwrap_or_default();
                        Some(format!(
                            "{endpoint}_http_status_{}: {body}",
                            status.as_u16()
                        ))
                    }
                    Err(error) => Some(format!("{endpoint}_send_failed: {error}")),
                };
                // Successful generations settle on session.idle in the SSE
                // stream, after their final output. HTTP can arrive first;
                // settling here would route late output/idle to a queued turn.
                let Some(message) = failure else { return };
                let mut live = context.lock().await;
                // SSE may already have settled this turn and dispatched the
                // next. A late HTTP result must never clear that newer turn.
                if !dead.load(Ordering::Relaxed)
                    && live.turn_active
                    && live.turn_id == expected_turn
                {
                    live.turn_active = false;
                    let status = crate::agent_provider::TurnStatus::Error {
                        subtype: "native_command_failed".into(),
                        message,
                    };
                    let _ = events.send(ProviderRuntimeEvent::TurnCompleted {
                        thread_id: thread_id.clone(),
                        turn_id: expected_turn,
                        status,
                        usage: None,
                    });
                    let _ = events.send(ProviderRuntimeEvent::SessionStateChanged {
                        thread_id,
                        status: SessionStatus::Ready,
                    });
                }
            });
            let mut requests = self.native_requests.lock().await;
            requests.retain(|request| !request.is_finished());
            requests.push(handle);
            return Ok(Some(turn_id));
        }
        let response = request
            .timeout(std::time::Duration::from_secs(
                if native_v2 && endpoint == "compact" {
                    600
                } else {
                    15
                },
            ))
            .send()
            .await;
        let response = match response {
            Ok(r) => r,
            Err(err) => {
                // Transport failure does not prove that the server rejected the
                // request. Native admission is tracked separately above.
                if !steer {
                    self.event_ctx.lock().await.turn_active = false;
                    let _ = self
                        .event_tx
                        .send(ProviderRuntimeEvent::SessionStateChanged {
                            thread_id: self.thread_id.clone(),
                            status: SessionStatus::Ready,
                        });
                }
                return Err(ProviderError::RpcError {
                    message: format!("{endpoint}_send_failed: {err}"),
                });
            }
        };
        let status = response.status();
        if !status.is_success() {
            if !steer {
                self.event_ctx.lock().await.turn_active = false;
                let _ = self
                    .event_tx
                    .send(ProviderRuntimeEvent::SessionStateChanged {
                        thread_id: self.thread_id.clone(),
                        status: SessionStatus::Ready,
                    });
            }
            let body = response.text().await.unwrap_or_default();
            return Err(ProviderError::RpcError {
                message: format!("{endpoint}_http_status_{}: {body}", status.as_u16()),
            });
        }
        // SSE may already have completed the turn before this HTTP response.
        // Never re-arm it here. A steer retains the active turn's identity.
        Ok(Some(turn_id))
    }

    pub(crate) async fn has_unconfirmed_native_admissions(&self) -> bool {
        (self.teardown_requested.load(Ordering::Relaxed)
            && !self.teardown_complete.load(Ordering::Relaxed))
            || (self.server_handle.api == super::api::OpenCodeApi::V2
                && *self.closing.borrow()
                && !self.teardown_complete.load(Ordering::Relaxed))
            || self.native_admissions.lock().await.iter().any(|request| {
                match request.borrow().as_ref() {
                    Some(Ok(())) => false,
                    Some(Err(error)) if error.starts_with("native_http_status_") => false,
                    _ => true,
                }
            })
    }

    pub(crate) async fn handoff_dead_attachment(&self) -> Result<(), ProviderError> {
        let _outbound = self.outbound.lock().await;
        if !self.is_dead() || self.has_unconfirmed_native_admissions().await {
            return Err(ProviderError::RpcError {
                message: "native_attachment_handoff_requires_completed_fence".into(),
            });
        }
        // A rebuilt attachment readopts this same durable session. Its old
        // object's Drop must not later interrupt the newly resumed execution.
        self.handed_off.store(true, Ordering::Relaxed);
        Ok(())
    }

    fn native_peer(&self) -> NativeAdmissionPeer {
        NativeAdmissionPeer {
            http: self.http.clone(),
            base: self
                .server_handle
                .base_url
                .trim_end_matches('/')
                .to_string(),
            password: self.server_handle.server_password.clone(),
            session: urlencoding::encode(&self.provider_session_id.0).into_owned(),
            inputs: self.native_inputs.clone(),
        }
    }

    async fn post_native_admission(
        &self,
        endpoint: &'static str,
        mut body: serde_json::Value,
        turn_id: TurnId,
        // Wire delivery can be `steer` for a new turn (see `reminder_pending`).
        steered: bool,
    ) -> Result<TurnId, ProviderError> {
        let peer = self.native_peer();
        let closing = self.closing.subscribe();
        let (done, mut result) = tokio::sync::watch::channel(None);
        let input_id = body["id"].as_str().map(str::to_string);
        if let Some(id) = &input_id {
            self.native_inputs.lock().await.insert(id.clone());
        }
        // Register before spawning/writing. The closure-cancellable caller can
        // leave at any await, but shutdown still owns the original admission.
        let mut admissions = self.native_admissions.lock().await;
        self.ensure_open()?;
        admissions.retain(|request| match request.borrow().as_ref() {
            Some(Ok(())) => false,
            Some(Err(error)) if error.starts_with("native_http_status_") => false,
            _ => true,
        });
        admissions.push(result.clone());
        let events = self.event_tx.clone();
        let thread_id = self.thread_id.clone();
        let context = self.event_ctx.clone();
        let router = self.router.clone();
        let root_session = self.provider_session_id.0.clone();
        let expected_turn = turn_id.clone();
        let dead = self.dead.clone();
        let close = self.closing.clone();
        tokio::spawn(async move {
            let mut cleanup_failed = false;
            let mut admission: Result<(), String> = async {
                let path = format!("/api/session/{}/{endpoint}", peer.session);
                let bytes = NativeAdmissionPeer::acknowledged(
                    peer.request(reqwest::Method::POST, &path).json(&body),
                )
                .await?;
                if endpoint == "compact" {
                    let value: serde_json::Value = serde_json::from_slice(&bytes)
                        .map_err(|e| format!("native_compact_decode_failed: {e}"))?;
                    let id = value["data"]["id"]
                        .as_str()
                        .ok_or("native_compact_missing_identity")?;
                    // Compaction may coalesce into an existing pending item.
                    peer.inputs.lock().await.insert(id.to_string());
                }
                if endpoint == "prompt" && !*closing.borrow() {
                    // Reconcile the exact acknowledged input, then wake once.
                    // Never repeat this request after cancellation: cancelled
                    // IDs have no native tombstone and could be re-admitted.
                    body["resume"] = serde_json::json!(true);
                    NativeAdmissionPeer::acknowledged(
                        peer.request(reqwest::Method::POST, &path).json(&body),
                    )
                    .await?;
                }
                if *closing.borrow() {
                    peer.finish().await?;
                }
                Ok(())
            }
            .await;
            if let Err(message) = &admission {
                if message.starts_with("native_http_status_")
                    && (endpoint != "compact" || message.starts_with("native_http_status_4"))
                {
                    // The handler has acknowledged failure, so it cannot
                    // admit later. Cancel its exact input before retiring the
                    // fence; never resubmit this ID after cancellation.
                    if let Some(id) = input_id {
                        if let Err(error) = NativeAdmissionPeer::acknowledged(peer.request(
                            reqwest::Method::DELETE,
                            &format!(
                                "/api/session/{}/inbox/{}",
                                peer.session,
                                urlencoding::encode(&id)
                            ),
                        ))
                        .await
                        {
                            cleanup_failed = true;
                            admission = Err(if error.starts_with("native_http_status_") {
                                error
                            } else {
                                format!("native_rejected_input_cleanup_unconfirmed: {error}")
                            });
                        }
                    }
                } else if endpoint == "compact" && message.starts_with("native_http_status_") {
                    admission = Err(format!(
                        "native_compact_admission_identity_unconfirmed: {message}"
                    ));
                }
            }
            if let Err(message) = &admission {
                if message.starts_with("native_http_status_") && !cleanup_failed {
                    let parked = if let Some(id) = body["id"].as_str() {
                        router
                            .lock()
                            .await
                            .native
                            .claim_pending_user_admission(&root_session, id)
                            .is_some()
                    } else {
                        false
                    };
                    let mut live = context.lock().await;
                    if !steered && !*closing.borrow() && !dead.load(Ordering::Relaxed) {
                        let matching_active = live.turn_active && live.turn_id == expected_turn;
                        if parked || matching_active {
                            if matching_active {
                                live.turn_active = false;
                            }
                            let _ = events.send(ProviderRuntimeEvent::TurnCompleted {
                                thread_id: thread_id.clone(),
                                turn_id: expected_turn,
                                status: crate::agent_provider::TurnStatus::Error {
                                    subtype: "native_command_failed".into(),
                                    message: message.clone(),
                                },
                                usage: None,
                            });
                            if !live.turn_active {
                                let _ = events.send(ProviderRuntimeEvent::SessionStateChanged {
                                    thread_id,
                                    status: SessionStatus::Ready,
                                });
                            }
                        }
                    }
                } else if !*closing.borrow() {
                    dead.store(true, Ordering::Relaxed);
                    close.send_replace(true);
                    let _ = events.send(ProviderRuntimeEvent::SessionStateChanged {
                        thread_id,
                        status: SessionStatus::Error {
                            message: message.clone(),
                        },
                    });
                }
            }
            done.send_replace(Some(admission));
        });
        drop(admissions);
        if endpoint == "command" {
            // Commands can acknowledge only after their generation finishes.
            // Keep the composer responsive while retaining the teardown fence.
            return Ok(turn_id);
        }
        // This bounds the UI wait, not the server-side masked operation. The
        // owned task continues and shutdown cannot claim Closed before its ACK.
        let response = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                if let Some(response) = result.borrow().clone() {
                    return response;
                }
                result
                    .changed()
                    .await
                    .map_err(|_| "native_admission_owner_lost".to_string())?;
            }
        })
        .await
        .unwrap_or_else(|_| Err("native_admission_ack_timeout; cleanup remains pending".into()));
        if let Err(message) = response {
            if !message.starts_with("native_http_status_") {
                self.dead.store(true, Ordering::Relaxed);
                self.closing.send_replace(true);
                let _ = self
                    .event_tx
                    .send(ProviderRuntimeEvent::SessionStateChanged {
                        thread_id: self.thread_id.clone(),
                        status: SessionStatus::Error {
                            message: message.clone(),
                        },
                    });
            }
            return Err(ProviderError::RpcError { message });
        }
        Ok(turn_id)
    }

    pub async fn interrupt_selected(&self, turn_id: Option<TurnId>) -> Result<(), ProviderError> {
        // All native prompt assignment and queue drains own outbound. Keep it
        // across the session-scoped abort so a newer turn cannot enter between
        // checking the selected identity and writing the HTTP request.
        let _outbound = self.outbound.lock().await;
        if let Some(turn_id) = turn_id {
            let ctx = self.event_ctx.lock().await;
            if !ctx.turn_active || ctx.turn_id != turn_id {
                return Err(ProviderError::ValidationError {
                    message: "stale_turn: selected OpenCode turn is no longer active".into(),
                });
            }
        }
        self.until_closed(self.interrupt()).await
    }

    /// Abort the active turn. OpenCode's `/abort` endpoint is
    /// idempotent — calling it on an idle session returns 200 with
    /// `false`, which we treat as success.
    pub async fn interrupt(&self) -> Result<(), ProviderError> {
        if self.server_handle.api == super::api::OpenCodeApi::Legacy {
            let ctx = self.event_ctx.lock().await;
            self.router
                .lock()
                .await
                .mark_interrupted(if ctx.turn_active {
                    Some(ctx.turn_id.clone())
                } else {
                    None
                });
        }
        let url = format!(
            "{}{}/session/{}/{}",
            self.server_handle.base_url.trim_end_matches('/'),
            self.server_handle.api.route("", "/api"),
            urlencoding::encode(&self.provider_session_id.0),
            self.server_handle
                .api
                .route("abort", "interrupt?resume=false")
        );
        let response = self
            .http
            .post(&url)
            .timeout(std::time::Duration::from_secs(15))
            .basic_auth("opencode", Some(&self.server_handle.server_password))
            .send()
            .await
            .map_err(|err| ProviderError::RpcError {
                message: format!("abort_send_failed: {err}"),
            })?;
        let status = response.status();
        if !status.is_success() {
            return Err(ProviderError::RpcError {
                message: format!("abort_http_status_{}", status.as_u16()),
            });
        }
        Ok(())
    }

    /// Respond to a permission request. The mapping from Codemux's
    /// rich [`ApprovalDecision`] to OpenCode's three reply tokens
    /// lives in [`approval_decision_to_permission_reply`].
    pub async fn respond_to_request(
        &self,
        request_id: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        if self.server_handle.api == super::api::OpenCodeApi::V2 {
            let router = self.router.lock().await;
            let target = router
                .session_for_permission(&request_id.0)
                .ok_or_else(|| ProviderError::RequestNotPending {
                    request_id: request_id.clone(),
                })?;
            let form = router.form(&request_id.0);
            drop(router);
            let base = format!(
                "{}/api/session/{}",
                self.server_handle.base_url.trim_end_matches('/'),
                urlencoding::encode(&target)
            );
            let request = if let Some(form) = form {
                match &decision {
                    ApprovalDecision::Allow {
                        updated_input: Some(input),
                        ..
                    } => {
                        let answer = super::v2::question_answer(&form, input)
                            .map_err(|message| ProviderError::ValidationError { message })?;
                        self.http
                            .post(format!(
                                "{base}/form/{}/reply",
                                urlencoding::encode(&request_id.0)
                            ))
                            .json(&serde_json::json!({"answer":answer}))
                    }
                    ApprovalDecision::Cancel => self.http.delete(format!(
                        "{base}/form/{}",
                        urlencoding::encode(&request_id.0)
                    )),
                    ApprovalDecision::Deny { message } => self
                        .http
                        .delete(format!(
                            "{base}/form/{}",
                            urlencoding::encode(&request_id.0)
                        ))
                        .query(&[("message", message)]),
                    _ => {
                        return Err(ProviderError::ValidationError {
                            message: "OpenCode questions require answers or explicit cancellation"
                                .into(),
                        })
                    }
                }
            } else {
                let decision = self.ask_tool_decision(decision);
                if matches!(&decision, ApprovalDecision::ProviderOption { .. }) {
                    return Err(ProviderError::ValidationError {
                        message: "OpenCode permissions do not advertise provider-option replies"
                            .into(),
                    });
                }
                let mut body = serde_json::json!({"decision":approval_decision_to_permission_reply(&decision)});
                if let ApprovalDecision::Deny { message } = &decision {
                    body["message"] = serde_json::json!(message);
                }
                self.http
                    .post(format!(
                        "{base}/permission/{}/reply",
                        urlencoding::encode(&request_id.0)
                    ))
                    .json(&body)
            };
            let response = request
                .basic_auth("opencode", Some(&self.server_handle.server_password))
                .timeout(std::time::Duration::from_secs(15))
                .send()
                .await
                .map_err(|e| ProviderError::RpcError {
                    message: format!("request_reply_failed: {e}"),
                })?;
            if !response.status().is_success() {
                if matches!(
                    response.status(),
                    reqwest::StatusCode::NOT_FOUND
                        | reqwest::StatusCode::CONFLICT
                        | reqwest::StatusCode::GONE
                ) {
                    return Err(ProviderError::RequestNotPending { request_id });
                }
                return Err(ProviderError::RpcError {
                    message: format!("request_reply_http_status_{}", response.status().as_u16()),
                });
            }
            self.router.lock().await.forget_request(&request_id.0);
            return Ok(());
        }
        let decision = self.ask_tool_decision(decision);
        let body = PermissionRespondRequest {
            response: approval_decision_to_permission_reply(&decision),
        };
        // A subagent's permission request must be answered on the child
        // session that raised it — the SSE listener recorded which
        // session each permission id belongs to. Fall back to the root
        // session for the ordinary (non-subagent) case.
        let target_session = self
            .router
            .lock()
            .await
            .session_for_permission(&request_id.0)
            .unwrap_or_else(|| self.provider_session_id.0.clone());
        let url = format!(
            "{}/session/{}/permissions/{}",
            self.server_handle.base_url.trim_end_matches('/'),
            urlencoding::encode(&target_session),
            urlencoding::encode(&request_id.0),
        );
        let response = self
            .http
            .post(&url)
            .basic_auth("opencode", Some(&self.server_handle.server_password))
            .json(&body)
            .send()
            .await
            .map_err(|err| ProviderError::RpcError {
                message: format!("permission_send_failed: {err}"),
            })?;
        let status = response.status();
        if !status.is_success() {
            if matches!(
                status,
                reqwest::StatusCode::NOT_FOUND
                    | reqwest::StatusCode::CONFLICT
                    | reqwest::StatusCode::GONE
            ) {
                return Err(ProviderError::RequestNotPending { request_id });
            }
            return Err(ProviderError::RpcError {
                message: format!("permission_http_status_{}", status.as_u16()),
            });
        }
        Ok(())
    }

    fn ask_tool_decision(&self, decision: ApprovalDecision) -> ApprovalDecision {
        if self.ask_turn.load(Ordering::SeqCst) {
            ApprovalDecision::Deny { message: "Tool approvals are unavailable in read-only Ask mode.".into() }
        } else {
            decision
        }
    }

    /// Update the cached model for subsequent turns. OpenCode does
    /// not have a "session-level model swap" RPC — the change is
    /// applied at the next `prompt_async` body.
    pub async fn set_model(&self, model: String) -> Result<(), ProviderError> {
        let _outbound = self.outbound.lock().await;
        self.until_closed(self.set_model_open(model)).await
    }

    async fn set_model_open(&self, model: String) -> Result<(), ProviderError> {
        if self.is_dead() {
            return Err(ProviderError::SessionClosed {
                thread_id: self.thread_id.clone(),
            });
        }
        if self.server_handle.api == super::api::OpenCodeApi::V2 {
            self.wait_ready().await?;
            self.apply_native_model(&model, None).await?;
            *self.current_variant.lock().await = None;
        }
        {
            let mut current = self.current_model.lock().await;
            *current = Some(model.clone());
        }
        self.refresh_model_context(model).await;
        Ok(())
    }

    async fn refresh_model_context(&self, model: String) {
        // The window is a property of the model, so a swap invalidates
        // the cached number. Clear it immediately (a stale denominator
        // is worse than none) and re-probe in the background. Both
        // copies have to go: the one the SSE listener reads off the
        // routing context, and the sticky one already latched inside the
        // usage tracker — the latter would otherwise keep stamping the
        // old window on every snapshot, since `observe_max_tokens(None)`
        // is a deliberate no-op. Re-publishing the current occupancy
        // without a denominator makes the meter degrade to a bare token
        // count now rather than at the next assistant message.
        {
            let mut ctx = self.event_ctx.lock().await;
            ctx.context_window_tokens = None;
            // The price belongs to the old model too. Dropping it falls
            // the ledger back to the static table until the re-probe
            // lands, which is right: an unpriced row is recoverable,
            // a row billed at another model's rate is not.
            ctx.model_cost = None;
        }
        for event in self.usage.lock().await.model_changed(&self.thread_id) {
            let _ = self.event_tx.send(event);
        }
        spawn_context_window_probe(
            self.server_handle.base_url.clone(),
            self.server_handle.server_password.clone(),
            Some(model),
            self.server_handle.api,
            self.event_ctx.clone(),
        );
    }

    /// Close this attachment only after all native admission/wake requests
    /// are acknowledged, its pending input is cancelled and execution is idle.
    pub async fn shutdown(&self) -> Result<(), ProviderError> {
        let first = !self.teardown_requested.swap(true, Ordering::Relaxed);
        if let Some(mcp) = &self.mcp {
            mcp.session.authority.revoke();
            if first {
                detach_mcp(&self.http, &self.server_handle, self.directory.as_deref(), &mcp.name)
                    .await;
            }
        }
        self.dead.store(true, Ordering::Relaxed);
        self.closing.send_replace(true);
        let _outbound = self.outbound.lock().await;
        if let Some(worker) = self.queue_worker.lock().await.take() {
            worker.abort();
        }
        self.cancel_all_queued().await;
        if let Some(handle) = self.sse_handle.lock().await.take() {
            handle.abort();
        }
        let result = if self.server_handle.api == super::api::OpenCodeApi::V2 {
            let mut teardown = self.native_teardown.lock().await;
            let retryable = teardown
                .as_ref()
                .is_some_and(|request| matches!(request.borrow().as_ref(), Some(Err(_))));
            if retryable {
                // Completed cleanup can safely repeat cancel/interrupt/wait.
                // Pending owners stay attached, and admission errors are still
                // fenced by await_native_admissions without replaying a wake.
                *teardown = None;
            }
            if teardown.is_none() {
                let peer = self.native_peer();
                let admissions = self.native_admissions.lock().await.clone();
                let (done, pending) = tokio::sync::watch::channel(None);
                *teardown = Some(pending);
                tokio::spawn(async move {
                    let cleanup = async {
                        // An idle interrupt does not fence a late admission.
                        peer.interrupt().await?;
                        await_native_admissions(admissions).await?;
                        peer.finish().await
                    }
                    .await;
                    done.send_replace(Some(cleanup));
                });
            }
            let pending = teardown.as_ref().unwrap().clone();
            drop(teardown);
            // The timeout bounds the caller's wait. It never drops an owned
            // cancel/interrupt/wait request that could affect a later readoption.
            tokio::time::timeout(NATIVE_SHUTDOWN_GRACE, await_native_result(pending))
                .await
                .unwrap_or_else(|_| {
                    Err("native_shutdown_admission_unconfirmed; cleanup remains owned".into())
                })
        } else {
            let requests: Vec<_> = self.native_requests.lock().await.drain(..).collect();
            for request in &requests {
                request.abort();
            }
            for request in requests {
                let _ = request.await;
            }
            // V1 retains its established best-effort detach behavior; it has
            // no staged native admission contract to acknowledge here.
            let _ = tokio::time::timeout(NATIVE_SHUTDOWN_GRACE, self.interrupt()).await;
            Ok(())
        };
        if let Err(message) = result {
            let _ = self
                .event_tx
                .send(ProviderRuntimeEvent::SessionStateChanged {
                    thread_id: self.thread_id.clone(),
                    status: SessionStatus::Error {
                        message: message.clone(),
                    },
                });
            return Err(ProviderError::RpcError { message });
        }
        if let Err(error) = self.set_ask_permissions(false).await {
            log::warn!("Could not restore the chat permission rules during shutdown: {error}");
        }
        {
            let mut ctx = self.event_ctx.lock().await;
            if ctx.turn_active {
                ctx.turn_active = false;
                let _ = self.event_tx.send(ProviderRuntimeEvent::TurnCompleted {
                    thread_id: self.thread_id.clone(),
                    turn_id: ctx.turn_id.clone(),
                    status: crate::agent_provider::TurnStatus::Error {
                        subtype: "interrupted".into(),
                        message: "OpenCode attachment closed".into(),
                    },
                    usage: None,
                });
            }
        }
        if self.server_handle.api == super::api::OpenCodeApi::V2 {
            let mut router = self.router.lock().await;
            if let Some((input, turn)) = router
                .native
                .pending_user_admission(&self.provider_session_id.0)
            {
                router
                    .native
                    .claim_pending_user_admission(&self.provider_session_id.0, &input);
                let _ = self.event_tx.send(ProviderRuntimeEvent::TurnCompleted {
                    thread_id: self.thread_id.clone(),
                    turn_id: TurnId(turn),
                    status: crate::agent_provider::TurnStatus::Error {
                        subtype: "interrupted".into(),
                        message: "OpenCode attachment closed before input delivery".into(),
                    },
                    usage: None,
                });
            }
        }
        self.teardown_complete.store(true, Ordering::Relaxed);
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status: SessionStatus::Closed,
            });
        Ok(())
    }

    async fn until_closed<T>(
        &self,
        operation: impl std::future::Future<Output = Result<T, ProviderError>>,
    ) -> Result<T, ProviderError> {
        // Subscribe before checking closure so a close between the check and
        // the first poll is retained, even if no response headers ever arrive.
        let mut closing = self.closing.subscribe();
        self.ensure_open()?;
        tokio::select! {
            biased;
            _ = closing.changed() => Err(ProviderError::SessionClosed {
                thread_id: self.thread_id.clone(),
            }),
            result = operation => result,
        }
    }

    fn ensure_open(&self) -> Result<(), ProviderError> {
        if self.is_dead() {
            Err(ProviderError::SessionClosed {
                thread_id: self.thread_id.clone(),
            })
        } else {
            Ok(())
        }
    }
}

impl Drop for OpenCodeSession {
    fn drop(&mut self) {
        self.dead.store(true, Ordering::Relaxed);
        self.closing.send_replace(true);
        if self.server_handle.api == super::api::OpenCodeApi::V2
            && !self.handed_off.load(Ordering::Relaxed)
            && !self.teardown_complete.load(Ordering::Relaxed)
        {
            let peer = self.native_peer();
            let admissions = self.native_admissions.get_mut().clone();
            let teardown = self.native_teardown.get_mut().clone();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    if let Some(teardown) = teardown {
                        let _ = await_native_result(teardown).await;
                    } else if peer.interrupt().await.is_ok()
                        && await_native_admissions(admissions).await.is_ok()
                    {
                        let _ = peer.finish().await;
                    }
                });
            }
        }
        if let Some(handle) = self.sse_handle.get_mut().take() {
            handle.abort();
        }
        if let Some(handle) = self.queue_worker.get_mut().take() {
            handle.abort();
        }
        for request in self.native_requests.get_mut().drain(..) {
            request.abort();
        }
    }
}

/// Why OpenCode 1 chats get no Codemux tools.
pub(crate) const LEGACY_COLLABORATION: &str =
    "OpenCode 2 or newer is required for agent collaboration";

/// Register a chat's own `codemux_<id>` server on the shared server.
async fn attach_chat_mcp(
    http: &reqwest::Client,
    server: &OpenCodeServerHandle,
    directory: Option<&std::path::Path>,
    registry: McpRegistry,
    thread_id: &ThreadId,
    workspace_id: Option<String>,
) -> Result<crate::agent_provider::acp::mcp::ChatMcp, ProviderError> {
    let chat = crate::agent_provider::acp::mcp::ChatMcp::new(
        registry,
        &thread_id.0,
        ProviderKind::OpenCode,
        workspace_id,
        Some("default".into()),
        format!("codemux_{}", &Uuid::new_v4().simple().to_string()[..8]),
        None,
        crate::mcp::gateway::OPENCODE_NATIVE_SOURCES.to_vec(),
        false,
    )
    .for_project(directory);
    let connection = chat
        .connection()
        .await
        .map_err(|message| ProviderError::RpcError { message })?;
    attach_mcp_connection(http, server, directory, &chat.name, connection).await?;
    Ok(chat)
}

/// Register one chat's Codemux MCP server, named `name`, with the live
/// OpenCode server. The remote config is runtime-only: no provider config
/// files are rewritten.
async fn attach_mcp_connection(
    http: &reqwest::Client,
    server: &OpenCodeServerHandle,
    directory: Option<&std::path::Path>,
    name: &str,
    connection: crate::mcp::gateway::McpGatewayConnection,
) -> Result<(), ProviderError> {
    let base = server.base_url.trim_end_matches('/');
    let authorization = format!("Bearer {}", connection.bearer_token);
    let mut request = http.put(format!(
        "{base}/api/experimental/mcp/{}",
        urlencoding::encode(name)
    ));
    if let Some(directory) = directory {
        request = request.query(&[("location[directory]", directory.to_string_lossy())]);
    }
    let response = request
        .basic_auth("opencode", Some(&server.server_password))
        .json(&serde_json::json!({"config":{"type":"remote","url":connection.url,"disabled":false,"oauth":false,"headers":{"Authorization":authorization}}}))
        .send()
        .await
        .map_err(|e| ProviderError::RpcError {
            message: format!("opencode_mcp_attach_failed: {e}"),
        })?;
    if !response.status().is_success() {
        return Err(ProviderError::RpcError {
            message: format!(
                "opencode_mcp_attach_http_status_{}",
                response.status().as_u16()
            ),
        });
    }
    // The runtime publishes a pending registration before its MCP
    // initialize/list handshake completes. Do not start a tool-less turn.
    for attempt in 0..40 {
        let mut request = http.get(format!("{base}/api/mcp"));
        if let Some(directory) = directory {
            request = request.query(&[("location[directory]", directory.to_string_lossy())]);
        }
        let status: serde_json::Value = request
            .basic_auth("opencode", Some(&server.server_password))
            .send()
            .await
            .map_err(|e| ProviderError::RpcError {
                message: e.to_string(),
            })?
            .error_for_status()
            .map_err(|e| ProviderError::RpcError {
                message: e.to_string(),
            })?
            .json()
            .await
            .map_err(|e| ProviderError::RpcError {
                message: e.to_string(),
            })?;
        if status["data"].as_array().is_some_and(|entries| {
            entries
                .iter()
                .any(|e| e["name"] == name && e["status"]["status"] == "connected")
        }) {
            return Ok(());
        }
        if attempt < 39 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
    Err(ProviderError::RpcError {
        message: "Codemux MCP gateway was registered but is not connected".into(),
    })
}

const ASK_RULE_MARKER: &str = "codemux_ask_mode_v1_marker";
const ASK_READ_ACTIONS: &[&str] = &["read", "grep", "glob", "list", "webfetch", "websearch"];

fn ask_permission_error(error: reqwest::Error) -> ProviderError {
    ProviderError::RpcError { message: format!("Could not configure read-only turn permissions: {error}") }
}

fn ask_rule_start(rules: &[serde_json::Value]) -> usize {
    rules.iter().position(|rule| rule["action"] == ASK_RULE_MARKER).unwrap_or(rules.len())
}

fn append_ask_rules(rules: &mut Vec<serde_json::Value>, agent_rules: &[serde_json::Value]) {
    let rule = |action: &str, resource: &str, effect: &str| {
        serde_json::json!({"action": action, "resource": resource, "effect": effect})
    };
    // Preserve the effective permissions for known read tools, including
    // narrower path rules. Everything else remains denied.
    let mut read_rules = Vec::new();
    for existing in agent_rules.iter().chain(rules.iter()) {
        let (Some(action), Some(resource), Some(effect)) = (
            existing["action"].as_str(), existing["resource"].as_str(), existing["effect"].as_str(),
        ) else { continue };
        let Ok(pattern) = glob::Pattern::new(action) else { continue };
        for read_action in ASK_READ_ACTIONS.iter().filter(|action| pattern.matches(action)) {
            read_rules.push(rule(read_action, resource, effect));
        }
    }
    rules.push(rule(ASK_RULE_MARKER, "*", "deny"));
    rules.push(rule("*", "*", "deny"));
    rules.extend(read_rules);
}

/// Allow `session` to use the tools of the server named `name`, replacing
/// any earlier Codemux grant and keeping the session's other rules. Agent
/// rules in the user's OpenCode config can override this and the server-wide
/// deny, so it only keeps other chats' tools out of the model's way; the
/// gateway's session check is what isolates chats. Child sessions copy these
/// rules; the gateway refuses their calls by session id.
async fn grant_session_tools(
    http: &reqwest::Client,
    server: &OpenCodeServerHandle,
    session: &str,
    name: &str,
) -> Result<(), ProviderError> {
    let url = format!(
        "{}/api/session/{}",
        server.base_url.trim_end_matches('/'),
        urlencoding::encode(session)
    );
    let error = |e: reqwest::Error| ProviderError::RpcError {
        message: format!("opencode_tool_grant_failed: {e}"),
    };
    let current: serde_json::Value = http
        .get(&url)
        .basic_auth("opencode", Some(&server.server_password))
        .send()
        .await
        .map_err(error)?
        .error_for_status()
        .map_err(error)?
        .json()
        .await
        .map_err(error)?;
    let current = current["data"]["permissions"].as_array().map(Vec::as_slice).unwrap_or_default();
    let boundary = ask_rule_start(current);
    let mut rules: Vec<serde_json::Value> = current[..boundary]
        .iter()
        .filter(|rule| {
            !rule["action"].as_str().is_some_and(|value| value.starts_with("codemux_"))
        })
        .cloned()
        .collect();
    rules.push(serde_json::json!({"action": format!("{name}_*"), "resource": "*", "effect": "allow"}));
    rules.extend_from_slice(&current[boundary..]);
    http.patch(&url)
        .basic_auth("opencode", Some(&server.server_password))
        .json(&serde_json::json!({ "permissions": rules }))
        .send()
        .await
        .map_err(error)?
        .error_for_status()
        .map_err(error)?;
    Ok(())
}

/// Best-effort removal of a closed chat's server. Its token is already
/// revoked, so a failure only leaves a disconnected entry until restart.
async fn detach_mcp(
    http: &reqwest::Client,
    server: &OpenCodeServerHandle,
    directory: Option<&std::path::Path>,
    name: &str,
) {
    let base = server.base_url.trim_end_matches('/');
    let name = urlencoding::encode(name);
    let request = http.delete(format!("{base}/api/experimental/mcp/{name}"));
    let request = match directory {
        Some(directory) => request.query(&[("location[directory]", directory.to_string_lossy())]),
        None => request,
    };
    let _ = request
        .basic_auth("opencode", Some(&server.server_password))
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await;
}

/// Pull the OpenCode server-side session id out of the resume cursor
/// `ensure_live_session` threads in (`{"resume": <session_id>}`). Returns
/// `None` for an absent/mis-shaped cursor so the caller starts fresh.
pub fn resume_session_id_from_cursor(cursor: &serde_json::Value) -> Option<String> {
    cursor
        .get("resume")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// Whether the OpenCode server can still address `session_id`. Probes
/// `GET /session/{id}/message?limit=1`: a success status means the session
/// is known (in memory or loaded from disk) and safe to readopt on a live
/// rebuild; any error / non-success means it is stale, so the caller creates
/// a fresh session instead. Best-effort — a transport error is treated as
/// "not addressable" so we never route a resumed turn at a session the server
/// has forgotten.
async fn session_is_addressable(
    http: &reqwest::Client,
    base_url: &str,
    server_password: &str,
    session_id: &str,
) -> bool {
    let url = format!(
        "{}/session/{}/message?limit=1",
        base_url,
        urlencoding::encode(session_id)
    );
    match http
        .get(&url)
        .basic_auth("opencode", Some(server_password))
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

/// Resolve `model_slug` (`providerID/modelID`) to its numeric context
/// window in a harvested provider catalogue.
///
/// Returns `None` for an unknown provider/model or an upstream that
/// reports no `limit.context` — the meter then degrades to a bare
/// token count rather than rendering a guessed percentage.
pub(crate) fn lookup_context_window(
    providers: &[OpenCodeProviderEntry],
    model_slug: &str,
) -> Option<u64> {
    let (provider_id, model_id) = model_slug.split_once('/')?;
    providers
        .iter()
        .find(|p| p.id == provider_id)?
        .models
        .get(model_id)
        .and_then(|m| m.context_window)
}

/// Look the active model's context window up in the background and
/// drop it into the shared [`EventContext`].
///
/// Deliberately fire-and-forget: the number only sharpens the context
/// meter (it supplies the denominator), so a slow or failed catalogue
/// fetch must never delay session start or fail it. A `None` model or
/// any error simply leaves the window unknown.
fn spawn_context_window_probe(
    base_url: String,
    server_password: String,
    model_slug: Option<String>,
    api: super::api::OpenCodeApi,
    event_ctx: Arc<Mutex<EventContext>>,
) {
    let Some(model_slug) = model_slug else {
        return;
    };
    tokio::spawn(async move {
        let mut config = OpenCodeClientConfig::new(base_url);
        config.server_password = Some(server_password);
        config.api = api;
        let Ok(client) = OpenCodeClient::new(config) else {
            return;
        };
        let Ok(providers) = client.list_models().await else {
            return;
        };
        let window = lookup_context_window(&providers, &model_slug);
        let cost = lookup_model_cost(&providers, &model_slug);
        if window.is_none() && cost.is_none() {
            return;
        }
        let mut ctx = event_ctx.lock().await;
        if let Some(window) = window {
            ctx.context_window_tokens = Some(window);
        }
        if let Some(cost) = cost {
            ctx.model_cost = Some(cost);
        }
    });
}

/// Find the active model's upstream list price in the catalogue.
///
/// Mirrors [`lookup_context_window`] — same `provider/model` slug, same
/// "unknown means leave it alone" contract. `None` when the catalogue
/// reports no `cost` block, which leaves the ledger on the static
/// fallback table rather than pricing the model at zero.
pub(crate) fn lookup_model_cost(
    providers: &[OpenCodeProviderEntry],
    model_slug: &str,
) -> Option<OpenCodeModelCost> {
    let (provider_id, model_id) = model_slug.split_once('/')?;
    providers
        .iter()
        .find(|p| p.id == provider_id)?
        .models
        .get(model_id)
        .and_then(|m| m.cost)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::agent_provider::types::{ImageInput, ThreadId};
    use mockito::Server;

    fn delivery_input(text: &str) -> crate::agent_provider::SendTurnInput {
        crate::agent_provider::SendTurnInput {
            thread_id: ThreadId("thread-1".into()),
            text: text.into(),
            display_text: None,
            images: vec![],
            skill_invocations: vec![],
            model_override: None,
            effort_override: None,
            permission_mode_override: None,
            client_nonce: Some(text.into()),
            turn_checkpoint: None,
            dispatch_guard: None,
        }
    }

    fn journal_checkpoint() -> (tauri::App<tauri::test::MockRuntime>, Arc<dyn crate::agent_provider::TurnDispatchCheckpoint>) {
        use tauri::Manager;
        let app = tauri::test::mock_app();
        let db = crate::database::DatabaseStore::new_in_memory();
        db.upsert_agent_chat_session("t1", "ws", None, "opencode").unwrap();
        db.admit_message_delivery("review-r1", "t1", "review-r1", &serde_json::json!({"origin":"controller","provider":"opencode"}), "epoch", 0, None, true).unwrap();
        app.manage(db);
        let checkpoint = Arc::new(crate::agent_control::delivery::DeliveryCheckpoint {
            app: app.handle().clone(), id: "review-r1".into(), thread: "t1".into(),
            provider: crate::agent_provider::ProviderKind::OpenCode, inner: None,
            release_queue: false, admitted_generation: 0, resumed_ids: vec![],
        });
        (app, checkpoint)
    }

    #[tokio::test]
    async fn review_r1_blocked_queue_does_not_strand_later_idle_human_send() {
        use tauri::Manager;
        let mut server = Server::new_async().await;
        let post = server.mock("POST", "/session/sess_1/prompt_async")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({"parts":[{"type":"text","text":"Human"}]})))
            .with_status(204).expect(1).create_async().await;
        let (session, _, mut events) = mock_session(server.url(), "pw".into(), "sess_1").await;
        let (app, checkpoint) = journal_checkpoint();
        let mut input = delivery_input("Refused controller");
        input.turn_checkpoint = Some(checkpoint);
        session.event_ctx.lock().await.turn_active = true;
        let blocked = session.enqueue_or_send(input).await.unwrap().queued_id.unwrap();
        app.state::<crate::database::DatabaseStore>().refuse_message_delivery("review-r1", "grant_revoked").unwrap();
        session.event_ctx.lock().await.turn_active = false;
        session.drain_queue().await;
        session.enqueue_or_send(delivery_input("Human")).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            loop {
                if matches!(events.recv().await.unwrap(), ProviderRuntimeEvent::SessionStateChanged {status: SessionStatus::Running {..}, ..}) { break; }
            }
        }).await.expect("an idle enqueue must start selectable work without another Ready event");
        assert_eq!(session.queued.lock().await.front().unwrap().0, blocked);
        post.assert_async().await;
    }

    #[tokio::test]
    async fn review_r2_idle_drain_records_human_queue_before_preparation_failure() {
        use tauri::Manager;
        let mut server = Server::new_async().await;
        let rejected_model = server.mock("POST", "/api/session/s/model")
            .with_status(400).expect(1).create_async().await;
        let (session, _, _) = mock_session_api(server.url(), "pw".into(), "s", super::super::api::OpenCodeApi::V2).await;
        let (app, blocked_checkpoint) = journal_checkpoint();
        let db = app.state::<crate::database::DatabaseStore>();
        let mut blocked = delivery_input("Refused controller");
        blocked.turn_checkpoint = Some(blocked_checkpoint);
        session.event_ctx.lock().await.turn_active = true;
        session.enqueue_or_send(blocked).await.unwrap();
        db.refuse_message_delivery("review-r1", "grant_revoked").unwrap();
        session.event_ctx.lock().await.turn_active = false;
        db.admit_message_delivery("human", "t1", "human", &serde_json::json!({"origin":"user","provider":"opencode"}), "epoch", 0, None, true).unwrap();
        let mut human = delivery_input("Human");
        human.model_override = Some("p/m".into());
        human.turn_checkpoint = Some(Arc::new(crate::agent_control::delivery::DeliveryCheckpoint {
            app:app.handle().clone(),id:"human".into(),thread:"t1".into(),provider:crate::agent_provider::ProviderKind::OpenCode,
            inner:None,release_queue:true,admitted_generation:0,resumed_ids:vec![],
        }));
        let result = session.enqueue_or_send(human).await.unwrap();
        let queued = result.queued_id.unwrap();
        // This is the command's late queue ACK, after the synchronous drain failed.
        db.finish_message_delivery("human", "queued", Some(&serde_json::json!({"queued_id":queued})), None).unwrap();
        let row = db.message_delivery("human").unwrap().unwrap();
        assert_eq!(row.state, "held", "a queued preparation refusal must remain manually repairable");
        assert_eq!(row.queued_id.as_deref(), Some(queued.as_str()));
        assert!(!row.attempted);
        assert!(session.queued.lock().await.iter().any(|(id,_)| id == &queued));
        rejected_model.assert_async().await;
        rejected_model.remove_async().await;
        let model = server.mock("POST", "/api/session/s/model").with_status(204).expect(1).create_async().await;
        // V2 stages the input, then resumes that same native identity.
        let prompt = server.mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({"text":"Human","resume":false})))
            .with_status(200).with_body("{}").expect(1).create_async().await;
        let resume = server.mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({"text":"Human","resume":true})))
            .with_status(200).with_body("{}").expect(1).create_async().await;
        db.rearm_promoted_message_delivery("t1", &queued).unwrap();
        session.send_queued_now(&queued, false).await.unwrap();
        assert!(db.message_delivery("human").unwrap().unwrap().attempted);
        assert!(!session.queued.lock().await.iter().any(|(id,_)| id == &queued));
        model.assert_async().await;
        prompt.assert_async().await;
        resume.assert_async().await;
    }

    #[tokio::test]
    async fn delivery_queue_waits_and_steer_keeps_running_turn() {
        let mut server = Server::new_async().await;
        let post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .with_status(204)
            .expect(2)
            .create_async()
            .await;
        let abort = server
            .mock("POST", "/session/sess_1/abort")
            .expect(0)
            .create_async()
            .await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        let original = session
            .enqueue_or_send(delivery_input("Build"))
            .await
            .unwrap();
        let queued = session
            .enqueue_or_send(delivery_input("Later"))
            .await
            .unwrap();
        assert!(queued.queued_id.is_some());
        let guidance = session
            .steer_turn(delivery_input("Correction"))
            .await
            .unwrap();
        assert!(guidance.steered);
        assert_eq!(guidance.turn_id, original.turn_id);
        assert!(session.turn_active().await);
        assert_eq!(session.queued.lock().await.len(), 1);
        assert!(
            session
                .cancel_queued(queued.queued_id.as_ref().unwrap())
                .await
        );
        assert!(
            !session
                .cancel_queued(queued.queued_id.as_ref().unwrap())
                .await
        );
        post.assert_async().await;
        abort.assert_async().await;
    }

    #[tokio::test]
    async fn delivery_failed_queued_steer_preserves_message_and_active_turn() {
        let mut server = Server::new_async().await;
        let post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .with_status(500)
            .create_async()
            .await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.event_ctx.lock().await.turn_active = true;
        let queued = session
            .enqueue_or_send(delivery_input("Keep me"))
            .await
            .unwrap();
        assert!(session
            .send_queued_now(queued.queued_id.as_ref().unwrap(), true)
            .await
            .is_err());
        assert_eq!(session.queued.lock().await.len(), 1);
        assert!(session.turn_active().await);
        post.assert_async().await;
    }

    #[tokio::test]
    async fn delivery_completion_drains_fifo() {
        let mut server = Server::new_async().await;
        let post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"parts":[{"type":"text","text":"First"}]}),
            ))
            .with_status(204)
            .expect(1)
            .create_async()
            .await;
        let (session, tx, mut rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.event_ctx.lock().await.turn_active = true;
        let first = session
            .enqueue_or_send(delivery_input("First"))
            .await
            .unwrap();
        session
            .enqueue_or_send(delivery_input("Second"))
            .await
            .unwrap();
        session.event_ctx.lock().await.turn_active = false;
        let _ = tx.send(ProviderRuntimeEvent::SessionStateChanged {
            thread_id: session.thread_id.clone(),
            status: SessionStatus::Ready,
        });
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if let ProviderRuntimeEvent::QueuedTurnDispatched {
                    queued_id, steered, ..
                } = rx.recv().await.unwrap()
                {
                    assert_eq!(Some(queued_id), first.queued_id);
                    assert!(!steered);
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(session.queued.lock().await.len(), 1);
        post.assert_async().await;
    }

    #[tokio::test]
    async fn delivery_stop_holds_queue_until_manual_send() {
        let mut server = Server::new_async().await;
        let prompt = |text: &str| {
            mockito::Matcher::PartialJson(serde_json::json!({"parts":[{"type":"text","text":text}]}))
        };
        let queued_post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_body(prompt("Queued"))
            .with_status(204)
            .expect(0)
            .create_async()
            .await;
        let manual_post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_body(prompt("Manual"))
            .with_status(204)
            .expect(1)
            .create_async()
            .await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.event_ctx.lock().await.turn_active = true;
        let queued = session
            .enqueue_or_send(delivery_input("Queued"))
            .await
            .unwrap();
        assert!(queued.queued_id.is_some());
        // The user presses Stop and the stopped turn settles.
        session.hold_queue();
        session.event_ctx.lock().await.turn_active = false;
        session.drain_queue().await;
        assert_eq!(session.queued.lock().await.len(), 1);
        // A message sent by hand goes first, ahead of the held queue.
        let manual = session
            .enqueue_or_send(delivery_input("Manual"))
            .await
            .unwrap();
        assert!(manual.queued_id.is_none());
        assert_eq!(session.queued.lock().await.len(), 1);
        queued_post.assert_async().await;
        manual_post.assert_async().await;
    }

    #[tokio::test]
    async fn delivery_send_while_stop_settles_goes_first() {
        let mut server = Server::new_async().await;
        let post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"parts":[{"type":"text","text":"Manual"}]}),
            ))
            .with_status(204)
            .expect(1)
            .create_async()
            .await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.event_ctx.lock().await.turn_active = true;
        session
            .enqueue_or_send(delivery_input("Queued"))
            .await
            .unwrap();
        session.hold_queue();
        // Sent before the stopped turn has settled.
        let manual = session
            .enqueue_or_send(delivery_input("Manual"))
            .await
            .unwrap();
        assert!(manual.queued_id.is_some());
        session.event_ctx.lock().await.turn_active = false;
        session.drain_queue().await;
        let queue = session.queued.lock().await;
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].1.text, "Queued");
        drop(queue);
        post.assert_async().await;
    }

    #[tokio::test]
    async fn delivery_failed_send_now_keeps_rest_of_queue_held() {
        let mut server = Server::new_async().await;
        let prompt = |text: &str| {
            mockito::Matcher::PartialJson(serde_json::json!({"parts":[{"type":"text","text":text}]}))
        };
        let first_post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_body(prompt("First"))
            .with_status(500)
            .expect(1)
            .create_async()
            .await;
        let second_post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_body(prompt("Second"))
            .with_status(204)
            .expect(0)
            .create_async()
            .await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.event_ctx.lock().await.turn_active = true;
        let first = session
            .enqueue_or_send(delivery_input("First"))
            .await
            .unwrap();
        session
            .enqueue_or_send(delivery_input("Second"))
            .await
            .unwrap();
        session.hold_queue();
        session.event_ctx.lock().await.turn_active = false;
        session
            .send_queued_now(first.queued_id.as_ref().unwrap(), false)
            .await
            .unwrap();
        // The promoted message failed to start, so the rest stays held.
        assert!(session.queue_hold().is_held());
        assert_eq!(session.queued.lock().await.len(), 1);
        first_post.assert_async().await;
        second_post.assert_async().await;
    }

    #[tokio::test]
    async fn delivery_stop_during_send_now_interrupt_wins() {
        let mut server = Server::new_async().await;
        let queued_post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .with_status(204)
            .expect(0)
            .create_async()
            .await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        let stopper = session.clone();
        let abort = server
            .mock("POST", "/session/sess_1/abort")
            .with_status(200)
            .with_body_from_request(move |_| {
                // The user presses Stop while "send now" is interrupting.
                stopper.hold_queue();
                b"true".to_vec()
            })
            .create_async()
            .await;
        session.event_ctx.lock().await.turn_active = true;
        let queued = session
            .enqueue_or_send(delivery_input("Queued"))
            .await
            .unwrap();
        session.hold_queue();
        session
            .send_queued_now(queued.queued_id.as_ref().unwrap(), false)
            .await
            .unwrap();
        session.event_ctx.lock().await.turn_active = false;
        session.drain_queue().await;
        assert!(session.queue_hold().is_held());
        assert_eq!(session.queued.lock().await.len(), 1);
        abort.assert_async().await;
        queued_post.assert_async().await;
    }


    #[tokio::test]
    async fn orchestration_message_opencode_machine_send_retains_hold_and_held_drain() {
        let mut server=Server::new_async().await;
        let post=server.mock("POST","/session/sess_1/prompt_async").with_status(204).expect(1).create_async().await;
        let (session,_,_)=mock_session(server.url(),"pw".into(),"sess_1").await;
        session.hold_queue();
        let mut machine=delivery_input("Machine");
        machine.turn_checkpoint=Some(Arc::new(crate::agent_provider::queue_hold::TestCheckpoint {release:false,held:Default::default()}));
        session.enqueue_or_send(machine).await.unwrap();
        assert!(session.queue_hold().is_held());
        let mut held=delivery_input("Held");
        held.turn_checkpoint=Some(Arc::new(crate::agent_provider::queue_hold::TestCheckpoint {release:true,held:true.into()}));
        session.queued.lock().await.push_back(("held".into(),held));
        session.event_ctx.lock().await.turn_active=false;
        *session.queue_hold()=Default::default();
        session.drain_queue().await;
        assert_eq!(session.queued.lock().await.len(),1);
        post.assert_async().await;
    }

    fn deferred(id: &str) -> Result<crate::agent_provider::TurnStartResult, ProviderError> {
        Ok(crate::agent_provider::TurnStartResult {
            turn_id: TurnId(String::new()),
            queued_id: Some(id.into()),
            steered: false,
        })
    }

    #[tokio::test]
    async fn delivery_deferred_send_goes_first_through_held_queue() {
        let server = Server::new_async().await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.queued.lock().await.extend([
            ("a".to_string(), delivery_input("A")),
            ("b".to_string(), delivery_input("B")),
        ]);
        session.hold_queue();
        session.queue_hold().release_with("a");
        // Steering B is deferred into the queue by the native runtime.
        let was_held = session.queue_hold().take();
        session.restore_hold_unless_started(was_held, &deferred("b")).await;
        assert_eq!(session.queued.lock().await[0].0, "b");
        assert!(session.queue_hold().admits(Some("b")));
    }

    #[tokio::test]
    async fn delivery_stop_during_deferred_send_keeps_queue_held() {
        let server = Server::new_async().await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.queued.lock().await.extend([
            ("a".to_string(), delivery_input("A")),
            ("b".to_string(), delivery_input("B")),
        ]);
        session.hold_queue();
        let was_held = session.queue_hold().take();
        session.hold_queue();
        session.restore_hold_unless_started(was_held, &deferred("b")).await;
        assert_eq!(session.queued.lock().await[0].0, "a");
        assert!(!session.queue_hold().admits(Some("a")));
    }

    #[tokio::test]
    async fn delivery_failed_steer_keeps_queue_held() {
        let mut server = Server::new_async().await;
        let post = server
            .mock("POST", "/session/sess_1/prompt_async")
            .with_status(500)
            .create_async()
            .await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.event_ctx.lock().await.turn_active = true;
        session
            .enqueue_or_send(delivery_input("Queued"))
            .await
            .unwrap();
        session.hold_queue();
        session.event_ctx.lock().await.turn_active = false;
        assert!(session.steer_turn(delivery_input("Steer")).await.is_err());
        assert!(session.queue_hold().is_held());
        session.drain_queue().await;
        assert_eq!(session.queued.lock().await.len(), 1);
        post.assert_async().await;
    }

    fn test_connection() -> crate::mcp::gateway::McpGatewayConnection {
        crate::mcp::gateway::McpGatewayConnection {
            url: "http://127.0.0.1:1/mcp".into(),
            bearer_token: "test-token".into(),
        }
    }

    /// Each chat's session is granted only its own server's tools; earlier
    /// Codemux grants are replaced and the session's other rules kept.
    #[test]
    fn ask_turn_policy_keeps_original_rules_for_restoration() {
        let original = vec![
            serde_json::json!({"action": "shell", "resource": "*", "effect": "allow"}),
            serde_json::json!({"action": "read", "resource": "private/*", "effect": "deny"}),
        ];
        let mut scoped = original.clone();
        append_ask_rules(&mut scoped, &[
            serde_json::json!({"action": "*", "resource": "*", "effect": "allow"}),
            serde_json::json!({"action": "read", "resource": "*.env", "effect": "ask"}),
        ]);
        let boundary = ask_rule_start(&scoped);
        assert_eq!(scoped[..boundary], original);
        let rules = &scoped[boundary + 1..];
        assert_eq!(rules[0], serde_json::json!({"action": "*", "resource": "*", "effect": "deny"}));
        assert!(rules.iter().any(|rule| rule["action"] == "read" && rule["effect"] == "allow"));
        assert_eq!(rules.last().unwrap(), &original[1]);
        assert!(!rules.iter().any(|rule| rule["action"] == "shell" && rule["effect"] == "allow"));
    }

    #[tokio::test]
    async fn grants_a_session_only_its_own_chat_tools() {
        let mut server = Server::new_async().await;
        let rule = |a: &str, e: &str| serde_json::json!({"action":a,"resource":"*","effect":e});
        let get = server
            .mock("GET", "/api/session/ses_a")
            .with_status(200)
            .with_body(
                serde_json::json!({"data": {"permissions": [rule("bash", "ask"), rule("codemux_old_*", "allow")]}})
                    .to_string(),
            )
            .create_async()
            .await;
        let patch = server
            .mock("PATCH", "/api/session/ses_a")
            .match_body(mockito::Matcher::Json(serde_json::json!({
                "permissions": [rule("bash", "ask"), rule("codemux_new_*", "allow")]
            })))
            .with_status(200)
            .with_body("{}")
            .create_async()
            .await;
        let handle = OpenCodeServerHandle {
            base_url: server.url(),
            server_password: "pw".into(),
            api: super::super::api::OpenCodeApi::V2,
        };
        grant_session_tools(&reqwest::Client::new(), &handle, "ses_a", "codemux_new")
            .await
            .unwrap();
        get.assert_async().await;
        patch.assert_async().await;
    }

    /// Closing a chat removes its registration from the shared server.
    #[tokio::test]
    async fn detaches_a_closed_chat_server() {
        let mut server = Server::new_async().await;
        let directory = tempfile::tempdir().unwrap();
        let v2 = server
            .mock("DELETE", "/api/experimental/mcp/codemux_chat")
            .match_query(mockito::Matcher::UrlEncoded(
                "location[directory]".into(),
                directory.path().to_string_lossy().into_owned(),
            ))
            .with_status(204)
            .create_async()
            .await;
        let handle = OpenCodeServerHandle {
            base_url: server.url(),
            server_password: "pw".into(),
            api: super::super::api::OpenCodeApi::V2,
        };
        detach_mcp(&reqwest::Client::new(), &handle, Some(directory.path()), "codemux_chat").await;
        v2.assert_async().await;
    }

    /// OpenCode 1 never names the calling session in MCP calls, so the gateway
    /// could not tell one chat from another on the shared server. Its chats
    /// start without Codemux tools and say why; nothing is registered.
    #[cfg(unix)]
    #[tokio::test]
    #[serial_test::serial(opencode_path)]
    async fn opencode_1_chats_get_no_codemux_tools_and_say_why() {
        use super::super::manager::write_fake_opencode_binary;

        let mut backend = Server::new_async().await;
        let attach = backend
            .mock("POST", "/mcp")
            .with_status(200)
            .with_body("{}")
            .expect(0)
            .create_async()
            .await;
        let grant = backend
            .mock("PATCH", mockito::Matcher::Any)
            .expect(0)
            .create_async()
            .await;
        let create = backend
            .mock("POST", "/session")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"id":"ses_legacy"}"#)
            .create_async()
            .await;

        let tmp = tempfile::tempdir().expect("tempdir");
        write_fake_opencode_binary(tmp.path());
        let original_path = std::env::var("PATH").unwrap_or_default();
        // SAFETY: serial_test serialises this against every other opencode
        // test that touches PATH / FAKE_OPENCODE_URL.
        unsafe {
            std::env::set_var("PATH", tmp.path());
            std::env::set_var("FAKE_OPENCODE_URL", backend.url());
        }

        let manager = Arc::new(OpenCodeServerManager::new());
        let registry = McpRegistry::new();
        let (tx, mut rx) = broadcast::channel(64);
        let started = OpenCodeSession::start(
            manager.clone(),
            Some(registry.clone()),
            ThreadId("t-legacy".into()),
            None,
            None,
            None,
            tx,
            None,
            None,
            None,
        )
        .await;

        unsafe {
            std::env::set_var("PATH", original_path);
            std::env::remove_var("FAKE_OPENCODE_URL");
        }
        manager.stop().await;

        let session = started.expect("an OpenCode 1 chat still starts");
        assert_eq!(session.provider_session_id.0, "ses_legacy");
        assert!(session.mcp.is_none(), "no Codemux server for an OpenCode 1 chat");
        assert!(registry.started_gateway().is_none(), "no gateway credential was minted");
        attach.assert_async().await;
        grant.assert_async().await;
        create.assert_async().await;
        let mut reasons = Vec::new();
        while let Ok(event) = rx.try_recv() {
            if let ProviderRuntimeEvent::RuntimeWarning { message, .. } = event {
                reasons.push(message);
            }
        }
        assert!(
            reasons.iter().any(|m| m.starts_with("collaboration-unavailable: ") && m.contains(LEGACY_COLLABORATION)),
            "the transcript shows why: {reasons:?}"
        );
        let _ = session.shutdown().await;
    }

    /// Two chats in one checkout share the one server, each with its own
    /// registered server and credential and a session granted only that
    /// server's tools. A user agent rule (`agent.build.permission={"*":
    /// "allow"}`) can still offer chat A chat B's server; OpenCode then sends
    /// B's credential with A's session id, and the gateway refuses it.
    #[tokio::test]
    async fn two_chats_in_one_directory_keep_their_tools_apart() {
        use std::sync::Mutex as StdMutex;

        let mut backend = Server::new_async().await;
        let registered = Arc::new(StdMutex::new(Vec::<(String, serde_json::Value)>::new()));
        let seen = registered.clone();
        let attach = backend
            .mock("PUT", mockito::Matcher::Regex(r"^/api/experimental/mcp/codemux_[0-9a-f]{8}".into()))
            .with_status(200)
            .with_body_from_request(move |request| {
                seen.lock().unwrap().push((
                    request.path().rsplit('/').next().unwrap().to_string(),
                    serde_json::from_slice(request.body().unwrap()).unwrap(),
                ));
                b"{}".to_vec()
            })
            .expect(2)
            .create_async()
            .await;
        let listed = registered.clone();
        let status = backend
            .mock("GET", mockito::Matcher::Regex(r"^/api/mcp".into()))
            .with_status(200)
            .with_body_from_request(move |_| {
                let entries: Vec<_> = listed
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(name, _)| serde_json::json!({"name":name,"status":{"status":"connected"}}))
                    .collect();
                serde_json::json!({ "data": entries }).to_string().into_bytes()
            })
            .expect_at_least(1)
            .create_async()
            .await;
        let read = backend
            .mock("GET", mockito::Matcher::Regex(r"^/api/session/ses_[ab]$".into()))
            .with_status(200)
            .with_body(r#"{"data":{"permissions":[]}}"#)
            .expect(2)
            .create_async()
            .await;
        let grants = Arc::new(StdMutex::new(Vec::<(String, serde_json::Value)>::new()));
        let granted = grants.clone();
        let grant = backend
            .mock("PATCH", mockito::Matcher::Regex(r"^/api/session/ses_[ab]$".into()))
            .with_status(200)
            .with_body_from_request(move |request| {
                granted.lock().unwrap().push((
                    request.path().to_string(),
                    serde_json::from_slice(request.body().unwrap()).unwrap(),
                ));
                b"{}".to_vec()
            })
            .expect(2)
            .create_async()
            .await;
        let handle = OpenCodeServerHandle {
            base_url: backend.url(),
            server_password: "pw".into(),
            api: super::super::api::OpenCodeApi::V2,
        };
        let checkout = tempfile::tempdir().expect("checkout");
        let registry = McpRegistry::new();
        let http = reqwest::Client::new();
        let mut chats = Vec::new();
        for (thread, session) in [("t-same-dir-a", "ses_a"), ("t-same-dir-b", "ses_b")] {
            let chat = attach_chat_mcp(
                &http,
                &handle,
                Some(checkout.path()),
                registry.clone(),
                &ThreadId(thread.into()),
                Some("workspace".into()),
            )
            .await
            .expect("attach");
            chat.session.bind_session(session);
            chat.session.begin("turn", None).unwrap();
            grant_session_tools(&http, &handle, session, &chat.name).await.expect("grant");
            chats.push(chat);
        }
        attach.assert_async().await;
        status.assert_async().await;
        read.assert_async().await;
        grant.assert_async().await;
        assert_ne!(chats[0].name, chats[1].name);
        let registered = registered.lock().unwrap().clone();
        assert_eq!(
            registered.iter().map(|(name, _)| name.clone()).collect::<Vec<_>>(),
            [chats[0].name.clone(), chats[1].name.clone()]
        );
        let token = |i: usize| registered[i].1["config"]["headers"]["Authorization"].as_str().unwrap().to_string();
        assert_ne!(token(0), token(1), "each chat has its own credential");
        let mut grants = grants.lock().unwrap().clone();
        grants.sort_by(|a, b| a.0.cmp(&b.0));
        for ((path, body), (session, chat)) in grants.iter().zip(["ses_a", "ses_b"].iter().zip(&chats)) {
            assert_eq!(path, &format!("/api/session/{session}"));
            assert_eq!(
                body,
                &serde_json::json!({"permissions":[{"action":format!("{}_*", chat.name),"resource":"*","effect":"allow"}]})
            );
        }

        let url = registered[1].1["config"]["url"].as_str().unwrap().to_string();
        let gateway = reqwest::Client::builder().no_proxy().build().unwrap();
        let call = |authorization: String, session: &str| {
            gateway
                .post(&url)
                .header("authorization", authorization)
                .json(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                    "name":"thread_send","arguments":{},"_meta":{"ai.opencode/sessionID":session}}}))
                .send()
        };
        let borrowed: serde_json::Value = call(token(1), "ses_a").await.unwrap().json().await.unwrap();
        assert!(borrowed.to_string().contains("not another chat"), "{borrowed}");
        let own: serde_json::Value = call(token(1), "ses_b").await.unwrap().json().await.unwrap();
        assert!(
            !own.to_string().contains("provider_control_denied: Codemux tools act only"),
            "B's own session passes the session check: {own}"
        );
    }

    /// Developer smoke test: Plan and back on a free OpenCode 2 model, each in
    /// one turn. Needs network access to OpenCode's free model endpoint.
    /// OpenCode can still miss a reminder while it loads plugins on a cold
    /// server; it then answers that reminder too, inside the same turn.
    #[tokio::test]
    #[ignore]
    async fn live_opencode_plan_mode_round_trip() {
        let directory = tempfile::tempdir().unwrap();
        let (tx, mut rx) = broadcast::channel(4096);
        // The manager owns the server process; keep it alive for the test.
        let manager = Arc::new(OpenCodeServerManager::new());
        let session = OpenCodeSession::start(
            manager.clone(),
            None,
            ThreadId("live-plan-smoke".into()),
            Some("opencode/deepseek-v4.1-flash-free".into()),
            None,
            None,
            tx,
            None,
            Some(directory.path().to_path_buf()),
            None,
        )
        .await
        .expect("OpenCode session should start");
        for (agent, word) in [("plan", "one"), ("build", "two")] {
            // Send right after toggling: the reminder is queued asynchronously.
            session.select_agent(agent).await.unwrap();
            let turn = session
                .send_turn(
                    format!("Reply with just the word {word}."),
                    vec![],
                    None,
                    None,
                )
                .await
                .expect("turn should be admitted");
            let mut texts = Vec::new();
            loop {
                let event = tokio::time::timeout(std::time::Duration::from_secs(120), rx.recv())
                    .await
                    .expect("turn should finish")
                    .unwrap();
                match event {
                    ProviderRuntimeEvent::ItemCompleted {
                        turn_id,
                        item: crate::agent_provider::CompletedItem::AssistantText { text },
                        ..
                    } => texts.push((turn_id, text)),
                    ProviderRuntimeEvent::TurnCompleted {
                        turn_id, status, ..
                    } => {
                        assert_eq!(turn_id, turn, "the reminder must not settle a turn");
                        assert!(
                            matches!(status, crate::agent_provider::TurnStatus::Success),
                            "{status:?}"
                        );
                        break;
                    }
                    _ => {}
                }
            }
            assert!(texts.iter().all(|(id, _)| id == &turn), "{texts:?}");
            assert!(texts[0].1.to_lowercase().contains(word), "{texts:?}");
        }
        let base = session
            .server_handle
            .base_url
            .trim_end_matches('/')
            .to_string();
        let messages: serde_json::Value = reqwest::Client::new()
            .get(format!(
                "{base}/api/session/{}/message",
                session.provider_session_id.0
            ))
            .basic_auth("opencode", Some(&session.server_handle.server_password))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let mut agents: Vec<_> = messages["data"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .filter(|m| m["type"] == "assistant")
            .map(|m| m["agent"].as_str().unwrap_or_default().to_string())
            .collect();
        agents.dedup();
        assert_eq!(agents, ["plan", "build"], "{messages}");
        let _ = session.shutdown().await;
    }

    /// Developer smoke test against the installed OpenCode binary. Ignored in
    /// CI because OpenCode is an optional external provider.
    #[tokio::test]
    #[ignore]
    async fn live_opencode_server_connects_codemux_gateway() {
        let manager = Arc::new(OpenCodeServerManager::new());
        let registry = McpRegistry::new();
        let (tx, _rx) = broadcast::channel(64);
        let session = OpenCodeSession::start(
            manager.clone(),
            Some(registry.clone()),
            ThreadId("live-mcp-smoke".into()),
            None,
            None,
            None,
            tx,
            None,
            None,
            None,
        )
        .await
        .expect("OpenCode session should start with shared MCP gateway");
        // A failed attach drops the chat's MCP with a warning.
        assert!(session.mcp.is_some(), "the chat's gateway is attached and connected");
        let _ = session.shutdown().await;
        manager.stop().await;
    }

    /// Helper: spawn a manager whose `ensure_running` returns a
    /// pre-built handle pointing at the supplied mock URL. Bypasses
    /// the real `opencode serve` process so unit tests don't depend
    /// on the binary.
    pub(crate) async fn mock_session(
        base_url: String,
        password: String,
        session_id: &str,
    ) -> (
        Arc<OpenCodeSession>,
        broadcast::Sender<ProviderRuntimeEvent>,
        broadcast::Receiver<ProviderRuntimeEvent>,
    ) {
        mock_session_api(
            base_url,
            password,
            session_id,
            super::super::api::OpenCodeApi::Legacy,
        )
        .await
    }

    async fn mock_session_api(
        base_url: String,
        password: String,
        session_id: &str,
        api: super::super::api::OpenCodeApi,
    ) -> (
        Arc<OpenCodeSession>,
        broadcast::Sender<ProviderRuntimeEvent>,
        broadcast::Receiver<ProviderRuntimeEvent>,
    ) {
        let (session, tx, rx, _) =
            mock_session_api_with_readiness(base_url, password, session_id, api).await;
        (session, tx, rx)
    }

    async fn mock_session_api_with_readiness(
        base_url: String,
        password: String,
        session_id: &str,
        api: super::super::api::OpenCodeApi,
    ) -> (
        Arc<OpenCodeSession>,
        broadcast::Sender<ProviderRuntimeEvent>,
        broadcast::Receiver<ProviderRuntimeEvent>,
        tokio::sync::watch::Sender<bool>,
    ) {
        mock_session_with_mcp(base_url, password, session_id, api, "t1", None).await
    }

    async fn mock_session_with_mcp(
        base_url: String,
        password: String,
        session_id: &str,
        api: super::super::api::OpenCodeApi,
        thread: &str,
        mcp: Option<crate::agent_provider::acp::mcp::ChatMcp>,
    ) -> (
        Arc<OpenCodeSession>,
        broadcast::Sender<ProviderRuntimeEvent>,
        broadcast::Receiver<ProviderRuntimeEvent>,
        tokio::sync::watch::Sender<bool>,
    ) {
        let (tx, rx) = broadcast::channel(64);
        let (ready_sender, ready) = tokio::sync::watch::channel(true);
        let handle = OpenCodeServerHandle {
            base_url,
            server_password: password,
            api,
        };
        // Build the session directly — bypasses
        // OpenCodeServerManager so we can mock the HTTP layer.
        let http = reqwest::Client::new();
        let provider_session_id = ProviderSessionId(session_id.to_string());
        let initial_turn = TurnId("turn_init".into());
        let event_ctx = Arc::new(Mutex::new(EventContext {
            thread_id: ThreadId(thread.into()),
            turn_id: initial_turn,
            provider_session_id: provider_session_id.clone(),
            turn_active: false,
            context_window_tokens: None,
            model_cost: None,
        }));
        let session = Arc::new(OpenCodeSession {
            thread_id: ThreadId(thread.into()),
            provider_session_id: provider_session_id.clone(),
            current_model: Mutex::new(Some("openai/gpt-5".into())),
            current_variant: Mutex::new(None),
            agent: Mutex::new(None),
            applied_agent: Mutex::new(None),
            ask_turn: AtomicBool::new(false),
            ask_permissions_may_be_installed: AtomicBool::new(false),
            reminder_pending: AtomicBool::new(false),
            server_handle: handle,
            mcp,
            directory: None,
            http,
            event_ctx,
            router: Arc::new(Mutex::new(SseRouter::new(provider_session_id.0.clone()))),
            usage: Arc::new(Mutex::new(OpenCodeUsageState::default())),
            sse_handle: Mutex::new(None),
            event_tx: tx.clone(),
            dead: Arc::new(AtomicBool::new(false)),
            closing: tokio::sync::watch::channel(false).0,
            ready,
            outbound: Mutex::new(()),
            queued: Mutex::new(VecDeque::new()),
            queue_hold: Default::default(),
            queue_worker: Mutex::new(None),
            native_requests: Mutex::new(Vec::new()),
            native_admissions: Mutex::new(Vec::new()),
            native_teardown: Mutex::new(None),
            native_inputs: Arc::new(Mutex::new(HashSet::new())),
            teardown_requested: AtomicBool::new(false),
            teardown_complete: AtomicBool::new(false),
            handed_off: AtomicBool::new(false),
        });
        session.start_queue_worker(tx.subscribe()).await;
        (session, tx, rx, ready_sender)
    }

    /// Recovery tests use the real HTTP prompt, SSE listener and queue worker,
    /// but never discover/spawn an installed provider or access an account.
    pub(crate) async fn recovery_session(
        base_url: String,
    ) -> (
        Arc<OpenCodeSession>,
        broadcast::Sender<ProviderRuntimeEvent>,
    ) {
        let (session, tx, _) = mock_session(base_url.clone(), "synthetic".into(), "recovery").await;
        let peer = SsePeer {
            api: super::super::api::OpenCodeApi::Legacy,
            ready: tokio::sync::watch::channel(true).0,
            directory: None,
            session_id: "recovery".into(),
            event_ctx: session.event_ctx.clone(),
            router: session.router.clone(),
            dead: session.dead.clone(),
            usage: session.usage.clone(),
        };
        *session.sse_handle.lock().await = Some(spawn_sse_listener(
            base_url,
            "synthetic".into(),
            peer,
            tx.clone(),
        ));
        (session, tx)
    }

    pub(crate) async fn mock_native_peer(
        base_url: String,
    ) -> (
        Arc<OpenCodeSession>,
        SsePeer,
        broadcast::Sender<ProviderRuntimeEvent>,
        broadcast::Receiver<ProviderRuntimeEvent>,
    ) {
        let (session, tx, rx, ready) = mock_session_api_with_readiness(
            base_url,
            "fixture".into(),
            "root",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        let peer = SsePeer {
            api: super::super::api::OpenCodeApi::V2,
            ready,
            directory: None,
            session_id: "root".into(),
            event_ctx: session.event_ctx.clone(),
            router: session.router.clone(),
            dead: session.dead.clone(),
            usage: session.usage.clone(),
        };
        (session, peer, tx, rx)
    }

    #[tokio::test]
    async fn v2_attach_registers_the_chat_name_and_waits_for_its_connection() {
        let mut server = Server::new_async().await;
        let directory = tempfile::tempdir().unwrap();
        let query = mockito::Matcher::UrlEncoded(
            "location[directory]".into(),
            directory.path().to_string_lossy().into_owned(),
        );
        let put = server
            .mock("PUT", "/api/experimental/mcp/codemux_chat")
            .match_query(query.clone())
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({"config":{"type":"remote","disabled":false,"oauth":false,"url":"http://127.0.0.1:1/mcp"}})))
            .with_status(204)
            .create_async()
            .await;
        // Another chat's connected server is not this chat's.
        let get = server
            .mock("GET", "/api/mcp")
            .match_query(query)
            .with_status(200)
            .with_body(r#"{"data":[{"name":"codemux_other","status":{"status":"connected"}},{"name":"codemux_chat","status":{"status":"connected"}}]}"#)
            .create_async()
            .await;
        let server = OpenCodeServerHandle {
            base_url: server.url(),
            server_password: "fixture".into(),
            api: super::super::api::OpenCodeApi::V2,
        };
        attach_mcp_connection(
            &reqwest::Client::new(),
            &server,
            Some(directory.path()),
            "codemux_chat",
            test_connection(),
        )
        .await
        .unwrap();
        put.assert_async().await;
        get.assert_async().await;
    }

    #[tokio::test]
    async fn v2_command_and_compact_keep_native_bodies_and_wait_for_execution_terminal() {
        let mut server = Server::new_async().await;
        let compact = server
            .mock("POST", "/api/session/s/compact")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"delivery":"queue"}),
            ))
            .with_status(200)
            .with_body(r#"{"data":{"id":"msg_coalesced","sessionID":"s","type":"compaction"}}"#)
            .create_async()
            .await;
        let command = server
            .mock("POST", "/api/session/s/command")
            .match_body(mockito::Matcher::Json(
                serde_json::json!({"name":"review","text":"diff","delivery":"queue"}),
            ))
            .with_status(204)
            .create_async()
            .await;
        let (session, _, mut events) = mock_session_api(
            server.url(),
            "fixture".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        session
            .send_turn("/compact".into(), vec![], None, None)
            .await
            .unwrap();
        compact.assert_async().await;
        assert!(session.turn_active().await);
        session.event_ctx.lock().await.turn_active = false;
        session
            .send_turn("/review diff".into(), vec![], None, None)
            .await
            .unwrap();
        await_native_http(&session).await;
        command.assert_async().await;
        assert!(session.turn_active().await);
        assert!(!std::iter::from_fn(|| events.try_recv().ok())
            .any(|e| matches!(e, ProviderRuntimeEvent::TurnCompleted { .. })));
        let _inbox = server
            .mock("GET", "/api/session/s/inbox")
            .with_status(200)
            .with_body(r#"{"data":[{"id":"msg_coalesced"},{"id":"msg_other_attachment"}]}"#)
            .create_async()
            .await;
        let owned_cancel = server
            .mock("DELETE", "/api/session/s/inbox/msg_coalesced")
            .with_status(204)
            .create_async()
            .await;
        let foreign_cancel = server
            .mock("DELETE", "/api/session/s/inbox/msg_other_attachment")
            .expect(0)
            .create_async()
            .await;
        let _interrupt = server
            .mock("POST", "/api/session/s/interrupt?resume=false")
            .with_status(200)
            .expect(2)
            .create_async()
            .await;
        let _wait = server
            .mock("POST", "/api/experimental/session/s/wait")
            .with_status(204)
            .create_async()
            .await;
        session.shutdown().await.unwrap();
        owned_cancel.assert_async().await;
        foreign_cancel.assert_async().await;
    }

    #[tokio::test]
    async fn native_model_ack_precedes_prompt_and_failed_ack_keeps_selection() {
        let mut server = Server::new_async().await;
        let model = server
            .mock("POST", "/api/session/s/model")
            .match_body(mockito::Matcher::Json(
                serde_json::json!({"model":{"providerID":"p","id":"m","variant":"high"}}),
            ))
            .with_status(204)
            .create_async()
            .await;
        let prompt = server
            .mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"text":"hi","delivery":"queue"}),
            ))
            .expect(2)
            .with_status(200)
            .with_body(r#"{"data":{"id":"u","sessionID":"s","type":"user"}}"#)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        session
            .send_turn("hi".into(), vec![], Some("p/m".into()), Some("high".into()))
            .await
            .unwrap();
        model.assert_async().await;
        prompt.assert_async().await;
        assert_eq!(session.current_model.lock().await.as_deref(), Some("p/m"));
        assert_eq!(
            session.current_variant.lock().await.as_deref(),
            Some("high")
        );
        let reject = server
            .mock("POST", "/api/session/s/model")
            .with_status(400)
            .create_async()
            .await;
        assert!(session.set_model("p/bad".into()).await.is_err());
        reject.assert_async().await;
        assert_eq!(session.current_model.lock().await.as_deref(), Some("p/m"));
    }

    #[tokio::test]
    async fn native_agent_switch_precedes_prompt_and_steers_it_into_the_reminder_step() {
        let mut server = Server::new_async().await;
        // The first Plan switch loads the directory's agents (see warm-up).
        let warm = server
            .mock("GET", "/api/agent")
            .with_status(200)
            .with_body(r#"{"data":[]}"#)
            .create_async()
            .await;
        let _inbox = server
            .mock("GET", "/api/session/s/inbox")
            .with_status(200)
            .with_body(r#"{"data":[{"id":"r","type":"synthetic","delivery":"steer"}]}"#)
            .create_async()
            .await;
        let agent = server
            .mock("POST", "/api/session/s/agent")
            .match_body(mockito::Matcher::Json(serde_json::json!({"agent":"plan"})))
            .with_status(204)
            .create_async()
            .await;
        let prompt = server
            .mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"text":"hi","delivery":"steer"}),
            ))
            .expect(2)
            .with_status(200)
            .with_body(r#"{"data":{"id":"u","sessionID":"s","type":"user"}}"#)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        *session.agent.lock().await = Some("plan");
        session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .unwrap();
        warm.assert_async().await;
        agent.assert_async().await;
        prompt.assert_async().await;
        assert_eq!(*session.applied_agent.lock().await, Some("plan"));
        // The steered wire delivery still opens a new Codemux turn.
        assert!(session.turn_active().await);
    }

    /// A live switch moves a running turn's Codemux calls to the new agent's
    /// policy at once; a refused switch keeps the old one.
    #[tokio::test]
    async fn a_live_agent_switch_moves_codemux_calls_to_the_new_policy() {
        let mut server = Server::new_async().await;
        let _agents = server
            .mock("GET", "/api/agent")
            .with_status(200)
            .with_body(r#"{"data":[]}"#)
            .create_async()
            .await;
        let switched = server
            .mock("POST", "/api/session/s/agent")
            .match_body(mockito::Matcher::Json(serde_json::json!({"agent":"plan"})))
            .with_status(204)
            .create_async()
            .await;
        let refused = server
            .mock("POST", "/api/session/s/agent")
            .match_body(mockito::Matcher::Json(serde_json::json!({"agent":"build"})))
            .with_status(500)
            .create_async()
            .await;
        let thread = "opencode-live-agent-switch";
        let mcp = crate::agent_provider::acp::mcp::ChatMcp::new(
            McpRegistry::default(),
            thread,
            ProviderKind::OpenCode,
            None,
            Some("default".into()),
            "codemux_switch".into(),
            None,
            vec![],
            false,
        );
        let gateway = mcp.session.clone();
        let (session, _, _, _) = mock_session_with_mcp(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
            thread,
            Some(mcp),
        )
        .await;
        // A running Build turn has a Codemux call in flight.
        gateway.begin("turn-build", None).unwrap();
        let permit = gateway.authority.capture();
        let call = tokio::spawn(std::future::pending::<()>());
        gateway.authority.track(&permit, call.abort_handle());
        session.select_agent("plan").await.unwrap();
        switched.assert_async().await;
        assert_eq!(gateway.caller().permission_mode.as_deref(), Some("plan"));
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), call).await;
        assert!(ended.expect("the Build call kept running").unwrap_err().is_cancelled());
        assert!(session.select_agent("build").await.is_err());
        refused.assert_async().await;
        assert_eq!(gateway.caller().permission_mode.as_deref(), Some("plan"));
    }

    /// No Codemux call is admitted while a live switch is in flight, and the
    /// calls admitted before it end as it starts.
    #[tokio::test]
    async fn a_live_agent_switch_fences_codemux_calls_while_in_flight() {
        let mut server = Server::new_async().await;
        let _agents = server
            .mock("GET", "/api/agent")
            .with_status(200)
            .with_body(r#"{"data":[]}"#)
            .create_async()
            .await;
        let (arrived, arrival) = std::sync::mpsc::channel::<()>();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let gate = std::sync::Mutex::new((arrived, released));
        let _switch = server
            .mock("POST", "/api/session/s/agent")
            .with_status(204)
            .with_body_from_request(move |_| {
                let gate = gate.lock().unwrap();
                gate.0.send(()).unwrap();
                gate.1.recv().unwrap();
                Vec::new()
            })
            .create_async()
            .await;
        let thread = "opencode-in-flight-agent-switch";
        let mcp = crate::agent_provider::acp::mcp::ChatMcp::new(
            McpRegistry::default(),
            thread,
            ProviderKind::OpenCode,
            None,
            Some("default".into()),
            "codemux_fence".into(),
            None,
            vec![],
            false,
        );
        let gateway = mcp.session.clone();
        let (session, _, _, _) = mock_session_with_mcp(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
            thread,
            Some(mcp),
        )
        .await;
        gateway.begin("turn-build", None).unwrap();
        let permit = gateway.authority.capture();
        let call = tokio::spawn(std::future::pending::<()>());
        gateway.authority.track(&permit, call.abort_handle());
        let switching = {
            let session = session.clone();
            tokio::spawn(async move { session.select_agent("plan").await })
        };
        tokio::task::spawn_blocking(move || {
            arrival.recv_timeout(std::time::Duration::from_secs(5))
        })
        .await
        .unwrap()
        .expect("the switch reached the server");
        // Mid-switch: the Build call has ended and no new call is admitted.
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), call).await;
        assert!(ended.expect("the Build call kept running").unwrap_err().is_cancelled());
        assert!(gateway.authority.capture().wait_ready().await.is_err());
        release.send(()).unwrap();
        switching.await.unwrap().unwrap();
        assert_eq!(gateway.caller().permission_mode.as_deref(), Some("plan"));
        gateway.authority.capture().wait_ready().await.unwrap();
    }

    /// A Plan switch whose answer is lost keeps Plan's policy, and the next
    /// prompt reconciles the server's agent before reopening Build's.
    #[tokio::test]
    async fn a_lost_switch_answer_fails_closed_until_the_next_prompt_reconciles() {
        let mut server = Server::new_async().await;
        let _agents = server
            .mock("GET", "/api/agent")
            .with_status(200)
            .with_body(r#"{"data":[]}"#)
            .create_async()
            .await;
        let thread = "opencode-lost-agent-switch";
        let mcp = crate::agent_provider::acp::mcp::ChatMcp::new(
            McpRegistry::default(),
            thread,
            ProviderKind::OpenCode,
            None,
            Some("default".into()),
            "codemux_lost".into(),
            None,
            vec![],
            false,
        );
        let gateway = mcp.session.clone();
        let (session, _, _, _) = mock_session_with_mcp(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
            thread,
            Some(mcp),
        )
        .await;
        // A fresh chat on its default agent switches to Plan; the switch
        // lands, but its answer is lost in transit.
        let lost = Err(ProviderError::RpcError {
            message: "agent_send_failed: connection closed before message completed".into(),
        });
        session.settle_agent_switch("plan", &lost).await;
        assert_eq!(gateway.caller().permission_mode.as_deref(), Some("plan"));
        // A refused switch back changes nothing.
        let refused = Err(ProviderError::RpcError { message: "agent_http_status_400".into() });
        session.settle_agent_switch("build", &refused).await;
        assert_eq!(gateway.caller().permission_mode.as_deref(), Some("plan"));
        // The next prompt finds Plan on the server and switches back first.
        let _current = server
            .mock("GET", "/api/session/s/message")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_body(r#"{"data":[{"id":"m","type":"agent-switched","agent":"plan"}]}"#)
            .create_async()
            .await;
        let build = server
            .mock("POST", "/api/session/s/agent")
            .match_body(mockito::Matcher::Json(serde_json::json!({"agent":"build"})))
            .with_status(204)
            .create_async()
            .await;
        let _prompt = server
            .mock("POST", "/api/session/s/prompt")
            .with_status(200)
            .with_body(r#"{"data":{"id":"u","sessionID":"s","type":"user"}}"#)
            .create_async()
            .await;
        let _inbox = server
            .mock("GET", "/api/session/s/inbox")
            .with_status(200)
            .with_body(r#"{"data":[{"id":"r","type":"synthetic","delivery":"steer"}]}"#)
            .create_async()
            .await;
        session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .unwrap();
        build.assert_async().await;
        assert_eq!(gateway.caller().permission_mode.as_deref(), Some("default"));
    }

    #[tokio::test]
    async fn selecting_an_agent_switches_now_and_steers_only_the_next_prompt() {
        let mut server = Server::new_async().await;
        let _agents = server
            .mock("GET", "/api/agent")
            .with_status(200)
            .with_body(r#"{"data":[]}"#)
            .create_async()
            .await;
        let agent = server
            .mock("POST", "/api/session/s/agent")
            .match_body(mockito::Matcher::Json(serde_json::json!({"agent":"plan"})))
            .with_status(204)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        session.select_agent("plan").await.unwrap();
        agent.assert_async().await;
        // An immediate send still waits for the asynchronous reminder.
        let inbox = server
            .mock("GET", "/api/session/s/inbox")
            .with_status(200)
            .with_body(r#"{"data":[{"id":"r","type":"synthetic","delivery":"steer"}]}"#)
            .expect(1)
            .create_async()
            .await;
        let steered = server
            .mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"delivery":"steer"}),
            ))
            .expect(2)
            .with_status(200)
            .with_body(r#"{"data":{"id":"u","sessionID":"s","type":"user"}}"#)
            .create_async()
            .await;
        session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .unwrap();
        steered.assert_async().await;
        inbox.assert_async().await;
        assert!(!session.reminder_pending.load(Ordering::Relaxed));
    }

    #[tokio::test]
    async fn resumed_native_plan_is_left_with_a_batched_reminder() {
        let mut server = Server::new_async().await;
        let _current = server
            .mock("GET", "/api/session/s/message")
            .match_query(mockito::Matcher::UrlEncoded(
                "type".into(),
                "agent-switched".into(),
            ))
            .with_status(200)
            .with_body(r#"{"data":[{"id":"m","type":"agent-switched","agent":"plan"}]}"#)
            .create_async()
            .await;
        let build = server
            .mock("POST", "/api/session/s/agent")
            .match_body(mockito::Matcher::Json(serde_json::json!({"agent":"build"})))
            .with_status(204)
            .create_async()
            .await;
        let _inbox = server
            .mock("GET", "/api/session/s/inbox")
            .with_status(200)
            .with_body(r#"{"data":[{"id":"r","type":"synthetic","delivery":"steer"}]}"#)
            .create_async()
            .await;
        let steered = server
            .mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"delivery":"steer"}),
            ))
            .expect(2)
            .with_status(200)
            .with_body(r#"{"data":{"id":"u","sessionID":"s","type":"user"}}"#)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        // A resumed session's first turn reconciles to build.
        *session.agent.lock().await = Some("build");
        session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .unwrap();
        build.assert_async().await;
        steered.assert_async().await;
    }

    #[tokio::test]
    async fn native_agent_already_selected_is_not_switched() {
        let mut server = Server::new_async().await;
        let _current = server
            .mock("GET", "/api/session/s/message")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_body(r#"{"data":[{"id":"m","type":"agent-switched","agent":"build"}]}"#)
            .create_async()
            .await;
        let agent = server
            .mock("POST", "/api/session/s/agent")
            .expect(0)
            .create_async()
            .await;
        let queued = server
            .mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"delivery":"queue"}),
            ))
            .expect(2)
            .with_status(200)
            .with_body(r#"{"data":{"id":"u","sessionID":"s","type":"user"}}"#)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        *session.agent.lock().await = Some("build");
        session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .unwrap();
        agent.assert_async().await;
        queued.assert_async().await;
        assert_eq!(*session.applied_agent.lock().await, Some("build"));
    }

    #[tokio::test]
    async fn rejected_agent_selection_keeps_the_previous_one() {
        let mut server = Server::new_async().await;
        let _reject = server
            .mock("POST", "/api/session/s/agent")
            .with_status(400)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        *session.agent.lock().await = Some("plan");
        *session.applied_agent.lock().await = Some("plan");
        assert!(session.select_agent("build").await.is_err());
        // Leaving Plan failed, so the next turn must not run with build.
        assert_eq!(*session.agent.lock().await, Some("plan"));
    }

    #[tokio::test]
    async fn native_applied_agent_is_not_switched_again_and_failed_switch_blocks_prompt() {
        let mut server = Server::new_async().await;
        let agent = server
            .mock("POST", "/api/session/s/agent")
            .with_status(400)
            .create_async()
            .await;
        let prompt = server
            .mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"delivery":"queue"}),
            ))
            .expect(2)
            .with_status(200)
            .with_body(r#"{"data":{"id":"u","sessionID":"s","type":"user"}}"#)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        *session.agent.lock().await = Some("build");
        assert!(session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .is_err());
        assert_eq!(*session.applied_agent.lock().await, None);
        *session.applied_agent.lock().await = Some("build");
        session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .unwrap();
        agent.assert_async().await;
        prompt.assert_async().await;
    }

    #[tokio::test]
    async fn legacy_prompt_carries_the_selected_agent() {
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"agent":"plan"}),
            ))
            .with_status(204)
            .create_async()
            .await;
        let (session, _tx, _rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        *session.agent.lock().await = Some("plan");
        session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .unwrap();
        mock.assert_async().await;
    }

    #[derive(Debug)]
    struct NativeAdmissionRequest {
        method: String,
        path: String,
        body: serde_json::Value,
    }

    #[derive(Default)]
    struct NativeAdmissionState {
        pending: std::collections::HashMap<String, serde_json::Value>,
        admitted: Vec<String>,
        cancelled: Vec<String>,
        wakes: usize,
        interrupts: usize,
        waits: usize,
        active: bool,
    }

    struct DelayedNativeAdmissionPeer {
        base_url: String,
        requests: tokio::sync::mpsc::UnboundedReceiver<NativeAdmissionRequest>,
        release: tokio::sync::watch::Sender<bool>,
        state: Arc<Mutex<NativeAdmissionState>>,
        server: tokio::task::JoinHandle<()>,
    }

    impl Drop for DelayedNativeAdmissionPeer {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    impl DelayedNativeAdmissionPeer {
        /// Pause after preparation, before durable admission. The server task
        /// remains alive if the HTTP client disconnects, matching native v2's
        /// uninterruptible admission phase rather than delayed response headers.
        async fn start() -> Self {
            Self::start_for("/api/session/s/prompt").await
        }

        async fn start_for(held_path: &'static str) -> Self {
            Self::start_for_with_cleanup_failure(held_path, None).await
        }

        async fn start_for_with_cleanup_failure(
            held_path: &'static str,
            cleanup_failure: Option<(&'static str, bool)>,
        ) -> Self {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let (seen, requests) = tokio::sync::mpsc::unbounded_channel();
            let (release, released) = tokio::sync::watch::channel(false);
            let state = Arc::new(Mutex::new(NativeAdmissionState::default()));
            let server_state = state.clone();
            let held = Arc::new(AtomicBool::new(false));
            let failed_cleanup = Arc::new(AtomicBool::new(false));
            let server = tokio::spawn(async move {
                let mut connections = tokio::task::JoinSet::new();
                loop {
                    tokio::select! {
                        accepted = listener.accept() => {
                            let (mut socket, _) = accepted.unwrap();
                            let seen = seen.clone();
                            let state = server_state.clone();
                            let held = held.clone();
                            let failed_cleanup = failed_cleanup.clone();
                            let mut released = released.clone();
                            connections.spawn(async move {
                                let mut bytes = Vec::new();
                                let mut chunk = [0_u8; 2048];
                                let (headers_end, content_length) = loop {
                                    let read = socket.read(&mut chunk).await.unwrap();
                                    if read == 0 { return; }
                                    bytes.extend_from_slice(&chunk[..read]);
                                    let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") else { continue };
                                    let headers = String::from_utf8_lossy(&bytes[..end]);
                                    let length = headers.lines().filter_map(|line| line.split_once(':'))
                                        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                                        .map(|(_, value)| value.trim().parse::<usize>().unwrap()).unwrap_or(0);
                                    if bytes.len() >= end + 4 + length { break (end, length); }
                                };
                                let headers = String::from_utf8_lossy(&bytes[..headers_end]);
                                let mut first_line = headers.lines().next().unwrap().split_whitespace();
                                let method = first_line.next().unwrap().to_string();
                                let path = first_line.next().unwrap().to_string();
                                let body = if content_length == 0 {
                                    serde_json::Value::Null
                                } else {
                                    serde_json::from_slice(&bytes[headers_end + 4..headers_end + 4 + content_length]).unwrap()
                                };
                                let _ = seen.send(NativeAdmissionRequest {
                                    method: method.clone(), path: path.clone(), body: body.clone(),
                                });
                                if let Some((failed_path, response_started)) = cleanup_failure {
                                    if path == failed_path && !failed_cleanup.swap(true, Ordering::Relaxed) {
                                        if response_started {
                                            let _ = socket.write_all(
                                                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{"
                                            ).await;
                                        }
                                        return;
                                    }
                                }
                                // A native command may already be executing while its
                                // callback response remains outstanding.
                                if method == "POST" && path == "/api/session/s/command" {
                                    let mut state = state.lock().await;
                                    state.wakes += 1;
                                    state.active = true;
                                }
                                if method == "POST" && path == held_path
                                    && !held.swap(true, Ordering::Relaxed)
                                {
                                    while !*released.borrow_and_update() {
                                        if released.changed().await.is_err() { return; }
                                    }
                                }
                                let (status, response) = {
                                    let mut state = state.lock().await;
                                    match (method.as_str(), path.as_str()) {
                                        ("POST", "/api/session/s/prompt") => {
                                            let id = body["id"].as_str().unwrap_or("msg_server_generated").to_string();
                                            let existing = state.pending.contains_key(&id);
                                            let item = state.pending.entry(id.clone()).or_insert_with(|| serde_json::json!({
                                                "id":id,"sessionID":"s","type":"user",
                                                "delivery":body["delivery"],"payload":{"text":body["text"]}
                                            })).clone();
                                            if !existing {
                                                state.admitted.push(id);
                                            }
                                            if body["resume"] != false {
                                                state.wakes += 1;
                                                state.active = true;
                                            }
                                            ("200 OK", serde_json::json!({"data":item}).to_string())
                                        }
                                        ("POST", "/api/session/s/interrupt?resume=false") => {
                                            state.interrupts += 1;
                                            let interrupted = state.active;
                                            state.active = false;
                                            ("200 OK", serde_json::json!({"interrupted":interrupted}).to_string())
                                        }
                                        ("POST", "/api/session/s/command") => ("204 No Content", String::new()),
                                        ("POST", "/api/session/s/model") => ("204 No Content", String::new()),
                                        ("GET", "/api/session/s/inbox") => (
                                            "200 OK", serde_json::json!({"data":state.pending.values().collect::<Vec<_>>()} ).to_string()
                                        ),
                                        ("POST", "/api/experimental/session/s/wait") => {
                                            state.waits += 1;
                                            assert!(!state.active, "wait must follow interrupting native execution");
                                            ("204 No Content", String::new())
                                        }
                                        ("DELETE", target) if target.starts_with("/api/session/s/inbox/") => {
                                            let id = target.strip_prefix("/api/session/s/inbox/").unwrap();
                                            // An absent row is a successful no-op, not a
                                            // cancellation tombstone for future admission.
                                            if state.pending.remove(id).is_some() {
                                                state.cancelled.push(id.to_string());
                                            }
                                            ("204 No Content", String::new())
                                        }
                                        _ => ("404 Not Found", String::new()),
                                    }
                                };
                                let response = format!(
                                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()
                                );
                                let _ = socket.write_all(response.as_bytes()).await;
                            });
                        }
                        _ = connections.join_next(), if !connections.is_empty() => {}
                    }
                }
            });
            Self {
                base_url: format!("http://{address}"),
                requests,
                release,
                state,
                server,
            }
        }

        async fn next_request(&mut self, method: &str, path: &str) -> NativeAdmissionRequest {
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                loop {
                    let request = self.requests.recv().await.unwrap();
                    if request.method == method && request.path == path {
                        return request;
                    }
                }
            })
            .await
            .expect("native admission peer did not receive the expected request")
        }

        async fn stop(&mut self) {
            self.server.abort();
            let _ = (&mut self.server).await;
        }
    }

    #[tokio::test]
    async fn native_shutdown_waits_for_server_admission_then_cancels_without_waking() {
        let mut peer = DelayedNativeAdmissionPeer::start().await;
        let (session, _, mut events) = mock_session_api(
            peer.base_url.clone(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        let sending = tokio::spawn({
            let session = session.clone();
            async move {
                session
                    .enqueue_or_send(delivery_input("held admission"))
                    .await
            }
        });
        let stage = peer.next_request("POST", "/api/session/s/prompt").await;
        assert_eq!(stage.body["resume"], false);
        let input_id = stage.body["id"].as_str().unwrap().to_string();
        assert!(input_id.starts_with("msg_codemux"));
        assert!(peer.state.lock().await.pending.is_empty());
        let closing = tokio::spawn({
            let session = session.clone();
            async move { session.shutdown().await }
        });
        peer.next_request("POST", "/api/session/s/interrupt?resume=false")
            .await;
        assert!(peer.state.lock().await.pending.is_empty());
        assert!(
            !closing.is_finished(),
            "closure cannot precede server admission acknowledgment"
        );
        assert!(
            !std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                event,
                ProviderRuntimeEvent::SessionStateChanged {
                    status: SessionStatus::Closed,
                    ..
                }
            ))
        );
        peer.release.send_replace(true);
        tokio::time::timeout(
            NATIVE_SHUTDOWN_GRACE + std::time::Duration::from_secs(2),
            closing,
        )
        .await
        .unwrap()
        .unwrap()
        .unwrap();
        let sent = tokio::time::timeout(std::time::Duration::from_secs(1), sending)
            .await
            .expect("closure must release the submitting caller")
            .unwrap();
        assert!(matches!(sent, Err(ProviderError::SessionClosed { .. })));
        let state = peer.state.lock().await;
        assert_eq!(state.admitted, vec![input_id.clone()]);
        assert_eq!(state.cancelled, vec![input_id]);
        assert!(state.pending.is_empty());
        assert_eq!(
            state.wakes, 0,
            "late server admission must never schedule native execution"
        );
        assert!(!state.active);
        assert!(state.interrupts > 0);
        assert!(state.waits > 0);
        drop(state);
        let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(matches!(
            emitted.last(),
            Some(ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Closed,
                ..
            })
        ));
        assert!(matches!(
            session
                .enqueue_or_send(delivery_input("after closure"))
                .await,
            Err(ProviderError::SessionClosed { .. })
        ));
        assert_eq!(peer.state.lock().await.wakes, 0);
        peer.stop().await;
    }

    #[tokio::test]
    async fn native_held_stage_keeps_background_callback_and_user_execution_distinct() {
        let mut server = DelayedNativeAdmissionPeer::start().await;
        let (session, tx, mut events) = mock_session_api(
            server.base_url.clone(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        let sending = tokio::spawn({
            let session = session.clone();
            async move { session.enqueue_or_send(delivery_input("User X")).await }
        });
        let staged = server.next_request("POST", "/api/session/s/prompt").await;
        let input_id = staged.body["id"].as_str().unwrap().to_string();
        assert_eq!(staged.body["resume"], false);
        assert_eq!(server.state.lock().await.wakes, 0);
        let peer = SsePeer {
            api: super::super::api::OpenCodeApi::V2,
            ready: tokio::sync::watch::channel(true).0,
            directory: None,
            session_id: "s".into(),
            event_ctx: session.event_ctx.clone(),
            router: session.router.clone(),
            dead: session.dead.clone(),
            usage: session.usage.clone(),
        };
        let event = |id: &str, kind: &str, data: serde_json::Value, seq: u64| {
            serde_json::from_value::<super::super::v2::Event>(serde_json::json!({
                "id":id,"type":kind,"created":0,"data":data,
                "durable":{"aggregateID":"s","seq":seq,"version":1}
            }))
            .unwrap()
        };
        // The caller's admission remains masked/held while an independent
        // background callback starts and settles. Its output cannot borrow X.
        server.state.lock().await.active = true;
        super::super::sse::handle_native(
            event(
                "evt_b_start",
                "session.execution.started",
                serde_json::json!({"sessionID":"s"}),
                10,
            ),
            &peer,
            &tx,
        )
        .await;
        super::super::sse::handle_native(event("evt_b_text", "session.text.ended",
            serde_json::json!({"sessionID":"s","assistantMessageID":"msg_b_assistant","ordinal":0,"text":"background B"}), 11), &peer, &tx).await;
        let callback_turn = session.event_ctx.lock().await.turn_id.clone();
        super::super::sse::handle_native(
            event(
                "evt_b_done",
                "session.execution.succeeded",
                serde_json::json!({"sessionID":"s"}),
                12,
            ),
            &peer,
            &tx,
        )
        .await;
        server.state.lock().await.active = false;
        assert!(!session.event_ctx.lock().await.turn_active);
        assert!(session
            .router
            .lock()
            .await
            .native
            .has_pending_user_admission("s"));
        assert!(
            !sending.is_finished(),
            "the stage ACK must still be withheld"
        );
        server.release.send_replace(true);
        let wake = server.next_request("POST", "/api/session/s/prompt").await;
        assert_eq!(wake.body["id"], staged.body["id"]);
        assert_eq!(wake.body["resume"], true);
        let admitted = tokio::time::timeout(std::time::Duration::from_secs(3), sending)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(admitted.queued_id.is_none());
        assert_ne!(
            admitted.turn_id, callback_turn,
            "a callback completed before stage ACK must not consume the user's turn identity"
        );
        // Native Started precedes its first inbox drain. Delivery carries the
        // exact client User ID, which associates this execution with X.
        super::super::sse::handle_native(
            event(
                "evt_x_start",
                "session.execution.started",
                serde_json::json!({"sessionID":"s"}),
                20,
            ),
            &peer,
            &tx,
        )
        .await;
        server.state.lock().await.pending.remove(&input_id);
        super::super::sse::handle_native(
            event(
                "evt_x_delivered",
                "session.inbox.delivered",
                serde_json::json!({"sessionID":"s","inboxID":input_id}),
                21,
            ),
            &peer,
            &tx,
        )
        .await;
        super::super::sse::handle_native(event("evt_x_text", "session.text.ended",
            serde_json::json!({"sessionID":"s","assistantMessageID":"msg_x_assistant","ordinal":0,"text":"answer X"}), 22), &peer, &tx).await;
        super::super::sse::handle_native(
            event(
                "evt_x_done",
                "session.execution.succeeded",
                serde_json::json!({"sessionID":"s"}),
                23,
            ),
            &peer,
            &tx,
        )
        .await;
        server.state.lock().await.active = false;
        let observed: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        for (text, turn) in [
            ("background B", &callback_turn),
            ("answer X", &admitted.turn_id),
        ] {
            assert_eq!(observed.iter().filter(|event| matches!(event,
                ProviderRuntimeEvent::ItemCompleted { turn_id, item: crate::agent_provider::CompletedItem::AssistantText { text: actual }, .. }
                    if turn_id == turn && actual == text)).count(), 1);
            assert_eq!(
                observed
                    .iter()
                    .filter(|event| matches!(event,
                ProviderRuntimeEvent::TurnCompleted { turn_id, .. } if turn_id == turn))
                    .count(),
                1
            );
        }
        assert!(!session.turn_active().await);
        assert_eq!(server.state.lock().await.admitted.len(), 1);
        assert_eq!(server.state.lock().await.wakes, 1);
        session.shutdown().await.unwrap();
        server.stop().await;
    }

    #[tokio::test]
    async fn native_shutdown_reports_unknown_admission_then_retries_after_owned_cleanup() {
        let mut peer = DelayedNativeAdmissionPeer::start().await;
        let (session, _, mut events) = mock_session_api(
            peer.base_url.clone(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        let sending = tokio::spawn({
            let session = session.clone();
            async move {
                session
                    .enqueue_or_send(delivery_input("unknown admission"))
                    .await
            }
        });
        let stage = peer.next_request("POST", "/api/session/s/prompt").await;
        assert_eq!(stage.body["resume"], false);
        let input_id = stage.body["id"].as_str().unwrap().to_string();
        let started = tokio::time::Instant::now();
        let closing = tokio::spawn({
            let session = session.clone();
            async move { session.shutdown().await }
        });
        peer.next_request("POST", "/api/session/s/interrupt?resume=false")
            .await;
        let error = tokio::time::timeout(
            NATIVE_SHUTDOWN_GRACE + std::time::Duration::from_secs(2),
            closing,
        )
        .await
        .unwrap()
        .unwrap()
        .expect_err("unknown server admission cannot claim successful closure");
        assert!(matches!(error, ProviderError::RpcError { .. }));
        assert!(started.elapsed() >= NATIVE_SHUTDOWN_GRACE);
        let sent = tokio::time::timeout(std::time::Duration::from_secs(1), sending)
            .await
            .expect("unknown admission must not hold the submitting caller open")
            .unwrap();
        assert!(matches!(sent, Err(ProviderError::SessionClosed { .. })));
        let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(emitted.iter().any(|event| matches!(
            event,
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Error { .. },
                ..
            }
        )));
        assert!(!emitted.iter().any(|event| matches!(
            event,
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Closed,
                ..
            }
        )));
        assert!(peer.state.lock().await.pending.is_empty());
        peer.release.send_replace(true);
        peer.next_request("DELETE", &format!("/api/session/s/inbox/{input_id}"))
            .await;
        tokio::time::timeout(
            NATIVE_SHUTDOWN_GRACE + std::time::Duration::from_secs(2),
            session.shutdown(),
        )
        .await
        .unwrap()
        .unwrap();
        let state = peer.state.lock().await;
        assert_eq!(state.admitted, vec![input_id.clone()]);
        assert_eq!(state.cancelled, vec![input_id]);
        assert!(state.pending.is_empty());
        assert_eq!(state.wakes, 0);
        assert!(!state.active);
        assert!(state.waits > 0);
        drop(state);
        let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(matches!(
            emitted.last(),
            Some(ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Closed,
                ..
            })
        ));
        peer.stop().await;
    }

    #[tokio::test]
    async fn native_command_returns_promptly_but_shutdown_waits_for_its_ack() {
        let mut peer = DelayedNativeAdmissionPeer::start_for("/api/session/s/command").await;
        let (session, _, mut events) = mock_session_api(
            peer.base_url.clone(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            session.send_turn("/review diff".into(), vec![], None, None),
        )
        .await
        .expect("native command generation must not block the send response")
        .unwrap();
        let command = peer.next_request("POST", "/api/session/s/command").await;
        assert_eq!(command.body["name"], "review");
        assert_eq!(command.body["text"], "diff");
        assert_eq!(peer.state.lock().await.wakes, 1);
        let closing = tokio::spawn({
            let session = session.clone();
            async move { session.shutdown().await }
        });
        peer.next_request("POST", "/api/session/s/interrupt?resume=false")
            .await;
        assert!(
            !closing.is_finished(),
            "a held native command ACK still owns teardown work"
        );
        assert!(
            !std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                event,
                ProviderRuntimeEvent::SessionStateChanged {
                    status: SessionStatus::Closed,
                    ..
                }
            ))
        );
        peer.release.send_replace(true);
        tokio::time::timeout(
            NATIVE_SHUTDOWN_GRACE + std::time::Duration::from_secs(2),
            closing,
        )
        .await
        .unwrap()
        .unwrap()
        .unwrap();
        let state = peer.state.lock().await;
        assert_eq!(
            state.wakes, 1,
            "completion of an owned command cannot wake another execution"
        );
        assert!(!state.active);
        assert!(state.interrupts > 0);
        assert!(state.waits > 0);
        drop(state);
        let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(matches!(
            emitted.last(),
            Some(ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Closed,
                ..
            })
        ));
        assert!(matches!(
            session
                .enqueue_or_send(delivery_input("after command closure"))
                .await,
            Err(ProviderError::SessionClosed { .. })
        ));
        assert_eq!(peer.state.lock().await.wakes, 1);
        peer.stop().await;
    }

    /// Hold the first matching response headers while serving teardown on a
    /// separate connection; this models an unresponsive admission endpoint.
    pub(crate) async fn stalled_first_response(
        path: &'static str,
    ) -> (
        String,
        tokio::sync::mpsc::UnboundedReceiver<String>,
        tokio::sync::watch::Sender<bool>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (seen, received) = tokio::sync::mpsc::unbounded_channel();
        let (release, released) = tokio::sync::watch::channel(false);
        let held = Arc::new(AtomicBool::new(false));
        let server = tokio::spawn(async move {
            let mut connections = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept() => {
                        let (mut socket, _) = accepted.unwrap();
                        let seen = seen.clone();
                        let held = held.clone();
                        let mut released = released.clone();
                        connections.spawn(async move {
                            let mut request = Vec::new();
                            let mut chunk = [0_u8; 2048];
                            loop {
                                let read = socket.read(&mut chunk).await.unwrap();
                                if read == 0 { return; }
                                request.extend_from_slice(&chunk[..read]);
                                if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                                    let headers = String::from_utf8_lossy(&request[..end]);
                                    let length = headers.lines().filter_map(|line| line.split_once(':'))
                                        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                                        .map(|(_, value)| value.trim().parse::<usize>().unwrap()).unwrap_or(0);
                                    if request.len() >= end + 4 + length { break; }
                                }
                            }
                            let target = String::from_utf8_lossy(&request).split_whitespace().nth(1).unwrap().to_string();
                            let _ = seen.send(target.clone());
                            if target == path && !held.swap(true, Ordering::Relaxed) {
                                while !*released.borrow_and_update() {
                                    if released.changed().await.is_err() { return; }
                                }
                            }
                            let body = if target.ends_with("/inbox") { r#"{"data":[]}"# } else { "" };
                            let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = socket.write_all(response.as_bytes()).await;
                        });
                    }
                    _ = connections.join_next(), if !connections.is_empty() => {}
                }
            }
        });
        (format!("http://{address}"), received, release, server)
    }

    #[tokio::test]
    async fn legacy_detach_remains_best_effort_when_abort_is_unavailable() {
        let mut server = Server::new_async().await;
        let abort = server
            .mock("POST", "/session/s/abort")
            .with_status(503)
            .create_async()
            .await;
        let delete = server
            .mock("DELETE", "/session/s")
            .expect(0)
            .create_async()
            .await;
        let (session, _, mut events) = mock_session(server.url(), "pw".into(), "s").await;
        session.shutdown().await.unwrap();
        assert!(session.is_dead());
        assert!(matches!(
            std::iter::from_fn(|| events.try_recv().ok()).last(),
            Some(ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Closed,
                ..
            })
        ));
        abort.assert_async().await;
        delete.assert_async().await;
    }

    #[tokio::test]
    async fn shutdown_cancels_legacy_prompt_admission_without_response_headers() {
        for (api, path) in [(
            super::super::api::OpenCodeApi::Legacy,
            "/session/s/prompt_async",
        )] {
            let (base, mut requests, release, server) = stalled_first_response(path).await;
            let (session, _, mut events) = mock_session_api(base, "pw".into(), "s", api).await;
            let sending = tokio::spawn({
                let session = session.clone();
                async move { session.enqueue_or_send(delivery_input("held prompt")).await }
            });
            assert_eq!(requests.recv().await.unwrap(), path);
            tokio::time::timeout(std::time::Duration::from_secs(1), session.shutdown())
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(
                sending.await.unwrap(),
                Err(ProviderError::SessionClosed { .. })
            ));
            let interrupt = if api == super::super::api::OpenCodeApi::V2 {
                "/api/session/s/interrupt?resume=false"
            } else {
                "/session/s/abort"
            };
            assert_eq!(requests.recv().await.unwrap(), interrupt);
            assert!(!session.turn_active().await);
            let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
            assert!(matches!(
                emitted.last(),
                Some(ProviderRuntimeEvent::SessionStateChanged {
                    status: SessionStatus::Closed,
                    ..
                })
            ));
            release.send_replace(true);
            tokio::task::yield_now().await;
            assert!(matches!(
                session.enqueue_or_send(delivery_input("late prompt")).await,
                Err(ProviderError::SessionClosed { .. })
            ));
            assert!(requests.try_recv().is_err());
            assert!(
                events.try_recv().is_err(),
                "the late ACK cannot publish Running after Closed"
            );
            server.abort();
            let _ = server.await;
        }
    }

    #[tokio::test]
    async fn shutdown_cancels_pending_model_selection_before_its_ack() {
        let (base, mut requests, release, server) =
            stalled_first_response("/api/session/s/model").await;
        let (session, _, _) =
            mock_session_api(base, "pw".into(), "s", super::super::api::OpenCodeApi::V2).await;
        let selecting = tokio::spawn({
            let session = session.clone();
            async move { session.set_model("p/m".into()).await }
        });
        assert_eq!(requests.recv().await.unwrap(), "/api/session/s/model");
        tokio::time::timeout(std::time::Duration::from_secs(1), session.shutdown())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            selecting.await.unwrap(),
            Err(ProviderError::SessionClosed { .. })
        ));
        assert_eq!(
            requests.recv().await.unwrap(),
            "/api/session/s/interrupt?resume=false"
        );
        release.send_replace(true);
        tokio::task::yield_now().await;
        assert_eq!(
            session.current_model.lock().await.as_deref(),
            Some("openai/gpt-5")
        );
        assert!(std::iter::from_fn(|| requests.try_recv().ok())
            .all(|path| path != "/api/session/s/model"));
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn native_dispatch_rechecks_readiness_after_model_ack_and_router_wait() {
        for wait_on_router in [false, true] {
            let mut peer = DelayedNativeAdmissionPeer::start_for("/api/session/s/model").await;
            let (session, tx, mut events, ready) = mock_session_api_with_readiness(
                peer.base_url.clone(),
                "pw".into(),
                "s",
                super::super::api::OpenCodeApi::V2,
            )
            .await;
            let initial_turn = session.event_ctx.lock().await.turn_id.clone();
            let sending = tokio::spawn({
                let session = session.clone();
                async move {
                    let mut input = delivery_input("first User after reconnect");
                    input.model_override = Some("p/m".into());
                    session.enqueue_or_send(input).await
                }
            });
            peer.next_request("POST", "/api/session/s/model").await;
            let router = if wait_on_router {
                Some(session.router.lock().await)
            } else {
                ready.send_replace(false);
                None
            };
            peer.release.send_replace(true);
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while session.current_model.lock().await.as_deref() != Some("p/m") {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("model ACK should update the prepared model");
            if let Some(router) = router {
                // Join behind the pre-reservation router probe. Its next
                // acquisition must then wait behind this held FIFO waiter.
                let next_router = session.router.lock();
                tokio::pin!(next_router);
                assert!(tokio::time::timeout(
                    std::time::Duration::from_millis(10),
                    &mut next_router,
                )
                .await
                .is_err());
                drop(router);
                let router = tokio::time::timeout(std::time::Duration::from_secs(2), next_router)
                    .await
                    .expect("pre-reservation probe should release the router");
                tokio::time::timeout(std::time::Duration::from_secs(2), async {
                    // The final context lock is held while router acquisition
                    // waits. Invalidate readiness after the pre-lock wait.
                    while session.event_ctx.try_lock().is_ok() {
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .expect("dispatch should reach the final router-lock wait");
                ready.send_replace(false);
                drop(router);
            }
            tokio::task::yield_now().await;
            assert!(!sending.is_finished());
            assert_eq!(session.event_ctx.lock().await.turn_id, initial_turn);
            assert!(!session.turn_active().await);
            assert!(session.native_admissions.lock().await.is_empty());
            assert!(session.native_inputs.lock().await.is_empty());
            let requests: Vec<_> = std::iter::from_fn(|| peer.requests.try_recv().ok()).collect();
            assert!(requests
                .iter()
                .all(|request| request.path != "/api/session/s/prompt"));
            assert!(
                !std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                    event,
                    ProviderRuntimeEvent::SessionStateChanged {
                        status: SessionStatus::Running { .. },
                        ..
                    }
                ))
            );

            ready.send_replace(true);
            let started = tokio::time::timeout(std::time::Duration::from_secs(2), sending)
                .await
                .expect("dispatch should resume after coherent recovery")
                .unwrap()
                .unwrap();
            assert!(started.queued_id.is_none());
            assert_ne!(started.turn_id, initial_turn);
            let requests: Vec<_> = std::iter::from_fn(|| peer.requests.try_recv().ok()).collect();
            let prompts: Vec<_> = requests
                .iter()
                .filter(|request| request.path == "/api/session/s/prompt")
                .collect();
            assert_eq!(prompts.len(), 2);
            assert_eq!(prompts[0].body["resume"], false);
            assert_eq!(prompts[1].body["resume"], true);
            assert_eq!(prompts[0].body["id"], prompts[1].body["id"]);
            assert_eq!(prompts[0].body["text"], "first User after reconnect");
            assert!(requests
                .iter()
                .all(|request| request.path != "/api/session/s/model"));
            let input_id = prompts[0].body["id"].as_str().unwrap();
            assert_eq!(
                session
                    .router
                    .lock()
                    .await
                    .native
                    .pending_user_admission("s"),
                Some((input_id.to_string(), started.turn_id.0.clone()))
            );
            let state = peer.state.lock().await;
            assert_eq!(state.admitted, vec![input_id]);
            assert_eq!(state.wakes, 1);
            drop(state);
            let queued = session
                .enqueue_or_send(delivery_input("queued successor"))
                .await
                .unwrap()
                .queued_id
                .unwrap();
            let sse_peer = SsePeer {
                api: super::super::api::OpenCodeApi::V2,
                ready: ready.clone(),
                directory: None,
                session_id: "s".into(),
                event_ctx: session.event_ctx.clone(),
                router: session.router.clone(),
                dead: session.dead.clone(),
                usage: session.usage.clone(),
            };
            let event = |id: &str, kind: &str, data: serde_json::Value, seq: u64| {
                serde_json::from_value(serde_json::json!({
                    "id":id,"type":kind,"created":0,"data":data,
                    "durable":{"aggregateID":"s","seq":seq,"version":1}
                }))
                .unwrap()
            };
            super::super::sse::handle_native(
                event(
                    "evt_first_start",
                    "session.execution.started",
                    serde_json::json!({"sessionID":"s"}),
                    10,
                ),
                &sse_peer,
                &tx,
            )
            .await;
            peer.state.lock().await.pending.remove(input_id);
            super::super::sse::handle_native(
                event(
                    "evt_first_delivery",
                    "session.inbox.delivered",
                    serde_json::json!({"sessionID":"s","inboxID":input_id}),
                    11,
                ),
                &sse_peer,
                &tx,
            )
            .await;
            assert_eq!(session.event_ctx.lock().await.turn_id, started.turn_id);
            super::super::sse::handle_native(
                event("evt_first_text", "session.text.ended", serde_json::json!({"sessionID":"s","assistantMessageID":"msg_first_answer","ordinal":0,"text":"first answer"}), 12),
                &sse_peer, &tx,
            ).await;
            peer.state.lock().await.active = false;
            super::super::sse::handle_native(
                event(
                    "evt_first_done",
                    "session.execution.succeeded",
                    serde_json::json!({"sessionID":"s"}),
                    13,
                ),
                &sse_peer,
                &tx,
            )
            .await;
            let staged = peer.next_request("POST", "/api/session/s/prompt").await;
            let woke = peer.next_request("POST", "/api/session/s/prompt").await;
            assert_eq!(staged.body["text"], "queued successor");
            assert_eq!(staged.body["resume"], false);
            assert_eq!(woke.body["resume"], true);
            assert_eq!(staged.body["id"], woke.body["id"]);
            assert_ne!(staged.body["id"], input_id);
            drop(
                tokio::time::timeout(std::time::Duration::from_secs(2), session.outbound.lock())
                    .await
                    .expect("queued successor should finish acknowledged dispatch"),
            );
            assert!(session.queued.lock().await.is_empty());
            let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
            assert_eq!(emitted.iter().filter(|event| matches!(
                event, ProviderRuntimeEvent::TurnCompleted { turn_id, .. } if turn_id == &started.turn_id
            )).count(), 1);
            assert!(emitted.iter().any(|event| matches!(
                event, ProviderRuntimeEvent::QueuedTurnDispatched { queued_id, .. } if queued_id == &queued
            )));
            assert_eq!(peer.state.lock().await.wakes, 2);
            session.shutdown().await.unwrap();
            session.handoff_dead_attachment().await.unwrap();
            peer.stop().await;
        }
    }

    #[tokio::test]
    async fn shutdown_cancels_queued_promotion_waiting_on_interrupt_headers() {
        let (base, mut requests, release, server) =
            stalled_first_response("/api/session/s/interrupt?resume=false").await;
        let (session, _, mut events) =
            mock_session_api(base, "pw".into(), "s", super::super::api::OpenCodeApi::V2).await;
        session.event_ctx.lock().await.turn_active = true;
        let queued = session
            .enqueue_or_send(delivery_input("queued prompt"))
            .await
            .unwrap()
            .queued_id
            .unwrap();
        let promoting = tokio::spawn({
            let session = session.clone();
            let queued = queued.clone();
            async move { session.send_queued_now(&queued, false).await }
        });
        assert_eq!(
            requests.recv().await.unwrap(),
            "/api/session/s/interrupt?resume=false"
        );
        tokio::time::timeout(std::time::Duration::from_secs(1), session.shutdown())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            promoting.await.unwrap(),
            Err(ProviderError::SessionClosed { .. })
        ));
        assert_eq!(
            requests.recv().await.unwrap(),
            "/api/session/s/interrupt?resume=false"
        );
        release.send_replace(true);
        tokio::task::yield_now().await;
        assert!(session.queued.lock().await.is_empty());
        assert!(
            std::iter::from_fn(|| requests.try_recv().ok())
                .all(|path| path != "/api/session/s/prompt"),
            "promotion cannot dispatch the prompt after closure"
        );
        let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(!emitted
            .iter()
            .any(|event| matches!(event, ProviderRuntimeEvent::QueuedTurnDispatched { .. })));
        assert!(emitted.iter().any(|event| matches!(event, ProviderRuntimeEvent::QueuedTurnCancelled { queued_id, .. } if queued_id == &queued)));
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn native_acknowledged_command_failure_allows_retry_and_clean_shutdown() {
        let mut server = Server::new_async().await;
        let rejected = server
            .mock("POST", "/api/session/s/command")
            .with_status(404)
            .with_body("command missing")
            .create_async()
            .await;
        let _teardown = native_idle_responses(&mut server, "s").await;
        let interrupt = server
            .mock("POST", "/api/session/s/interrupt?resume=false")
            .with_status(200)
            .expect(2)
            .create_async()
            .await;
        let prompt = server
            .mock("POST", "/api/session/s/prompt")
            .with_status(200)
            .with_body("{}")
            .expect(2)
            .create_async()
            .await;
        let (session, _, mut events) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        let failed_turn = session
            .send_turn("/missing".into(), vec![], None, None)
            .await
            .unwrap();
        let completed = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let ProviderRuntimeEvent::TurnCompleted {
                    turn_id, status, ..
                } = events.recv().await.unwrap()
                {
                    break (turn_id, status);
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(completed.0, failed_turn);
        assert!(matches!(
            completed.1,
            crate::agent_provider::TurnStatus::Error { .. }
        ));
        assert!(!session.is_dead());
        assert!(!session.has_unconfirmed_native_admissions().await);
        let retry = session
            .send_turn("retry".into(), vec![], None, None)
            .await
            .unwrap();
        assert_ne!(retry, failed_turn);
        session.shutdown().await.unwrap();
        rejected.assert_async().await;
        prompt.assert_async().await;
        interrupt.assert_async().await;
    }

    #[tokio::test]
    async fn native_deferred_execution_probe_preserves_queue_until_confirmed_idle() {
        let mut server = Server::new_async().await;
        let active = server
            .mock("GET", "/api/session/active")
            .with_status(200)
            .with_body(r#"{"data":{"s":{}}}"#)
            .create_async()
            .await;
        let no_prompt = server
            .mock("POST", "/api/session/s/prompt")
            .with_status(200)
            .expect(0)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        session.router.lock().await.native.defer_execution("s", 30);
        let initial_id = session.event_ctx.lock().await.turn_id.clone();
        let queue_id = session
            .enqueue_or_send(delivery_input("after callback"))
            .await
            .unwrap()
            .queued_id
            .unwrap();
        assert_eq!(session.event_ctx.lock().await.turn_id, initial_id);
        assert!(!session.turn_active().await);
        assert!(session.router.lock().await.native.awaiting_execution("s"));
        no_prompt.assert_async().await;
        active.assert_async().await;
        no_prompt.remove_async().await;
        active.remove_async().await;
        let inactive = server
            .mock("GET", "/api/session/active")
            .with_status(200)
            .with_body(r#"{"data":{}}"#)
            .create_async()
            .await;
        let prompt = server
            .mock("POST", "/api/session/s/prompt")
            .with_status(200)
            .with_body("{}")
            .expect(2)
            .create_async()
            .await;
        session.drain_queue().await;
        assert!(session.turn_active().await);
        assert!(!session.router.lock().await.native.awaiting_execution("s"));
        assert!(session.queued.lock().await.is_empty());
        let turn = session.event_ctx.lock().await.turn_id.clone();
        assert_ne!(turn, initial_id);
        let native_input = session
            .router
            .lock()
            .await
            .native
            .user_admission_for("s", &turn.0)
            .unwrap();
        assert!(native_input.starts_with("msg_codemux_"));
        assert!(!queue_id.is_empty());
        inactive.assert_async().await;
        prompt.assert_async().await;
        session.dead.store(true, Ordering::Relaxed);
        session.handoff_dead_attachment().await.unwrap();
    }

    #[tokio::test]
    async fn native_dead_attachment_handoff_does_not_interrupt_resumed_turn() {
        let mut server = Server::new_async().await;
        let interrupt = server
            .mock("POST", "/api/session/s/interrupt?resume=false")
            .with_status(200)
            .expect(0)
            .create_async()
            .await;
        let old_inbox = server
            .mock("GET", "/api/session/s/inbox")
            .with_status(200)
            .with_body(r#"{"data":[]}"#)
            .expect(0)
            .create_async()
            .await;
        let prompt = server
            .mock("POST", "/api/session/s/prompt")
            .with_status(200)
            .with_body("{}")
            .expect(2)
            .create_async()
            .await;
        let (old, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        old.dead.store(true, Ordering::Relaxed);
        assert!(!old.has_unconfirmed_native_admissions().await);
        old.handoff_dead_attachment().await.unwrap();
        drop(old);
        let (resumed, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        resumed
            .send_turn("resumed prompt".into(), vec![], None, None)
            .await
            .unwrap();
        tokio::task::yield_now().await;
        assert!(resumed.turn_active().await);
        prompt.assert_async().await;
        interrupt.assert_async().await;
        old_inbox.assert_async().await;
        resumed.dead.store(true, Ordering::Relaxed);
        resumed.handoff_dead_attachment().await.unwrap();
    }

    #[tokio::test]
    async fn native_completed_cleanup_transport_failure_allows_retry_and_handoff() {
        for path in [
            "/api/session/s/interrupt?resume=false",
            "/api/experimental/session/s/wait",
        ] {
            for response_started in [false, true] {
                let mut peer = DelayedNativeAdmissionPeer::start_for_with_cleanup_failure(
                    "/unused",
                    Some((path, response_started)),
                )
                .await;
                let (session, _, mut events) = mock_session_api(
                    peer.base_url.clone(),
                    "pw".into(),
                    "s",
                    super::super::api::OpenCodeApi::V2,
                )
                .await;
                // This input was already acknowledged; no admission request
                // remains in flight when the cleanup connection is dropped.
                session
                    .native_inputs
                    .lock()
                    .await
                    .insert("msg_owned".into());
                peer.state.lock().await.pending.insert(
                    "msg_owned".into(),
                    serde_json::json!({"id":"msg_owned","sessionID":"s","type":"user"}),
                );
                assert!(session.native_admissions.lock().await.is_empty());

                let error = session.shutdown().await.unwrap_err();
                let ProviderError::RpcError { message } = error else {
                    panic!("expected a cleanup transport error");
                };
                assert!(message.starts_with(if response_started {
                    "native_response_unconfirmed:"
                } else {
                    "native_admission_unconfirmed:"
                }));
                assert!(session.has_unconfirmed_native_admissions().await);
                assert!(session.handoff_dead_attachment().await.is_err());
                assert!(matches!(
                    session
                        .native_teardown
                        .lock()
                        .await
                        .as_ref()
                        .unwrap()
                        .borrow()
                        .as_ref(),
                    Some(Err(_))
                ));
                let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
                assert!(emitted.iter().any(|event| matches!(
                    event,
                    ProviderRuntimeEvent::SessionStateChanged {
                        status: SessionStatus::Error { .. },
                        ..
                    }
                )));
                assert!(!emitted.iter().any(|event| matches!(
                    event,
                    ProviderRuntimeEvent::SessionStateChanged {
                        status: SessionStatus::Closed,
                        ..
                    }
                )));

                tokio::time::timeout(std::time::Duration::from_secs(2), session.shutdown())
                    .await
                    .expect("the restored cleanup endpoint should respond")
                    .expect("completed cleanup transport failure must be retryable");
                assert!(!session.has_unconfirmed_native_admissions().await);
                session.handoff_dead_attachment().await.unwrap();
                assert!(matches!(
                    std::iter::from_fn(|| events.try_recv().ok()).last(),
                    Some(ProviderRuntimeEvent::SessionStateChanged {
                        status: SessionStatus::Closed,
                        ..
                    })
                ));
                let state = peer.state.lock().await;
                assert!(state.pending.is_empty());
                assert_eq!(state.cancelled, vec!["msg_owned"]);
                assert_eq!(state.wakes, 0);
                assert!(!state.active);
                assert!(state.waits > 0);
                drop(state);
                let requests: Vec<_> =
                    std::iter::from_fn(|| peer.requests.try_recv().ok()).collect();
                assert!(requests.iter().all(|request| matches!(
                    (request.method.as_str(), request.path.as_str()),
                    ("POST", "/api/session/s/interrupt?resume=false")
                        | ("GET", "/api/session/s/inbox")
                        | ("DELETE", "/api/session/s/inbox/msg_owned")
                        | ("POST", "/api/experimental/session/s/wait")
                )));
                peer.stop().await;
            }
        }
    }

    #[tokio::test]
    async fn native_completed_cleanup_retry_preserves_unknown_admission_fence() {
        let mut peer = DelayedNativeAdmissionPeer::start_for("/unused").await;
        let (session, _, mut events) = mock_session_api(
            peer.base_url.clone(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        let (_owner, admission) = tokio::sync::watch::channel(Some(Err(
            "native_admission_unconfirmed: prompt connection reset".into(),
        )));
        session.native_admissions.lock().await.push(admission);
        for _ in 0..2 {
            assert!(session.shutdown().await.is_err());
            assert!(session.has_unconfirmed_native_admissions().await);
            assert!(session.handoff_dead_attachment().await.is_err());
        }
        assert!(
            !std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                event,
                ProviderRuntimeEvent::SessionStateChanged {
                    status: SessionStatus::Closed,
                    ..
                }
            ))
        );
        let requests: Vec<_> = std::iter::from_fn(|| peer.requests.try_recv().ok()).collect();
        assert_eq!(requests.len(), 2);
        assert!(requests.iter().all(|request| request.method == "POST"
            && request.path == "/api/session/s/interrupt?resume=false"));
        peer.stop().await;
    }

    #[tokio::test]
    async fn native_failed_idle_confirmation_keeps_teardown_owned_until_retry() {
        let mut server = Server::new_async().await;
        let _inbox = server
            .mock("GET", "/api/session/s/inbox")
            .with_status(200)
            .with_body(r#"{"data":[]}"#)
            .create_async()
            .await;
        let _interrupt = server
            .mock("POST", "/api/session/s/interrupt?resume=false")
            .with_status(200)
            .create_async()
            .await;
        let failed_wait = server
            .mock("POST", "/api/experimental/session/s/wait")
            .with_status(500)
            .create_async()
            .await;
        let (session, _, mut events) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        assert!(session.shutdown().await.is_err());
        assert!(session.has_unconfirmed_native_admissions().await);
        assert!(session.handoff_dead_attachment().await.is_err());
        assert!(
            !std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                event,
                ProviderRuntimeEvent::SessionStateChanged {
                    status: SessionStatus::Closed,
                    ..
                }
            ))
        );
        failed_wait.remove_async().await;
        let successful_wait = server
            .mock("POST", "/api/experimental/session/s/wait")
            .with_status(204)
            .create_async()
            .await;
        session.shutdown().await.unwrap();
        assert!(!session.has_unconfirmed_native_admissions().await);
        session.handoff_dead_attachment().await.unwrap();
        successful_wait.assert_async().await;
    }

    async fn native_idle_responses(server: &mut Server, session: &str) -> Vec<mockito::Mock> {
        vec![
            server
                .mock("GET", format!("/api/session/{session}/inbox").as_str())
                .with_status(200)
                .with_body(r#"{"data":[]}"#)
                .create_async()
                .await,
            server
                .mock(
                    "POST",
                    format!("/api/experimental/session/{session}/wait").as_str(),
                )
                .with_status(204)
                .create_async()
                .await,
        ]
    }

    #[tokio::test]
    async fn native_shutdown_rejects_prompt_after_pending_model_ack() {
        let mut server = Server::new_async().await;
        let _teardown = native_idle_responses(&mut server, "s").await;
        let (seen, mut received) = tokio::sync::mpsc::unbounded_channel();
        let (release, gate) = std::sync::mpsc::channel();
        let gate = std::sync::Mutex::new(gate);
        let model = server
            .mock("POST", "/api/session/s/model")
            .match_request(move |_| {
                seen.send(()).unwrap();
                gate.lock()
                    .unwrap()
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .unwrap();
                true
            })
            .with_status(204)
            .create_async()
            .await;
        let prompt = server
            .mock("POST", "/api/session/s/prompt")
            .with_status(200)
            .expect(0)
            .create_async()
            .await;
        let interrupt = server
            .mock("POST", "/api/session/s/interrupt?resume=false")
            .expect_at_least(2)
            .with_status(200)
            .create_async()
            .await;
        let (session, _, mut events) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        let sending = tokio::spawn({
            let session = session.clone();
            async move {
                let mut input = delivery_input("hi");
                input.model_override = Some("p/m".into());
                session.enqueue_or_send(input).await
            }
        });
        received.recv().await.unwrap();
        let closing = tokio::spawn({
            let session = session.clone();
            async move { session.shutdown().await }
        });
        while !session.is_dead() {
            tokio::task::yield_now().await;
        }
        release.send(()).unwrap();
        assert!(matches!(
            sending.await.unwrap(),
            Err(ProviderError::SessionClosed { .. })
        ));
        closing.await.unwrap().unwrap();
        model.assert_async().await;
        prompt.assert_async().await;
        interrupt.assert_async().await;
        let events: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(events.iter().any(|event| matches!(
            event,
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Closed,
                ..
            }
        )));
        assert!(!events.iter().any(|event| matches!(
            event,
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Running { .. },
                ..
            }
        )));
    }

    #[tokio::test]
    async fn native_background_resume_keeps_prompt_queued_after_pending_model_ack() {
        use tauri::Manager;
        let (app, checkpoint) = journal_checkpoint();
        let mut server = Server::new_async().await;
        let _teardown = native_idle_responses(&mut server, "s").await;
        let (seen, mut received) = tokio::sync::mpsc::unbounded_channel();
        let (release, gate) = std::sync::mpsc::channel();
        let gate = std::sync::Mutex::new(gate);
        let model = server
            .mock("POST", "/api/session/s/model")
            .match_request(move |_| {
                seen.send(()).unwrap();
                gate.lock()
                    .unwrap()
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .unwrap();
                true
            })
            .with_status(204)
            .create_async()
            .await;
        let prompt = server
            .mock("POST", "/api/session/s/prompt")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({"text":"waiting input","delivery":"queue"}),
            ))
            .expect(2)
            .with_status(200)
            .create_async()
            .await;
        let interrupt = server
            .mock("POST", "/api/session/s/interrupt?resume=false")
            .expect_at_least(2)
            .with_status(200)
            .create_async()
            .await;
        let (session, tx, mut events) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        session.event_ctx.lock().await.turn_active = true;
        let mut input = delivery_input("waiting input");
        input.model_override = Some("p/m".into());
        input.turn_checkpoint = Some(checkpoint.clone());
        let queued = session
            .enqueue_or_send(input)
            .await
            .unwrap()
            .queued_id
            .unwrap();
        session.event_ctx.lock().await.turn_active = false;
        let draining = tokio::spawn({
            let session = session.clone();
            async move { session.drain_queue().await }
        });
        received.recv().await.unwrap();
        assert!(!app.state::<crate::database::DatabaseStore>().message_delivery("review-r1").unwrap().unwrap().attempted,
            "model preparation is not a prompt submission attempt");
        let peer = SsePeer {
            api: super::super::api::OpenCodeApi::V2,
            ready: tokio::sync::watch::channel(true).0,
            directory: None,
            session_id: "s".into(),
            event_ctx: session.event_ctx.clone(),
            router: session.router.clone(),
            dead: session.dead.clone(),
            usage: session.usage.clone(),
        };
        let event = |id: &str, kind: &str| {
            serde_json::from_value(serde_json::json!({
                "id":id,"type":kind,"data":{"sessionID":"s"}
            }))
            .unwrap()
        };
        super::super::sse::handle_native(
            event("callback-start", "session.execution.started"),
            &peer,
            &tx,
        )
        .await;
        super::super::sse::handle_native(
            serde_json::from_value(serde_json::json!({
                "id":"callback-content","type":"session.text.ended",
                "data":{"sessionID":"s","assistantMessageID":"callback-message","ordinal":0,"text":"child result"}
            })).unwrap(),
            &peer, &tx,
        ).await;
        let callback_turn = session.event_ctx.lock().await.turn_id.clone();
        release.send(()).unwrap();
        draining.await.unwrap();
        assert_eq!(checkpoint.queued_delivery_state(), crate::agent_provider::types::QueuedDeliveryState::Ready);
        assert_eq!(session.event_ctx.lock().await.turn_id, callback_turn);
        assert!(session.turn_active().await);
        assert_eq!(session.queued.lock().await.front().unwrap().0, queued);
        assert_eq!(session.queued.lock().await.len(), 1);
        assert!(
            !prompt.matched_async().await,
            "the waiting prompt cannot join the callback execution"
        );
        let before: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(!before
            .iter()
            .any(|event| matches!(event, ProviderRuntimeEvent::QueuedTurnDispatched { .. })));
        assert!(before.iter().any(|event| matches!(event,
            ProviderRuntimeEvent::ItemCompleted { turn_id, item: crate::agent_provider::CompletedItem::AssistantText { text }, .. }
                if turn_id == &callback_turn && text == "child result"
        )));
        super::super::sse::handle_native(
            event("callback-end", "session.execution.succeeded"),
            &peer,
            &tx,
        )
        .await;
        let next_turn = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            let mut callback_completed = false;
            loop {
                match events.recv().await.unwrap() {
                    ProviderRuntimeEvent::TurnCompleted { turn_id, .. } => {
                        assert_eq!(turn_id, callback_turn);
                        callback_completed = true;
                    }
                    ProviderRuntimeEvent::QueuedTurnDispatched {
                        queued_id, turn_id, ..
                    } => {
                        assert!(callback_completed);
                        assert_eq!(queued_id, queued);
                        break turn_id;
                    }
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_ne!(next_turn, callback_turn);
        assert!(session.queued.lock().await.is_empty());
        model.assert_async().await;
        prompt.assert_async().await;
        let _ = session.shutdown().await;
        interrupt.assert_async().await;
    }

    #[tokio::test]
    async fn native_interrupt_and_child_question_use_exact_owner_and_detach_does_not_delete() {
        let mut server = Server::new_async().await;
        let _teardown = native_idle_responses(&mut server, "s").await;
        let abort = server
            .mock("POST", "/api/session/s/interrupt?resume=false")
            .expect_at_least(2)
            .with_status(200)
            .with_body(r#"{"interrupted":true}"#)
            .expect_at_least(3)
            .create_async()
            .await;
        let delete = server
            .mock("DELETE", "/api/session/s")
            .expect(0)
            .create_async()
            .await;
        let reply = server
            .mock("POST", "/api/session/child/form/f/reply")
            .match_body(mockito::Matcher::Json(
                serde_json::json!({"answer":{"q0":"A"}}),
            ))
            .with_status(204)
            .create_async()
            .await;
        let (session, _, _) = mock_session_api(
            server.url(),
            "pw".into(),
            "s",
            super::super::api::OpenCodeApi::V2,
        )
        .await;
        session.router.lock().await.record_form(serde_json::json!({"id":"f","sessionID":"child","metadata":{"kind":"question"},"fields":[{"key":"q0","type":"string","description":"Pick","custom":true,"options":[{"value":"A","label":"A"}]}]}));
        session
            .respond_to_request(
                RequestId("f".into()),
                ApprovalDecision::Allow {
                    updated_input: Some(serde_json::json!({"answers":{"Pick":"A"}})),
                    updated_permissions: None,
                },
            )
            .await
            .unwrap();
        reply.assert_async().await;
        session.interrupt().await.unwrap();
        let _ = session.shutdown().await;
        abort.assert_async().await;
        delete.assert_async().await;
    }

    #[tokio::test]
    async fn send_turn_posts_prompt_async_and_emits_running_state() {
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_header("authorization", mockito::Matcher::Any)
            .with_status(204)
            .create_async()
            .await;
        let (session, _tx, mut rx) = mock_session(server.url(), "pw".into(), "sess_1").await;

        let turn_id = session
            .send_turn("hello".into(), Vec::<ImageInput>::new(), None, None)
            .await
            .expect("send_turn must succeed");

        mock.assert_async().await;
        assert!(turn_id.0.starts_with("turn_"));
        // First event should be the SessionStateChanged → Running.
        let event = rx.try_recv().expect("running event published");
        match event {
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Running { active_turn },
                ..
            } => {
                assert_eq!(active_turn, turn_id);
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[tokio::test]
    async fn send_turn_threads_effort_override_into_the_prompt_variant() {
        // A per-turn effort override reaches OpenCode as the prompt
        // `variant` (its reasoning-effort selector) — the regression
        // guard for the previously shown-but-ignored picker.
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_header("authorization", mockito::Matcher::Any)
            .match_body(mockito::Matcher::PartialJsonString(
                r#"{"variant":"high"}"#.into(),
            ))
            .with_status(204)
            .create_async()
            .await;
        let (session, _tx, _rx) = mock_session(server.url(), "pw".into(), "sess_1").await;

        session
            .send_turn("hi".into(), vec![], None, Some("high".into()))
            .await
            .expect("send_turn must succeed");

        // The mock only matches if the body carried `variant: "high"`.
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn send_turn_surfaces_http_error_with_status_code() {
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/sess_1/prompt_async")
            .with_status(400)
            .with_body(r#"{"error":"bad model"}"#)
            .create_async()
            .await;
        let (session, _tx, _rx) = mock_session(server.url(), "pw".into(), "sess_1").await;

        let err = session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .expect_err("400 must surface");
        mock.assert_async().await;
        match err {
            ProviderError::RpcError { message } => {
                assert!(message.starts_with("prompt_async_http_status_400"));
            }
            other => panic!("wrong error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn send_turn_validation_error_for_invalid_model_id() {
        let server = Server::new_async().await;
        let (session, _tx, _rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        // Override with an id missing the `provider/` prefix.
        let err = session
            .send_turn("hi".into(), vec![], Some("invalid".into()), None)
            .await
            .expect_err("must reject");
        match err {
            ProviderError::ValidationError { message } => {
                assert!(message.starts_with("invalid_model_id"));
            }
            other => panic!("wrong error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn interrupt_posts_abort_endpoint() {
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/sess_1/abort")
            .with_status(200)
            .with_body("true")
            .create_async()
            .await;
        let (session, _tx, _rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session.interrupt().await.expect("abort succeeds");
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn respond_to_request_posts_permissions_endpoint() {
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/sess_1/permissions/perm_1")
            .match_body(r#"{"response":"once"}"#)
            .with_status(200)
            .with_body("true")
            .create_async()
            .await;
        let (session, _tx, _rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session
            .respond_to_request(
                RequestId("perm_1".into()),
                ApprovalDecision::Allow {
                    updated_input: None,
                    updated_permissions: None,
                },
            )
            .await
            .expect("respond succeeds");
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn respond_to_request_targets_child_session_for_subagent_permission() {
        // A subagent's approval must POST to the CHILD session id the
        // SSE listener recorded for that permission, not the root.
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/ses_child/permissions/per_1")
            .match_body(r#"{"response":"once"}"#)
            .with_status(200)
            .with_body("true")
            .create_async()
            .await;
        let (session, _tx, _rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        // Simulate the SSE listener having recorded the child permission.
        session
            .router
            .lock()
            .await
            .record_permission("per_1".into(), "ses_child".into());
        session
            .respond_to_request(
                RequestId("per_1".into()),
                ApprovalDecision::Allow {
                    updated_input: None,
                    updated_permissions: None,
                },
            )
            .await
            .expect("respond succeeds");
        // The mock only matches the child-session URL.
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn shutdown_detaches_without_deleting_durable_history_and_emits_closed_state() {
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/sess_1/abort")
            .with_status(200)
            .with_body("true")
            .create_async()
            .await;
        let (session, _tx, mut rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        let _ = session.shutdown().await;
        mock.assert_async().await;
        let event = rx.try_recv().expect("closed event published");
        match event {
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Closed,
                ..
            } => {}
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[tokio::test]
    async fn shutdown_emits_closed_when_ask_permission_cleanup_fails() {
        let mut server = Server::new_async().await;
        let interrupt = server
            .mock("POST", "/api/session/s/interrupt?resume=false")
            .expect(2).with_status(200).create_async().await;
        let inbox = server.mock("GET", "/api/session/s/inbox")
            .with_body(r#"{"data":[]}"#).create_async().await;
        let wait = server.mock("POST", "/api/experimental/session/s/wait")
            .with_status(200).create_async().await;
        let permissions = server.mock("GET", "/api/session/s")
            .with_status(503).create_async().await;
        let (session, _, mut events) = mock_session_api(
            server.url(), "pw".into(), "s", super::super::api::OpenCodeApi::V2,
        ).await;
        session.ask_permissions_may_be_installed.store(true, Ordering::SeqCst);
        session.event_ctx.lock().await.turn_active = true;

        session.shutdown().await.unwrap();

        interrupt.assert_async().await;
        inbox.assert_async().await;
        wait.assert_async().await;
        permissions.assert_async().await;
        assert!(session.teardown_complete.load(Ordering::Relaxed));
        assert!(matches!(events.try_recv().unwrap(), ProviderRuntimeEvent::TurnCompleted { .. }));
        assert!(matches!(events.try_recv().unwrap(), ProviderRuntimeEvent::SessionStateChanged {
            status: SessionStatus::Closed, ..
        }));
    }

    #[test]
    fn resume_session_id_from_cursor_extracts_resume_key() {
        assert_eq!(
            resume_session_id_from_cursor(&serde_json::json!({ "resume": "ses_abc" })),
            Some("ses_abc".to_string())
        );
        // Missing / empty / non-string → None so the caller starts fresh.
        assert_eq!(resume_session_id_from_cursor(&serde_json::json!({})), None);
        assert_eq!(
            resume_session_id_from_cursor(&serde_json::json!({ "resume": "" })),
            None
        );
        assert_eq!(
            resume_session_id_from_cursor(&serde_json::json!({ "resume": 42 })),
            None
        );
    }

    /// End-to-end dead-run recovery (issue #154): the shared server dies,
    /// the manager's liveness probe respawns it, and `OpenCodeSession::start`
    /// readopts the persisted server-side session id on the NEW server —
    /// recovering the conversation context without an app restart. Drives
    /// the real `ensure_running` spawn path via the fake `opencode` binary
    /// from the manager test fixtures (banners `$FAKE_OPENCODE_URL`), with
    /// mock HTTP servers standing in for the child's API surface.
    #[cfg(unix)]
    #[tokio::test]
    #[serial_test::serial(opencode_path)]
    async fn dead_server_respawn_then_start_readopts_persisted_session() {
        use super::super::manager::{write_fake_opencode_binary, DisposableHttpServer};

        // Backend A is a disposable responder (NOT mockito — its pooled
        // servers keep the port listening after drop, so they can't
        // simulate a dead server); backend B is mockito so the readopt
        // probe can be asserted on.
        let backend_a = DisposableHttpServer::start().await;
        let backend_a_url = backend_a.url.clone();
        let tmp = tempfile::tempdir().expect("tempdir");
        write_fake_opencode_binary(tmp.path());
        let original_path = std::env::var("PATH").unwrap_or_default();
        // SAFETY: serial_test serialises this against every other
        // opencode test that touches PATH / FAKE_OPENCODE_URL.
        unsafe {
            std::env::set_var("PATH", tmp.path());
            std::env::set_var("FAKE_OPENCODE_URL", &backend_a_url);
        }

        let manager = Arc::new(OpenCodeServerManager::new());
        let first = manager.ensure_running().await;

        // Bind the replacement backend BEFORE killing A so the OS can't
        // reuse A's freed ephemeral port for B — that would make the
        // probe of the dead A URL hit live B and skip the respawn this
        // test exists to exercise. The replacement knows the persisted
        // session id: OpenCode keeps sessions on disk, so a respawned
        // server can address them. Then the server "dies" (laptop sleep
        // / crash) and its port starts refusing connections.
        let mut backend_b = Server::new_async().await;
        let readopt = backend_b
            .mock("GET", "/session/ses_keep/message?limit=1")
            .with_status(200)
            .with_body("[]")
            .create_async()
            .await;
        backend_a.kill().await;
        unsafe {
            std::env::set_var("FAKE_OPENCODE_URL", backend_b.url());
        }

        // A session rebuild with the persisted resume id: ensure_running
        // must detect the dead cache, respawn onto backend B, and the
        // readopt probe must succeed there — no `POST /session` fired.
        let (tx, _rx) = broadcast::channel(64);
        let started = OpenCodeSession::start(
            manager.clone(),
            None,
            ThreadId("t-respawn".into()),
            None,
            None,
            Some("ses_keep".into()),
            tx,
            None,
            None,
            None,
        )
        .await;

        // Restore the environment BEFORE asserting so a failure can't
        // leak the mutated PATH into later serial tests.
        unsafe {
            std::env::set_var("PATH", original_path);
            std::env::remove_var("FAKE_OPENCODE_URL");
        }
        manager.stop().await;

        first.expect("initial ensure_running must succeed");
        let session = started.expect("rebuild after server death must succeed");
        assert_eq!(
            session.provider_session_id.0, "ses_keep",
            "rebuilt session must readopt the persisted session id"
        );
        readopt.assert_async().await;
        let _ = session.shutdown().await;
    }

    #[tokio::test]
    async fn session_is_addressable_true_on_success_false_on_404() {
        let mut server = Server::new_async().await;
        let ok = server
            .mock("GET", "/session/ses_live/message?limit=1")
            .with_status(200)
            .with_body("[]")
            .create_async()
            .await;
        let gone = server
            .mock("GET", "/session/ses_gone/message?limit=1")
            .with_status(404)
            .create_async()
            .await;
        let http = reqwest::Client::new();
        assert!(
            session_is_addressable(&http, &server.url(), "pw", "ses_live").await,
            "a known session must be addressable"
        );
        assert!(
            !session_is_addressable(&http, &server.url(), "pw", "ses_gone").await,
            "a stale session id must not be addressable"
        );
        ok.assert_async().await;
        gone.assert_async().await;
    }

    #[tokio::test]
    async fn set_model_updates_cached_value_for_next_turn() {
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/session/sess_1/prompt_async")
            .match_body(mockito::Matcher::PartialJsonString(
                r#"{"model":{"providerID":"anthropic","modelID":"claude-sonnet-4-6"}}"#.into(),
            ))
            .with_status(204)
            .create_async()
            .await;
        let (session, _tx, _rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session
            .set_model("anthropic/claude-sonnet-4-6".into())
            .await
            .unwrap();
        session
            .send_turn("hi".into(), vec![], None, None)
            .await
            .expect("send_turn ok");
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn set_model_invalidates_the_previous_model_s_context_window() {
        // End-to-end wiring proof: the session holds the same usage
        // handle the SSE listener writes, so a model swap re-publishes
        // the meter without the old model's denominator instead of
        // waiting for a probe that may never come.
        use super::super::translate::opencode_event_to_runtime_with;
        let mut server = Server::new_async().await;
        // The background re-probe must not resolve a window during the
        // test; an unmocked /config/providers 501s, leaving it unknown.
        let (session, _tx, mut rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        let windowed = EventContext {
            context_window_tokens: Some(1_000_000),
            ..session.event_ctx.lock().await.clone()
        };
        {
            let mut usage = session.usage.lock().await;
            let seeded = opencode_event_to_runtime_with(
                serde_json::from_value(serde_json::json!({
                    "type": "message.updated",
                    "properties": {"info": {
                        "id": "msg_1",
                        "sessionID": "sess_1",
                        "role": "assistant",
                        "tokens": {"input": 300_000, "output": 0, "reasoning": 0,
                                   "cache": {"read": 0, "write": 0}}
                    }}
                }))
                .unwrap(),
                &windowed,
                None,
                &mut usage,
            );
            // The message also produces a `UsageRecorded` ledger row, so
            // match on the meter event rather than on a one-element slice.
            let meter = seeded
                .iter()
                .find_map(|e| match e {
                    ProviderRuntimeEvent::ContextUsageUpdated { usage, .. } => Some(usage),
                    _ => None,
                })
                .expect("the parent message seeds the meter");
            assert_eq!(meter.max_tokens, Some(1_000_000));
        }
        while rx.try_recv().is_ok() {}

        session
            .set_model("anthropic/claude-sonnet-4-6".into())
            .await
            .unwrap();

        assert!(
            session
                .event_ctx
                .lock()
                .await
                .context_window_tokens
                .is_none(),
            "the routing-context copy is cleared for the SSE listener"
        );
        match rx.try_recv().expect("a corrected snapshot is published") {
            ProviderRuntimeEvent::ContextUsageUpdated { usage, .. } => {
                assert!(
                    usage.max_tokens.is_none(),
                    "the sticky window went with it — the meter degrades to a \
                     bare token count rather than dividing by the old model's window"
                );
                assert_eq!(usage.used_tokens, 300_000);
            }
            other => panic!("expected ContextUsageUpdated, got {other:?}"),
        }
        server.reset();
    }

    // ── Context-window lookup ──

    fn catalogue() -> Vec<OpenCodeProviderEntry> {
        let mut models = std::collections::BTreeMap::new();
        models.insert(
            "gpt-5".to_string(),
            super::super::client::OpenCodeModel {
                id: "gpt-5".into(),
                name: "GPT-5".into(),
                description: None,
                variants: vec![],
                context_window: Some(200_000),
                supports_images: false,
                is_free: false,
                cost: None,
            },
        );
        models.insert(
            "mystery".to_string(),
            super::super::client::OpenCodeModel {
                id: "mystery".into(),
                name: "Mystery".into(),
                description: None,
                variants: vec![],
                context_window: None,
                supports_images: false,
                is_free: false,
                cost: None,
            },
        );
        vec![OpenCodeProviderEntry {
            id: "openai".into(),
            name: "OpenAI".into(),
            connected: true,
            models,
        }]
    }

    #[test]
    fn lookup_context_window_resolves_a_known_model_slug() {
        assert_eq!(
            lookup_context_window(&catalogue(), "openai/gpt-5"),
            Some(200_000)
        );
    }

    #[test]
    fn lookup_context_window_is_none_for_unknown_or_silent_entries() {
        // Unknown provider, unknown model, a model the upstream reports
        // no window for, and a malformed slug all yield `None` — the
        // meter degrades rather than guessing a denominator.
        let cat = catalogue();
        assert!(lookup_context_window(&cat, "anthropic/claude").is_none());
        assert!(lookup_context_window(&cat, "openai/nope").is_none());
        assert!(lookup_context_window(&cat, "openai/mystery").is_none());
        assert!(lookup_context_window(&cat, "no-slash").is_none());
    }
    async fn await_native_http(session: &OpenCodeSession) {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while session.has_unconfirmed_native_admissions().await
                || session
                    .native_requests
                    .lock()
                    .await
                    .iter()
                    .any(|request| !request.is_finished())
            {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("native HTTP must return");
    }

    async fn await_native_completion(
        rx: &mut broadcast::Receiver<ProviderRuntimeEvent>,
    ) -> crate::agent_provider::TurnStatus {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let ProviderRuntimeEvent::TurnCompleted { status, .. } = rx.recv().await.unwrap()
                {
                    return status;
                }
            }
        })
        .await
        .expect("native command must settle")
    }

    #[tokio::test]
    async fn native_command_routes_arguments_and_images_to_command_endpoint() {
        let mut server = Server::new_async().await;
        let command = server.mock("POST", "/session/sess_1/command")
            .match_header("authorization", mockito::Matcher::Any)
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({
                "command": "test", "arguments": "first\nsecond", "model": "openai/gpt-5", "variant": "high",
                "parts": [{ "type": "file", "mime": "image/png", "url": "data:image/png;base64,AQID" }]
            })))
            .with_status(200).with_body("{}").create_async().await;
        let (session, _, mut rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session
            .send_turn(
                "/test first\nsecond".into(),
                vec![ImageInput {
                    data: vec![1, 2, 3],
                    media_type: "image/png".into(),
                }],
                None,
                Some("high".into()),
            )
            .await
            .unwrap();
        await_native_http(&session).await;
        assert!(
            session.turn_active().await,
            "HTTP success must wait for final SSE output and idle"
        );
        while let Ok(event) = rx.try_recv() {
            assert!(!matches!(event, ProviderRuntimeEvent::TurnCompleted { .. }));
        }
        command.assert_async().await;
    }

    #[tokio::test]
    async fn native_compact_uses_selected_model_and_rejects_extra_content() {
        let mut server = Server::new_async().await;
        let compact = server
            .mock("POST", "/session/sess_1/summarize")
            .match_body(mockito::Matcher::Json(
                serde_json::json!({"providerID": "openai", "modelID": "gpt-5"}),
            ))
            .with_status(200)
            .with_body("true")
            .create_async()
            .await;
        let (session, _, mut rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        assert!(session
            .send_turn("/compact more".into(), vec![], None, None)
            .await
            .is_err());
        assert!(!session.turn_active().await);
        session
            .send_turn("/compact".into(), vec![], None, None)
            .await
            .unwrap();
        await_native_http(&session).await;
        assert!(session.turn_active().await);
        while let Ok(event) = rx.try_recv() {
            assert!(!matches!(event, ProviderRuntimeEvent::TurnCompleted { .. }));
        }
        compact.assert_async().await;
    }

    #[tokio::test]
    async fn native_command_failure_does_not_leave_session_running() {
        let mut server = Server::new_async().await;
        let command = server
            .mock("POST", "/session/sess_1/command")
            .with_status(400)
            .with_body("Unknown command")
            .create_async()
            .await;
        let (session, _, mut rx) = mock_session(server.url(), "pw".into(), "sess_1").await;
        session
            .send_turn("/unknown".into(), vec![], None, None)
            .await
            .unwrap();
        assert!(
            matches!(await_native_completion(&mut rx).await, crate::agent_provider::TurnStatus::Error { message, .. } if message.contains("Unknown command"))
        );
        assert!(!session.turn_active().await);
        assert!(matches!(
            rx.try_recv(),
            Ok(ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Ready,
                ..
            })
        ));
        command.assert_async().await;
    }

    #[tokio::test]
    async fn native_command_omits_unselected_model_and_effort() {
        let mut server = Server::new_async().await;
        let command = server
            .mock("POST", "/session/sess_1/command")
            .match_body(mockito::Matcher::Json(serde_json::json!({
                "command": "init", "arguments": "", "parts": [],
            })))
            .with_status(200)
            .with_body("{}")
            .create_async()
            .await;
        let (session, _, _) = mock_session(server.url(), "pw".into(), "sess_1").await;
        *session.current_model.lock().await = None;
        session
            .send_turn("/init".into(), vec![], None, None)
            .await
            .unwrap();
        await_native_http(&session).await;
        command.assert_async().await;
    }
}

#[cfg(test)]
mod all_provider_gateway_readiness_tests {
    use super::*;
    #[tokio::test]
    async fn all_provider_opencode_waits_for_pending_mcp_registration_before_starting_a_turn() {
        let mut server = mockito::Server::new_async().await;
        let put = server
            .mock("PUT", "/api/experimental/mcp/codemux_chat")
            .with_status(204)
            .expect(1)
            .create_async()
            .await;
        let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = attempts.clone();
        let get = server
            .mock("GET", "/api/mcp")
            .with_status(200)
            .with_body_from_request(move |_| {
                let state = if observed.fetch_add(1, Ordering::SeqCst) == 0 {
                    "pending"
                } else {
                    "connected"
                };
                serde_json::json!({"data":[{"name":"codemux_chat","status":{"status":state}}]})
                    .to_string()
                    .into_bytes()
            })
            .expect(2)
            .create_async()
            .await;
        let handle = OpenCodeServerHandle {
            base_url: server.url(),
            server_password: "test-password".into(),
            api: super::super::api::OpenCodeApi::V2,
        };
        attach_mcp_connection(
            &reqwest::Client::new(),
            &handle,
            None,
            "codemux_chat",
            crate::mcp::gateway::McpGatewayConnection {
                url: "http://127.0.0.1:1/mcp".into(),
                bearer_token: "test-token".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        put.assert_async().await;
        get.assert_async().await;
    }
}
