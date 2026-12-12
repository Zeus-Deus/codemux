//! Claude [`AgentProvider`](crate::agent_provider::AgentProvider)
//! implementation.
//!
//! Unlike the Codex adapter (which spawns `codex app-server`
//! directly), this adapter drives a small Bun-compiled sidecar
//! (`sidecar/claude-agent/`) that hosts Anthropic's Claude Agent
//! SDK in-process. All Claude inference goes through the SDK — the
//! Rust side never touches the Anthropic API, credential files, or
//! the `claude` binary directly.
//!
//! Each session has a dedicated Claude CLI. Compatible local chats in
//! the same workspace can share a bounded SDK helper.

pub mod auth;
pub mod capabilities;
pub mod idle_compaction;
pub mod protocol;
pub mod slash_commands;
pub(crate) mod session;
pub mod sidecar_path;
pub mod translate;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio::sync::{broadcast, RwLock};

use crate::agent_provider::{
    AgentProvider, ApprovalDecision, ProviderCapabilities, ProviderError,
    ProviderEventStream, ProviderKind, ProviderRuntimeEvent, ProviderSession, RequestId,
    SendTurnInput, SessionStatus, StartSessionInput, ThreadId, TurnId, TurnStartResult,
};

use self::session::{ClaudeSession, ClaudeSpawnConfig};

/// Configuration for the Claude provider. Both binary paths are
/// optional — sensible defaults kick in when they're `None`.
#[derive(Debug, Clone, Default)]
pub struct ClaudeProviderConfig {
    /// Path to the bundled claude-agent sidecar. When `None`, the
    /// provider resolves the path via
    /// [`sidecar_path::resolve_sidecar_path`] at construction time.
    pub sidecar_binary: Option<PathBuf>,
    /// Path to the user's local `claude` CLI. When `None`, defaults
    /// to `"claude"` and relies on PATH resolution inside the
    /// sidecar's SDK.
    pub claude_binary: Option<PathBuf>,
    /// Capacity of the broadcast channel that fans canonical events
    /// out to subscribers. Larger values absorb bursty traffic at
    /// the cost of memory; slow subscribers miss old events when
    /// the buffer wraps.
    pub event_channel_capacity: usize,
    /// MCP runtime registry. When provided, the sidecar can RPC back
    /// to Codemux with `mcp-tool-call` requests and they get routed
    /// to the appropriate user-installed MCP child via
    /// [`crate::mcp::registry::McpRegistry::dispatch_tool_call`].
    /// `None` is fine for tests that don't exercise MCPs — sidecar
    /// requests for `mcp-tool-call` will be rejected with
    /// `method-not-found` semantics.
    pub mcp_registry: Option<crate::mcp::registry::McpRegistry>,
    /// The host's own `codemux-remote mcp`, for a provider that runs on a
    /// remote task host. Sessions on a device get theirs regardless.
    pub host_mcp_server: Option<protocol::HostMcpServer>,
}

/// `AgentProvider` implementation for Claude Code, backed by the
/// bundled sidecar.
pub struct ClaudeAgentProvider {
    sidecar_binary: PathBuf,
    claude_binary: PathBuf,
    sessions: Arc<RwLock<HashMap<ThreadId, Arc<ClaudeSession>>>>,
    starting: Mutex<HashSet<ThreadId>>,
    helpers: session::helper::Helpers,
    event_tx: broadcast::Sender<ProviderRuntimeEvent>,
    mcp_registry: Option<crate::mcp::registry::McpRegistry>,
    host_mcp_server: Option<protocol::HostMcpServer>,
}

// Reserve the thread before it can mint a second native authority, without
// holding the session map locked across an SDK or SSH startup.
struct Starting<'a> {
    slots: &'a Mutex<HashSet<ThreadId>>,
    thread: ThreadId,
    unpublished: Option<Arc<ClaudeSession>>,
}

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        if let Some(session) = self.unpublished.take() {
            session.cancel_registration();
        }
        self.slots.lock().unwrap().remove(&self.thread);
    }
}

impl ClaudeAgentProvider {
    /// Construct a new provider. Resolves the sidecar binary path
    /// eagerly so callers see `NotInstalled` immediately if the
    /// bundle is missing.
    pub async fn new(config: ClaudeProviderConfig) -> Result<Self, ProviderError> {
        let sidecar_binary = match config.sidecar_binary {
            Some(p) => p,
            None => sidecar_path::resolve_sidecar_path()?,
        };
        let claude_binary = config
            .claude_binary
            .unwrap_or_else(|| PathBuf::from("claude"));
        let capacity = if config.event_channel_capacity == 0 {
            1024
        } else {
            config.event_channel_capacity
        };
        let (event_tx, _) = broadcast::channel(capacity.max(16));
        Ok(Self {
            sidecar_binary,
            claude_binary,
            sessions: Arc::new(RwLock::new(HashMap::new())),
            starting: Mutex::default(),
            helpers: Default::default(),
            event_tx,
            mcp_registry: config.mcp_registry,
            host_mcp_server: config.host_mcp_server,
        })
    }

    fn spawn_config(&self) -> ClaudeSpawnConfig {
        ClaudeSpawnConfig {
            helpers: self.helpers.clone(),
            sidecar_binary: self.sidecar_binary.clone(),
            claude_binary: self.claude_binary.clone(),
            mcp_registry: self.mcp_registry.clone(),
            host_mcp_server: self.host_mcp_server.clone(),
        }
    }

    /// Tests only: shorten how long a requested compaction may run before
    /// the app stops it. Returns whether the thread has a session.
    #[doc(hidden)]
    pub async fn set_compaction_timeout_for_tests(
        &self,
        thread_id: &ThreadId,
        timeout: std::time::Duration,
    ) -> bool {
        match self.sessions.read().await.get(thread_id) {
            Some(session) => {
                session.set_compaction_timeout(timeout);
                true
            }
            None => false,
        }
    }

    async fn collect_sessions(&self) -> Vec<Arc<ClaudeSession>> {
        let sessions = self.sessions.read().await;
        sessions.values().cloned().collect()
    }
}

/// Cleanup semantics when the provider is dropped.
///
/// Two paths, both of which reap every live sidecar subprocess:
///
/// 1. **Normal path.** `tokio::runtime::Handle::try_current()` returns
///    `Ok`, meaning the Tokio runtime is still alive. We spawn a
///    cleanup task that iterates every live [`ClaudeSession`] and
///    calls `session.shutdown().await`, which in turn asks the
///    sidecar to stop cleanly, then closes the
///    [`crate::json_rpc_child::JsonRpcChild`].
///
/// 2. **Fallback path.** If `try_current()` returns `Err` — the
///    runtime has already been torn down — the spawned-task branch is
///    skipped. Cleanup falls back to
///    `tokio::process::Command::kill_on_drop(true)` set on every
///    `JsonRpcChild`: dropping each session's `Arc<JsonRpcChild>`
///    sends `SIGKILL` to the sidecar subprocess.
///
/// Either way, no subprocesses are leaked. Graceful shutdown only
/// happens on the normal path.
impl Drop for ClaudeAgentProvider {
    fn drop(&mut self) {
        let sessions = Arc::clone(&self.sessions);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let map = {
                    let mut guard = sessions.write().await;
                    std::mem::take(&mut *guard)
                };
                for (_, session) in map {
                    let _ = session.shutdown().await;
                }
            });
        }
    }
}

#[async_trait]
impl AgentProvider for ClaudeAgentProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Claude
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            supports_mid_session_model_change: true,
            supports_mid_session_permission_change: true,
            supports_synchronous_tool_approval: true,
            supports_interrupt: true,
            supports_session_resume: true,
            // Truncating the adapter's local cursor is not an upstream rewind.
            supports_conversation_rollback: true,
        }
    }

    fn managed_capabilities(&self) -> crate::agent_provider::managed::ManagedCapabilities {
        crate::agent_provider::managed::ManagedCapabilities {
            scoped_tools: true, native_fanout_disabled: true, enforced_read_only: true,
            isolated_writes: true, verified_stop: cfg!(target_os = "linux"),
        }
    }

    async fn stop_managed_session(&self, thread_id: ThreadId) -> Result<(), ProviderError> {
        let session = self.sessions.read().await.get(&thread_id).cloned()
            .ok_or_else(|| ProviderError::SessionNotFound { thread_id: thread_id.clone() })?;
        session.shutdown_managed().await?;
        self.sessions.write().await.remove(&thread_id);
        Ok(())
    }

    async fn start_session(
        &self,
        input: StartSessionInput,
    ) -> Result<ProviderSession, ProviderError> {
        let thread_id = input.thread_id.clone();
        if !self.starting.lock().unwrap().insert(thread_id.clone()) {
            return Err(ProviderError::ValidationError {
                message: format!(
                    "claude session already starting for thread {:?}",
                    thread_id.0
                ),
            });
        }
        let mut start = Starting {
            slots: &self.starting,
            thread: thread_id.clone(),
            unpublished: None,
        };
        // Evict a corpse before rebuilding: if the notification task marked
        // the existing session dead, remove it under the write lock (so the
        // check→remove is atomic against a concurrent rebuild) and shut it down
        // cleanly below. A still-live session for this thread is a genuine
        // double-start and stays a ValidationError.
        let dead_evicted = {
            let mut sessions = self.sessions.write().await;
            match sessions.get(&thread_id) {
                Some(existing) if existing.is_dead() => sessions.remove(&thread_id),
                Some(_) => {
                    return Err(ProviderError::ValidationError {
                        message: format!(
                            "claude session already exists for thread {:?}",
                            thread_id.0
                        ),
                    });
                }
                None => None,
            }
        };
        if let Some(dead) = dead_evicted {
            // Best-effort: reap the dead sidecar's tasks before spawning the
            // replacement. The child is already gone; this just tidies handles.
            dead.shutdown().await?;
        }
        let session = ClaudeSession::spawn_and_initialize(
            thread_id.clone(),
            input,
            self.spawn_config(),
            self.event_tx.clone(),
        )
        .await?;
        start.unpublished = Some(session.clone());
        let session_id = session.provider_session_id.clone();
        let sdk_session_id = session.state.lock().await.sdk_session_id.clone();
        {
            let mut sessions = self.sessions.write().await;
            sessions.insert(thread_id.clone(), session);
            start.unpublished = None;
        }
        Ok(ProviderSession {
            thread_id,
            provider: ProviderKind::Claude,
            session_id: session_id.clone(),
            status: SessionStatus::Ready,
            // `resume_cursor` is the SDK's own session_id, not the
            // runtime thread_id. At start-session time the SDK hasn't
            // yet assigned one — it arrives on the first SDK message
            // as `ResumeCursorUpdated`. Return `None` here; the
            // frontend learns the cursor via the event stream.
            resume_cursor: sdk_session_id
                .map(|id| serde_json::json!({ "resume": id })),
        })
    }

    async fn send_turn(&self, input: SendTurnInput) -> Result<TurnStartResult, ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&input.thread_id).cloned()
        };
        let session = session.ok_or_else(|| ProviderError::SessionNotFound {
            thread_id: input.thread_id.clone(),
        })?;
        Ok(match session.enqueue_or_send(input).await? {
            crate::agent_provider::SendOutcome::Started(turn_id) => TurnStartResult {
                steered: false,
                turn_id,
                queued_id: None,
            },
            crate::agent_provider::SendOutcome::Queued(queued_id) => TurnStartResult {
                steered: false,
                // No live turn yet — the real id arrives on
                // QueuedTurnDispatched. Empty placeholder keeps the shape.
                turn_id: TurnId(String::new()),
                queued_id: Some(queued_id),
            },
        })
    }

    /// Claude asks through Codemux's `ask_user_async` host tool; see
    /// `commands::async_questions` and `session::questions`.
    fn supports_async_questions(&self) -> bool {
        true
    }

    async fn answer_question(
        &self,
        input: crate::agent_provider::AnswerQuestionInput,
    ) -> Result<crate::agent_provider::QuestionDelivery, crate::agent_provider::QuestionDeliveryError>
    {
        let session = self.sessions.read().await.get(&input.thread_id).cloned();
        let session = session.ok_or_else(|| {
            crate::agent_provider::QuestionDeliveryError::Rejected(
                "The Claude session is not available.".into(),
            )
        })?;
        session.answer_question(input).await
    }

    async fn find_question_answer(
        &self,
        thread_id: ThreadId,
        _target: String,
        submission_id: String,
    ) -> Result<Option<crate::agent_provider::QuestionDelivery>, String> {
        let session = self.sessions.read().await.get(&thread_id).cloned();
        let session = session.ok_or("The Claude session is not available.")?;
        Ok(session.find_question_answer(&submission_id).await)
    }

    async fn steer_turn(&self, input: SendTurnInput) -> Result<TurnStartResult, ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&input.thread_id).cloned()
        };
        let session = session.ok_or_else(|| ProviderError::SessionNotFound {
            thread_id: input.thread_id.clone(),
        })?;
        session.steer_turn(input).await
    }

    async fn steer_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<(), ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&thread_id).cloned()
        };
        // A missing session means nothing is queued — treat as a no-op.
        let Some(session) = session else {
            return Ok(());
        };
        session.steer_queued(&queued_id).await
    }

    async fn interrupt_turn(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
    ) -> Result<(), ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&thread_id).cloned()
        };
        let session = session.ok_or(ProviderError::SessionNotFound { thread_id })?;
        // A blanket Stop is the user's Stop button: hold the queue rather
        // than dispatch the next message the moment this turn settles.
        if turn_id.is_none() {
            session.hold_queue().await;
        }
        session.interrupt(turn_id).await
    }

    async fn cancel_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<bool, ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&thread_id).cloned()
        };
        // A missing session means nothing is queued — treat as a no-op.
        let Some(session) = session else {
            return Ok(false);
        };
        session.cancel_queued(&queued_id).await
    }

    async fn send_queued_turn_now(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<(), ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&thread_id).cloned()
        };
        // A missing session means nothing is queued — treat as a no-op.
        let Some(session) = session else {
            return Ok(());
        };
        session.send_queued_now(&queued_id).await
    }

    async fn edit_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
        text: String,
    ) -> Result<bool, ProviderError> {
        let session = self.sessions.read().await.get(&thread_id).cloned();
        match session {
            Some(session) => session.edit_queued(&queued_id, &text).await,
            None => Ok(false),
        }
    }

    async fn move_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
        before: Option<String>,
    ) -> Result<bool, ProviderError> {
        let session = self.sessions.read().await.get(&thread_id).cloned();
        match session {
            Some(session) => session.move_queued(&queued_id, before.as_deref()).await,
            None => Ok(false),
        }
    }

    async fn respond_to_request(
        &self,
        thread_id: ThreadId,
        request_id: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&thread_id).cloned()
        };
        let session = session.ok_or(ProviderError::SessionNotFound { thread_id })?;
        session.respond_to_request(request_id, decision).await
    }

    async fn set_model(&self, thread_id: ThreadId, model: String) -> Result<(), ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&thread_id).cloned()
        };
        let session = session.ok_or(ProviderError::SessionNotFound { thread_id })?;
        session.set_model(Some(model)).await
    }

    async fn set_permission_mode(
        &self,
        thread_id: ThreadId,
        mode: String,
    ) -> Result<(), ProviderError> {
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(&thread_id).cloned()
        };
        let session = session.ok_or(ProviderError::SessionNotFound { thread_id })?;
        session.set_permission_mode(mode).await
    }

    async fn stop_session(&self, thread_id: ThreadId) -> Result<(), ProviderError> {
        let session = {
            let mut sessions = self.sessions.write().await;
            sessions.remove(&thread_id)
        };
        let session = session.ok_or_else(|| ProviderError::SessionNotFound {
            thread_id: thread_id.clone(),
        })?;
        session.shutdown().await?;
        let _ = self.event_tx.send(ProviderRuntimeEvent::SessionStateChanged {
            thread_id,
            status: SessionStatus::Closed,
        });
        Ok(())
    }

    async fn has_session(&self, thread_id: &ThreadId) -> bool {
        // A session whose sidecar died unintentionally (notification task
        // set `dead`) is treated as absent, so `ensure_live_session` rebuilds
        // a fresh one (with the resume cursor) on the next send instead of
        // routing to a dead child. Mirrors the OpenCode provider.
        self.sessions
            .read()
            .await
            .get(thread_id)
            .is_some_and(|session| !session.is_dead())
    }

    async fn turn_active(&self, thread_id: &ThreadId) -> bool {
        // Cheap in-memory check for the frontend hydrate path: a live
        // (non-dead) session bound to the thread that is mid-turn or parked
        // on a pending request (see `turn_busy`). Does not touch the sidecar.
        // A dead session (watchdog fired) reports false even if a turn was
        // mid-flight when the child exited.
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(thread_id).cloned()
        };
        let Some(session) = session else {
            return false;
        };
        if session.is_dead() {
            return false;
        }
        let state = session.state.lock().await;
        state.turn_busy()
    }

    async fn runtime_status(
        &self,
        thread_id: &ThreadId,
    ) -> Option<crate::agent_provider::ThreadRuntimeStatus> {
        let session = self.sessions.read().await.get(thread_id).cloned()?;
        // A dead session has no status, except while an abandoned
        // compaction's child drains: it is still compacting until reaped.
        if session.is_dead() && !session.compaction_draining().await {
            return None;
        }
        Some(session.runtime_status().await)
    }

    async fn request_compaction(&self, thread_id: &ThreadId) -> Result<(), &'static str> {
        let session = self.sessions.read().await.get(thread_id).cloned();
        let Some(session) = session.filter(|session| !session.is_dead()) else {
            return Err(idle_compaction::Refusal::NoSession.as_str());
        };
        session
            .request_compaction()
            .await
            .map_err(idle_compaction::Refusal::as_str)
    }

    async fn list_sessions(&self) -> Result<Vec<ProviderSession>, ProviderError> {
        let sessions = self.collect_sessions().await;
        let mut out = Vec::with_capacity(sessions.len());
        for s in sessions {
            let (status, sdk_session_id) = {
                let state = s.state.lock().await;
                (state.status.clone(), state.sdk_session_id.clone())
            };
            out.push(ProviderSession {
                thread_id: s.thread_id.clone(),
                provider: ProviderKind::Claude,
                session_id: s.provider_session_id.clone(),
                status,
                resume_cursor: sdk_session_id
                    .map(|id| serde_json::json!({ "resume": id })),
            });
        }
        Ok(out)
    }

    fn event_stream(&self) -> ProviderEventStream {
        super::provider::broadcast_event_stream(&self.event_tx, self.kind())
    }

    fn managed_event_stream(&self, thread_id: &ThreadId) -> ProviderEventStream {
        let rx = self.event_tx.subscribe();
        let id = thread_id.clone();
        Box::pin(futures_util::stream::unfold((rx,id), |(mut rx,id)| async move {
            match rx.recv().await {
                Ok(item)=>Some((item,(rx,id))),
                Err(broadcast::error::RecvError::Closed)=>None,
                Err(broadcast::error::RecvError::Lagged(count))=>Some((ProviderRuntimeEvent::RuntimeWarning {
                    thread_id:Some(id.clone()),message:format!("Managed event stream lagged by {count} events"),original_payload:None,
                },(rx,id))),
            }
        }))
    }
}
