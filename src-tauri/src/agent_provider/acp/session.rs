//! One ACP subprocess and session per Codemux thread.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, oneshot, watch, Mutex, Notify};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::agent_provider::antigravity::tool_calls::ShellCalls;
use crate::agent_provider::{
    pricing, ApprovalDecision, CompletedItem, ContentDelta, ContextUsageTracker, CostSource,
    ProviderError, ProviderKind, ProviderRuntimeEvent, ProviderSessionId, RequestId, SendOutcome,
    SendTurnInput, SessionStatus, TaskSnapshotItem, TasksSnapshot, ThreadId, TurnId,
    TurnStatus, TurnUsage,
};
use crate::json_rpc_child::{
    ChildMessage, IncomingRequest, JsonRpcChild, Notification, RpcChildError, RpcError, SpawnConfig,
};

use super::protocol::{
    config_id_for, config_options, current_model_id, grok_auth_method,
    grok_auth_reads_ambient_api_key, grok_model_effort_catalog, initialize_params,
    local_xai_api_key_set, looks_unauthenticated, option_by_id, plan_entry_status,
    resolve_boolean_value, resolve_effort_value, resolve_select_value, session_id,
    set_config_params, set_model_params, tool_call_outcome, ConfigKind, GrokModelEffortCatalog,
};
use super::slash_commands::{is_available_commands_update, AcpSlashCommandCache};

const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(24 * 60 * 60);
const PROMPT_CANCEL_TIMEOUT: Duration = Duration::from_secs(5);
/// After Grok's durable `turn_completed` lifecycle update, keep waiting for
/// the authoritative standard prompt response through a normal RPC watchdog
/// window. Grok can still be uploading traces/session state after the terminal
/// update, so a short grace could overlap finalization with the next prompt.
/// Older agents sometimes omit the response entirely, which is why the
/// terminal-update fallback still exists after this conservative delay.
const XAI_TERMINAL_RESPONSE_GRACE: Duration = RPC_TIMEOUT;
const DISPATCHING_TURN_SUFFIX: &str = "dispatching-turn";
/// Antigravity's `oauth-personal` method opens the system browser when the
/// machine is not signed in and only answers once Google redirects back, so
/// the request has to outlive the usual RPC watchdog.
const ANTIGRAVITY_SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// The only Antigravity method that uses the account the user signed in to
/// with `agy`; API-key and Vertex methods bill differently, so Codemux never
/// switches to them on its own.
pub(crate) const ANTIGRAVITY_AUTH_METHOD: &str = "oauth-personal";

/// Provider-specific ACP behavior layered over the shared session engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AcpDialect {
    Cursor,
    Grok,
    Antigravity,
}

impl AcpDialect {
    fn provider(self) -> ProviderKind {
        match self {
            Self::Cursor => ProviderKind::Cursor,
            Self::Grok => ProviderKind::Grok,
            Self::Antigravity => ProviderKind::Antigravity,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Cursor => "Cursor",
            Self::Grok => "Grok",
            Self::Antigravity => "Antigravity",
        }
    }

    fn id_prefix(self) -> &'static str {
        match self {
            Self::Cursor => "cursor",
            Self::Grok => "grok",
            Self::Antigravity => "antigravity",
        }
    }

    pub(crate) fn spawn_args(self) -> Vec<String> {
        match self {
            Self::Cursor | Self::Antigravity => vec!["acp".into()],
            // Disable the CLI's own background updater inside a managed GUI
            // process. The user's PATH-level package manager remains the
            // authority for upgrades and newly released models.
            Self::Grok => vec![
                "--no-auto-update".into(),
                "agent".into(),
                "--no-leader".into(),
                "stdio".into(),
            ],
        }
    }

    fn default_permission_mode(self) -> &'static str {
        match self {
            Self::Cursor | Self::Grok | Self::Antigravity => "agent",
        }
    }

    fn is_grok(self) -> bool {
        self == Self::Grok
    }

    fn is_antigravity(self) -> bool {
        self == Self::Antigravity
    }

    /// Registry sources this agent already loads from its own config.
    fn native_mcp_sources(self) -> &'static [crate::mcp::McpConfigSource] {
        match self {
            Self::Cursor => super::mcp::CURSOR_NATIVE_SOURCES,
            Self::Grok => super::mcp::GROK_NATIVE_SOURCES,
            Self::Antigravity => super::mcp::ANTIGRAVITY_NATIVE_SOURCES,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AcpSpawnConfig {
    pub binary: PathBuf,
    pub dialect: AcpDialect,
    /// Shared with the command IPC so the composer reads the same catalogue
    /// the live session last observed.
    pub slash_command_cache: Arc<AcpSlashCommandCache>,
    /// Device to run the agent on over SSH; `None` runs it here.
    pub remote: Option<crate::agent_provider::types::RemoteSpawnTarget>,
    /// Registry the chat's MCP tools come from. Ignored for a device.
    pub mcp_registry: Option<crate::mcp::registry::McpRegistry>,
    /// Workspace that owns the chat, for workspace-scoped Codemux tools.
    pub workspace_id: Option<String>,
}

/// The Codemux tools for a Cursor or Grok session. A session on a device gets
/// none of this computer's tools.
fn chat_mcp(
    dialect: AcpDialect,
    registry: Option<&crate::mcp::registry::McpRegistry>,
    remote: Option<&crate::agent_provider::types::RemoteSpawnTarget>,
    cwd: Option<&std::path::Path>,
    thread_id: &str,
    workspace_id: Option<String>,
    permission_mode: Option<String>,
) -> Option<super::mcp::ChatMcp> {
    crate::agent_provider::local_tool_registry(registry, remote).map(|registry| {
        super::mcp::ChatMcp::new(
            registry,
            thread_id,
            dialect.provider(),
            workspace_id,
            Some(permission_mode.unwrap_or_else(|| dialect.default_permission_mode().into())),
            super::mcp::SERVER_NAME.into(),
            None,
            dialect.native_mcp_sources().to_vec(),
            dialect.is_grok(),
        )
        .for_project(cwd)
    })
}

#[derive(Debug)]
struct XAiPromptCompletion {
    prompt_id: String,
    tx: watch::Sender<Option<Value>>,
    announced: Option<Value>,
}

#[path = "queue_edits.rs"]
mod queue_edits;

#[derive(Debug, Clone)]
struct QueuedTurn {
    id: String,
    input: SendTurnInput,
    dispatch: Option<Arc<QueuedDispatch>>,
}

/// Retain the selected input across preparation awaits and worker abort.
/// Dispatch/cancellation share one disposition; checkpoint cleanup remains
/// owned until preparation has either committed or been aborted.
#[derive(Debug)]
struct QueuedDispatch {
    id: String,
    thread_id: ThreadId,
    event_tx: broadcast::Sender<ProviderRuntimeEvent>,
    disposed: AtomicBool,
    checkpoint: std::sync::Mutex<Option<Arc<dyn crate::agent_provider::types::TurnDispatchCheckpoint>>>,
    cleanup_tasks: Arc<std::sync::Mutex<Vec<JoinHandle<()>>>>,
}
impl QueuedDispatch {
    fn cancel(&self) {
        if !self.disposed.swap(true, Ordering::SeqCst) {
            let _ = self.event_tx.send(ProviderRuntimeEvent::QueuedTurnCancelled {
                thread_id: self.thread_id.clone(), queued_id: self.id.clone(),
            });
        }
    }

    async fn abort_checkpoint(&self) {
        let checkpoint = self.checkpoint.lock().unwrap().take();
        if let Some(checkpoint) = checkpoint {
            // The cleanup future must not belong to the abortable prompt
            // worker. Stop joins these owned tasks before returning.
            let (done_tx, done_rx) = oneshot::channel();
            let task = tokio::spawn(async move {
                checkpoint.abort().await;
                let _ = done_tx.send(());
            });
            {
                let mut tasks = self.cleanup_tasks.lock().unwrap();
                tasks.retain(|task| !task.is_finished());
                tasks.push(task);
            }
            let _ = done_rx.await;
        }
    }

    fn committed(&self) {
        self.checkpoint.lock().unwrap().take();
    }
}

#[derive(Debug, Clone)]
struct AcpQuestion {
    id: String,
    prompt: String,
    options: Vec<AcpQuestionOption>,
}

#[derive(Debug, Clone)]
struct AcpQuestionOption {
    id: String,
    label: String,
}

#[derive(Debug, Clone, Copy)]
enum UserInputDialect {
    Cursor,
    XAi,
    /// A question Antigravity asks through `session/request_permission`;
    /// the answer is the chosen permission option.
    Antigravity,
}

#[derive(Debug, Clone, Copy)]
enum PlanRequestDialect {
    Cursor,
    XAi,
}

#[derive(Debug, Clone)]
enum PendingRequest {
    Permission {
        rpc_id: Value,
        options: Vec<Value>,
    },
    UserInput {
        rpc_id: Value,
        questions: Vec<AcpQuestion>,
        dialect: UserInputDialect,
    },
    Plan {
        rpc_id: Value,
        dialect: PlanRequestDialect,
    },
}

/// Running token totals observed from an ACP `usage_update`, so the
/// ledger can be fed deltas from a cumulative report.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct AcpUsageTotals {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
}

/// Grok's per-prompt usage report. Unlike Cursor's cumulative session
/// counter, this is one completed user turn and is recorded exactly once.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct GrokPromptUsage {
    tokens: AcpUsageTotals,
    reasoning: u64,
    num_turns: u32,
    api_duration_ms: u64,
    /// Provider-measured spend. Grok omits this whenever its bill is partial
    /// or incomplete, so presence is the trust signal. We deliberately do not
    /// substitute Codemux's static price table: the provider's dynamic model
    /// catalogue can advance independently of a Codemux release.
    cost_usd: Option<f64>,
}

pub(crate) struct AcpSessionState {
    pub status: SessionStatus,
    pub active_turn: Option<TurnId>,
    ask_turn: bool,
    model: Option<String>,
    /// The permission mode the user chose; only the user changes it.
    permission_mode: String,
    /// Cursor or Grok's own mode as it last reported it, since the user's
    /// last choice. It can narrow what Codemux enforces, never widen it.
    reported_mode: Option<String>,
    config_options: Vec<Value>,
    pending: HashMap<RequestId, PendingRequest>,
    queued: VecDeque<QueuedTurn>,
    /// Holds the queue after a user Stop until an explicit send.
    queue_hold: crate::agent_provider::queue_hold::QueueHold,
    selected_queued: Option<Arc<QueuedDispatch>>,
    assistant_text: String,
    thinking_text: String,
    /// Monotonic id of the current claim on the session's single prompt
    /// slot, bumped every time the slot is claimed (see
    /// [`AcpSessionState::claim_turn`]).
    turn_generation: u64,
    /// The generation a Stop applies to, if any.
    ///
    /// Stop cannot always be forwarded the instant it arrives: while a
    /// turn is still being dispatched (config round-trips, queue
    /// promotion) the child has no prompt to cancel, so the request has
    /// to be parked. Parking it as a bare boolean leaked — a Stop that
    /// landed in a window where nothing consumed it survived into the
    /// NEXT turn and completed it as interrupted before its prompt was
    /// ever written. Tagging it with the generation it was aimed at makes
    /// staleness self-invalidating: the next claim bumps the counter and
    /// the orphaned request can never match again.
    interrupt_generation: Option<u64>,
    /// High-water mark of the cumulative usage the agent last reported.
    usage_totals: AcpUsageTotals,
    /// Context-window occupancy, clamped/deduplicated by the shared
    /// tracker every other adapter uses.
    context: ContextUsageTracker,
    /// Authoritative effort lists advertised by Grok's live model catalog.
    /// Unknown models/metadata remain permissive for forward compatibility.
    grok_model_efforts: GrokModelEffortCatalog,
    /// Effective effort acknowledged by Grok's `model_changed` lifecycle
    /// update. This can differ from the requested value after defaults or
    /// provider policy are applied.
    grok_effort: Option<String>,
    /// Antigravity's own session mode as last reported or set; enforced
    /// against `permission_mode` before every prompt.
    antigravity_native_mode: Option<String>,
    /// Bumped by every native mode report, so a mode Codemux set never
    /// replaces a report that arrived while that request was in flight.
    antigravity_native_revision: u64,
    antigravity_shell_calls: ShellCalls,
}

// Authority rejection is local to an undispatched input, not a provider failure.
enum PrepareTurnError {
    Rejected(ProviderError),
    Failed(ProviderError),
}
impl PrepareTurnError {
    fn into_provider_error(self) -> ProviderError {
        match self { Self::Rejected(error) | Self::Failed(error) => error }
    }
}

impl AcpSessionState {
    /// Claim the prompt slot for a new turn and return its generation.
    ///
    /// Callers set `active_turn` themselves — some claim the
    /// `DISPATCHING` marker first and only mint the real turn id later —
    /// but every claim must come through here so interrupt targeting
    /// stays accurate.
    fn claim_turn(&mut self) -> u64 {
        self.antigravity_shell_calls.clear();
        self.turn_generation = self.turn_generation.wrapping_add(1);
        self.turn_generation
    }

    /// Aim a Stop at whatever is claimed right now. No-op when the
    /// session is idle: there is nothing to interrupt.
    fn request_interrupt(&mut self) {
        if self.active_turn.is_some() {
            self.interrupt_generation = Some(self.turn_generation);
        }
    }

    /// Consume a Stop aimed at `generation`. A request aimed at any other
    /// generation is left alone — it belongs to a turn that has already
    /// finished, and honoring it would cancel an unrelated turn.
    fn take_interrupt(&mut self, generation: u64) -> bool {
        if self.interrupt_generation == Some(generation) {
            self.interrupt_generation = None;
            return true;
        }
        false
    }

    /// The next queued turn to dispatch, unless a user Stop holds the queue.
    fn next_queued(&mut self) -> Option<QueuedTurn> {
        let next = self.queued.iter().position(|q| self.queue_hold.can_select(&q.id, q.input.queued_delivery_state()));
        next.and_then(|i|self.queued.remove(i))
    }

    /// Release the prompt slot. Drops any Stop still aimed at the
    /// generation being released so it cannot outlive its turn.
    fn release_turn(&mut self) {
        self.active_turn = None;
        self.ask_turn = false;
        self.interrupt_generation = None;
    }

    /// The mode that decides auto-approval and the MCP gateway ceiling.
    fn enforced_permission_mode(&self) -> &str {
        enforced_permission_mode(&self.permission_mode, self.reported_mode.as_deref())
    }

    /// Whether Codemux answers the agent's permission requests itself.
    fn auto_approves(&self) -> bool {
        self.enforced_permission_mode() == "agent"
    }

    /// Record the user's permission mode. It replaces any mode the agent
    /// reported, since the caller has just put the agent in this mode.
    fn choose_permission_mode(&mut self, mode: String, mcp: Option<&super::mcp::ChatMcp>) {
        self.permission_mode = mode;
        self.reported_mode = None;
        self.sync_gateway_mode(mcp);
    }

    /// Record the mode Cursor or Grok reports for itself.
    fn observe_reported_mode(&mut self, mode: String, mcp: Option<&super::mcp::ChatMcp>) {
        self.reported_mode = Some(mode);
        self.sync_gateway_mode(mcp);
    }

    /// End an Ask turn that switched the agent's native mode, once the
    /// agent is back in `restored`. The switch's own echo was ignored
    /// during the turn, so record `restored` as the agent's mode here.
    fn end_native_ask_turn(&mut self, restored: &str, mcp: Option<&super::mcp::ChatMcp>) {
        self.ask_turn = false;
        self.reported_mode = (restored != self.permission_mode).then(|| restored.to_string());
        self.sync_gateway_mode(mcp);
    }

    /// Done under the state lock, so the gateway never holds a mode older
    /// than the state it was computed from. An Ask turn is read-only
    /// whatever the agent reports during it.
    fn sync_gateway_mode(&self, mcp: Option<&super::mcp::ChatMcp>) {
        if let Some(mcp) = mcp {
            let mode = if self.ask_turn { "plan" } else { self.enforced_permission_mode() };
            mcp.session.set_mode(Some(mode.to_string()));
        }
    }
}

/// The permission mode Codemux enforces for a chat. Only the user widens
/// it: a mode the agent reports for itself is followed when it is narrower
/// than the user's choice (an unrecognised one counts as narrowest, which
/// neither auto-approves nor grants a gateway ceiling) and ignored otherwise.
fn enforced_permission_mode<'a>(chosen: &'a str, reported: Option<&'a str>) -> &'a str {
    // Same order as the gateway ceilings: plan within ask within agent.
    fn reach(mode: &str) -> u8 {
        match mode {
            "agent" => 3,
            "ask" => 2,
            "plan" => 1,
            _ => 0,
        }
    }
    match reported {
        Some(reported) if reach(reported) < reach(chosen) => reported,
        _ => chosen,
    }
}

/// A token a message pump answers once it has drained everything the
/// child wrote ahead of it. See
/// [`AcpSession::await_child_messages_drained`].
type NotificationBarrier = oneshot::Sender<()>;

/// Whether the composer's `cwd` names this session's folder for command
/// discovery. A device session's folder is a path on the device, which the
/// composer may know only by the workspace's local path; the thread already
/// identifies the session there, so any folder will do.
fn command_discovery_cwd_matches(
    on_device: bool,
    session_cwd: &std::path::Path,
    cwd: &std::path::Path,
) -> bool {
    on_device || cwd == session_cwd
}

pub(crate) struct AcpSession {
    pub thread_id: ThreadId,
    pub provider_session_id: ProviderSessionId,
    pub state: Mutex<AcpSessionState>,
    mcp: Option<super::mcp::ChatMcp>,
    cwd: PathBuf,
    /// Runs on a device over SSH; `cwd` is a path there, not on this computer.
    on_device: bool,
    child: Arc<JsonRpcChild>,
    dialect: AcpDialect,
    slash_command_cache: Arc<AcpSlashCommandCache>,
    commands: Mutex<Vec<crate::agent_provider::claude::slash_commands::ProviderSlashCommand>>,
    event_tx: broadcast::Sender<ProviderRuntimeEvent>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    queue_cleanup_tasks: Arc<std::sync::Mutex<Vec<JoinHandle<()>>>>,
    /// Ordering barriers into the tasks that consume child messages.
    /// See [`AcpSession::await_child_messages_drained`].
    notification_barrier_tx: mpsc::UnboundedSender<NotificationBarrier>,
    request_barrier_tx: mpsc::UnboundedSender<NotificationBarrier>,
    /// Woken by [`AcpSession::interrupt`] so the prompt worker can
    /// deliver `session/cancel` itself. See
    /// [`AcpSession::send_prompt`].
    interrupt_notify: Notify,
    xai_prompt_completion: Mutex<Option<XAiPromptCompletion>>,
    stopped: AtomicBool,
    /// Serializes Antigravity session-mode changes, so a correction can
    /// neither race the user's own mode change nor a prompt's dispatch.
    mode_lock: Mutex<()>,
}

impl AcpSession {
    async fn record_commands(&self, value: &Value) {
        if let Some(commands) = super::slash_commands::available_commands_from_value(value) {
            *self.commands.lock().await = commands;
        }
    }

    pub async fn slash_commands(&self, cwd: &std::path::Path) -> Result<Vec<crate::agent_provider::claude::slash_commands::ProviderSlashCommand>, ProviderError> {
        if !command_discovery_cwd_matches(self.on_device, &self.cwd, cwd) {
            return Err(ProviderError::ValidationError { message: "Command discovery must use this conversation's directory.".into() });
        }
        Ok(self.commands.lock().await.clone())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_and_initialize(
        thread_id: ThreadId,
        cwd: PathBuf,
        model: Option<String>,
        permission_mode: Option<String>,
        effort: Option<String>,
        context_window: Option<String>,
        fast_mode: bool,
        resume_cursor: Option<Value>,
        env: Option<HashMap<String, String>>,
        spawn: AcpSpawnConfig,
        event_tx: broadcast::Sender<ProviderRuntimeEvent>,
    ) -> Result<Arc<Self>, ProviderError> {
        let dialect = spawn.dialect;
        let slash_command_cache = Arc::clone(&spawn.slash_command_cache);
        let mut child_env = env.unwrap_or_default();
        let remote = spawn.remote.clone();
        let mcp = chat_mcp(
            dialect,
            spawn.mcp_registry.as_ref(),
            remote.as_ref(),
            Some(&cwd),
            &thread_id.0,
            spawn.workspace_id.clone(),
            permission_mode.clone(),
        );
        if let Some(mcp) = &mcp {
            child_env.extend(mcp.env().await);
        }
        let device = remote.as_ref().map(|remote| remote.host_name.as_str());
        let child = match remote.as_ref() {
            #[cfg(unix)]
            Some(remote) => {
                let program = crate::ssh::sidecar::device_program(remote, &spawn.binary).await?;
                crate::ssh::sidecar::spawn_on_device_checked(
                    crate::ssh::sidecar::device_spawn_config(
                        remote,
                        &program,
                        &dialect.spawn_args(),
                        &child_env,
                        &cwd,
                        RPC_TIMEOUT,
                    )?,
                )
                .await?
            }
            #[cfg(not(unix))]
            Some(_) => {
                return Err(ProviderError::ValidationError {
                    message: "Threads on another device need macOS or Linux on this computer"
                        .into(),
                })
            }
            None => JsonRpcChild::spawn(SpawnConfig {
                program: spawn.binary,
                args: dialect.spawn_args(),
                env: super::mcp::with_loopback_no_proxy(child_env.clone()),
                cwd: Some(cwd.clone()),
                default_timeout: RPC_TIMEOUT,
            })
            .await
            .map_err(|error| map_spawn_error(error, dialect))?,
        };
        let child = Arc::new(child);
        let receiver_claimed = || ProviderError::RpcError {
            message: format!("{} ACP message receiver was already claimed", dialect.label()),
        };
        let notification_rx = child.notifications();
        let request_rx = child.incoming_requests().ok_or_else(receiver_claimed)?;

        let setup = async {
            let initialized = child
                .request("initialize", initialize_params("codemux"))
                .await
                .map_err(|error| {
                    // `initialize` is the first thing a device-side agent
                    // answers, so an install or connection problem there
                    // surfaces here.
                    #[cfg(unix)]
                    if let Some(mapped) = remote.as_ref().and_then(|remote| {
                        crate::ssh::sidecar::device_start_error(
                            &error,
                            dialect.provider(),
                            remote,
                            device_install_hint(dialect, &remote.host_name),
                        )
                    }) {
                        return mapped;
                    }
                    map_rpc_error(error, dialect)
                })?;
            slash_command_cache
                .replace_from_value(dialect, &cwd, &initialized)
                .await;
            let auth_method = match dialect {
                AcpDialect::Cursor => "cursor_login".to_string(),
                AcpDialect::Grok => {
                    // Older CLIs pick API-key auth only when the agent's own
                    // environment has the key. This computer's says nothing
                    // about a device, so ask the device (its answer, never
                    // the value), and only when it can change the method.
                    let ambient_api_key =
                        grok_auth_reads_ambient_api_key(&initialized, &child_env)
                            && match remote.as_ref() {
                                None => local_xai_api_key_set(),
                                #[cfg(unix)]
                                Some(remote) => crate::ssh::exec::remote_env_var_set(
                                    &remote.ssh_target,
                                    "XAI_API_KEY",
                                )
                                .await
                                .unwrap_or_else(|error| {
                                    eprintln!(
                                        "[codemux::acp] couldn't check {} for XAI_API_KEY: {error}",
                                        remote.host_name
                                    );
                                    false
                                }),
                                #[cfg(not(unix))]
                                Some(_) => false,
                            };
                    grok_auth_method(&initialized, &child_env, ambient_api_key).ok_or_else(
                        || ProviderError::NotAuthenticated {
                            provider: ProviderKind::Grok,
                            hint: auth_hint(dialect, device),
                        },
                    )?
                }
                AcpDialect::Antigravity => {
                    if !advertises_auth_method(&initialized, ANTIGRAVITY_AUTH_METHOD) {
                        return Err(ProviderError::NotAuthenticated {
                            provider: ProviderKind::Antigravity,
                            hint: auth_hint(dialect, device),
                        });
                    }
                    ANTIGRAVITY_AUTH_METHOD.to_string()
                }
            };
            let auth_params = if dialect.is_grok() {
                json!({ "methodId": auth_method, "_meta": { "headless": true } })
            } else {
                json!({ "methodId": auth_method })
            };
            // A signed-out Antigravity opens Google sign-in in the browser
            // and answers once it completes; a device has no browser and
            // fails at once with the `agy acp --login` hint.
            let auth_timeout = if dialect.is_antigravity() {
                ANTIGRAVITY_SIGN_IN_TIMEOUT
            } else {
                RPC_TIMEOUT
            };
            child
                .request_with_timeout("authenticate", auth_params, auth_timeout)
                .await
                .map_err(|error| map_auth_error(error, dialect, device))?;

            // `initialize` is Grok's first authoritative model catalogue.
            // Reconcile persisted startup preferences before they reach
            // `session/new`: a model (or effort for its replacement) may have
            // disappeared since Codemux last saved the composer selection.
            let initialized_grok_catalog = dialect
                .is_grok()
                .then(|| grok_model_effort_catalog(&initialized))
                .unwrap_or_default();
            let (startup_grok_model, startup_grok_effort) = if dialect.is_grok() {
                reconcile_grok_startup_config(
                    &initialized_grok_catalog,
                    current_model_id(&initialized).as_deref(),
                    model.as_deref(),
                    effort.as_deref(),
                )
            } else {
                (None, None)
            };
            let requested_grok_model = model
                .as_deref()
                .map(base_model_id)
                .filter(|value| !value.is_empty() && *value != "default");
            if dialect.is_grok()
                && !initialized_grok_catalog.is_empty()
                && requested_grok_model.is_some()
                && requested_grok_model != startup_grok_model.as_deref()
            {
                let _ = event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
                    thread_id: Some(thread_id.clone()),
                    message: format!(
                        "Grok no longer advertises startup model `{}`; using the live provider default",
                        requested_grok_model.unwrap_or_default()
                    ),
                    original_payload: None,
                });
            }
            if dialect.is_grok()
                && effort.as_deref().is_some_and(|value| !value.trim().is_empty())
                && startup_grok_model.is_some()
                && startup_grok_effort.is_none()
            {
                let _ = event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
                    thread_id: Some(thread_id.clone()),
                    message: format!(
                        "Grok no longer advertises reasoning effort `{}` for startup model `{}`; using the live model default",
                        effort.as_deref().unwrap_or_default(),
                        startup_grok_model.as_deref().unwrap_or_default()
                    ),
                    original_payload: None,
                });
            }

            let mcp_servers = match &mcp {
                Some(mcp) => mcp.servers(super::mcp::Transport::negotiated(&initialized)).await,
                None => json!([]),
            };
            let new_session_params = || {
                let mut params = json!({ "cwd": cwd.clone(), "mcpServers": mcp_servers.clone() });
                if dialect.is_grok() {
                    let mut meta = json!({
                        "yoloMode": permission_mode
                            .as_deref()
                            .unwrap_or_else(|| dialect.default_permission_mode())
                            == "agent"
                    });
                    if let Some(model) = startup_grok_model.as_deref() {
                        meta["modelId"] = Value::String(model.to_string());
                    }
                    params["_meta"] = meta;
                }
                params
            };

            let resume_id = resume_cursor.as_ref().and_then(resume_session_id);
            // Antigravity restores a session without replaying its history
            // through `session/resume`; `session/load` would stream the whole
            // transcript back only for this session to drop it.
            let restore_method = if dialect.is_antigravity()
                && initialized
                    .pointer("/agentCapabilities/sessionCapabilities/resume")
                    .is_some_and(Value::is_object)
            {
                "session/resume"
            } else {
                "session/load"
            };
            let (session_setup, provider_session_id) = if let Some(session_id) = resume_id {
                let mut load_params = new_session_params();
                load_params["sessionId"] = Value::String(session_id.clone());
                match child
                    .request(restore_method, load_params)
                    .await
                {
                    // ACP's Load/ResumeSessionResponse omit sessionId:
                    // the client already supplied it in the request. Keep the
                    // requested id instead of treating a standards-compliant
                    // response as a failed restart.
                    Ok(response) => loaded_session_setup(response, session_id),
                    Err(load_error) => {
                        let _ = event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
                            thread_id: Some(thread_id.clone()),
                            message: format!(
                                "{} could not resume the prior ACP session; started a new session instead: {load_error}",
                                dialect.label()
                            ),
                            original_payload: resume_cursor.clone(),
                        });
                        let response = child
                            .request("session/new", new_session_params())
                            .await
                            .map_err(|error| map_rpc_error(error, dialect))?;
                        new_session_setup(response, dialect)?
                    }
                }
            } else {
                let response = child
                    .request("session/new", new_session_params())
                    .await
                    .map_err(|error| map_rpc_error(error, dialect))?;
                new_session_setup(response, dialect)?
            };
            Ok::<_, ProviderError>((
                session_setup,
                provider_session_id,
                initialized,
                startup_grok_model,
            ))
        }
        .await;

        let (setup, provider_session_id, initialized, startup_grok_model) = match setup {
            Ok(value) => value,
            Err(error) => {
                let _ = child.shutdown().await;
                return Err(error);
            }
        };
        // A load can replay the transcript before its RPC responds. Enable
        // ordered delivery only when the session is ready to consume it.
        let ordered_rx = if dialect.is_antigravity() {
            Some(child.ordered_messages().ok_or_else(receiver_claimed)?)
        } else {
            None
        };
        if let Some(mcp) = &mcp {
            mcp.session.bind_session(&provider_session_id);
        }
        let (notification_barrier_tx, notification_barrier_rx) = mpsc::unbounded_channel();
        let (request_barrier_tx, request_barrier_rx) = mpsc::unbounded_channel();
        let session = Arc::new(Self {
            thread_id: thread_id.clone(),
            mcp,
            provider_session_id: ProviderSessionId(provider_session_id),
            state: Mutex::new(AcpSessionState {
                status: SessionStatus::Ready,
                active_turn: None,
                ask_turn: false,
                model: current_model_id(&setup).or_else(|| current_model_id(&initialized)),
                permission_mode: permission_mode
                    .clone()
                    .unwrap_or_else(|| dialect.default_permission_mode().into()),
                reported_mode: None,
                config_options: config_options(&setup),
                pending: HashMap::new(),
                queued: VecDeque::new(),
                queue_hold: Default::default(),
                selected_queued: None,
                assistant_text: String::new(),
                thinking_text: String::new(),
                turn_generation: 0,
                interrupt_generation: None,
                usage_totals: AcpUsageTotals::default(),
                context: ContextUsageTracker::default(),
                grok_model_efforts: {
                    let mut catalog = grok_model_effort_catalog(&initialized);
                    catalog.extend(grok_model_effort_catalog(&setup));
                    catalog
                },
                grok_effort: grok_reasoning_effort(&setup)
                    .or_else(|| grok_reasoning_effort(&initialized)),
                antigravity_native_mode: antigravity_mode_option(&config_options(&setup))
                    .and_then(|option| option.get("currentValue"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                antigravity_native_revision: 0,
                antigravity_shell_calls: ShellCalls::default(),
            }),
            cwd,
            on_device: remote.is_some(),
            child,
            dialect,
            slash_command_cache,
            commands: Mutex::new(super::slash_commands::available_commands_from_value(&setup)
                .or_else(|| super::slash_commands::available_commands_from_value(&initialized)).unwrap_or_default()),
            event_tx,
            tasks: Mutex::new(Vec::new()),
            queue_cleanup_tasks: Default::default(),
            notification_barrier_tx,
            request_barrier_tx,
            interrupt_notify: Notify::new(),
            xai_prompt_completion: Mutex::new(None),
            stopped: AtomicBool::new(false),
            mode_lock: Mutex::new(()),
        });
        session
            .start_background_tasks(
                notification_rx,
                request_rx,
                ordered_rx,
                notification_barrier_rx,
                request_barrier_rx,
            )
            .await;

        let configuration_result = async {
            if dialect.is_grok() {
                let selected_model = startup_grok_model.or_else(|| current_model_id(&setup));
                if let Some(selected_model) = selected_model {
                    let reconciled_effort = {
                        let state = session.state.lock().await;
                        reconcile_grok_effort(
                            &state.grok_model_efforts,
                            &selected_model,
                            effort.as_deref(),
                        )
                    };
                    session
                        .set_grok_model(selected_model, reconciled_effort.as_deref())
                        .await?;
                }
            } else {
                if let Some(model) = model {
                    session.set_model(model).await?;
                }
                if let Some(context_window) = context_window {
                    session
                        .set_semantic_config(ConfigKind::Context, &context_window, false)
                        .await?;
                }
                if let Some(effort) = effort {
                    session.set_effort_config(&effort).await?;
                }
                // `false` is an explicit user choice, not "leave Cursor's
                // default alone". Some promoted models default to Fast.
                session
                    .set_boolean_config(ConfigKind::Fast, fast_mode)
                    .await?;
                if let Some(mode) = permission_mode {
                    session.set_permission_mode(mode).await?;
                }
            }
            Ok::<(), ProviderError>(())
        }
        .await;
        if let Err(error) = configuration_result {
            session.shutdown().await;
            return Err(error);
        }

        let _ = session
            .event_tx
            .send(ProviderRuntimeEvent::SessionConfigured {
                thread_id: thread_id.clone(),
                provider_session_id: session.provider_session_id.clone(),
            });
        let _ = session
            .event_tx
            .send(ProviderRuntimeEvent::ResumeCursorUpdated {
                thread_id,
                resume_cursor: session.resume_cursor(),
            });
        Ok(session)
    }

    fn resume_cursor(&self) -> Value {
        json!({ "schemaVersion": 1, "sessionId": self.provider_session_id.0 })
    }

    pub fn is_dead(&self) -> bool {
        self.stopped.load(Ordering::SeqCst) || !self.child.is_alive()
    }

    fn opaque_id(&self, kind: &str) -> String {
        format!("{}-{kind}-{}", self.dialect.id_prefix(), Uuid::new_v4())
    }

    fn dispatching_turn_id(&self) -> TurnId {
        TurnId(format!(
            "{}-{DISPATCHING_TURN_SUFFIX}",
            self.dialect.id_prefix()
        ))
    }

    fn is_dispatching_turn(&self, turn: &TurnId) -> bool {
        turn.0 == format!("{}-{DISPATCHING_TURN_SUFFIX}", self.dialect.id_prefix())
    }

    async fn start_background_tasks(
        self: &Arc<Self>,
        mut notification_rx: broadcast::Receiver<Notification>,
        mut request_rx: mpsc::Receiver<IncomingRequest>,
        ordered_rx: Option<mpsc::Receiver<ChildMessage>>,
        mut notification_barrier_rx: mpsc::UnboundedReceiver<NotificationBarrier>,
        mut request_barrier_rx: mpsc::UnboundedReceiver<NotificationBarrier>,
    ) {
        if let Some(mut messages) = ordered_rx {
            let session = Arc::clone(self);
            let task = tokio::spawn(async move {
                // Setup messages already routed to the original receivers
                // precede everything in the ordered stream.
                loop {
                    match notification_rx.try_recv() {
                        Ok(notification) => session.handle_notification(notification).await,
                        Err(broadcast::error::TryRecvError::Lagged(count)) => session.warn_notification_lag(count),
                        Err(_) => break,
                    }
                }
                while let Ok(request) = request_rx.try_recv() {
                    session.handle_request(request).await;
                }
                drop(notification_rx);
                drop(request_rx);
                loop {
                    tokio::select! {
                        biased;
                        received = messages.recv() => match received {
                            Some(ChildMessage::Notification(notification)) => session.handle_notification(notification).await,
                            Some(ChildMessage::Request(request)) => session.handle_request(request).await,
                            None => break,
                        },
                        barrier = notification_barrier_rx.recv() => match barrier {
                            Some(ack) => { let _ = ack.send(()); }
                            None => break,
                        },
                    }
                }
            });
            self.tasks.lock().await.push(task);
            return;
        }
        let notifications = Arc::clone(self);
        let notification_task = tokio::spawn(async move {
            loop {
                // `biased` is the whole barrier contract: the message arm is
                // polled first, so a barrier is only ever answered once the
                // channel is empty. An ack therefore means "every message
                // the child wrote so far has been applied to session state".
                tokio::select! {
                    biased;
                    received = notification_rx.recv() => match received {
                        Ok(notification) => notifications.handle_notification(notification).await,
                        Err(broadcast::error::RecvError::Lagged(count)) => notifications.warn_notification_lag(count),
                        Err(broadcast::error::RecvError::Closed) => break,
                    },
                    barrier = notification_barrier_rx.recv() => match barrier {
                        Some(ack) => {
                            let _ = ack.send(());
                        }
                        None => break,
                    },
                }
            }
        });
        let requests = Arc::clone(self);
        let request_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    received = request_rx.recv() => match received {
                        Some(request) => requests.handle_request(request).await,
                        None => break,
                    },
                    barrier = request_barrier_rx.recv() => match barrier {
                        Some(ack) => {
                            let _ = ack.send(());
                        }
                        None => break,
                    },
                }
            }
        });
        self.tasks
            .lock()
            .await
            .extend([notification_task, request_task]);
    }

    fn warn_notification_lag(&self, count: u64) {
        self.warn(
            format!("{} ACP notification stream dropped {count} messages", self.dialect.label()),
            None,
        );
    }

    pub async fn enqueue_or_send(
        self: &Arc<Self>,
        input: SendTurnInput,
    ) -> Result<SendOutcome, ProviderError> {
        let mut state = self.state.lock().await;
        if self.is_dead() {
            return Err(ProviderError::SessionClosed {
                thread_id: self.thread_id.clone(),
            });
        }
        if state.active_turn.is_some() {
            let queued_id = self.opaque_id("queued");
            let queued = QueuedTurn {
                id: queued_id.clone(),
                input: input.clone(),
                dispatch: None,
            };
            // Sent by hand while a Stop settles: it goes first and releases
            // the held queue behind it once it starts.
            let first = input.releases_queue_hold() && state.queue_hold.goes_first();
            if first {
                state.queued.push_front(queued);
                state.queue_hold.release_with(&queued_id);
            } else {
                state.queued.push_back(queued);
            }
            let _ = self.event_tx.send(ProviderRuntimeEvent::TurnQueued {
                provenance: crate::agent_provider::message::MessageProvenance::queued_turn(),
                thread_id: self.thread_id.clone(),
                queued_id: queued_id.clone(),
                client_nonce: input.client_nonce,
                text: input.display_text.unwrap_or(input.text),
            });
            if first {
                let _ = self.event_tx.send(crate::agent_provider::queue_edit::reordered(&state.queued, &self.thread_id));
            }
            drop(state);
            return Ok(SendOutcome::Queued(queued_id));
        }
        // Claim the only ACP prompt slot before configuration/checkpoint
        // work begins. Two frontend sends can otherwise both observe an
        // idle session and start concurrent `session/prompt` requests.
        state.active_turn = Some(self.dispatching_turn_id());
        let generation = state.claim_turn();
        // A message sent by hand goes first; the held queue follows it.
        let was_held = input.releases_queue_hold() && state.queue_hold.take();
        drop(state);
        let outcome = match self.dispatch_turn(input, None, generation).await {
            Ok(turn_id) => Ok(SendOutcome::Started(turn_id)),
            Err(error) => {
                self.release_dispatch_reservation().await;
                Err(error)
            }
        };
        if was_held {
            self.state.lock().await.queue_hold.settle_take(was_held, outcome.is_ok());
        }
        outcome
    }

    async fn dispatch_turn(
        self: &Arc<Self>,
        input: SendTurnInput,
        queued_dispatch: Option<Arc<QueuedDispatch>>,
        generation: u64,
    ) -> Result<TurnId, ProviderError> {
        let checkpoint = input.turn_checkpoint.clone();
        #[cfg(test)]
        if queued_dispatch.is_some() { selected_prepare_test_schedule(&self.thread_id).await; }
        let (turn_id, prompt) = self.prepare_turn(input, queued_dispatch).await
            .map_err(PrepareTurnError::into_provider_error)?;
        let session = Arc::clone(self);
        let worker_turn_id = turn_id.clone();
        let task = tokio::spawn(async move {
            session
                .run_prompt_worker(worker_turn_id, prompt, generation, checkpoint)
                .await;
        });
        {
            // Reap finished workers on the way in: a long session would
            // otherwise accumulate one dead JoinHandle per turn forever.
            let mut tasks = self.tasks.lock().await;
            tasks.retain(|task| !task.is_finished());
            tasks.push(task);
        }
        Ok(turn_id)
    }

    /// Block until the message pumps have applied everything the child
    /// wrote before now.
    ///
    /// `session/prompt`'s response is delivered through the transport's
    /// oneshot, while the `agent_message_chunk` / `agent_thought_chunk`
    /// notifications and `session/request_permission` requests that precede
    /// it on stdout are delivered through a broadcast and an mpsc channel
    /// this session drains in two other tasks. All three wake at once, so
    /// completing the turn on the response alone races the tail of the
    /// child's output — chunks get dropped (no active turn) or folded into
    /// the next turn's buffer, and a just-arrived permission request lands
    /// in `pending` after the turn already cancelled everything there.
    ///
    /// The transport's reader routes lines in order, so by the time the
    /// response resolves every earlier message is already queued. Both
    /// pumps answer a barrier only when their channel is empty. Antigravity
    /// sends both kinds through one pump so permission snapshots and shell
    /// updates are applied in their wire order.
    async fn await_child_messages_drained(&self) {
        let barriers = [&self.request_barrier_tx, &self.notification_barrier_tx]
            .into_iter()
            .filter_map(|barrier_tx| {
                let (ack_tx, ack_rx) = oneshot::channel();
                barrier_tx.send(ack_tx).ok().map(|()| ack_rx)
            })
            .collect::<Vec<_>>();
        for ack_rx in barriers {
            // Bounded so a wedged pump can never strand a turn in Running
            // forever; a dropped ack (task exited) resolves instantly.
            let _ = tokio::time::timeout(RPC_TIMEOUT, ack_rx).await;
        }
    }

    fn claim_queued_turn(&self, state: &mut AcpSessionState, mut queued: QueuedTurn) -> (QueuedTurn, u64) {
        debug_assert!(state.selected_queued.is_none());
        let dispatch = Arc::new(QueuedDispatch {
            id: queued.id.clone(), thread_id: self.thread_id.clone(),
            event_tx: self.event_tx.clone(), disposed: AtomicBool::new(false),
            checkpoint: std::sync::Mutex::new(queued.input.turn_checkpoint.clone()),
            cleanup_tasks: self.queue_cleanup_tasks.clone(),
        });
        state.selected_queued = Some(dispatch.clone());
        queued.dispatch = Some(dispatch);
        state.active_turn = Some(self.dispatching_turn_id());
        (queued, state.claim_turn())
    }

    async fn cancel_selected_queued(&self, id: &str) {
        let selected = {
            let state = self.state.lock().await;
            state.selected_queued.as_ref().filter(|selected| selected.id == id).cloned()
        };
        if let Some(selected) = selected {
            selected.cancel();
            selected.abort_checkpoint().await;
            let mut state = self.state.lock().await;
            if state.selected_queued.as_ref().is_some_and(|selected| selected.id == id) {
                state.selected_queued.take();
            }
        }
    }

    async fn abort_preparing_checkpoint(
        checkpoint: &Arc<dyn crate::agent_provider::types::TurnDispatchCheckpoint>,
        queued: Option<&Arc<QueuedDispatch>>,
    ) {
        if let Some(queued) = queued { queued.abort_checkpoint().await; }
        else { checkpoint.abort().await; }
    }

    async fn prepare_turn(
        &self,
        mut input: SendTurnInput,
        queued_dispatch: Option<Arc<QueuedDispatch>>,
    ) -> Result<(TurnId, Vec<Value>), PrepareTurnError> {
        if self.stopped.load(Ordering::SeqCst) {
            return Err(PrepareTurnError::Failed(ProviderError::SessionClosed { thread_id: self.thread_id.clone() }));
        }
        if let Some(checkpoint) = &input.turn_checkpoint {
            checkpoint.prepare().await;
        }
        let configured = async {
            input.require_prompt_for_ask()?;
            if self.dialect.is_grok() {
                let requested_model = input
                    .model_override
                    .as_deref()
                    .map(base_model_id)
                    .filter(|model| !model.is_empty() && *model != "default")
                    .map(str::to_string);
                let selected_model = match requested_model {
                    Some(model) => Some(model),
                    None => self.state.lock().await.model.clone(),
                };
                if let Some(model) = selected_model {
                    if input.model_override.is_some() || input.effort_override.is_some() {
                        let reconciled_effort = {
                            let state = self.state.lock().await;
                            reconcile_grok_effort(
                                &state.grok_model_efforts,
                                &model,
                                input.effort_override.as_deref(),
                            )
                        };
                        if input.effort_override.is_some() && reconciled_effort.is_none() {
                            self.warn(
                                format!(
                                    "Grok no longer advertises reasoning effort `{}` for model `{model}`; using the live model default",
                                    input.effort_override.as_deref().unwrap_or_default()
                                ),
                                None,
                            );
                            input.effort_override = None;
                        }
                        self.set_grok_model(model, reconciled_effort.as_deref())
                            .await?;
                    }
                }
            } else {
                if let Some(model) = input.model_override.clone() {
                    self.set_model(model).await?;
                }
                if let Some(effort) = input.effort_override.as_deref() {
                    self.set_effort_config(effort).await?;
                }
            }
            if let Some(mode) = input.permission_mode_override.as_ref().filter(|_| !input.is_ask()) {
                self.set_permission_mode(mode.clone()).await?;
            }
            if self.dialect.is_antigravity() {
                // A prompt never runs in a native mode wider than the chat's.
                self.enforce_antigravity_mode().await?;
            }
            Ok::<(), ProviderError>(())
        }
        .await;
        if let Err(error) = configured {
            if let Some(checkpoint) = &input.turn_checkpoint {
                Self::abort_preparing_checkpoint(checkpoint, queued_dispatch.as_ref()).await;
            }
            return Err(PrepareTurnError::Failed(error));
        }

        if let Some(checkpoint) = &input.turn_checkpoint {
            if let Err(error) = checkpoint.verify_dispatch() { Self::abort_preparing_checkpoint(checkpoint, queued_dispatch.as_ref()).await; return Err(PrepareTurnError::Rejected(error)); }
        }
        let turn_id = TurnId(self.opaque_id("turn"));
        {
            let mut state = self.state.lock().await;
            // Stop owns an undispatched selection under this same lock.
            // Never publish a late dispatch after it has cancelled the ID.
            if self.is_dead() {
                return Err(PrepareTurnError::Failed(ProviderError::SessionClosed { thread_id: self.thread_id.clone() }));
            }
            state.active_turn = Some(turn_id.clone());
            state.ask_turn = input.is_ask();
            state.status = SessionStatus::Running {
                active_turn: turn_id.clone(),
            };
            state.assistant_text.clear();
            state.thinking_text.clear();
            let _ = self
                .event_tx
                .send(ProviderRuntimeEvent::SessionStateChanged {
                    thread_id: self.thread_id.clone(),
                    status: SessionStatus::Running {
                        active_turn: turn_id.clone(),
                    },
                });
            if let Some(queued) = &queued_dispatch {
                if !queued.disposed.swap(true, Ordering::SeqCst) {
                    let _ = self.event_tx.send(ProviderRuntimeEvent::QueuedTurnDispatched {
                        steered: false, thread_id: self.thread_id.clone(),
                        queued_id: queued.id.clone(), turn_id: turn_id.clone(),
                        text: input.display_text.clone().unwrap_or_else(|| input.text.clone()),
                    });
                }
            }
        }
        if let Some(checkpoint) = &input.turn_checkpoint {
            checkpoint.commit().await;
        }
        if let Some(queued) = &queued_dispatch {
            queued.committed();
            let mut state = self.state.lock().await;
            if state.selected_queued.as_ref().is_some_and(|selected| selected.id == queued.id) {
                state.selected_queued.take();
            }
        }

        let mut prompt = build_prompt(&input);
        if let Some(mcp) = &self.mcp {
            prompt[0]["text"] = json!(mcp.prompt(&input.text));
        }
        Ok((turn_id, prompt))
    }

    async fn run_prompt_worker(
        self: Arc<Self>,
        mut turn_id: TurnId,
        mut prompt: Vec<Value>,
        mut generation: u64,
        mut checkpoint: Option<Arc<dyn crate::agent_provider::types::TurnDispatchCheckpoint>>,
    ) {
        loop {
            // A Stop that landed while this turn was still being
            // dispatched has nothing to cancel on the child yet, so the
            // turn simply never starts. Checked under the same lock
            // `interrupt` writes, so the request cannot slip past.
            let interrupted_before_send = self.state.lock().await.take_interrupt(generation);
            let response = if interrupted_before_send {
                if let Some(checkpoint) = &checkpoint { checkpoint.abort().await; }
                Ok(json!({ "stopReason": "cancelled" }))
            } else {
                self.send_prompt(&turn_id, &prompt, generation, checkpoint.as_ref()).await
            };
            if let Some(mcp) = &self.mcp {
                mcp.session.authority.finish(&turn_id.0);
            }
            let mut next = self.finish_turn(turn_id, response, generation).await;
            loop {
                let Some((queued, next_generation)) = next else {
                    return;
                };
            generation = next_generation;
            #[cfg(test)]
            selected_prepare_test_schedule(&self.thread_id).await;
            checkpoint = queued.input.turn_checkpoint.clone();
            if queued.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Disposed {
                self.cancel_selected_queued(&queued.id).await;
                let mut state = self.state.lock().await;
                state.release_turn();
                state.status = SessionStatus::Ready;
                next = state.next_queued().map(|queued| self.claim_queued_turn(&mut state, queued));
                continue;
            }
            match self
                .prepare_turn(queued.input.clone(), queued.dispatch.clone())
                .await
            {
                Ok((next_turn_id, next_prompt)) => {
                    self.state.lock().await.queue_hold.settle(&queued.id, true);
                    turn_id = next_turn_id;
                    prompt = next_prompt;
                    break;
                }
                Err(PrepareTurnError::Rejected(_)) if queued.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Held => {
                    // Stop can land after selection but before authorization.
                    // Retain the input and saved ID without a cancellation event.
                    let mut state = self.state.lock().await;
                    state.selected_queued.take();
                    state.release_turn();
                    state.status = SessionStatus::Ready;
                    state.queue_hold.hold();
                    state.queued.push_front(QueuedTurn { dispatch: None, ..queued });
                    return;
                }
                Err(PrepareTurnError::Rejected(_)) if queued.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Blocked => {
                    let mut state = self.state.lock().await;
                    state.selected_queued.take();
                    state.queue_hold.settle(&queued.id, false);
                    state.release_turn();
                    state.status = SessionStatus::Ready;
                    state.queued.push_front(QueuedTurn { dispatch: None, ..queued });
                    next = state.next_queued().map(|queued| self.claim_queued_turn(&mut state, queued));
                }
                Err(PrepareTurnError::Rejected(_)) => {
                    self.cancel_selected_queued(&queued.id).await;
                    // Keep the single-prompt reservation while selecting the
                    // next input. Stop still drains the queue and closes us.
                    let mut state = self.state.lock().await;
                    state.queue_hold.settle(&queued.id, false);
                    state.release_turn();
                    state.status = SessionStatus::Ready;
                    let cancelled = if self.is_dead() {
                        // Unexpected child death has no shutdown owner to
                        // retire the remaining inputs. This worker must do
                        // so before abandoning its dispatch reservation.
                        next = None;
                        state.queued.drain(..).map(|queued| queued.id).collect::<Vec<_>>()
                    } else {
                        next = state.next_queued().map(|queued| {
                            self.claim_queued_turn(&mut state, queued)
                        });
                        Vec::new()
                    };
                    drop(state);
                    for queued_id in cancelled {
                        let _ = self.event_tx.send(ProviderRuntimeEvent::QueuedTurnCancelled {
                            thread_id: self.thread_id.clone(), queued_id,
                        });
                    }
                }
                Err(PrepareTurnError::Failed(error)) => {
                    let cancelled = {
                        let mut state = self.state.lock().await;
                        // `release_turn` (not a bare `active_turn = None`)
                        // so a Stop aimed at this abandoned claim cannot
                        // outlive it.
                        state.release_turn();
                        state.status = SessionStatus::Ready;
                        let cancelled = state
                            .queued
                            .drain(..)
                            .map(|queued| queued.id)
                            .collect::<Vec<_>>();
                        #[cfg(test)]
                        failed_drain_locked_test_schedule(&self.thread_id, &cancelled).await;
                        cancelled
                    };
                    self.warn(
                        format!(
                            "Could not dispatch queued {} turn: {error}",
                            self.dialect.label()
                        ),
                        None,
                    );
                    // These IDs are now worker-local: publish their terminal
                    // dispositions before any await that Stop can abort.
                    for queued_id in cancelled {
                        let _ = self
                            .event_tx
                            .send(ProviderRuntimeEvent::QueuedTurnCancelled {
                                thread_id: self.thread_id.clone(),
                                queued_id,
                            });
                    }
                    self.cancel_selected_queued(&queued.id).await;
                    return;
                }
            }
            }
        }
    }

    /// Run one `session/prompt`, forwarding any Stop that arrives while
    /// it is in flight.
    ///
    /// The cancel is issued from HERE rather than from
    /// [`AcpSession::interrupt`] to fix an ordering race: an interrupt
    /// firing microseconds after the worker claimed the in-flight window
    /// could win the stdin write race and reach the child before the
    /// prompt it was meant to cancel, leaving the child with nothing to
    /// cancel and the user's Stop silently dropped. `biased` polls the
    /// prompt future first, so the request has already claimed the
    /// transport's writer mutex before the cancel arm is ever reachable,
    /// and that mutex is FIFO so the cancel queues behind the prompt and
    /// still reaches the child second. `session/cancel` is a notification
    /// with no reply, so repeating it is harmless.
    async fn send_prompt(&self, turn: &TurnId, prompt: &[Value], generation: u64, checkpoint: Option<&Arc<dyn crate::agent_provider::types::TurnDispatchCheckpoint>>) -> Result<Value, RpcChildError> {
        let use_native_mode = !self.dialect.is_grok() && self.state.lock().await.ask_turn;
        if !use_native_mode {
            return self.send_prompt_inner(turn, prompt, generation, checkpoint).await;
        }
        let (prior, configured) = {
            let _serial = self.mode_lock.lock().await;
            let prior = {
                let state = self.state.lock().await;
                if self.dialect.is_antigravity() {
                    state.antigravity_native_mode.clone().unwrap_or_else(|| {
                        antigravity_native_mode(&state.permission_mode).into()
                    })
                } else {
                    // The mode the agent was bounded to before the turn,
                    // which a mode it entered itself may have narrowed.
                    state.enforced_permission_mode().to_string()
                }
            };
            let configured = if self.dialect.is_antigravity() {
                self.set_antigravity_mode("plan").await
            } else {
                self.set_semantic_config(ConfigKind::Mode, "ask", true).await
            };
            (prior, configured)
        };
        let result = match configured {
            Ok(()) => self.send_prompt_inner(turn, prompt, generation, checkpoint).await,
            Err(error) => Err(RpcChildError::ProtocolError(error.to_string())),
        };
        self.await_child_messages_drained().await;
        let _serial = self.mode_lock.lock().await;
        let restored = if self.dialect.is_antigravity() {
            self.state.lock().await.ask_turn = false;
            self.set_antigravity_mode(&prior).await
        } else {
            let restored = self.set_semantic_config(ConfigKind::Mode, &prior, true).await;
            self.await_child_messages_drained().await;
            let mut state = self.state.lock().await;
            if restored.is_ok() {
                state.end_native_ask_turn(&prior, self.mcp.as_ref());
            } else {
                state.ask_turn = false;
            }
            restored
        };
        if let Err(error) = restored {
            // A rebuild can restore the configured mode after an unconfirmed
            // native switch. No subsequent prompt uses this transport.
            let _ = self.child.shutdown().await;
            return Err(RpcChildError::ProtocolError(format!("Could not restore the chat permission mode: {error}")));
        }
        result
    }

    async fn send_prompt_inner(
        &self,
        turn: &TurnId,
        prompt: &[Value],
        generation: u64,
        checkpoint: Option<&Arc<dyn crate::agent_provider::types::TurnDispatchCheckpoint>>,
    ) -> Result<Value, RpcChildError> {
        let prompt_id = self.dialect.is_grok().then(|| self.opaque_id("prompt"));
        let fallback_rx = if let Some(prompt_id) = prompt_id.as_ref() {
            let (tx, rx) = watch::channel(None);
            *self.xai_prompt_completion.lock().await = Some(XAiPromptCompletion {
                prompt_id: prompt_id.clone(),
                tx,
                announced: None,
            });
            Some(rx)
        } else {
            None
        };
        let mut params = json!({
            "sessionId": self.provider_session_id.0,
            "prompt": prompt
        });
        if let Some(prompt_id) = prompt_id.as_ref() {
            params["_meta"] = json!({
                "promptId": prompt_id,
                "requestId": prompt_id
            });
        }
        if let Some(checkpoint) = checkpoint {
            if let Err(error) = checkpoint.authorize_dispatch() {
                checkpoint.abort().await;
                return Err(RpcChildError::RpcError(RpcError {code:-32001,message:error.to_string(),data:None}));
            }
        }
        if let Some(mcp) = &self.mcp {
            self.state.lock().await.sync_gateway_mode(Some(mcp));
            mcp.session.begin(&turn.0, checkpoint).map_err(|error| {
                RpcChildError::RpcError(RpcError {
                    code: -32001,
                    message: error.to_string(),
                    data: None,
                })
            })?;
        }
        let mut cancellation_expired = false;
        let response = {
            let request = self.child.request_with_timeout("session/prompt", params, PROMPT_TIMEOUT);
            // Keep a receiver outside the response arbiter: cancellation may
            // end its grace after the durable terminal has already arrived.
            let fallback = {
                let fallback_rx = fallback_rx.clone();
                async move {
                    match fallback_rx {
                        Some(mut rx) => {
                            let completion = rx.wait_for(|value| value.is_some()).await;
                            completion.ok().and_then(|value| value.clone())
                        }
                        None => std::future::pending::<Option<Value>>().await,
                    }
                }
            };
            let completion = prefer_standard_prompt_response(request, fallback, XAI_TERMINAL_RESPONSE_GRACE);
            tokio::pin!(completion);
            let cancel_at = tokio::time::sleep(PROMPT_TIMEOUT);
            tokio::pin!(cancel_at);
            let mut cancelling = false;
            loop {
                tokio::select! {
                    biased;
                    response = &mut completion => break response,
                    () = self.interrupt_notify.notified() => {
                        if !self.state.lock().await.take_interrupt(generation) { continue; }
                        if !cancelling {
                            cancelling = true;
                            cancel_at.as_mut().reset(tokio::time::Instant::now() + PROMPT_CANCEL_TIMEOUT);
                        }
                        // Keep polling the prompt while cancel waits for the
                        // same FIFO writer, including a partial request frame.
                        let child = Arc::clone(&self.child);
                        let session_id = self.provider_session_id.0.clone();
                        let event_tx = self.event_tx.clone();
                        let thread_id = self.thread_id.clone();
                        let provider_label = self.dialect.label();
                        tokio::spawn(async move {
                            if let Err(error) = child
                                .notify("session/cancel", json!({ "sessionId": session_id }))
                                .await
                            {
                                let _ = event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
                                    thread_id: Some(thread_id),
                                    message: format!(
                                        "Could not cancel the {} turn: {error}",
                                        provider_label
                                    ),
                                    original_payload: None,
                                });
                            }
                        });
                    }
                    () = &mut cancel_at, if cancelling => {
                        if let Some(completion) = fallback_rx.as_ref().and_then(|rx| rx.borrow().clone()) {
                            // Correlated durable completion proves acceptance
                            // even when the standard response was omitted.
                            break Ok(completion);
                        }
                        cancellation_expired = true;
                        break Err(RpcChildError::Timeout {method:"session/prompt cancellation".into(),elapsed:PROMPT_CANCEL_TIMEOUT});
                    }
                }
            }
        };
        if let Some(checkpoint) = checkpoint {
            if matches!(&response, Ok(_) | Err(RpcChildError::RpcError(_))) {
                checkpoint.accepted(turn).await;
            } else {
                checkpoint.abort().await;
            }
        }
        self.clear_xai_prompt_completion(prompt_id.as_deref()).await;
        // The request is dropped before bounded shutdown. A durable terminal
        // leaves the child usable and does not require transport teardown.
        if cancellation_expired { let _ = self.child.shutdown().await; }
        response
    }

    async fn clear_xai_prompt_completion(&self, prompt_id: Option<&str>) {
        let mut pending = self.xai_prompt_completion.lock().await;
        if pending
            .as_ref()
            .is_some_and(|entry| Some(entry.prompt_id.as_str()) == prompt_id)
        {
            pending.take();
        }
    }

    /// Record xAI's early completion announcement without ending the turn.
    /// Grok can emit more chunks after this notification; only the durable
    /// terminal update below is allowed to release the fallback waiter.
    async fn record_xai_prompt_completion(&self, params: Value) {
        let Some(session_id) = xai_string_field(&params, "sessionId", "session_id") else {
            return;
        };
        let Some(prompt_id) = xai_string_field(&params, "promptId", "prompt_id") else {
            return;
        };
        if session_id != self.provider_session_id.0 {
            return;
        }
        let Some(completion) = xai_completion_value(&params, &session_id, &prompt_id) else {
            return;
        };
        let mut pending = self.xai_prompt_completion.lock().await;
        if let Some(entry) = pending
            .as_mut()
            .filter(|entry| entry.prompt_id == prompt_id)
        {
            entry.announced = Some(completion);
        }
    }

    /// Resolve an omitted standard prompt response only from Grok's durable
    /// lifecycle terminal, which is ordered after the final session update.
    async fn resolve_xai_terminal_completion(&self, params: Value) {
        let mut pending = self.xai_prompt_completion.lock().await;
        let Some(entry) = pending.as_ref() else {
            return;
        };
        let Some(completion) = xai_terminal_completion(
            &params,
            &self.provider_session_id.0,
            &entry.prompt_id,
            entry.announced.clone(),
        ) else {
            return;
        };
        let Some(entry) = pending.take() else {
            return;
        };
        let _ = entry.tx.send(Some(completion));
    }

    /// xAI extension envelopes carry the live context occupancy separately
    /// from their per-prompt billing aggregate. Keep that level reading fresh
    /// for every extension update, then process the durable terminal marker.
    async fn handle_xai_session_update(&self, params: Value) {
        if is_available_commands_update(&params) {
            self.record_commands(&params).await;
            self.slash_command_cache
                .replace_from_value(self.dialect, &self.cwd, &params)
                .await;
        }
        if let Some((model, effort)) = xai_model_changed(&params) {
            let mut state = self.state.lock().await;
            state.model = Some(model);
            state.grok_effort = effort;
        }
        if let Some(used_tokens) = xai_live_total_tokens(&params) {
            let events = self.state.lock().await.context.events(
                &self.thread_id,
                used_tokens,
                None,
                Some(true),
            );
            for event in events {
                let _ = self.event_tx.send(event);
            }
        }
        self.resolve_xai_terminal_completion(params).await;
    }

    async fn finish_turn(
        &self,
        turn_id: TurnId,
        response: Result<Value, RpcChildError>,
        generation: u64,
    ) -> Option<(QueuedTurn, u64)> {
        // Ordering barrier — see `await_child_messages_drained`. Must run
        // before the buffers below are taken, and without holding the
        // state lock the notification task needs.
        self.await_child_messages_drained().await;
        let (assistant_text, thinking_text, cancelled_requests) = {
            let mut state = self.state.lock().await;
            // This turn is over, so a Stop still aimed at it is moot.
            state.take_interrupt(generation);
            (
                std::mem::take(&mut state.assistant_text),
                std::mem::take(&mut state.thinking_text),
                // ACP requires every outstanding request to be answered.
                // Dropping them would leave the child blocked forever and
                // the UI's approval surface unresolvable (a later Allow
                // would fail with RequestNotPending).
                state.pending.drain().collect::<Vec<_>>(),
            )
        };
        for (request_id, pending) in cancelled_requests {
            let response = pending_response(&pending, &ApprovalDecision::Cancel);
            let _ = self
                .child
                .respond(pending_rpc_id(pending), Ok(response))
                .await;
            let _ = self.event_tx.send(ProviderRuntimeEvent::RequestResolved {
                thread_id: self.thread_id.clone(),
                request_id,
                decision: ApprovalDecision::Cancel,
            });
        }
        if !thinking_text.is_empty() {
            let _ = self.event_tx.send(ProviderRuntimeEvent::ItemCompleted {
                thread_id: self.thread_id.clone(),
                turn_id: turn_id.clone(),
                item: CompletedItem::AssistantThinking {
                    text: thinking_text,
                },
                subagent_id: None,
            });
        }
        if !assistant_text.is_empty() {
            let _ = self.event_tx.send(ProviderRuntimeEvent::ItemCompleted {
                thread_id: self.thread_id.clone(),
                turn_id: turn_id.clone(),
                item: CompletedItem::AssistantText {
                    text: assistant_text,
                },
                subagent_id: None,
            });
        }
        let (grok_usage, grok_live_tokens) = if self.dialect.is_grok() {
            match &response {
                Ok(result) => (
                    grok_prompt_usage_from_value(result),
                    xai_live_total_tokens(result),
                ),
                Err(RpcChildError::RpcError(error)) => {
                    let data = error.data.as_ref();
                    (
                        data.and_then(grok_prompt_usage_from_value),
                        data.and_then(xai_live_total_tokens),
                    )
                }
                Err(_) => (None, None),
            }
        } else {
            (None, None)
        };
        if self.dialect.is_grok() {
            self.record_grok_turn_usage(grok_usage, grok_live_tokens)
                .await;
        }
        let turn_usage = grok_usage.map(|usage| TurnUsage {
            total_cost_usd: usage.cost_usd,
            duration_ms: usage.api_duration_ms,
            num_turns: usage.num_turns,
        });
        let status = match &response {
            Ok(result) => turn_status_from_result(result, self.dialect),
            Err(error) => turn_status_from_rpc_error(error, self.dialect),
        };
        if let TurnStatus::Error { subtype, message } = &status {
            if subtype == crate::agent_provider::events::RATE_LIMIT_SUBTYPE {
                let payload = match &response {
                    Ok(result) => result,
                    Err(RpcChildError::RpcError(error)) => error.data.as_ref().unwrap_or(&Value::Null),
                    Err(_) => &Value::Null,
                };
                let notice = crate::agent_provider::usage_limit::usage_limit_notice(
                    &self.thread_id, self.dialect.provider(), payload, message,
                );
                if let Some(notice) = notice { let _ = self.event_tx.send(notice); }
            }
        }
        let _ = self.event_tx.send(ProviderRuntimeEvent::TurnCompleted {
            thread_id: self.thread_id.clone(),
            turn_id: turn_id.clone(),
            status,
            usage: turn_usage,
        });
        let next = {
            let mut state = self.state.lock().await;
            state.status = SessionStatus::Ready;
            state.ask_turn = false;
            state.sync_gateway_mode(self.mcp.as_ref());
            // A Stop can also land in the gap between the two locked
            // sections above, where `active_turn` still names the turn
            // that just finished. Dropping it here — and claiming a fresh
            // generation for any queued turn — is what stops it becoming
            // an instant cancellation of somebody else's turn.
            state.interrupt_generation = None;
            match state.next_queued() {
                Some(queued) => {
                    // Reserve the dispatch slot before releasing the lock.
                    // Without this marker a concurrent send could observe
                    // an idle session between popping the queued turn and
                    // preparing it, starting a second prompt worker for
                    // the same ACP session.
                    Some(self.claim_queued_turn(&mut state, queued))
                }
                None => {
                    state.release_turn();
                    None
                }
            }
        };
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status: SessionStatus::Ready,
            });
        next
    }

    /// Keep queued turns queued after a user Stop; see `queue_hold`.
    pub async fn hold_queue(&self) {
        self.state.lock().await.queue_hold.hold();
    }

    /// Record a Stop against the turn that is claimed right now.
    ///
    /// Nothing is written to the child from here. The prompt worker owns
    /// delivery — it either abandons a turn whose prompt has not gone out
    /// yet, or issues `session/cancel` from inside
    /// [`AcpSession::send_prompt`], where the cancel provably follows
    /// the prompt it cancels.
    pub async fn interrupt(&self, turn_id: Option<TurnId>) -> Result<(), ProviderError> {
        {
            let mut state = self.state.lock().await;
            let active = state.active_turn.clone();
            if active.is_none() || turn_id.is_some_and(|requested| Some(requested) != active) {
                return Ok(());
            }
            state.request_interrupt();
        }
        self.interrupt_notify.notify_one();
        Ok(())
    }

    pub async fn cancel_queued(&self, queued_id: &str) -> bool {
        let removed = {
            let mut state = self.state.lock().await;
            state
                .queued
                .iter()
                .position(|queued| queued.id == queued_id)
                .and_then(|index| state.queued.remove(index))
        };
        if let Some(removed) = removed {
            let _ = self
                .event_tx
                .send(ProviderRuntimeEvent::QueuedTurnCancelled {
                    thread_id: self.thread_id.clone(),
                    queued_id: removed.id,
                });
            true
        } else {
            false
        }
    }

    pub async fn send_queued_now(self: &Arc<Self>, queued_id: &str) -> Result<(), ProviderError> {
        let (ready_to_dispatch, should_interrupt, was_held) = {
            let mut state = self.state.lock().await;
            if let Some(q) = state.queued.iter().find(|q|q.id == queued_id) { q.input.authorize_queue_promotion()?; }
            let queued = state
                .queued
                .iter()
                .position(|queued| queued.id == queued_id)
                .and_then(|index| state.queued.remove(index));
            match queued {
                // The promoted item goes through a held queue; the hold
                // lifts once it starts.
                Some(queued) if state.active_turn.is_some() => {
                    state.queue_hold.release_with(queued_id);
                    state.queued.push_front(queued);
                    let _ = self.event_tx.send(crate::agent_provider::queue_edit::reordered(&state.queued, &self.thread_id));
                    (None, true, false)
                }
                Some(queued) => {
                    let was_held = state.queue_hold.take();
                    (Some(self.claim_queued_turn(&mut state, queued)), false, was_held)
                }
                None => (None, false, false),
            }
        };
        let result = if let Some((queued, generation)) = ready_to_dispatch {
            let queued_id = queued.id.clone();
            match self
                .dispatch_turn(queued.input, queued.dispatch.clone(), generation)
                .await
            {
                Ok(_) => Ok(()),
                Err(error) => {
                    self.release_dispatch_reservation().await;
                    self.cancel_selected_queued(&queued_id).await;
                    Err(error)
                }
            }
        } else if should_interrupt {
            // The promoted item is already first in line before cancellation,
            // so prompt completion cannot race past it.
            // A failed interrupt leaves the item first in line, released, so
            // it still goes first once the running turn ends.
            self.interrupt(None).await
        } else {
            Ok(())
        };
        if was_held {
            self.state.lock().await.queue_hold.settle_take(was_held, result.is_ok());
        }
        result
    }

    async fn release_dispatch_reservation(&self) {
        let mut state = self.state.lock().await;
        if state
            .active_turn
            .as_ref()
            .is_some_and(|turn| self.is_dispatching_turn(turn))
        {
            state.release_turn();
            state.status = SessionStatus::Ready;
        }
    }

    pub async fn respond_to_request(
        &self,
        request_id: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        let pending = {
            let mut state = self.state.lock().await;
            if let ApprovalDecision::ProviderOption { option_id } = &decision {
                let pending = state.pending.get(&request_id).ok_or_else(|| ProviderError::RequestNotPending {request_id:request_id.clone()})?;
                if !matches!(pending, PendingRequest::Permission { options, .. } if options.iter().any(|option| option["optionId"].as_str() == Some(option_id))) {
                    return Err(ProviderError::ValidationError {message:"unsupported_decision: exact option is not advertised for this callback".into()});
                }
            }
            state.pending.remove(&request_id).ok_or_else(|| ProviderError::RequestNotPending {request_id:request_id.clone()})?
        };
        // Antigravity's "allow always" can outlive the chat as a rule in the
        // user's own settings. A generic allow (including "for this session")
        // therefore only ever selects "allow once"; a wider grant needs the
        // exact advertised option.
        let (response, decision) = match (&pending, &decision) {
            (
                PendingRequest::Permission { options, .. },
                ApprovalDecision::Allow { .. } | ApprovalDecision::AllowForSession,
            ) if self.dialect.is_antigravity() => {
                match select_permission_option(options, &["allow_once"]) {
                    Some(option_id) => (
                        json!({ "outcome": { "outcome": "selected", "optionId": option_id } }),
                        ApprovalDecision::Allow { updated_input: None, updated_permissions: None },
                    ),
                    // Recorded as what went over the wire, not as an allow.
                    None => (json!({ "outcome": { "outcome": "cancelled" } }), ApprovalDecision::Cancel),
                }
            }
            _ => (pending_response(&pending, &decision), decision),
        };
        // The wire needs the exact opaque option ID. Native transcript/UI
        // consumers need its logical scope, not Hermes' ProviderOption event.
        let event_decision = match (&pending, &decision) {
            (PendingRequest::Permission { options, .. }, ApprovalDecision::ProviderOption { option_id }) => {
                match options.iter().find(|option| option["optionId"].as_str() == Some(option_id))
                    .and_then(|option| option["kind"].as_str()) {
                    Some("allow_once") => ApprovalDecision::Allow { updated_input: None, updated_permissions: None },
                    Some("allow_always") => ApprovalDecision::AllowForSession,
                    Some("reject_once" | "reject_always") => ApprovalDecision::Deny { message: String::new() },
                    _ => decision.clone(),
                }
            }
            _ => decision.clone(),
        };
        self.child
            .respond(pending_rpc_id(pending), Ok(response))
            .await
            .map_err(|error| map_rpc_error(error, self.dialect))?;
        let _ = self.event_tx.send(ProviderRuntimeEvent::RequestResolved {
            thread_id: self.thread_id.clone(),
            request_id,
            decision: event_decision,
        });
        let status = {
            let mut state = self.state.lock().await;
            // Answering one of several parallel requests must not flip the
            // pane out of WaitingApproval: the others are still blocking
            // the child. Only an empty pending map means the turn resumed.
            let keep_current = matches!(
                &state.status,
                SessionStatus::WaitingApproval { request_id } if state.pending.contains_key(request_id)
            );
            let status = if keep_current {
                state.status.clone()
            } else if let Some(request_id) = state.pending.keys().next().cloned() {
                SessionStatus::WaitingApproval { request_id }
            } else {
                state
                    .active_turn
                    .clone()
                    .map_or(SessionStatus::Ready, |active_turn| SessionStatus::Running {
                        active_turn,
                    })
            };
            state.status = status.clone();
            status
        };
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status,
            });
        Ok(())
    }

    pub async fn set_model(&self, model: String) -> Result<(), ProviderError> {
        let model = base_model_id(&model);
        // The frontend uses `default` only while live capability discovery
        // has not produced a concrete row. Leaving ACP untouched is the
        // provider-native default and avoids inventing a Cursor model slug.
        if model == "default" {
            if !self.dialect.is_grok() {
                self.state.lock().await.model = None;
            }
            return Ok(());
        }
        if self.dialect.is_grok() {
            return self.set_grok_model(model.to_string(), None).await;
        }
        self.set_semantic_config(ConfigKind::Model, model, true)
            .await?;
        self.state.lock().await.model = Some(model.to_string());
        Ok(())
    }

    /// Apply the Fast session option without replacing the ACP session.
    /// Dialects that never advertise a Fast config option resolve to a
    /// no-op inside [`Self::set_boolean_config`].
    pub async fn set_fast_mode(&self, fast_mode: bool) -> Result<(), ProviderError> {
        self.set_boolean_config(ConfigKind::Fast, fast_mode).await
    }

    pub async fn set_permission_mode(&self, mode: String) -> Result<(), ProviderError> {
        if !matches!(mode.as_str(), "agent" | "ask" | "plan") {
            return Err(ProviderError::ValidationError {
                message: format!(
                    "{} does not expose permission mode `{mode}`",
                    self.dialect.label()
                ),
            });
        }
        if self.dialect.is_grok() {
            let current = self.state.lock().await.permission_mode.clone();
            if current == mode {
                return Ok(());
            }
            return Err(ProviderError::ValidationError {
                message: "Grok permission mode is selected when the session starts; restart the session to change it."
                    .into(),
            });
        }
        let _serial = self.mode_lock.lock().await;
        if self.state.lock().await.ask_turn {
            return Err(ProviderError::ValidationError {
                message: "Wait for the read-only Ask turn before changing session permissions.".into(),
            });
        }
        // Keep callbacks fenced until the new policy is acknowledged.
        let _transition = self
            .mcp
            .as_ref()
            .map(|mcp| mcp.session.authority.policy_transition());
        if self.dialect.is_antigravity() {
            self.set_antigravity_mode(antigravity_native_mode(&mode)).await?;
        } else {
            // `mode` is a stable ACP config option. Cursor's current values
            // are Agent/Ask; resolve through the advertised options.
            self.set_semantic_config(ConfigKind::Mode, &mode, true)
                .await?;
        }
        self.state
            .lock()
            .await
            .choose_permission_mode(mode, self.mcp.as_ref());
        if self.dialect.is_antigravity() {
            // A report that arrived during the switch was judged against the
            // old policy; judge the newest native mode against the new one.
            if let Err(error) = self.correct_antigravity_mode().await {
                let _ = self.interrupt(None).await;
                return Err(error);
            }
        }
        Ok(())
    }

    /// Follow a mode switch Antigravity made itself (its `/mode` command, or
    /// finishing a plan). The chat's permission mode stays the user's choice
    /// and is never rewritten from here; a native mode wider than it allows
    /// is switched back right away, and checked again before every prompt.
    async fn apply_antigravity_native_mode(self: &Arc<Self>, native: &str) {
        let needs_correction = {
            let mut state = self.state.lock().await;
            state.antigravity_native_mode = Some(native.to_string());
            state.antigravity_native_revision += 1;
            antigravity_required_mode(native, if state.ask_turn { "plan" } else { &state.permission_mode }).is_some()
        };
        if !needs_correction {
            return;
        }
        // Not awaited here: this runs on the notification pump, which must
        // keep draining while the RPC is in flight.
        let session = Arc::clone(self);
        tokio::spawn(async move {
            if let Err(error) = session.enforce_antigravity_mode().await {
                // The running turn must not continue unchecked. The next
                // prompt enforces the mode again before it is sent.
                session.warn(
                    format!("Antigravity left the chat's permission mode and could not be switched back ({error}); stopping the turn."),
                    None,
                );
                let _ = session.interrupt(None).await;
            }
        });
    }

    /// Put Antigravity back in the native mode the chat's permission mode
    /// requires, judged against the newest state under `mode_lock`, so a
    /// stale correction never undoes a later choice. A failure is returned
    /// to the caller: a prompt is then not sent.
    async fn enforce_antigravity_mode(&self) -> Result<(), ProviderError> {
        let _serial = self.mode_lock.lock().await;
        self.correct_antigravity_mode().await
    }

    /// The body of [`Self::enforce_antigravity_mode`], for callers that
    /// already hold `mode_lock`.
    async fn correct_antigravity_mode(&self) -> Result<(), ProviderError> {
        let target = {
            let state = self.state.lock().await;
            state
                .antigravity_native_mode
                .as_deref()
                .and_then(|native| antigravity_required_mode(native, if state.ask_turn { "plan" } else { &state.permission_mode }))
        };
        match target {
            Some(target) => self.set_antigravity_mode(target).await,
            None => Ok(()),
        }
    }

    /// Switch Antigravity to one of its own session modes, through the mode
    /// config option when the session advertises one and the standard
    /// `session/set_mode` otherwise. A mode the agent does not offer is an
    /// error rather than a silent no-op, so Ask first never runs wider.
    async fn set_antigravity_mode(&self, native: &str) -> Result<(), ProviderError> {
        let (option, revision) = {
            let state = self.state.lock().await;
            let option = antigravity_mode_option(&state.config_options).and_then(|option| {
                let id = option.get("id")?.as_str()?.to_string();
                Some((id, resolve_select_value(option, native)))
            });
            (option, state.antigravity_native_revision)
        };
        match option {
            Some((id, Some(value))) => self.set_config(&id, Value::String(value)).await?,
            Some((_, None)) => {
                return Err(ProviderError::ValidationError {
                    message: format!("Antigravity does not offer the `{native}` session mode"),
                })
            }
            None => {
                self.child
                    .request(
                        "session/set_mode",
                        json!({ "sessionId": self.provider_session_id.0, "modeId": native }),
                    )
                    .await
                    .map_err(|error| map_rpc_error(error, self.dialect))?;
            }
        }
        #[cfg(test)]
        antigravity_test_gate::hold_commit(self, revision).await;
        // A report that arrived meanwhile is newer than this acknowledgement;
        // keep it, so enforcement compares against what Antigravity runs in.
        let mut state = self.state.lock().await;
        if state.antigravity_native_revision == revision {
            state.antigravity_native_mode = Some(native.to_string());
        }
        Ok(())
    }

    async fn set_semantic_config(
        &self,
        kind: ConfigKind,
        requested: &str,
        allow_fallback_id: bool,
    ) -> Result<(), ProviderError> {
        let (id, value) = {
            let state = self.state.lock().await;
            let id = config_id_for(&state.config_options, kind).or_else(|| {
                allow_fallback_id.then(|| match kind {
                    ConfigKind::Model => "model".into(),
                    ConfigKind::Mode => "mode".into(),
                    _ => unreachable!(),
                })
            });
            let Some(id) = id else {
                return Ok(());
            };
            let value = option_by_id(&state.config_options, &id)
                .and_then(|option| match kind {
                    ConfigKind::Effort => resolve_effort_value(option, requested),
                    _ => resolve_select_value(option, requested),
                })
                .unwrap_or_else(|| requested.to_string());
            (id, Value::String(value))
        };
        self.set_config(&id, value).await
    }

    async fn set_effort_config(&self, requested: &str) -> Result<(), ProviderError> {
        if self.dialect.is_antigravity() {
            // One session-wide thinking-level select; it has no on/off
            // toggle, so the Cursor thinking handling below does not apply.
            let resolved = {
                let state = self.state.lock().await;
                crate::agent_provider::antigravity::capabilities::effort_option(&state.config_options)
                    .and_then(|option| {
                        let id = option.get("id")?.as_str()?.to_string();
                        Some((id, resolve_effort_value(option, requested)))
                    })
            };
            return match resolved {
                None => Ok(()),
                Some((id, Some(value))) => self.set_config(&id, Value::String(value)).await,
                Some((_, None)) => Err(ProviderError::ValidationError {
                    message: format!("Antigravity does not offer thinking level `{requested}`"),
                }),
            };
        }
        if self.dialect.is_grok() {
            let model = self.state.lock().await.model.clone().ok_or_else(|| {
                ProviderError::ValidationError {
                    message:
                        "Grok did not advertise an active model for the reasoning-effort change."
                            .into(),
                }
            })?;
            return self.set_grok_model(model, Some(requested)).await;
        }
        let has_thinking_toggle = {
            let state = self.state.lock().await;
            config_id_for(&state.config_options, ConfigKind::Thinking).is_some()
        };
        if has_thinking_toggle {
            if requested.eq_ignore_ascii_case("none") {
                return self.set_boolean_config(ConfigKind::Thinking, false).await;
            }
            self.set_boolean_config(ConfigKind::Thinking, true).await?;
        }
        self.set_semantic_config(ConfigKind::Effort, requested, false)
            .await
    }

    async fn set_boolean_config(
        &self,
        kind: ConfigKind,
        requested: bool,
    ) -> Result<(), ProviderError> {
        let resolved = {
            let state = self.state.lock().await;
            let Some(id) = config_id_for(&state.config_options, kind) else {
                return Ok(());
            };
            let value = option_by_id(&state.config_options, &id)
                .and_then(|option| resolve_boolean_value(option, requested))
                .unwrap_or(Value::Bool(requested));
            (id, value)
        };
        self.set_config(&resolved.0, resolved.1).await
    }

    async fn set_config(&self, id: &str, value: Value) -> Result<(), ProviderError> {
        let response = self
            .child
            .request(
                "session/set_config_option",
                set_config_params(&self.provider_session_id.0, id, value),
            )
            .await
            .map_err(|error| map_rpc_error(error, self.dialect))?;
        let updated = config_options(&response);
        if !updated.is_empty() {
            self.state.lock().await.config_options = updated;
        }
        Ok(())
    }

    async fn set_grok_model(
        &self,
        model: String,
        effort: Option<&str>,
    ) -> Result<(), ProviderError> {
        let model = base_model_id(&model).to_string();
        if model.is_empty() || model == "default" {
            return Ok(());
        }
        let response = self
            .child
            .request(
                "session/set_model",
                set_model_params(&self.provider_session_id.0, &model, effort),
            )
            .await
            .map_err(|error| map_grok_model_error(error, self.dialect))?;
        self.state.lock().await.model = current_model_id(&response).or(Some(model));
        Ok(())
    }

    async fn handle_request(&self, request: IncomingRequest) {
        match request.method.as_str() {
            "session/request_permission" => self.handle_permission_request(request).await,
            "cursor/create_plan" if self.dialect == AcpDialect::Cursor => {
                self.handle_plan_request(request).await
            }
            "cursor/ask_question" if self.dialect == AcpDialect::Cursor => {
                self.handle_question_request(request).await;
            }
            "x.ai/ask_user_question" | "_x.ai/ask_user_question" if self.dialect.is_grok() => {
                self.handle_xai_question_request(request).await;
            }
            "x.ai/exit_plan_mode" | "_x.ai/exit_plan_mode" if self.dialect.is_grok() => {
                self.handle_xai_plan_request(request).await;
            }
            _ => {
                self.warn(
                    format!(
                        "Unsupported {} ACP request `{}`",
                        self.dialect.label(),
                        request.method
                    ),
                    Some(request.params),
                );
                let _ = self
                    .child
                    .respond(
                        request.id,
                        Err(RpcError {
                            code: -32601,
                            message: "Method not supported by Codemux".into(),
                            data: None,
                        }),
                    )
                    .await;
            }
        }
    }

    async fn handle_permission_request(&self, request: IncomingRequest) {
        // Antigravity sends its questions through the permission method.
        // Their options are answers, not approvals, so Full access must not
        // pick one for the user.
        if self.dialect.is_antigravity() {
            if let Some((questions, payload)) = antigravity_question(&request.params) {
                return self.open_antigravity_question(request, questions, payload).await;
            }
            if let Some(tool) = request.params.get("toolCall") {
                self.record_antigravity_permission_tool(tool).await;
            }
        }
        let options = request
            .params
            .get("options")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let (asking, full_access) = {
            let state = self.state.lock().await;
            (state.ask_turn, state.auto_approves())
        };
        if asking {
            if let Some(denial) = super::protocol::ask_permission_denial(&request.params) {
                let _ = self.child.respond(request.id, Ok(denial)).await;
                return;
            }
        }
        // Antigravity's "allow always" can outlive this chat as a rule in the
        // user's own Antigravity settings, so Full access only ever answers
        // "allow once"; a request without one goes to the user instead.
        let auto_answer = if !full_access {
            None
        } else if self.dialect.is_antigravity() {
            select_permission_option(&options, &["allow_once"])
                .map(|option_id| json!({ "outcome": "selected", "optionId": option_id }))
        } else {
            Some(
                select_permission_option(&options, &["allow_always", "allow_once"])
                    .map(|option_id| json!({ "outcome": "selected", "optionId": option_id }))
                    .unwrap_or_else(|| json!({ "outcome": "cancelled" })),
            )
        };
        if let Some(outcome) = auto_answer {
            let _ = self
                .child
                .respond(request.id, Ok(json!({ "outcome": outcome })))
                .await;
            return;
        }

        let request_id = RequestId(self.opaque_id("request"));
        let turn_id = self
            .state
            .lock()
            .await
            .active_turn
            .clone()
            .unwrap_or_else(|| TurnId(format!("{}-turn-unknown", self.dialect.id_prefix())));
        {
            let mut state = self.state.lock().await;
            state.pending.insert(
                request_id.clone(),
                PendingRequest::Permission {
                    rpc_id: request.id,
                    options,
                },
            );
            state.status = SessionStatus::WaitingApproval {
                request_id: request_id.clone(),
            };
        }
        let tool = request
            .params
            .get("toolCall")
            .cloned()
            .unwrap_or(Value::Null);
        let tool_use_id = tool
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let mut payload = request.params;
        // Without an "allow once" choice a generic Allow cannot be honoured,
        // so the UI shows Antigravity's own options and sends the exact one.
        if self.dialect.is_antigravity() && !antigravity_offers_allow_once(&payload) {
            payload["_codemuxExactOptions"] = Value::Bool(true);
        }
        let _ = self.event_tx.send(ProviderRuntimeEvent::RequestOpened {
            thread_id: self.thread_id.clone(),
            turn_id,
            request_id: request_id.clone(),
            request_kind: "tool_approval".into(),
            payload,
            tool_use_id,
            subagent_id: None,
        });
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status: SessionStatus::WaitingApproval { request_id },
            });
    }

    async fn record_antigravity_permission_tool(&self, tool: &Value) {
        let Some(id) = tool.get("toolCallId").and_then(Value::as_str) else {
            return;
        };
        let mut state = self.state.lock().await;
        let Some(turn_id) = state.active_turn.clone() else {
            return;
        };
        if let Some(input) = state
            .antigravity_shell_calls
            .observe(id, tool, false)
            .and_then(|shell| shell.input)
        {
            self.emit_tool_use(turn_id, id, "Bash", input);
        }
    }

    fn emit_tool_use(&self, turn_id: TurnId, id: &str, name: &str, input: Value) {
        let _ = self.event_tx.send(ProviderRuntimeEvent::ItemCompleted {
            thread_id: self.thread_id.clone(),
            turn_id,
            item: CompletedItem::ToolUse {
                tool_name: name.into(),
                input,
                tool_use_id: id.into(),
            },
            subagent_id: None,
        });
    }

    async fn open_antigravity_question(
        &self,
        request: IncomingRequest,
        questions: Vec<AcpQuestion>,
        payload: Value,
    ) {
        let request_id = RequestId(self.opaque_id("question"));
        let tool_use_id = questions.first().map(|question| question.id.clone());
        let turn_id = {
            let mut state = self.state.lock().await;
            state.pending.insert(
                request_id.clone(),
                PendingRequest::UserInput {
                    rpc_id: request.id,
                    questions,
                    dialect: UserInputDialect::Antigravity,
                },
            );
            state.status = SessionStatus::WaitingApproval {
                request_id: request_id.clone(),
            };
            state
                .active_turn
                .clone()
                .unwrap_or_else(|| TurnId(format!("{}-turn-unknown", self.dialect.id_prefix())))
        };
        let _ = self.event_tx.send(ProviderRuntimeEvent::RequestOpened {
            thread_id: self.thread_id.clone(),
            turn_id,
            request_id: request_id.clone(),
            request_kind: "user-input".into(),
            payload,
            tool_use_id,
            subagent_id: None,
        });
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status: SessionStatus::WaitingApproval { request_id },
            });
    }

    async fn handle_plan_request(&self, request: IncomingRequest) {
        if let Some(tasks) = tasks_from_value(&request.params) {
            let _ = self.event_tx.send(ProviderRuntimeEvent::TasksUpdated {
                thread_id: self.thread_id.clone(),
                tasks,
            });
        }
        let request_id = RequestId(format!("cursor-plan-{}", Uuid::new_v4()));
        let turn_id = self
            .state
            .lock()
            .await
            .active_turn
            .clone()
            .unwrap_or_else(|| TurnId("cursor-turn-unknown".into()));
        {
            let mut state = self.state.lock().await;
            state.pending.insert(
                request_id.clone(),
                PendingRequest::Plan {
                    rpc_id: request.id,
                    dialect: PlanRequestDialect::Cursor,
                },
            );
            state.status = SessionStatus::WaitingApproval {
                request_id: request_id.clone(),
            };
        }
        let tool_use_id = request
            .params
            .get("toolCallId")
            .or_else(|| request.params.pointer("/toolCall/toolCallId"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let _ = self.event_tx.send(ProviderRuntimeEvent::RequestOpened {
            thread_id: self.thread_id.clone(),
            turn_id,
            request_id: request_id.clone(),
            request_kind: "plan".into(),
            payload: request.params,
            tool_use_id,
            subagent_id: None,
        });
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status: SessionStatus::WaitingApproval { request_id },
            });
    }

    async fn handle_question_request(&self, request: IncomingRequest) {
        let (questions, payload) = cursor_questions(&request.params);
        if questions.is_empty() {
            self.warn(
                "Cursor sent an empty or invalid structured question; it was skipped.".into(),
                Some(request.params),
            );
            let _ = self
                .child
                .respond(
                    request.id,
                    Ok(json!({
                        "outcome": {
                            "outcome": "skipped",
                            "reason": "No valid questions"
                        }
                    })),
                )
                .await;
            return;
        }

        let request_id = RequestId(format!("cursor-question-{}", Uuid::new_v4()));
        let turn_id = self
            .state
            .lock()
            .await
            .active_turn
            .clone()
            .unwrap_or_else(|| TurnId("cursor-turn-unknown".into()));
        {
            let mut state = self.state.lock().await;
            state.pending.insert(
                request_id.clone(),
                PendingRequest::UserInput {
                    rpc_id: request.id,
                    questions,
                    dialect: UserInputDialect::Cursor,
                },
            );
            state.status = SessionStatus::WaitingApproval {
                request_id: request_id.clone(),
            };
        }
        let tool_use_id = request
            .params
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let _ = self.event_tx.send(ProviderRuntimeEvent::RequestOpened {
            thread_id: self.thread_id.clone(),
            turn_id,
            request_id: request_id.clone(),
            request_kind: "user-input".into(),
            payload,
            tool_use_id,
            subagent_id: None,
        });
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status: SessionStatus::WaitingApproval { request_id },
            });
    }

    async fn handle_xai_question_request(&self, request: IncomingRequest) {
        let (questions, payload) = xai_questions(&request.params);
        if questions.is_empty() {
            let _ = self
                .child
                .respond(request.id, Ok(json!({ "outcome": "cancelled" })))
                .await;
            return;
        }

        let request_id = RequestId(self.opaque_id("question"));
        let turn_id = self
            .state
            .lock()
            .await
            .active_turn
            .clone()
            .unwrap_or_else(|| TurnId(format!("{}-turn-unknown", self.dialect.id_prefix())));
        {
            let mut state = self.state.lock().await;
            state.pending.insert(
                request_id.clone(),
                PendingRequest::UserInput {
                    rpc_id: request.id,
                    questions,
                    dialect: UserInputDialect::XAi,
                },
            );
            state.status = SessionStatus::WaitingApproval {
                request_id: request_id.clone(),
            };
        }
        let unwrapped = request.params.get("params").unwrap_or(&request.params);
        let tool_use_id = unwrapped
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let _ = self.event_tx.send(ProviderRuntimeEvent::RequestOpened {
            thread_id: self.thread_id.clone(),
            turn_id,
            request_id: request_id.clone(),
            request_kind: "user-input".into(),
            payload,
            tool_use_id,
            subagent_id: None,
        });
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status: SessionStatus::WaitingApproval { request_id },
            });
    }

    async fn handle_xai_plan_request(&self, request: IncomingRequest) {
        let unwrapped = request.params.get("params").unwrap_or(&request.params);
        let payload = xai_plan_payload(&request.params);

        let request_id = RequestId(self.opaque_id("plan"));
        let turn_id = self
            .state
            .lock()
            .await
            .active_turn
            .clone()
            .unwrap_or_else(|| TurnId(format!("{}-turn-unknown", self.dialect.id_prefix())));
        {
            let mut state = self.state.lock().await;
            state.pending.insert(
                request_id.clone(),
                PendingRequest::Plan {
                    rpc_id: request.id,
                    dialect: PlanRequestDialect::XAi,
                },
            );
            state.status = SessionStatus::WaitingApproval {
                request_id: request_id.clone(),
            };
        }
        let tool_use_id = unwrapped
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let _ = self.event_tx.send(ProviderRuntimeEvent::RequestOpened {
            thread_id: self.thread_id.clone(),
            turn_id,
            request_id: request_id.clone(),
            request_kind: "plan".into(),
            payload,
            tool_use_id,
            subagent_id: None,
        });
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread_id.clone(),
                status: SessionStatus::WaitingApproval { request_id },
            });
    }

    async fn handle_notification(self: &Arc<Self>, notification: Notification) {
        match notification.method.as_str() {
            "session/update" => self.handle_session_update(notification.params).await,
            "x.ai/session/prompt_complete" | "_x.ai/session/prompt_complete"
                if self.dialect.is_grok() =>
            {
                self.record_xai_prompt_completion(notification.params).await;
            }
            "x.ai/session/update"
            | "_x.ai/session/update"
            | "x.ai/session_notification"
            | "_x.ai/session_notification"
                if self.dialect.is_grok() =>
            {
                // session/update also carries historical replay. Only live
                // compaction notifications may change the activity indicator.
                if notification.method.ends_with("/session_notification") {
                    if let Some(active) = xai_compaction_activity(
                        &notification.params,
                        &self.provider_session_id.0,
                    ) {
                        let _ = self.event_tx.send(ProviderRuntimeEvent::ContextCompactionChanged {
                            thread_id: self.thread_id.clone(),
                            active,
                        });
                    }
                }
                self.handle_xai_session_update(notification.params).await;
            }
            "x.ai/models/update" | "_x.ai/models/update" if self.dialect.is_grok() => {
                let mut state = self.state.lock().await;
                if let Some(model) = current_model_id(&notification.params) {
                    state.model = Some(model);
                }
                replace_grok_model_catalog(&mut state.grok_model_efforts, &notification.params);
            }
            "cursor/update_todos" if self.dialect == AcpDialect::Cursor => {
                if let Some(tasks) = tasks_from_value(&notification.params) {
                    let _ = self.event_tx.send(ProviderRuntimeEvent::TasksUpdated {
                        thread_id: self.thread_id.clone(),
                        tasks,
                    });
                }
            }
            // Cursor currently uses these for richer UI. They do not affect
            // transcript correctness; keep them observable until Codemux has
            // dedicated surfaces.
            "cursor/task" | "cursor/generate_image" if self.dialect == AcpDialect::Cursor => self
                .warn(
                    format!(
                        "Cursor ACP extension notification `{}` is not rendered yet",
                        notification.method
                    ),
                    Some(notification.params),
                ),
            // xAI extensions are explicitly forward-compatible. New model
            // catalogue notifications must never break a running session.
            method
                if self.dialect.is_grok()
                    && (method.starts_with("x.ai/") || method.starts_with("_x.ai/")) => {}
            _ => self.warn(
                format!(
                    "Unknown {} ACP notification `{}`",
                    self.dialect.label(),
                    notification.method
                ),
                Some(notification.params),
            ),
        }
    }

    async fn handle_session_update(self: &Arc<Self>, params: Value) {
        let update = params.get("update").unwrap_or(&params);
        let kind = update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .or_else(|| {
                if self.dialect.is_grok() {
                    update
                        .get("session_update")
                        .or_else(|| update.get("type"))
                        .and_then(Value::as_str)
                } else {
                    None
                }
            })
            .unwrap_or_default();
        // Every ACP dialect announces its command catalogue this way, and the
        // snapshot is session-scoped rather than turn-scoped — so it has to be
        // taken before the active-turn check below drops replay frames.
        if is_available_commands_update(&params) {
            self.record_commands(&params).await;
            self.slash_command_cache
                .replace_from_value(self.dialect, &self.cwd, &params)
                .await;
            return;
        }
        if kind == "usage_update" && self.dialect.is_antigravity() {
            // Antigravity reports live context occupancy, including outside
            // a prompt. Child sessions have their own context windows.
            if params.get("sessionId").and_then(Value::as_str)
                != Some(self.provider_session_id.0.as_str())
            {
                return;
            }
            let (Some(used_tokens), Some(size)) = (
                update.get("used").and_then(Value::as_u64),
                update.get("size").and_then(Value::as_u64).filter(|size| *size > 0),
            ) else {
                return;
            };
            let usage = {
                let mut state = self.state.lock().await;
                state.context.observe_max_tokens(Some(size));
                state
                    .context
                    .snapshot_for_reported_occupancy(used_tokens, None, None)
            };
            if let Some(usage) = usage {
                let _ = self.event_tx.send(ProviderRuntimeEvent::ContextUsageUpdated {
                    thread_id: self.thread_id.clone(),
                    usage,
                });
            }
            return;
        }
        if kind == "current_mode_update" {
            let mode = update
                .get("currentModeId")
                .or_else(|| update.get("modeId"))
                .and_then(Value::as_str)
                .map(str::to_string);
            if self.dialect.is_antigravity() {
                if let Some(native) = mode {
                    self.apply_antigravity_native_mode(&native).await;
                }
                return;
            }
            // A native Ask turn switches the agent's mode itself and records
            // the restored mode when it ends. Grok's Ask turns leave its mode
            // alone, so its reports still count (the gateway stays at plan).
            if !self.dialect.is_grok() && self.state.lock().await.ask_turn {
                return;
            }
            // Cursor and Grok report their own mode (entering or leaving
            // plan mode, for one). The user's choice still bounds it.
            if let Some(mode) = mode {
                self.state
                    .lock()
                    .await
                    .observe_reported_mode(mode, self.mcp.as_ref());
            }
            return;
        }
        if kind == "config_option_update" && self.dialect.is_antigravity() {
            // The update carries the whole option set: a model switch can
            // change the thinking levels on offer.
            let options = config_options(update);
            let native = antigravity_mode_option(&options)
                .and_then(|option| option.get("currentValue"))
                .and_then(Value::as_str)
                .map(str::to_string);
            if !options.is_empty() {
                self.state.lock().await.config_options = options;
            }
            if let Some(native) = native {
                self.apply_antigravity_native_mode(&native).await;
            }
        } else if kind == "config_option_update"
            && (self.dialect.is_grok() || !self.state.lock().await.ask_turn)
        {
            for option in config_options(update) {
                if option.get("id").and_then(Value::as_str) == Some("mode")
                    || option.get("category").and_then(Value::as_str) == Some("mode")
                {
                    if let Some(mode) = option.get("currentValue").and_then(Value::as_str) {
                        self.state
                            .lock()
                            .await
                            .observe_reported_mode(mode.to_string(), self.mcp.as_ref());
                    }
                }
            }
        }
        let Some(turn_id) = self.state.lock().await.active_turn.clone() else {
            // Session-load replay is already persisted in Codemux. Avoid
            // duplicating it, but don't call a valid replay frame unknown.
            return;
        };
        match kind {
            "agent_message_chunk" | "agent_thought_chunk" => {
                if let Some(text) = update.pointer("/content/text").and_then(Value::as_str) {
                    let delta = if kind == "agent_thought_chunk" {
                        self.state.lock().await.thinking_text.push_str(text);
                        ContentDelta::Thinking { text: text.into() }
                    } else {
                        self.state.lock().await.assistant_text.push_str(text);
                        ContentDelta::Text { text: text.into() }
                    };
                    let _ = self.event_tx.send(ProviderRuntimeEvent::ContentDelta {
                        thread_id: self.thread_id.clone(),
                        turn_id,
                        delta,
                        subagent_id: None,
                    });
                }
            }
            "tool_call" | "tool_call_update" => {
                let id = update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("acp-tool");
                let outcome = tool_call_outcome(update.get("status").and_then(Value::as_str));
                let mut shell = if self.dialect.is_antigravity() {
                    let mut state = self.state.lock().await;
                    if state.active_turn.as_ref() != Some(&turn_id) {
                        return;
                    }
                    state.antigravity_shell_calls.observe(id, update, outcome.is_some())
                } else {
                    None
                };
                let tool_use = match &mut shell {
                    Some(shell) => shell.input.take().map(|input| ("Bash", input)),
                    None if kind == "tool_call" => {
                        let name = update
                            .get("kind")
                            .or_else(|| update.get("title"))
                            .and_then(Value::as_str)
                            .unwrap_or("tool");
                        let input = update
                            .get("rawInput")
                            .cloned()
                            .unwrap_or_else(|| update.clone());
                        Some((name, input))
                    }
                    None => None,
                };
                if let Some((name, input)) = tool_use {
                    self.emit_tool_use(turn_id.clone(), id, name, input);
                }
                if let Some(is_error) = outcome {
                    if kind == "tool_call" && shell.is_none() {
                        return;
                    }
                    let raw_output = update
                        .get("rawOutput")
                        .filter(|value| shell.is_none() || !value.is_null());
                    let (content, command_failed) = shell
                        .and_then(|shell| shell.result)
                        .unwrap_or_else(|| {
                            let content = raw_output
                                .or_else(|| update.get("content"))
                                .cloned()
                                .unwrap_or(Value::Null);
                            (content, false)
                        });
                    let _ = self.event_tx.send(ProviderRuntimeEvent::ItemCompleted {
                        thread_id: self.thread_id.clone(),
                        turn_id,
                        item: CompletedItem::ToolResult {
                            tool_use_id: id.into(),
                            content,
                            is_error: is_error || command_failed,
                        },
                        subagent_id: None,
                    });
                }
            }
            "plan" => {
                if let Some(tasks) = tasks_from_value(update) {
                    let _ = self.event_tx.send(ProviderRuntimeEvent::TasksUpdated {
                        thread_id: self.thread_id.clone(),
                        tasks,
                    });
                }
            }
            "usage_update" => self.handle_usage_update(update).await,
            "config_option_update" | "current_mode_update" => {}
            "current_model_update" => {
                if let Some(model) = current_model_id(update).or_else(|| {
                    update
                        .get("modelId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                }) {
                    self.state.lock().await.model = Some(model);
                }
            }
            _ => self.warn(
                format!(
                    "Unknown {} ACP session update `{kind}`",
                    self.dialect.label()
                ),
                Some(update.clone()),
            ),
        }
    }

    /// Feed Cursor's `usage_update` into the shared usage surfaces.
    ///
    /// The extension's payload shape is not documented, so every field is
    /// resolved through a tolerant alias list and a frame that carries no
    /// recognizable token counts is skipped rather than guessed at. Like
    /// Codex, the report is treated as a running total for the session, so
    /// the ledger receives the delta since the last observation.
    async fn handle_usage_update(&self, update: &Value) {
        let Some(totals) = usage_totals_from_value(update) else {
            return;
        };
        let (delta, model, context_events) = {
            let mut state = self.state.lock().await;
            let previous = state.usage_totals;
            state.usage_totals = totals;
            let delta = totals.delta_since(&previous);
            state
                .context
                .observe_max_tokens(context_window_from_value(update));
            // Cursor's report is cumulative for the session, which is
            // exactly what the lifetime accumulator wants.
            state.context.observe_lifetime_total(totals.total_tokens());
            // Occupancy is the LATEST request, never the session total:
            // `cache_read` re-counts the whole context on every request,
            // so summing it across the session would make the meter climb
            // monotonically and peg at the window. The per-frame delta is
            // one request's token count — the same quantity Codex reads
            // off its `last` breakdown.
            let events = state.context.events(
                &self.thread_id,
                delta.total_tokens(),
                None,
                // Cursor manages its own context window and exposes no
                // Codemux-side toggle for it.
                Some(true),
            );
            (delta, state.model.clone(), events)
        };
        for event in context_events {
            let _ = self.event_tx.send(event);
        }
        if !delta.is_empty() {
            let cost_usd = pricing::cost_for(
                model.as_deref(),
                delta.input,
                delta.output,
                delta.cache_read,
                delta.cache_write,
            );
            let _ = self.event_tx.send(ProviderRuntimeEvent::UsageRecorded {
                thread_id: self.thread_id.clone(),
                provider: self.dialect.provider(),
                model,
                subagent: false,
                input_tokens: delta.input,
                output_tokens: delta.output,
                cache_read_tokens: delta.cache_read,
                cache_write_tokens: delta.cache_write,
                // Cursor reports no reasoning split.
                reasoning_tokens: 0,
                cost_usd,
                // No rate catalogue — a priced Cursor row is always the
                // static table's estimate.
                cost_source: cost_usd.map(|_| CostSource::Table),
                cache_write_ttl: None,
            });
        }
    }

    /// Record Grok's authoritative per-prompt bill and refresh the context
    /// snapshot from the response's last-call occupancy. `PromptUsage`
    /// includes child-agent work; Grok does not expose a stable per-child
    /// split here, so the complete aggregate is kept on the parent turn.
    async fn record_grok_turn_usage(
        &self,
        usage: Option<GrokPromptUsage>,
        live_tokens: Option<u64>,
    ) {
        let (model, context_events) = {
            let mut state = self.state.lock().await;
            if let Some(usage) = usage {
                state.context.add_processed(usage.tokens.total_tokens());
            }
            let used_tokens = live_tokens.unwrap_or_else(|| state.context.last_live_used());
            let events = state
                .context
                .events(&self.thread_id, used_tokens, None, Some(true));
            (state.model.clone(), events)
        };
        for event in context_events {
            let _ = self.event_tx.send(event);
        }

        let Some(usage) = usage.filter(|usage| !usage.tokens.is_empty()) else {
            return;
        };
        // Grok's wire bill is model-aware and authoritative. In particular,
        // `costUsdTicks` is scrubbed for partial/incomplete usage; estimating
        // that under-counted bill with a static table would turn "unknown"
        // into a deceptively precise value.
        let cost_usd = usage.cost_usd;
        let cost_source = cost_usd.map(|_| CostSource::Provider);
        let _ = self.event_tx.send(ProviderRuntimeEvent::UsageRecorded {
            thread_id: self.thread_id.clone(),
            provider: ProviderKind::Grok,
            model,
            subagent: false,
            input_tokens: usage.tokens.input,
            output_tokens: usage.tokens.output,
            cache_read_tokens: usage.tokens.cache_read,
            cache_write_tokens: usage.tokens.cache_write,
            reasoning_tokens: usage.reasoning,
            cost_usd,
            cost_source,
            cache_write_ttl: None,
        });
    }

    fn warn(&self, message: String, original_payload: Option<Value>) {
        let _ = self.event_tx.send(ProviderRuntimeEvent::RuntimeWarning {
            thread_id: Some(self.thread_id.clone()),
            message,
            original_payload,
        });
    }

    pub async fn shutdown(&self) {
        if let Some(mcp) = &self.mcp {
            mcp.session.authority.revoke();
        }
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        let (queued, selected) = {
            let mut state = self.state.lock().await;
            state.status = SessionStatus::Closed;
            let selected = state.selected_queued.take();
            if let Some(selected) = &selected { selected.cancel(); }
            (state.queued.drain(..).map(|queued| queued.id).collect::<Vec<_>>(), selected)
        };
        for queued_id in queued {
            let _ = self
                .event_tx
                .send(ProviderRuntimeEvent::QueuedTurnCancelled {
                    thread_id: self.thread_id.clone(),
                    queued_id,
                });
        }
        let _ = self
            .child
            .notify(
                "session/cancel",
                json!({ "sessionId": self.provider_session_id.0 }),
            )
            .await;
        let _ = self.child.shutdown().await;
        let tasks = self.tasks.lock().await.drain(..).collect::<Vec<_>>();
        for task in &tasks { task.abort(); }
        // Observe abort completion before cleaning a retained checkpoint so
        // the old preparation cannot overwrite the cleanup after Stop.
        for task in tasks { let _ = task.await; }
        if let Some(selected) = selected { selected.abort_checkpoint().await; }
        let cleanup = self.queue_cleanup_tasks.lock().unwrap().drain(..).collect::<Vec<_>>();
        for task in cleanup { let _ = task.await; }
    }
}

impl AcpUsageTotals {
    /// Every token in the record, summed.
    ///
    /// On a cumulative report this is the session's lifetime total; on a
    /// per-frame delta it is one request's token count — which, because
    /// Cursor re-reads the whole context from cache each request, is what
    /// currently occupies the context window.
    fn total_tokens(&self) -> u64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    /// Field-wise increase since `previous`. A total that moved backwards
    /// (session reset) contributes nothing rather than a negative row.
    fn delta_since(&self, previous: &Self) -> Self {
        Self {
            input: self.input.saturating_sub(previous.input),
            output: self.output.saturating_sub(previous.output),
            cache_read: self.cache_read.saturating_sub(previous.cache_read),
            cache_write: self.cache_write.saturating_sub(previous.cache_write),
        }
    }

    fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// First `u64` found under any of `keys`, at the top level or nested one
/// level under a `usage`-ish container.
fn usage_number(value: &Value, keys: &[&str]) -> Option<u64> {
    let containers = [
        Some(value),
        value.get("usage"),
        value.get("tokenUsage"),
        value.get("token_usage"),
    ];
    containers.into_iter().flatten().find_map(|container| {
        keys.iter()
            .find_map(|key| container.get(*key).and_then(Value::as_u64))
    })
}

fn grok_prompt_usage_container(value: &Value) -> Option<&Value> {
    value
        .pointer("/_meta/usage")
        .or_else(|| value.get("usage"))
        .or_else(|| value.get("promptUsage"))
        .or_else(|| value.get("prompt_usage"))
        .or_else(|| value.pointer("/data/promptUsage"))
        .or_else(|| value.pointer("/data/prompt_usage"))
        .or_else(|| {
            value
                .get("inputTokens")
                .or_else(|| value.get("input_tokens"))
                .map(|_| value)
        })
}

/// Parse Grok's official `PromptUsage` and normalize its overlapping input
/// figure into Codemux's four disjoint buckets. ACP `inputTokens` includes
/// cache reads and cache creations; both are subtracted from fresh input.
fn grok_prompt_usage_from_value(value: &Value) -> Option<GrokPromptUsage> {
    let usage = grok_prompt_usage_container(value)?;
    let full_input = usage_number(usage, &["inputTokens", "input_tokens"]);
    let output = usage_number(usage, &["outputTokens", "output_tokens"]);
    let cache_read = usage_number(
        usage,
        &[
            "cachedReadTokens",
            "cached_read_tokens",
            "cacheReadInputTokens",
            "cache_read_input_tokens",
        ],
    )
    .unwrap_or(0);
    let cache_write = usage_number(
        usage,
        &[
            "cacheCreationTokens",
            "cache_creation_tokens",
            "cacheCreationInputTokens",
            "cache_creation_input_tokens",
        ],
    )
    .unwrap_or(0);
    if full_input.is_none() && output.is_none() && cache_read == 0 && cache_write == 0 {
        return None;
    }

    let incomplete = usage
        .get("usageIsIncomplete")
        .or_else(|| usage.get("usage_is_incomplete"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let cost_partial = usage
        .get("costIsPartial")
        .or_else(|| usage.get("cost_is_partial"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let cost_usd = (!incomplete && !cost_partial)
        .then(|| {
            usage
                .get("costUsdTicks")
                .or_else(|| usage.get("cost_usd_ticks"))
                .and_then(|ticks| ticks.as_i64().or_else(|| ticks.as_u64()?.try_into().ok()))
                .filter(|ticks| *ticks >= 0)
                .map(|ticks| ticks as f64 / 10_000_000_000.0)
        })
        .flatten();

    let full_input = full_input.unwrap_or(0);
    Some(GrokPromptUsage {
        tokens: AcpUsageTotals {
            input: full_input
                .saturating_sub(cache_read)
                .saturating_sub(cache_write),
            output: output.unwrap_or(0),
            cache_read,
            cache_write,
        },
        reasoning: usage_number(usage, &["reasoningTokens", "reasoning_tokens"]).unwrap_or(0),
        num_turns: usage_number(usage, &["numTurns", "num_turns"])
            .unwrap_or(0)
            .min(u64::from(u32::MAX)) as u32,
        api_duration_ms: usage_number(usage, &["apiDurationMs", "api_duration_ms"]).unwrap_or(0),
        cost_usd,
    })
}

/// Grok's xAI session envelope and standard prompt response expose current
/// context occupancy at `_meta.totalTokens`. Keep it distinct from
/// `usage.totalTokens`, which is an aggregate bill across model calls.
fn xai_live_total_tokens(value: &Value) -> Option<u64> {
    value
        .pointer("/_meta/totalTokens")
        .or_else(|| value.pointer("/_meta/total_tokens"))
        .and_then(Value::as_u64)
        .filter(|tokens| *tokens > 0)
}

/// Parse a `usage_update` payload into cumulative token totals, or `None`
/// when the frame carries nothing recognizable. Deliberately tolerant:
/// the extension is undocumented and a shape change must degrade to "no
/// usage reported", never to invented numbers.
fn usage_totals_from_value(value: &Value) -> Option<AcpUsageTotals> {
    let input = usage_number(value, &["inputTokens", "input_tokens", "promptTokens"]);
    let output = usage_number(
        value,
        &["outputTokens", "output_tokens", "completionTokens"],
    );
    let cache_read = usage_number(
        value,
        &[
            "cacheReadTokens",
            "cache_read_tokens",
            "cachedInputTokens",
            "cached_input_tokens",
        ],
    );
    let cache_write = usage_number(
        value,
        &[
            "cacheWriteTokens",
            "cache_write_tokens",
            "cacheCreationInputTokens",
        ],
    );
    if input.is_none() && output.is_none() && cache_read.is_none() && cache_write.is_none() {
        return None;
    }
    Some(AcpUsageTotals {
        input: input.unwrap_or(0),
        output: output.unwrap_or(0),
        cache_read: cache_read.unwrap_or(0),
        cache_write: cache_write.unwrap_or(0),
    })
}

/// The model's context-window size, when the frame states one. Never
/// guessed — the meter renders a bare token count without a denominator.
fn context_window_from_value(value: &Value) -> Option<u64> {
    usage_number(
        value,
        &[
            "contextWindow",
            "context_window",
            "maxTokens",
            "max_tokens",
            "modelContextWindow",
        ],
    )
    .filter(|window| *window > 0)
}

/// Map an ACP `stopReason` onto the closest shared [`TurnStatus`].
fn turn_status_from_result(result: &Value, dialect: AcpDialect) -> TurnStatus {
    match result.get("stopReason").and_then(Value::as_str) {
        Some("error") => TurnStatus::Error {
            subtype: if crate::agent_provider::context_exhaustion::acp(result) {
                crate::agent_provider::events::CONTEXT_EXHAUSTED_SUBTYPE.into()
            } else if crate::agent_provider::usage_limit::is_usage_limit_error(
                &agent_result_message(result).unwrap_or_default(), result,
            ) { "rate_limit".into() } else { format!("{}_acp", dialect.id_prefix()) },
            message: agent_result_message(result)
                .unwrap_or_else(|| format!("{} turn failed", dialect.label())),
        },
        Some("rate_limit") => TurnStatus::Error {
            subtype: "rate_limit".into(),
            message: agent_result_message(result).unwrap_or_else(|| {
                format!("{} was rate limited; try again later", dialect.label())
            }),
        },
        stop_reason => turn_status_from_stop_reason(stop_reason, dialect),
    }
}

fn turn_status_from_rpc_error(error: &RpcChildError, dialect: AcpDialect) -> TurnStatus {
    let detail = match error {
        RpcChildError::RpcError(error) => rpc_error_detail(error),
        _ => None,
    };
    let message = detail.unwrap_or_else(|| error.to_string());
    let payload = match error {
        RpcChildError::RpcError(error) => error.data.as_ref().unwrap_or(&Value::Null),
        _ => &Value::Null,
    };
    let rate_limited = crate::agent_provider::usage_limit::is_usage_limit_error(&message, payload);
    TurnStatus::Error {
        subtype: if crate::agent_provider::context_exhaustion::acp(payload) {
            crate::agent_provider::events::CONTEXT_EXHAUSTED_SUBTYPE.into()
        } else if rate_limited {
            "rate_limit".into()
        } else {
            format!("{}_acp", dialect.id_prefix())
        },
        message,
    }
}

fn rpc_error_detail(error: &RpcError) -> Option<String> {
    let data = error.data.as_ref()?;
    data.as_str()
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .map(str::to_string)
        .or_else(|| {
            data.get("message")
                .or_else(|| data.get("detail"))
                .or_else(|| data.get("agentResult"))
                .or_else(|| data.get("agent_result"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|message| !message.is_empty())
                .map(str::to_string)
        })
}

fn agent_result_message(result: &Value) -> Option<String> {
    let value = result
        .pointer("/_meta/agentResult")
        .or_else(|| result.get("agentResult"))?;
    value
        .as_str()
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .map(str::to_string)
        .or_else(|| {
            value
                .get("message")
                .or_else(|| value.get("detail"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|message| !message.is_empty())
                .map(str::to_string)
        })
}

fn turn_status_from_stop_reason(stop_reason: Option<&str>, dialect: AcpDialect) -> TurnStatus {
    match stop_reason {
        Some("cancelled") => TurnStatus::Error {
            subtype: "interrupted".into(),
            message: format!("{} turn was interrupted", dialect.label()),
        },
        // Both caps are "the runtime stopped this turn short", which is
        // exactly what MaxTurns renders.
        Some("max_tokens" | "max_turn_requests") => TurnStatus::MaxTurns,
        Some("refusal") => TurnStatus::Error {
            subtype: "refusal".into(),
            message: format!("{} declined to continue this turn", dialect.label()),
        },
        _ => TurnStatus::Success,
    }
}

fn normalize_xai_stop_reason(stop_reason: Option<&str>) -> String {
    stop_reason
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .map(|reason| reason.to_ascii_lowercase())
        .unwrap_or_else(|| "end_turn".into())
}

fn xai_string_field(value: &Value, camel: &str, snake: &str) -> Option<String> {
    value
        .get(camel)
        .or_else(|| value.get(snake))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn grok_reasoning_effort(value: &Value) -> Option<String> {
    value
        .pointer("/_meta/modelState/reasoningEffort")
        .or_else(|| value.pointer("/modelState/reasoningEffort"))
        .or_else(|| value.pointer("/_meta/reasoningEffort"))
        .or_else(|| value.get("reasoningEffort"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn xai_model_changed(value: &Value) -> Option<(String, Option<String>)> {
    let update = value.get("update").unwrap_or(value);
    if xai_string_field(update, "sessionUpdate", "type").as_deref() != Some("model_changed") {
        return None;
    }
    let model = xai_string_field(update, "modelId", "model_id")?;
    let effort = xai_string_field(update, "reasoningEffort", "reasoning_effort");
    Some((model, effort))
}

fn xai_completion_value(value: &Value, session_id: &str, prompt_id: &str) -> Option<Value> {
    let stop_reason = xai_string_field(value, "stopReason", "stop_reason")?;
    let mut meta = json!({
        "sessionId": session_id,
        "promptId": prompt_id,
        "requestId": prompt_id
    });
    if let Some(agent_result) = value
        .get("agentResult")
        .or_else(|| value.get("agent_result"))
    {
        meta["agentResult"] = agent_result.clone();
    }
    if let Some(usage) = grok_prompt_usage_container(value) {
        meta["usage"] = usage.clone();
    }
    if let Some(total_tokens) = xai_live_total_tokens(value) {
        meta["totalTokens"] = total_tokens.into();
    }
    Some(json!({
        "stopReason": normalize_xai_stop_reason(Some(&stop_reason)),
        "_meta": meta
    }))
}

/// Grok's live xAI compaction lifecycle is session-scoped, including idle
/// model switches; these events do not carry prompt IDs. Never infer a start
/// from token counts or replayed history.
fn xai_compaction_activity(params: &Value, expected_session_id: &str) -> Option<bool> {
    if params.pointer("/_meta/isReplay").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    // Older ACP transports wrap extension params in an ExtNotification.
    let params = params.get("params").unwrap_or(params);
    if params.pointer("/_meta/isReplay").and_then(Value::as_bool) == Some(true)
        || xai_string_field(params, "sessionId", "session_id").as_deref()
            != Some(expected_session_id)
    {
        return None;
    }
    let update = params.get("update")?;
    match update.get("sessionUpdate").and_then(Value::as_str)? {
        "auto_compact_started" => Some(true),
        "auto_compact_completed" | "auto_compact_failed" | "auto_compact_cancelled" => Some(false),
        _ => None,
    }
}

/// Validate and translate Grok's durable live/replay turn terminal. Both
/// `_x.ai/session_notification` (live) and `_x.ai/session/update` (replay)
/// carry this same envelope. Foreign session/prompt IDs are ignored so a
/// delayed update can never finish a newer Codemux turn.
fn xai_terminal_completion(
    params: &Value,
    expected_session_id: &str,
    expected_prompt_id: &str,
    announced: Option<Value>,
) -> Option<Value> {
    let update = params.get("update").unwrap_or(params);
    if xai_string_field(update, "sessionUpdate", "type").as_deref() != Some("turn_completed") {
        return None;
    }
    let session_id = xai_string_field(params, "sessionId", "session_id")
        .or_else(|| xai_string_field(update, "sessionId", "session_id"))?;
    let prompt_id = xai_string_field(update, "promptId", "prompt_id")
        .or_else(|| xai_string_field(params, "promptId", "prompt_id"))?;
    if session_id != expected_session_id || prompt_id != expected_prompt_id {
        return None;
    }

    let mut completion = xai_completion_value(update, &session_id, &prompt_id)
        .or(announced)
        .unwrap_or_else(|| {
            json!({
                "stopReason": "end_turn",
                "_meta": {
                    "sessionId": session_id,
                    "promptId": prompt_id,
                    "requestId": prompt_id
                }
            })
        });
    if let Some(total_tokens) = xai_live_total_tokens(params) {
        completion["_meta"]["totalTokens"] = total_tokens.into();
    }
    Some(completion)
}

/// Prefer ACP's standard `session/prompt` response while retaining Grok's
/// durable `turn_completed` notification as a compatibility fallback.
///
/// The fallback starts a grace period rather than completing immediately:
/// current Grok builds can emit their durable lifecycle event while the
/// standard RPC response is still being finalized. Keeping this arbitration
/// independent from the subprocess makes the ordering contract directly
/// testable and leaves [`AcpSession::send_prompt`] responsible for cancellation
/// and acceptance settlement.
async fn prefer_standard_prompt_response<R, F>(
    request: R,
    fallback: F,
    fallback_grace: Duration,
) -> Result<Value, RpcChildError>
where
    R: std::future::Future<Output = Result<Value, RpcChildError>>,
    F: std::future::Future<Output = Option<Value>>,
{
    tokio::pin!(request);
    tokio::pin!(fallback);

    let completion = tokio::select! {
        biased;
        response = &mut request => return response,
        completion = &mut fallback => completion,
    };
    let Some(completion) = completion else {
        // Cursor and a closed Grok fallback channel both use the standard
        // response exclusively.
        return request.await;
    };

    tokio::select! {
        biased;
        response = &mut request => response,
        () = tokio::time::sleep(fallback_grace) => Ok(completion),
    }
}

/// The JSON-RPC response body for `pending` under `decision`.
fn pending_response(pending: &PendingRequest, decision: &ApprovalDecision) -> Value {
    match pending {
        PendingRequest::Permission { options, .. } => {
            json!({ "outcome": permission_outcome(options, decision) })
        }
        PendingRequest::UserInput {
            questions,
            dialect: UserInputDialect::Cursor,
            ..
        } => cursor_question_response(questions, decision),
        PendingRequest::UserInput {
            questions,
            dialect: UserInputDialect::XAi,
            ..
        } => xai_question_response(questions, decision),
        PendingRequest::UserInput {
            questions,
            dialect: UserInputDialect::Antigravity,
            ..
        } => antigravity_question_response(questions, decision),
        PendingRequest::Plan {
            dialect: PlanRequestDialect::Cursor,
            ..
        } => cursor_plan_response(decision),
        PendingRequest::Plan {
            dialect: PlanRequestDialect::XAi,
            ..
        } => xai_plan_response(decision),
    }
}

fn pending_rpc_id(pending: PendingRequest) -> Value {
    match pending {
        PendingRequest::Permission { rpc_id, .. }
        | PendingRequest::UserInput { rpc_id, .. }
        | PendingRequest::Plan { rpc_id, .. } => rpc_id,
    }
}

fn build_prompt(input: &SendTurnInput) -> Vec<Value> {
    let mut prompt = vec![json!({ "type": "text", "text": input.text })];
    prompt.extend(input.images.iter().map(|image| {
        json!({
            "type": "image",
            "data": base64::engine::general_purpose::STANDARD.encode(&image.data),
            "mimeType": image.media_type
        })
    }));
    prompt
}

fn resume_session_id(value: &Value) -> Option<String> {
    value
        .get("sessionId")
        .or_else(|| value.get("session_id"))
        .or_else(|| value.get("resume"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn new_session_setup(
    response: Value,
    dialect: AcpDialect,
) -> Result<(Value, String), ProviderError> {
    let provider_session_id = session_id(&response).ok_or_else(|| ProviderError::RpcError {
        message: format!("{} ACP session/new returned no sessionId", dialect.label()),
    })?;
    Ok((response, provider_session_id))
}

fn loaded_session_setup(response: Value, requested_session_id: String) -> (Value, String) {
    (response, requested_session_id)
}

/// Antigravity's session mode for a Codemux permission mode. Its ACP server
/// offers `default`, `accept-edits`, `auto` and `plan` and has no mode that
/// skips approval, so Full access keeps `default` and Codemux answers each
/// permission request itself (see `handle_permission_request`).
fn antigravity_native_mode(mode: &str) -> &'static str {
    match mode {
        "plan" => "plan",
        _ => "default",
    }
}

/// Antigravity's session-mode option. Matched exactly: a looser name match
/// would also hit the `Model` option.
fn antigravity_mode_option(options: &[Value]) -> Option<&Value> {
    options.iter().find(|option| {
        option.get("id").and_then(Value::as_str) == Some("mode")
            || option.get("category").and_then(Value::as_str) == Some("mode")
    })
}

/// The native mode Antigravity must be switched to for the chat's `mode`,
/// or `None` when `native` already fits. Full access accepts any native mode.
/// Ask first allows `default` and the narrower `plan`, never `accept-edits`
/// or `auto`, which run edits (and some commands) without asking. Plan stays
/// in `plan` until the user leaves it, as the Plan pill shows.
fn antigravity_required_mode(native: &str, mode: &str) -> Option<&'static str> {
    match mode {
        "agent" => None,
        "plan" => (native != "plan").then_some("plan"),
        _ => (!matches!(native, "default" | "plan")).then_some("default"),
    }
}

fn base_model_id(model: &str) -> &str {
    model.split_once('[').map_or(model, |(base, _)| base).trim()
}

/// Reconcile preferences saved by an older Codemux session against Grok's
/// initialize-time catalogue. A non-empty catalogue is authoritative for
/// removals; an empty one remains permissive for older/future ACP builds that
/// do not expose the extension.
fn reconcile_grok_startup_config(
    catalog: &GrokModelEffortCatalog,
    provider_default: Option<&str>,
    requested_model: Option<&str>,
    requested_effort: Option<&str>,
) -> (Option<String>, Option<String>) {
    let requested_model = requested_model
        .map(base_model_id)
        .filter(|model| !model.is_empty() && *model != "default");
    let provider_default = provider_default
        .map(str::trim)
        .filter(|model| !model.is_empty());
    let model = match requested_model {
        Some(model) if catalog.is_empty() || catalog.contains_key(model) => Some(model.to_string()),
        Some(_) => provider_default
            .filter(|model| catalog.contains_key(*model))
            .map(str::to_string),
        // With no explicit preference, keep `session/new` model-free so a
        // resumed session retains its provider-owned model selection.
        None => None,
    };
    let effort = model
        .as_deref()
        .and_then(|model| reconcile_grok_effort(catalog, model, requested_effort));
    (model, effort)
}

fn reconcile_grok_effort(
    catalog: &GrokModelEffortCatalog,
    model: &str,
    requested: Option<&str>,
) -> Option<String> {
    let requested = requested.map(str::trim).filter(|value| !value.is_empty())?;
    match catalog.get(model) {
        Some(Some(supported)) if !supported.contains(requested) => None,
        // Missing metadata is deliberately permissive: model and effort ids
        // are provider-owned and future values must work without a release.
        _ => Some(requested.to_string()),
    }
}

/// `x.ai/models/update` is a full SessionModelState snapshot. Replace a
/// non-empty catalogue instead of merging it, otherwise retired models remain
/// selectable forever. An empty/unrecognized payload is ignored for forward
/// compatibility rather than erasing the last authoritative state.
fn replace_grok_model_catalog(catalog: &mut GrokModelEffortCatalog, update: &Value) -> bool {
    let replacement = grok_model_effort_catalog(update);
    if replacement.is_empty() {
        return false;
    }
    *catalog = replacement;
    true
}

fn cursor_questions(params: &Value) -> (Vec<AcpQuestion>, Value) {
    let header = params
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Question");
    let Some(raw_questions) = params.get("questions").and_then(Value::as_array) else {
        return (vec![], json!({ "questions": [] }));
    };

    let mut questions = Vec::new();
    let mut ui_questions = Vec::new();
    for raw in raw_questions {
        let Some(id) = raw
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let Some(prompt) = raw
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let options = raw
            .get("options")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|option| {
                let id = option
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty())?;
                let label = option
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|label| !label.is_empty())?;
                Some(AcpQuestionOption {
                    id: id.to_string(),
                    label: label.to_string(),
                })
            })
            .collect::<Vec<_>>();
        questions.push(AcpQuestion {
            id: id.to_string(),
            prompt: prompt.to_string(),
            options: options.clone(),
        });
        ui_questions.push(json!({
            "header": header,
            "question": prompt,
            "multiSelect": raw.get("allowMultiple").and_then(Value::as_bool).unwrap_or(false),
            // Cursor's extension is deliberately multiple-choice only. The
            // shared Claude questionnaire otherwise adds a free-text row that
            // cannot be represented by CursorAskQuestionResponse.
            "allowOther": false,
            "options": options.into_iter().map(|option| json!({
                "label": option.label,
                "description": ""
            })).collect::<Vec<_>>(),
        }));
    }
    (questions, json!({ "questions": ui_questions }))
}

fn xai_questions(params: &Value) -> (Vec<AcpQuestion>, Value) {
    let params = params.get("params").unwrap_or(params);
    let Some(raw_questions) = params.get("questions").and_then(Value::as_array) else {
        return (vec![], json!({ "questions": [] }));
    };
    let mut questions = Vec::new();
    let mut ui_questions = Vec::new();
    for raw in raw_questions {
        let Some(prompt) = raw
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let id = raw
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(prompt);
        let raw_options = raw
            .get("options")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut options = raw_options
            .iter()
            .filter_map(|option| {
                let label = option
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|label| !label.is_empty())?;
                let id = option
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .unwrap_or(label);
                Some(AcpQuestionOption {
                    id: id.to_string(),
                    label: label.to_string(),
                })
            })
            .collect::<Vec<_>>();
        if options.is_empty() {
            options.push(AcpQuestionOption {
                id: "OK".into(),
                label: "OK".into(),
            });
        }
        let ui_options = options
            .iter()
            .map(|option| {
                let description = raw_options
                    .iter()
                    .find(|raw| {
                        raw.get("label").and_then(Value::as_str) == Some(option.label.as_str())
                    })
                    .and_then(|raw| raw.get("description"))
                    .and_then(Value::as_str)
                    .unwrap_or(option.label.as_str());
                json!({
                    "label": option.label,
                    "description": description
                })
            })
            .collect::<Vec<_>>();
        questions.push(AcpQuestion {
            id: id.to_string(),
            prompt: prompt.to_string(),
            options,
        });
        ui_questions.push(json!({
            "id": id,
            "header": "Question",
            "question": prompt,
            "multiSelect": raw.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
            "allowOther": true,
            "options": ui_options
        }));
    }
    (questions, json!({ "questions": ui_questions }))
}

fn antigravity_offers_allow_once(params: &Value) -> bool {
    params
        .get("options")
        .and_then(Value::as_array)
        .is_some_and(|options| select_permission_option(options, &["allow_once"]).is_some())
}

/// An Antigravity question asked through `session/request_permission`: its
/// tool call id starts with `interaction_` and each option is one answer.
/// Malformed forms (no options, blank or duplicate ids) fall back to the
/// ordinary approval path, which can only cancel them.
fn antigravity_question(params: &Value) -> Option<(Vec<AcpQuestion>, Value)> {
    let tool_call = params.get("toolCall")?;
    let id = tool_call
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|id| id.starts_with("interaction_"))?;
    let prompt = tool_call
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or("Choose an option.");
    let mut options = Vec::new();
    for option in params.get("options")?.as_array()? {
        let option_id = option
            .get("optionId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())?;
        if options.iter().any(|known: &AcpQuestionOption| known.id == option_id) {
            return None;
        }
        let label = option
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(option_id);
        options.push(AcpQuestionOption {
            id: option_id.to_string(),
            label: label.to_string(),
        });
    }
    if options.is_empty() {
        return None;
    }
    let payload = json!({ "questions": [{
        "id": id,
        "header": "Question",
        "question": prompt,
        "multiSelect": false,
        // The answer must be one of the advertised option ids.
        "allowOther": false,
        "options": options.iter().map(|option| json!({
            "label": option.label,
            "description": ""
        })).collect::<Vec<_>>(),
    }]});
    Some((
        vec![AcpQuestion {
            id: id.to_string(),
            prompt: prompt.to_string(),
            options,
        }],
        payload,
    ))
}

fn antigravity_question_response(questions: &[AcpQuestion], decision: &ApprovalDecision) -> Value {
    let cancelled = json!({ "outcome": { "outcome": "cancelled" } });
    let (
        Some(question),
        ApprovalDecision::Allow {
            updated_input: Some(input),
            ..
        },
    ) = (questions.first(), decision)
    else {
        return cancelled;
    };
    let answer = input
        .pointer("/answers")
        .and_then(|answers| answers.get(&question.id).or_else(|| answers.get(&question.prompt)))
        .and_then(Value::as_str)
        .map(str::trim);
    let option = answer.and_then(|answer| {
        question
            .options
            .iter()
            .find(|option| option.id == answer)
            .or_else(|| {
                let mut matches = question.options.iter().filter(|option| option.label == answer);
                matches.next().filter(|_| matches.next().is_none())
            })
    });
    match option {
        Some(option) => json!({ "outcome": { "outcome": "selected", "optionId": option.id } }),
        None => cancelled,
    }
}

fn cursor_question_response(questions: &[AcpQuestion], decision: &ApprovalDecision) -> Value {
    match decision {
        ApprovalDecision::Allow { .. } => json!({
            "outcome": {
                "outcome": "answered",
                "answers": cursor_question_answers(questions, decision)
            }
        }),
        ApprovalDecision::Deny { message } => json!({
            "outcome": {
                "outcome": "skipped",
                "reason": message
            }
        }),
        ApprovalDecision::AllowForSession
        | ApprovalDecision::Cancel
        | ApprovalDecision::ProviderOption { .. } => {
            json!({ "outcome": { "outcome": "cancelled" } })
        }
    }
}

fn xai_question_response(questions: &[AcpQuestion], decision: &ApprovalDecision) -> Value {
    let ApprovalDecision::Allow {
        updated_input: Some(input),
        ..
    } = decision
    else {
        return json!({ "outcome": "cancelled" });
    };
    let Some(raw_answers) = input.get("answers").and_then(Value::as_object) else {
        return json!({ "outcome": "cancelled" });
    };
    let mut answers = serde_json::Map::new();
    let mut annotations = serde_json::Map::new();
    for question in questions {
        let Some(answer) = raw_answers
            .get(&question.id)
            .or_else(|| raw_answers.get(&question.prompt))
        else {
            continue;
        };
        let mut labels = Vec::new();
        let mut notes = Vec::new();
        let values = if let Some(choices) = answer.as_array() {
            // Choices given one by one are taken whole, never split, so a
            // label holding a comma stays one choice.
            choices
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>()
        } else if let Some(answer) = answer.as_str() {
            let exact = question.options.iter().find(|option| {
                option.id.eq_ignore_ascii_case(answer.trim())
                    || option.label.eq_ignore_ascii_case(answer.trim())
            });
            exact.map_or_else(
                || {
                    answer
                        .split(',')
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .collect::<Vec<_>>()
                },
                |_| vec![answer.trim()],
            )
        } else {
            continue;
        };
        for value in values {
            if let Some(option) = question.options.iter().find(|option| {
                option.id.eq_ignore_ascii_case(value) || option.label.eq_ignore_ascii_case(value)
            }) {
                labels.push(Value::String(option.label.clone()));
            } else {
                notes.push(value.to_string());
            }
        }
        if labels.is_empty() && !notes.is_empty() {
            labels.push(Value::String("Other".into()));
        }
        if !labels.is_empty() {
            answers.insert(question.prompt.clone(), Value::Array(labels));
        }
        if !notes.is_empty() {
            annotations.insert(
                question.prompt.clone(),
                json!({ "notes": notes.join("\n") }),
            );
        }
    }
    let mut response = json!({
        "outcome": "accepted",
        "answers": Value::Object(answers)
    });
    if !annotations.is_empty() {
        response["annotations"] = Value::Object(annotations);
    }
    response
}

fn cursor_question_answers(questions: &[AcpQuestion], decision: &ApprovalDecision) -> Vec<Value> {
    let ApprovalDecision::Allow {
        updated_input: Some(input),
        ..
    } = decision
    else {
        return vec![];
    };
    let Some(answers) = input.get("answers").and_then(Value::as_object) else {
        return vec![];
    };
    questions
        .iter()
        .filter_map(|question| {
            let answer = answers
                .get(&question.id)
                .or_else(|| answers.get(&question.prompt))?;
            if let Some(choices) = answer.as_array() {
                // Choices given one by one are matched whole, never split,
                // so a label holding ", " stays one choice.
                let selected_option_ids = choices
                    .iter()
                    .filter_map(Value::as_str)
                    .filter_map(|choice| {
                        question.options.iter().find(|option| {
                            option.id.eq_ignore_ascii_case(choice.trim())
                                || option.label.eq_ignore_ascii_case(choice.trim())
                        })
                    })
                    .map(|option| option.id.clone())
                    .collect::<Vec<_>>();
                return Some(json!({
                    "questionId": question.id,
                    "selectedOptionIds": selected_option_ids
                }));
            }
            let answer = answer.as_str()?;
            let exact = question.options.iter().find(|option| {
                option.id.eq_ignore_ascii_case(answer) || option.label.eq_ignore_ascii_case(answer)
            });
            let selected_option_ids = if let Some(option) = exact {
                vec![option.id.clone()]
            } else {
                let requested = answer
                    .split(", ")
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .collect::<Vec<_>>();
                question
                    .options
                    .iter()
                    .filter(|option| {
                        requested.iter().any(|requested| {
                            option.id.eq_ignore_ascii_case(requested)
                                || option.label.eq_ignore_ascii_case(requested)
                        })
                    })
                    .map(|option| option.id.clone())
                    .collect::<Vec<_>>()
            };
            Some(json!({
                "questionId": question.id,
                "selectedOptionIds": selected_option_ids
            }))
        })
        .collect()
}

fn cursor_plan_response(decision: &ApprovalDecision) -> Value {
    match decision {
        ApprovalDecision::Allow { .. } | ApprovalDecision::AllowForSession => {
            json!({ "outcome": { "outcome": "accepted" } })
        }
        ApprovalDecision::Deny { message } => json!({
            "outcome": {
                "outcome": "rejected",
                "reason": message
            }
        }),
        ApprovalDecision::Cancel | ApprovalDecision::ProviderOption { .. } => {
            json!({ "outcome": { "outcome": "cancelled" } })
        }
    }
}

fn xai_plan_payload(params: &Value) -> Value {
    let mut payload = params.get("params").unwrap_or(params).clone();
    if let Some(object) = payload.as_object_mut() {
        let plan = object
            .get("planContent")
            .or_else(|| object.get("plan"))
            .or_else(|| object.get("input").and_then(|input| input.get("plan")))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|plan| !plan.is_empty())
            .map(str::to_string);
        if let Some(plan) = plan {
            object.insert("plan".into(), Value::String(plan));
        }
    }
    payload
}

fn xai_plan_response(decision: &ApprovalDecision) -> Value {
    match decision {
        ApprovalDecision::Allow { .. } | ApprovalDecision::AllowForSession => {
            json!({ "outcome": "approved" })
        }
        ApprovalDecision::Deny { message } => json!({
            "outcome": "cancelled",
            "feedback": message
        }),
        ApprovalDecision::Cancel | ApprovalDecision::ProviderOption { .. } => {
            json!({ "outcome": "abandoned" })
        }
    }
}

fn permission_outcome(options: &[Value], decision: &ApprovalDecision) -> Value {
    if let ApprovalDecision::ProviderOption { option_id } = decision {
        return if options.iter().any(|option| option["optionId"].as_str() == Some(option_id)) {
            json!({"outcome":"selected","optionId":option_id})
        } else { json!({"outcome":"cancelled"}) };
    }
    let kinds: &[&str] = match decision {
        ApprovalDecision::AllowForSession => &["allow_always", "allow_once"],
        ApprovalDecision::Allow { .. } => &["allow_once", "allow_always"],
        ApprovalDecision::Deny { .. } => &["reject_once", "reject_always"],
        ApprovalDecision::Cancel | ApprovalDecision::ProviderOption { .. } => {
            return json!({ "outcome": "cancelled" })
        }
    };
    select_permission_option(options, kinds)
        .map(|option_id| json!({ "outcome": "selected", "optionId": option_id }))
        .unwrap_or_else(|| json!({ "outcome": "cancelled" }))
}

fn select_permission_option(options: &[Value], kinds: &[&str]) -> Option<String> {
    kinds.iter().find_map(|kind| {
        options.iter().find_map(|option| {
            (option.get("kind").and_then(Value::as_str) == Some(*kind))
                .then(|| {
                    option
                        .get("optionId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .flatten()
        })
    })
}

fn tasks_from_value(value: &Value) -> Option<TasksSnapshot> {
    let todos = value
        .get("todos")
        .or_else(|| value.get("entries"))?
        .as_array()?;
    let tasks = todos
        .iter()
        .enumerate()
        .filter_map(|(index, todo)| {
            let title = todo
                .get("content")
                .or_else(|| todo.get("title"))
                .and_then(Value::as_str)?
                .trim();
            if title.is_empty() {
                return None;
            }
            let status = plan_entry_status(todo.get("status").and_then(Value::as_str));
            Some(TaskSnapshotItem {
                task_id: todo
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("cursor-task-{index}")),
                title: title.into(),
                status,
                detail: None,
                blocked_by: vec![],
            })
        })
        .collect::<Vec<_>>();
    Some(TasksSnapshot {
        explanation: value
            .get("overview")
            .and_then(Value::as_str)
            .map(str::to_string),
        tasks,
    })
}

fn map_spawn_error(error: RpcChildError, dialect: AcpDialect) -> ProviderError {
    match error {
        RpcChildError::SpawnFailed(source) if source.kind() == std::io::ErrorKind::NotFound => {
            ProviderError::NotInstalled {
                provider: dialect.provider(),
                hint: match dialect {
                    AcpDialect::Cursor => {
                        "Install Cursor Agent and ensure `cursor-agent` is on PATH.".into()
                    }
                    AcpDialect::Grok => {
                        "Install the official Grok CLI and ensure `grok` is on PATH.".into()
                    }
                    AcpDialect::Antigravity => ANTIGRAVITY_INSTALL_HINT.into(),
                },
            }
        }
        other => ProviderError::ProcessError {
            message: format!("Could not start {} ACP", dialect.label()),
            source: Some(other.to_string()),
        },
    }
}

/// How to sign in, on this computer or on the named device.
fn auth_hint(dialect: AcpDialect, device: Option<&str>) -> String {
    match (dialect, device) {
        (AcpDialect::Cursor, None) => "Run `cursor-agent login` and try again.".into(),
        (AcpDialect::Cursor, Some(device)) => {
            format!("Run `cursor-agent login` on {device} and try again.")
        }
        (AcpDialect::Grok, None) => {
            "Run `grok login --device-auth` (or set `XAI_API_KEY`) and try again.".into()
        }
        (AcpDialect::Grok, Some(device)) => format!(
            "Run `grok login --device-auth` on {device} (or set `XAI_API_KEY` there) and try again."
        ),
        (AcpDialect::Antigravity, None) => ANTIGRAVITY_SIGN_IN_HINT.into(),
        (AcpDialect::Antigravity, Some(device)) => {
            format!("Run `agy acp --login` on {device} and try again.")
        }
    }
}

/// Shown wherever Codemux finds no `agy` to launch.
pub(crate) const ANTIGRAVITY_INSTALL_HINT: &str =
    "Install the Antigravity CLI and ensure `agy` is on PATH.";
/// Shown wherever Antigravity refuses to start a session for lack of a
/// Google sign-in. `agy acp --login` stores the same credentials the ACP
/// server reads; the interactive `agy` sign-in does too.
pub(crate) const ANTIGRAVITY_SIGN_IN_HINT: &str =
    "Run `agy acp --login` in a terminal to sign in with Google, then try again.";

/// Whether `initialize` advertised `method_id` among its `authMethods`.
pub(crate) fn advertises_auth_method(initialize: &Value, method_id: &str) -> bool {
    initialize
        .get("authMethods")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|method| method.get("id").and_then(Value::as_str) == Some(method_id))
}

/// How to install the agent CLI on a device.
#[cfg(unix)]
fn device_install_hint(dialect: AcpDialect, device: &str) -> String {
    match dialect {
        AcpDialect::Cursor => {
            format!("Install Cursor Agent on {device} and run `cursor-agent login` there")
        }
        AcpDialect::Grok => format!("Install the Grok CLI on {device} and sign in there"),
        AcpDialect::Antigravity => format!(
            "Install the Antigravity CLI on {device} and run `agy acp --login` there"
        ),
    }
}

fn map_auth_error(
    error: RpcChildError,
    dialect: AcpDialect,
    device: Option<&str>,
) -> ProviderError {
    let message = error.to_string();
    // Antigravity has no headless sign-in: every rejected or unfinished
    // `authenticate` (no browser, cancelled, timed out) means "not signed
    // in". Its own message names `agy acp --login` only for this computer.
    let antigravity_sign_in = dialect.is_antigravity()
        && matches!(error, RpcChildError::RpcError(_) | RpcChildError::Timeout { .. });
    if antigravity_sign_in || looks_unauthenticated(&message) {
        ProviderError::NotAuthenticated {
            provider: dialect.provider(),
            hint: auth_hint(dialect, device),
        }
    } else {
        ProviderError::RpcError { message }
    }
}

fn map_rpc_error(error: RpcChildError, dialect: AcpDialect) -> ProviderError {
    match error {
        RpcChildError::Timeout { method, elapsed } => ProviderError::Timeout {
            operation: method,
            elapsed_ms: elapsed.as_millis() as u64,
        },
        RpcChildError::SpawnFailed(_)
        | RpcChildError::ChildExited { .. }
        | RpcChildError::IoError(_)
        | RpcChildError::AlreadyShutdown => ProviderError::ProcessError {
            message: format!("{} ACP process failed", dialect.label()),
            source: Some(error.to_string()),
        },
        other => ProviderError::RpcError {
            message: other.to_string(),
        },
    }
}

fn map_grok_model_error(error: RpcChildError, dialect: AcpDialect) -> ProviderError {
    let incompatible = match &error {
        RpcChildError::RpcError(rpc) => {
            rpc.message.contains("MODEL_SWITCH_INCOMPATIBLE_AGENT")
                || rpc.data.as_ref().is_some_and(|data| {
                    value_contains_text(data, "MODEL_SWITCH_INCOMPATIBLE_AGENT")
                })
        }
        other => other
            .to_string()
            .contains("MODEL_SWITCH_INCOMPATIBLE_AGENT"),
    };
    if incompatible {
        ProviderError::ValidationError {
            message: "grok_model_restart_required: Grok cannot switch between those model families inside this ACP session. Start a new session with the selected model."
                .into(),
        }
    } else {
        map_rpc_error(error, dialect)
    }
}

fn value_contains_text(value: &Value, needle: &str) -> bool {
    match value {
        Value::String(text) => text.contains(needle),
        Value::Array(values) => values
            .iter()
            .any(|value| value_contains_text(value, needle)),
        Value::Object(values) => values
            .iter()
            .any(|(key, value)| key.contains(needle) || value_contains_text(value, needle)),
        _ => false,
    }
}

#[cfg(test)]
#[derive(Debug)]
pub(crate) struct SelectedPrepareTestBarrier {
    pub entered: Notify,
    pub release: tokio::sync::Semaphore,
}
#[cfg(test)]
fn selected_prepare_test_barriers() -> &'static std::sync::Mutex<HashMap<ThreadId, Arc<SelectedPrepareTestBarrier>>> {
    static BARRIERS: std::sync::OnceLock<std::sync::Mutex<HashMap<ThreadId, Arc<SelectedPrepareTestBarrier>>>> = std::sync::OnceLock::new();
    BARRIERS.get_or_init(Default::default)
}
#[cfg(test)]
pub(crate) fn install_selected_prepare_test_barrier(thread: ThreadId) -> Arc<SelectedPrepareTestBarrier> {
    let barrier = Arc::new(SelectedPrepareTestBarrier { entered: Notify::new(), release: tokio::sync::Semaphore::new(0) });
    assert!(selected_prepare_test_barriers().lock().unwrap().insert(thread, barrier.clone()).is_none());
    barrier
}
#[cfg(test)]
async fn selected_prepare_test_schedule(thread: &ThreadId) {
    let barrier = selected_prepare_test_barriers().lock().unwrap().remove(thread);
    if let Some(barrier) = barrier {
        barrier.entered.notify_one();
        barrier.release.acquire().await.unwrap().forget();
    }
}

#[cfg(test)]
#[derive(Debug)]
pub(crate) struct FailedDrainLockedTestBarrier {
    pub entered: Notify,
    pub release: tokio::sync::Semaphore,
    pub drained: std::sync::Mutex<Vec<String>>,
}
#[cfg(test)]
fn failed_drain_locked_test_barriers() -> &'static std::sync::Mutex<HashMap<ThreadId, Arc<FailedDrainLockedTestBarrier>>> {
    static BARRIERS: std::sync::OnceLock<std::sync::Mutex<HashMap<ThreadId, Arc<FailedDrainLockedTestBarrier>>>> = std::sync::OnceLock::new();
    BARRIERS.get_or_init(Default::default)
}
#[cfg(test)]
pub(crate) fn install_failed_drain_locked_test_barrier(thread: ThreadId) -> Arc<FailedDrainLockedTestBarrier> {
    let barrier = Arc::new(FailedDrainLockedTestBarrier {
        entered: Notify::new(), release: tokio::sync::Semaphore::new(0), drained: Default::default(),
    });
    assert!(failed_drain_locked_test_barriers().lock().unwrap().insert(thread, barrier.clone()).is_none());
    barrier
}
#[cfg(test)]
async fn failed_drain_locked_test_schedule(thread: &ThreadId, drained: &[String]) {
    let barrier = failed_drain_locked_test_barriers().lock().unwrap().remove(thread);
    if let Some(barrier) = barrier {
        *barrier.drained.lock().unwrap() = drained.to_vec();
        barrier.entered.notify_one();
        // Hold the already-existing state lock, allowing real Stop to queue
        // its FIFO acquisition. No post-drain cancellation point is added.
        barrier.release.acquire().await.unwrap().forget();
    }
}

/// Holds a chosen session's Antigravity mode commit until a newer native
/// report has been applied, to pin the interleaving a regression test needs.
#[cfg(test)]
pub(crate) mod antigravity_test_gate {
    use super::*;

    static HELD: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

    pub(crate) fn hold_mode_commits_for(thread: &str) {
        *HELD.lock().unwrap() = Some(thread.to_string());
    }

    pub(super) async fn hold_commit(session: &AcpSession, revision: u64) {
        if HELD.lock().unwrap().as_deref() != Some(session.thread_id.0.as_str()) {
            return;
        }
        for _ in 0..400 {
            if session.state.lock().await.antigravity_native_revision != revision {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_s3_acp_explicit_advertised_option_selects_exact_scope() {
        let pending = PendingRequest::Permission {rpc_id:json!(1),options:vec![json!({"kind":"allow_always","optionId":"permit"})]};
        assert_eq!(pending_response(&pending, &ApprovalDecision::ProviderOption {option_id:"permit".into()}),
            json!({"outcome":{"outcome":"selected","optionId":"permit"}}), "exact option must be delivered, not cancelled or substituted");
        // The legacy UI fallback remains its existing separate contract.
        assert_eq!(pending_response(&pending, &ApprovalDecision::Allow {updated_input:None,updated_permissions:None}),
            json!({"outcome":{"outcome":"selected","optionId":"permit"}}));
    }

    #[test]
    fn device_sessions_list_commands_for_the_workspaces_local_folder() {
        let device_cwd = std::path::Path::new("/home/u/.codemux/worktrees/uid-app/feat");
        let local_cwd = std::path::Path::new("/home/me/projects/app");
        assert!(command_discovery_cwd_matches(false, local_cwd, local_cwd));
        assert!(!command_discovery_cwd_matches(false, device_cwd, local_cwd));
        // A workspace moved to a device keeps its local folder in the
        // composer while the session runs in the device's copy.
        assert!(command_discovery_cwd_matches(true, device_cwd, local_cwd));
        assert!(command_discovery_cwd_matches(true, device_cwd, device_cwd));
    }

    #[test]
    fn grok_incompatible_model_marker_is_read_from_structured_error_data() {
        let error = RpcChildError::RpcError(RpcError {
            code: -32603,
            message: "Internal error".into(),
            data: Some(json!({
                "cause": {
                    "code": "MODEL_SWITCH_INCOMPATIBLE_AGENT"
                }
            })),
        });
        let mapped = map_grok_model_error(error, AcpDialect::Grok);
        assert!(matches!(
            mapped,
            ProviderError::ValidationError { message }
                if message.starts_with("grok_model_restart_required:")
        ));
    }

    #[test]
    fn cursor_questions_are_shaped_for_the_shared_questionnaire() {
        let (questions, payload) = cursor_questions(&json!({
            "title": "Choose",
            "questions": [{
                "id": "language",
                "prompt": "Which language?",
                "allowMultiple": false,
                "options": [{"id": "rust", "label": "Rust"}]
            }]
        }));
        assert_eq!(questions[0].id, "language");
        assert_eq!(payload["questions"][0]["header"], "Choose");
        assert_eq!(payload["questions"][0]["question"], "Which language?");
        assert_eq!(payload["questions"][0]["options"][0]["label"], "Rust");
        assert_eq!(payload["questions"][0]["allowOther"], false);
        assert_eq!(questions[0].options[0].id, "rust");
    }

    #[test]
    fn questionnaire_answers_use_cursor_option_ids() {
        let questions = vec![AcpQuestion {
            id: "language".into(),
            prompt: "Which language?".into(),
            options: vec![
                AcpQuestionOption {
                    id: "rust".into(),
                    label: "Rust".into(),
                },
                AcpQuestionOption {
                    id: "typescript".into(),
                    label: "TypeScript".into(),
                },
            ],
        }];
        let decision = ApprovalDecision::Allow {
            updated_input: Some(json!({
                "answers": {"Which language?": "Rust"}
            })),
            updated_permissions: None,
        };
        assert_eq!(
            cursor_question_response(&questions, &decision),
            json!({
                "outcome": {
                    "outcome": "answered",
                    "answers": [{
                        "questionId": "language",
                        "selectedOptionIds": ["rust"]
                    }]
                }
            })
        );
    }

    #[test]
    fn xai_questions_and_answers_use_live_labels_without_hardcoded_choices() {
        let (questions, payload) = xai_questions(&json!({
            "method": "x.ai/ask_user_question",
            "params": {
                "questions": [{
                    "question": "Which scope should Grok use?",
                    "multiSelect": false,
                    "options": [{
                        "id": "workspace",
                        "label": "Workspace",
                        "description": "Use the current workspace"
                    }]
                }]
            }
        }));
        assert_eq!(payload["questions"][0]["allowOther"], true);
        assert_eq!(
            payload["questions"][0]["options"][0]["description"],
            "Use the current workspace"
        );
        let decision = ApprovalDecision::Allow {
            updated_input: Some(json!({
                "answers": {"Which scope should Grok use?": "Workspace"}
            })),
            updated_permissions: None,
        };
        assert_eq!(
            xai_question_response(&questions, &decision),
            json!({
                "outcome": "accepted",
                "answers": {"Which scope should Grok use?": ["Workspace"]}
            })
        );
    }

    #[test]
    fn xai_free_text_answers_are_returned_as_other_annotations() {
        let questions = vec![AcpQuestion {
            id: "scope".into(),
            prompt: "Which scope?".into(),
            options: vec![AcpQuestionOption {
                id: "workspace".into(),
                label: "Workspace".into(),
            }],
        }];
        let decision = ApprovalDecision::Allow {
            updated_input: Some(json!({ "answers": {"scope": "Only src/"} })),
            updated_permissions: None,
        };
        assert_eq!(
            xai_question_response(&questions, &decision),
            json!({
                "outcome": "accepted",
                "answers": {"Which scope?": ["Other"]},
                "annotations": {"Which scope?": {"notes": "Only src/"}}
            })
        );
    }

    #[test]
    fn questionnaire_preserves_single_option_labels_containing_commas() {
        let questions = vec![AcpQuestion {
            id: "stack".into(),
            prompt: "Which stack?".into(),
            options: vec![AcpQuestionOption {
                id: "ts-react".into(),
                label: "TypeScript, React".into(),
            }],
        }];
        let decision = ApprovalDecision::Allow {
            updated_input: Some(json!({
                "answers": {"Which stack?": "TypeScript, React"}
            })),
            updated_permissions: None,
        };
        assert_eq!(
            cursor_question_answers(&questions, &decision),
            vec![json!({
                "questionId": "stack",
                "selectedOptionIds": ["ts-react"]
            })]
        );
    }

    /// Multi-select choices given as a list reach the worker whole: a label
    /// holding a comma is one selection, not split into others.
    #[test]
    fn listed_choices_keep_labels_that_hold_commas() {
        let option = |id: &str, label: &str| AcpQuestionOption { id: id.into(), label: label.into() };
        let questions = vec![AcpQuestion {
            id: "pick".into(),
            prompt: "Which?".into(),
            options: vec![option("ab", "A,B"), option("a", "A"), option("b", "B"), option("c", "C")],
        }];
        let decision = ApprovalDecision::Allow {
            updated_input: Some(json!({ "answers": {"Which?": ["A,B", "C"]} })),
            updated_permissions: None,
        };
        assert_eq!(
            xai_question_response(&questions, &decision),
            json!({ "outcome": "accepted", "answers": {"Which?": ["A,B", "C"]} })
        );
        assert_eq!(
            cursor_question_answers(&questions, &decision),
            vec![json!({ "questionId": "pick", "selectedOptionIds": ["ab", "c"] })]
        );
    }

    #[test]
    fn load_response_reuses_the_requested_session_id() {
        let response = json!({
            "configOptions": [{"id": "model", "currentValue": "grok-4.6"}]
        });
        let (setup, id) = loaded_session_setup(response.clone(), "cursor-session-1".into());
        assert_eq!(setup, response);
        assert_eq!(id, "cursor-session-1");
    }

    #[test]
    fn stop_reasons_map_to_the_closest_shared_turn_status() {
        assert!(matches!(
            turn_status_from_stop_reason(Some("end_turn"), AcpDialect::Cursor),
            TurnStatus::Success
        ));
        assert!(matches!(
            turn_status_from_stop_reason(Some("max_tokens"), AcpDialect::Cursor),
            TurnStatus::MaxTurns
        ));
        // Neither of these is a successful turn, and reporting them as one
        // told the transcript the model had finished its work.
        assert!(matches!(
            turn_status_from_stop_reason(Some("max_turn_requests"), AcpDialect::Cursor),
            TurnStatus::MaxTurns
        ));
        assert!(matches!(
            turn_status_from_stop_reason(Some("refusal"), AcpDialect::Cursor),
            TurnStatus::Error { ref subtype, .. } if subtype == "refusal"
        ));
        assert!(matches!(
            turn_status_from_stop_reason(Some("cancelled"), AcpDialect::Cursor),
            TurnStatus::Error { ref subtype, .. } if subtype == "interrupted"
        ));
        assert!(matches!(
            turn_status_from_result(
                &json!({
                    "stopReason": "error",
                    "_meta": {"agentResult": "upstream unavailable"}
                }),
                AcpDialect::Grok
            ),
            TurnStatus::Error { ref subtype, ref message }
                if subtype == "grok_acp" && message == "upstream unavailable"
        ));
        assert!(matches!(
            turn_status_from_result(
                &json!({"stopReason": "rate_limit"}),
                AcpDialect::Grok
            ),
            TurnStatus::Error { ref subtype, .. } if subtype == "rate_limit"
        ));
        assert!(matches!(
            turn_status_from_rpc_error(
                &RpcChildError::RpcError(RpcError {
                    code: -32603,
                    message: "Internal error".into(),
                    data: Some(json!({"message": "Account credits exhausted"})),
                }),
                AcpDialect::Grok,
            ),
            TurnStatus::Error { ref subtype, ref message }
                if subtype == "grok_acp" && message == "Account credits exhausted"
        ));
        assert!(matches!(
            turn_status_from_rpc_error(
                &RpcChildError::RpcError(RpcError {
                    code: -32603,
                    message: "Internal error".into(),
                    data: Some(json!({"http_status": 429, "message": "Too many requests"})),
                }),
                AcpDialect::Grok,
            ),
            TurnStatus::Error { ref subtype, .. } if subtype == "rate_limit"
        ));
    }

    #[test]
    fn usage_limit_acp_results_preserve_reset_metadata() {
        for dialect in [AcpDialect::Cursor, AcpDialect::Grok] {
            let result = json!({"stopReason":"error", "_meta":{"agentResult":"Usage limit reached",
                "reset_at_ms":1_800_000_000_000_i64}});
            let status = turn_status_from_result(&result, dialect);
            let TurnStatus::Error { subtype, message } = status else { panic!("expected limit"); };
            assert_eq!(subtype, "rate_limit");
            let notice = crate::agent_provider::usage_limit::usage_limit_notice(
                &ThreadId("acp-limit".into()), dialect.provider(), &result, &message,
            ).unwrap();
            assert!(matches!(notice, ProviderRuntimeEvent::UsageLimitReached {
                resets_at_ms: Some(1_800_000_000_000), ..
            }));
        }
    }

    #[test]
    fn context_compaction_xai_lifecycle_is_session_scoped_and_live_only() {
        for (kind, active) in [
            ("auto_compact_started", true),
            ("auto_compact_completed", false),
            ("auto_compact_failed", false),
            ("auto_compact_cancelled", false),
        ] {
            let mut params = json!({
                "sessionId": "parent",
                "update": {"sessionUpdate": kind},
                "_meta": {"eventId": "event-1", "agentTimestampMs": 123}
            });
            assert_eq!(xai_compaction_activity(&params, "parent"), Some(active));
            assert_eq!(xai_compaction_activity(&params, "child"), None);
            let wrapped = json!({"method": "x.ai/session_notification", "params": params});
            assert_eq!(xai_compaction_activity(&wrapped, "parent"), Some(active));
            params["_meta"]["isReplay"] = json!(true);
            assert_eq!(xai_compaction_activity(&params, "parent"), None);
            let replay = json!({"method": "x.ai/session_notification", "params": params});
            assert_eq!(xai_compaction_activity(&replay, "parent"), None);
        }
        for params in [
            json!({"update": {"sessionUpdate": "auto_compact_started"}}),
            json!({"sessionId": "parent", "update": {"sessionUpdate": "memory_flush_started"}}),
            json!({"sessionId": "parent", "update": {"percentage": 100}}),
        ] {
            assert_eq!(xai_compaction_activity(&params, "parent"), None);
        }
    }

    #[test]
    fn exact_xai_live_terminal_requires_matching_session_and_prompt_ids() {
        let terminal = json!({
            "sessionId": "session-1",
            "update": {
                "sessionUpdate": "turn_completed",
                "prompt_id": "prompt-1",
                "stop_reason": "error",
                "agent_result": "upstream unavailable",
                "usage": {
                    "inputTokens": 100,
                    "cachedReadTokens": 40,
                    "outputTokens": 10
                }
            },
            "_meta": {"totalTokens": 77}
        });
        let announced = json!({"stopReason": "end_turn"});
        let completion =
            xai_terminal_completion(&terminal, "session-1", "prompt-1", Some(announced))
                .expect("matching durable terminal");
        assert_eq!(completion["stopReason"], "error");
        assert_eq!(completion["_meta"]["agentResult"], "upstream unavailable");
        assert_eq!(completion["_meta"]["usage"]["inputTokens"], 100);
        assert_eq!(completion["_meta"]["totalTokens"], 77);

        assert!(xai_terminal_completion(&terminal, "other-session", "prompt-1", None).is_none());
        assert!(xai_terminal_completion(&terminal, "session-1", "other-prompt", None).is_none());
        assert!(xai_terminal_completion(
            &json!({
                "sessionId": "session-1",
                "promptId": "prompt-1",
                "stopReason": "end_turn"
            }),
            "session-1",
            "prompt-1",
            None,
        )
        .is_none());
    }

    #[test]
    fn xai_model_changed_captures_the_provider_effective_effort() {
        assert_eq!(
            xai_model_changed(&json!({
                "sessionId": "session-1",
                "update": {
                    "sessionUpdate": "model_changed",
                    "modelId": "grok-4.6",
                    "reasoningEffort": "high"
                }
            })),
            Some(("grok-4.6".into(), Some("high".into())))
        );
        assert_eq!(
            xai_model_changed(&json!({
                "update": {
                    "type": "model_changed",
                    "model_id": "grok-future",
                    "reasoning_effort": "adaptive"
                }
            })),
            Some(("grok-future".into(), Some("adaptive".into())))
        );
    }

    #[tokio::test]
    async fn standard_prompt_response_wins_inside_the_grok_terminal_grace() {
        let (request_tx, request_rx) = oneshot::channel();
        let (fallback_tx, fallback_rx) = oneshot::channel();
        let task = tokio::spawn(prefer_standard_prompt_response(
            async move { request_rx.await.expect("request sender") },
            async move { fallback_rx.await.ok() },
            Duration::from_millis(250),
        ));

        fallback_tx
            .send(json!({"stopReason": "error"}))
            .expect("fallback receiver");
        tokio::task::yield_now().await;
        request_tx
            .send(Ok(json!({"stopReason": "end_turn", "source": "standard"})))
            .expect("request receiver");

        let response = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("arbiter timeout")
            .expect("arbiter task")
            .expect("standard response");
        assert_eq!(response["source"], "standard");
        assert_eq!(response["stopReason"], "end_turn");
    }

    #[tokio::test]
    async fn durable_grok_terminal_completes_when_the_standard_response_is_omitted() {
        let (_request_tx, request_rx) = oneshot::channel();
        let (fallback_tx, fallback_rx) = oneshot::channel();
        let task = tokio::spawn(prefer_standard_prompt_response(
            async move { request_rx.await.expect("request sender remains live") },
            async move { fallback_rx.await.ok() },
            Duration::from_millis(10),
        ));
        fallback_tx
            .send(json!({
                "stopReason": "error",
                "_meta": {
                    "agentResult": "provider detail",
                    "usage": {"inputTokens": 9, "outputTokens": 1}
                }
            }))
            .expect("fallback receiver");

        let response = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("arbiter timeout")
            .expect("arbiter task")
            .expect("durable fallback");
        assert_eq!(response["stopReason"], "error");
        assert_eq!(response["_meta"]["agentResult"], "provider detail");
        assert_eq!(response["_meta"]["usage"]["inputTokens"], 9);
    }

    #[test]
    fn grok_prompt_usage_normalizes_cache_and_preserves_reasoning_and_cost() {
        let usage = grok_prompt_usage_from_value(&json!({
            "stopReason": "end_turn",
            "_meta": {
                "totalTokens": 42_000,
                "usage": {
                    "inputTokens": 10_000,
                    "outputTokens": 800,
                    "totalTokens": 10_800,
                    "cachedReadTokens": 4_000,
                    "cacheCreationTokens": 1_000,
                    "reasoningTokens": 250,
                    "numTurns": 3,
                    "apiDurationMs": 1_234,
                    "costUsdTicks": 2_500_000_000_i64
                }
            }
        }))
        .expect("official PromptUsage");
        assert_eq!(usage.tokens.input, 5_000);
        assert_eq!(usage.tokens.cache_read, 4_000);
        assert_eq!(usage.tokens.cache_write, 1_000);
        assert_eq!(usage.tokens.output, 800);
        assert_eq!(usage.reasoning, 250);
        assert_eq!(usage.num_turns, 3);
        assert_eq!(usage.api_duration_ms, 1_234);
        assert_eq!(usage.cost_usd, Some(0.25));
        assert_eq!(
            xai_live_total_tokens(&json!({
                "_meta": {
                    "totalTokens": 42_000,
                    "usage": {"totalTokens": 10_800}
                }
            })),
            Some(42_000)
        );
    }

    #[test]
    fn grok_prompt_usage_accepts_snake_case_and_fails_closed_on_partial_cost() {
        let usage = grok_prompt_usage_from_value(&json!({
            "promptUsage": {
                "input_tokens": 50,
                "output_tokens": 5,
                "cached_read_tokens": 20,
                "cache_creation_tokens": 10,
                "reasoning_tokens": 2,
                "cost_usd_ticks": 9_000_000_000_i64,
                "cost_is_partial": true
            }
        }))
        .expect("snake-case PromptUsage");
        assert_eq!(usage.tokens.input, 20);
        assert_eq!(usage.tokens.total_tokens(), 55);
        assert_eq!(usage.reasoning, 2);
        assert_eq!(usage.cost_usd, None);
    }

    #[test]
    fn durable_grok_terminal_normalizes_usage_but_keeps_envelope_context() {
        let terminal = json!({
            "sessionId": "session-1",
            "update": {
                "sessionUpdate": "turn_completed",
                "prompt_id": "prompt-1",
                "stop_reason": "end_turn",
                "usage": {
                    "inputTokens": 1_000,
                    "outputTokens": 100,
                    "totalTokens": 1_100,
                    "cachedReadTokens": 400,
                    "cacheCreationTokens": 100,
                    "reasoningTokens": 25,
                    "numTurns": 2,
                    "apiDurationMs": 750,
                    "costUsdTicks": 500_000_000_i64
                }
            },
            "_meta": {"totalTokens": 24_000}
        });

        let completion = xai_terminal_completion(&terminal, "session-1", "prompt-1", None)
            .expect("matching durable terminal");
        let usage = grok_prompt_usage_from_value(&completion).expect("terminal PromptUsage");
        assert_eq!(
            usage.tokens,
            AcpUsageTotals {
                input: 500,
                output: 100,
                cache_read: 400,
                cache_write: 100,
            }
        );
        assert_eq!(usage.reasoning, 25);
        assert_eq!(usage.num_turns, 2);
        assert_eq!(usage.api_duration_ms, 750);
        assert_eq!(usage.cost_usd, Some(0.05));
        assert_eq!(xai_live_total_tokens(&completion), Some(24_000));

        let mut context = ContextUsageTracker::default();
        context.add_processed(usage.tokens.total_tokens());
        let snapshot = context
            .snapshot(
                xai_live_total_tokens(&completion).expect("live occupancy"),
                None,
                Some(true),
            )
            .expect("context snapshot");
        assert_eq!(snapshot.used_tokens, 24_000);
        assert_eq!(snapshot.total_processed_tokens, None);
        assert_eq!(snapshot.compacts_automatically, Some(true));
    }

    #[test]
    fn queued_grok_effort_reconciles_against_the_latest_live_catalog() {
        let catalog = GrokModelEffortCatalog::from([
            (
                "grok-live".into(),
                Some(["high".to_string()].into_iter().collect()),
            ),
            ("grok-opaque".into(), None),
        ]);
        assert_eq!(
            reconcile_grok_effort(&catalog, "grok-live", Some("retired")),
            None
        );
        assert_eq!(
            reconcile_grok_effort(&catalog, "grok-live", Some("high")).as_deref(),
            Some("high")
        );
        assert_eq!(
            reconcile_grok_effort(&catalog, "grok-opaque", Some("future/deep")).as_deref(),
            Some("future/deep")
        );
        assert_eq!(
            reconcile_grok_effort(&catalog, "grok-new", Some("future/deep")).as_deref(),
            Some("future/deep")
        );
    }

    #[test]
    fn grok_models_update_replaces_catalog_and_removes_retired_models() {
        let mut catalog = GrokModelEffortCatalog::from([
            ("grok-retired".into(), None),
            (
                "grok-live".into(),
                Some(["old-effort".to_string()].into_iter().collect()),
            ),
        ]);
        assert!(replace_grok_model_catalog(
            &mut catalog,
            &json!({
                "_meta": {
                    "modelState": {
                        "currentModelId": "grok-live",
                        "availableModels": [{
                            "modelId": "grok-live",
                            "_meta": { "reasoningEfforts": ["high", "future/deep"] }
                        }]
                    }
                }
            }),
        ));

        assert!(!catalog.contains_key("grok-retired"));
        assert_eq!(
            catalog.get("grok-live"),
            Some(&Some(
                ["high".to_string(), "future/deep".to_string()]
                    .into_iter()
                    .collect()
            ))
        );
    }

    #[test]
    fn retired_grok_startup_config_falls_back_to_the_live_default() {
        let catalog = GrokModelEffortCatalog::from([(
            "grok-live".into(),
            Some(
                ["low".to_string(), "high".to_string()]
                    .into_iter()
                    .collect(),
            ),
        )]);
        assert_eq!(
            reconcile_grok_startup_config(
                &catalog,
                Some("grok-live"),
                Some("grok-retired[legacy]"),
                Some("retired-effort"),
            ),
            (Some("grok-live".into()), None),
        );
        assert_eq!(
            reconcile_grok_startup_config(
                &catalog,
                Some("grok-live"),
                Some("grok-live"),
                Some("high"),
            ),
            (Some("grok-live".into()), Some("high".into())),
        );

        // Missing model metadata is not evidence of removal. Preserve opaque
        // future model/effort ids for older or newer extension variants.
        assert_eq!(
            reconcile_grok_startup_config(
                &GrokModelEffortCatalog::new(),
                None,
                Some("grok-future"),
                Some("adaptive/deep"),
            ),
            (Some("grok-future".into()), Some("adaptive/deep".into())),
        );
    }

    #[test]
    fn cancelling_a_pending_request_answers_it_with_the_acp_cancelled_outcome() {
        // Every pending kind must produce a well-formed answer, because a
        // turn that ends with one outstanding has to unblock the child.
        assert_eq!(
            pending_response(
                &PendingRequest::Permission {
                    rpc_id: json!(7),
                    options: vec![json!({"kind": "allow_once", "optionId": "ok"})],
                },
                &ApprovalDecision::Cancel,
            ),
            json!({"outcome": {"outcome": "cancelled"}})
        );
        assert_eq!(
            pending_response(
                &PendingRequest::UserInput {
                    rpc_id: json!(8),
                    questions: vec![],
                    dialect: UserInputDialect::Cursor,
                },
                &ApprovalDecision::Cancel,
            ),
            json!({"outcome": {"outcome": "cancelled"}})
        );
        assert_eq!(
            pending_response(
                &PendingRequest::Plan {
                    rpc_id: json!(9),
                    dialect: PlanRequestDialect::Cursor,
                },
                &ApprovalDecision::Cancel
            ),
            json!({"outcome": {"outcome": "cancelled"}})
        );
        assert_eq!(
            pending_rpc_id(PendingRequest::Plan {
                rpc_id: json!(9),
                dialect: PlanRequestDialect::XAi,
            }),
            json!(9)
        );
    }

    #[test]
    fn xai_plan_decisions_use_the_official_flat_outcomes() {
        assert_eq!(
            xai_plan_response(&ApprovalDecision::Allow {
                updated_input: None,
                updated_permissions: None,
            }),
            json!({"outcome": "approved"})
        );
        assert_eq!(
            xai_plan_response(&ApprovalDecision::Deny {
                message: "Please cover rollback.".into(),
            }),
            json!({
                "outcome": "cancelled",
                "feedback": "Please cover rollback."
            })
        );
        assert_eq!(
            xai_plan_response(&ApprovalDecision::Cancel),
            json!({"outcome": "abandoned"})
        );
        assert_eq!(
            cursor_plan_response(&ApprovalDecision::Cancel),
            json!({"outcome": {"outcome": "cancelled"}})
        );
    }

    #[test]
    fn xai_exit_plan_payload_exposes_plan_content_without_losing_wire_fields() {
        let payload = xai_plan_payload(&json!({
            "sessionId": "session-1",
            "toolCallId": "tool-1",
            "planContent": "  First do A, then B.  "
        }));
        assert_eq!(payload["sessionId"], "session-1");
        assert_eq!(payload["toolCallId"], "tool-1");
        assert_eq!(payload["planContent"], "  First do A, then B.  ");
        assert_eq!(payload["plan"], "First do A, then B.");

        let null_plan = xai_plan_payload(&json!({
            "params": {
                "sessionId": "session-1",
                "toolCallId": "tool-2",
                "planContent": null
            }
        }));
        assert!(null_plan.get("plan").is_none());
        assert_eq!(null_plan["planContent"], Value::Null);
    }

    #[test]
    fn usage_updates_parse_defensively() {
        // Flat camelCase, the shape Cursor's ACP frames use today.
        assert_eq!(
            usage_totals_from_value(&json!({
                "sessionUpdate": "usage_update",
                "inputTokens": 120,
                "outputTokens": 30,
                "cachedInputTokens": 400
            })),
            Some(AcpUsageTotals {
                input: 120,
                output: 30,
                cache_read: 400,
                cache_write: 0,
            })
        );
        // Nested under a `usage` container.
        assert_eq!(
            usage_totals_from_value(&json!({
                "usage": {"input_tokens": 5, "output_tokens": 6}
            })),
            Some(AcpUsageTotals {
                input: 5,
                output: 6,
                cache_read: 0,
                cache_write: 0,
            })
        );
        // Unrecognized shape → skipped, never guessed.
        assert_eq!(
            usage_totals_from_value(&json!({"sessionUpdate": "usage_update", "cost": 0.2})),
            None
        );
        assert_eq!(
            context_window_from_value(&json!({"contextWindow": 200_000})),
            Some(200_000)
        );
        assert_eq!(
            context_window_from_value(&json!({"contextWindow": 0})),
            None
        );
    }

    #[test]
    fn usage_deltas_never_go_negative_across_a_reset() {
        let first = AcpUsageTotals {
            input: 100,
            output: 50,
            cache_read: 0,
            cache_write: 0,
        };
        let second = AcpUsageTotals {
            input: 140,
            output: 60,
            cache_read: 0,
            cache_write: 0,
        };
        assert_eq!(
            second.delta_since(&first),
            AcpUsageTotals {
                input: 40,
                output: 10,
                cache_read: 0,
                cache_write: 0,
            }
        );
        assert!(first.delta_since(&second).is_empty());
        assert_eq!(second.total_tokens(), 200);
    }

    /// Occupancy has to come from the latest request, not the session
    /// total. Cursor re-reads the whole context from cache on every
    /// request, so a cumulative `cache_read` would make the composer
    /// meter climb monotonically and peg at the window on any long
    /// session even while the real context stayed flat.
    #[test]
    fn context_occupancy_tracks_the_latest_request_not_the_session_total() {
        let mut tracker = ContextUsageTracker::default();
        tracker.observe_max_tokens(Some(200_000));
        let mut previous = AcpUsageTotals::default();
        let mut occupancies = Vec::new();
        // Three requests against a ~50k context: fresh input is small,
        // but each request reads the whole context back from cache.
        for request in 1..=3u64 {
            let cumulative = AcpUsageTotals {
                input: 100 * request,
                output: 200 * request,
                cache_read: 50_000 * request,
                cache_write: 0,
            };
            let delta = cumulative.delta_since(&previous);
            previous = cumulative;
            tracker.observe_lifetime_total(cumulative.total_tokens());
            occupancies.push(
                tracker
                    .snapshot(delta.total_tokens(), None, Some(true))
                    .expect("a changed reading emits")
                    .used_tokens,
            );
        }
        assert_eq!(occupancies, vec![50_300, 50_300, 50_300]);
        // The cumulative figure still drives the lifetime line.
        assert_eq!(tracker.lifetime_total(), 150_900);
    }

    fn interrupt_test_state() -> AcpSessionState {
        AcpSessionState {
            status: SessionStatus::Ready,
            active_turn: None,
                ask_turn: false,
            model: None,
            permission_mode: "agent".into(),
            reported_mode: None,
            config_options: vec![],
            pending: HashMap::new(),
            queued: VecDeque::new(),
            queue_hold: Default::default(),
            selected_queued: None,
            assistant_text: String::new(),
            thinking_text: String::new(),
            turn_generation: 0,
            interrupt_generation: None,
            usage_totals: AcpUsageTotals::default(),
            context: ContextUsageTracker::default(),
            grok_model_efforts: GrokModelEffortCatalog::default(),
            grok_effort: None,
            antigravity_native_mode: None,
            antigravity_native_revision: 0,
            antigravity_shell_calls: ShellCalls::default(),
        }
    }

    /// A Stop that nothing consumes must die with the turn it was aimed
    /// at. As a bare flag it did not: `finish_turn` cleared it in its
    /// first locked section, and an interrupt landing in the gap before
    /// the second one re-set it on a session that was already done with
    /// that turn. The flag then survived idle and instantly "interrupted"
    /// whatever ran next — the user's next turn hours later, or the
    /// queued turn that had just been promoted.
    #[test]
    fn a_stop_never_outlives_the_turn_it_was_aimed_at() {
        let mut state = interrupt_test_state();

        // Turn A runs and its prompt goes out.
        state.active_turn = Some(TurnId("turn-a".into()));
        let turn_a = state.claim_turn();
        assert!(!state.take_interrupt(turn_a));

        // Stop lands in `finish_turn`'s gap: turn A is over, but
        // `active_turn` still names it.
        state.request_interrupt();
        assert_eq!(state.interrupt_generation, Some(turn_a));

        // finish_turn promotes a queued turn B.
        let turn_b = state.claim_turn();
        assert!(
            !state.take_interrupt(turn_b),
            "a Stop aimed at turn A must not cancel queued turn B"
        );

        // And with an empty queue the request cannot survive idle into
        // whatever the user sends next.
        state.request_interrupt();
        state.release_turn();
        state.active_turn = Some(TurnId("turn-c".into()));
        let turn_c = state.claim_turn();
        assert!(
            !state.take_interrupt(turn_c),
            "a stale Stop must not complete the next turn before it starts"
        );
    }

    #[test]
    fn a_stop_aimed_at_the_running_turn_is_honored_exactly_once() {
        let mut state = interrupt_test_state();
        state.active_turn = Some(TurnId("turn-a".into()));
        let turn_a = state.claim_turn();
        state.request_interrupt();
        assert!(state.take_interrupt(turn_a));
        // Consumed — the in-flight cancel path must not fire again for
        // the same request.
        assert!(!state.take_interrupt(turn_a));
        // An idle session has nothing to interrupt.
        state.release_turn();
        state.request_interrupt();
        assert_eq!(state.interrupt_generation, None);
    }

    #[test]
    fn plan_decisions_match_the_documented_cursor_extension_schema() {
        assert_eq!(
            cursor_plan_response(&ApprovalDecision::Allow {
                updated_input: None,
                updated_permissions: None,
            }),
            json!({"outcome": {"outcome": "accepted"}})
        );
        assert_eq!(
            cursor_plan_response(&ApprovalDecision::Deny {
                message: "Revise it".into(),
            }),
            json!({"outcome": {"outcome": "rejected", "reason": "Revise it"}})
        );
    }

    fn antigravity_question_request() -> Value {
        json!({
            "sessionId": "s1",
            "toolCall": { "toolCallId": "interaction_7", "title": "Which database?" },
            "options": [
                { "optionId": "opt-pg", "name": "Postgres", "kind": "allow_once" },
                { "optionId": "opt-sqlite", "name": "SQLite", "kind": "allow_once" }
            ]
        })
    }

    #[test]
    fn antigravity_interaction_requests_become_single_choice_questions() {
        let (questions, payload) = antigravity_question(&antigravity_question_request()).unwrap();
        assert_eq!(questions[0].id, "interaction_7");
        assert_eq!(payload["questions"][0]["question"], "Which database?");
        assert_eq!(payload["questions"][0]["allowOther"], false);
        assert_eq!(payload["questions"][0]["options"][1]["label"], "SQLite");

        // Ordinary approvals and malformed forms stay approvals.
        let mut approval = antigravity_question_request();
        approval["toolCall"]["toolCallId"] = json!("call_1");
        assert!(antigravity_question(&approval).is_none());
        let mut duplicate = antigravity_question_request();
        duplicate["options"][1]["optionId"] = json!("opt-pg");
        assert!(antigravity_question(&duplicate).is_none());
        let mut empty = antigravity_question_request();
        empty["options"] = json!([]);
        assert!(antigravity_question(&empty).is_none());
    }

    #[test]
    fn antigravity_answers_select_the_exact_option_or_cancel() {
        let (questions, _) = antigravity_question(&antigravity_question_request()).unwrap();
        let answer = |value: &str| ApprovalDecision::Allow {
            updated_input: Some(json!({ "answers": { "interaction_7": value } })),
            updated_permissions: None,
        };
        assert_eq!(
            antigravity_question_response(&questions, &answer("SQLite")),
            json!({ "outcome": { "outcome": "selected", "optionId": "opt-sqlite" } })
        );
        assert_eq!(
            antigravity_question_response(&questions, &answer("opt-pg")),
            json!({ "outcome": { "outcome": "selected", "optionId": "opt-pg" } })
        );
        for decision in [answer("MySQL"), ApprovalDecision::Cancel, ApprovalDecision::AllowForSession] {
            assert_eq!(
                antigravity_question_response(&questions, &decision),
                json!({ "outcome": { "outcome": "cancelled" } })
            );
        }
    }

    #[test]
    fn antigravity_modes_never_widen_codemux_permissions() {
        assert_eq!(antigravity_native_mode("agent"), "default");
        assert_eq!(antigravity_native_mode("ask"), "default");
        assert_eq!(antigravity_native_mode("plan"), "plan");
        assert_eq!(antigravity_required_mode("auto", "agent"), None);
        assert_eq!(antigravity_required_mode("default", "ask"), None);
        assert_eq!(antigravity_required_mode("plan", "ask"), None);
        // Wider native modes under Ask first go back; Plan stays planning.
        assert_eq!(antigravity_required_mode("accept-edits", "ask"), Some("default"));
        assert_eq!(antigravity_required_mode("auto", "ask"), Some("default"));
        assert_eq!(antigravity_required_mode("default", "plan"), Some("plan"));
        assert_eq!(antigravity_required_mode("accept-edits", "plan"), Some("plan"));
        // A Model option listed first must not be taken for the mode option.
        let options = [
            json!({ "id": "model", "name": "Model", "category": "model", "type": "select" }),
            json!({ "id": "mode", "name": "Mode", "category": "mode", "type": "select" }),
        ];
        assert_eq!(antigravity_mode_option(&options).unwrap()["id"], "mode");
    }

    /// A Cursor or Grok chat with a live MCP gateway, in the user's `mode`.
    fn mode_test_chat(dialect: AcpDialect, mode: &str) -> (AcpSessionState, super::super::mcp::ChatMcp) {
        let registry = crate::mcp::registry::McpRegistry::new();
        let thread = format!("acp-mode-{}", Uuid::new_v4());
        let mcp = chat_mcp(dialect, Some(&registry), None, None, &thread, None, Some(mode.into()))
            .expect("local chats get a gateway");
        let mut state = interrupt_test_state();
        state.choose_permission_mode(mode.into(), Some(&mcp));
        (state, mcp)
    }

    fn gateway_mode(mcp: &super::super::mcp::ChatMcp) -> Option<String> {
        mcp.session.caller().permission_mode
    }

    #[tokio::test]
    async fn agent_reported_modes_never_widen_the_users_permission_mode() {
        for dialect in [AcpDialect::Cursor, AcpDialect::Grok] {
            for chosen in ["ask", "plan"] {
                let (mut state, mcp) = mode_test_chat(dialect, chosen);
                state.observe_reported_mode("agent".into(), Some(&mcp));
                assert!(!state.auto_approves(), "{dialect:?} {chosen}");
                assert_eq!(state.permission_mode, chosen, "{dialect:?}");
                assert_eq!(gateway_mode(&mcp).as_deref(), Some(chosen), "{dialect:?}");
            }
        }
    }

    #[tokio::test]
    async fn agent_reported_narrowing_is_followed_until_the_agent_returns() {
        for dialect in [AcpDialect::Cursor, AcpDialect::Grok] {
            let (mut state, mcp) = mode_test_chat(dialect, "agent");
            assert!(state.auto_approves(), "{dialect:?}");
            // Entering plan mode narrows; leaving it after the user accepts
            // the plan returns to the user's choice and no further.
            state.observe_reported_mode("plan".into(), Some(&mcp));
            assert!(!state.auto_approves(), "{dialect:?}");
            assert_eq!(gateway_mode(&mcp).as_deref(), Some("plan"), "{dialect:?}");
            state.observe_reported_mode("agent".into(), Some(&mcp));
            assert!(state.auto_approves(), "{dialect:?}");
            assert_eq!(gateway_mode(&mcp).as_deref(), Some("agent"), "{dialect:?}");
            // A mode Codemux does not know is treated as the narrowest.
            state.observe_reported_mode("debug".into(), Some(&mcp));
            assert!(!state.auto_approves(), "{dialect:?}");

            let (mut state, mcp) = mode_test_chat(dialect, "ask");
            state.observe_reported_mode("plan".into(), Some(&mcp));
            state.observe_reported_mode("agent".into(), Some(&mcp));
            assert_eq!(state.enforced_permission_mode(), "ask", "{dialect:?}");
            assert_eq!(gateway_mode(&mcp).as_deref(), Some("ask"), "{dialect:?}");
        }
    }

    #[tokio::test]
    async fn an_ask_turn_returns_the_agent_to_the_mode_it_was_bounded_to() {
        // Cursor entered plan mode itself before the Ask turn.
        let (mut state, mcp) = mode_test_chat(AcpDialect::Cursor, "agent");
        state.observe_reported_mode("plan".into(), Some(&mcp));
        state.ask_turn = true;
        let prior = state.enforced_permission_mode().to_string();
        assert_eq!(prior, "plan");
        state.end_native_ask_turn(&prior, Some(&mcp));
        assert_eq!(state.permission_mode, "agent");
        assert_eq!(state.reported_mode.as_deref(), Some("plan"));
        assert!(!state.auto_approves());
        assert_eq!(gateway_mode(&mcp).as_deref(), Some("plan"));

        // Back in the user's own mode, no agent report is left over.
        let (mut state, mcp) = mode_test_chat(AcpDialect::Cursor, "agent");
        state.ask_turn = true;
        let prior = state.enforced_permission_mode().to_string();
        state.end_native_ask_turn(&prior, Some(&mcp));
        assert_eq!(state.reported_mode, None);
        assert!(state.auto_approves());
        assert_eq!(gateway_mode(&mcp).as_deref(), Some("agent"));
    }

    #[tokio::test]
    async fn reports_during_an_ask_turn_keep_the_gateway_read_only() {
        // Grok keeps its native mode for Ask turns, so its reports still
        // count, but they cannot open the gateway until the turn ends.
        let (mut state, mcp) = mode_test_chat(AcpDialect::Grok, "agent");
        state.ask_turn = true;
        state.sync_gateway_mode(Some(&mcp));
        state.observe_reported_mode("agent".into(), Some(&mcp));
        assert_eq!(gateway_mode(&mcp).as_deref(), Some("plan"));
        state.observe_reported_mode("plan".into(), Some(&mcp));
        state.release_turn();
        state.sync_gateway_mode(Some(&mcp));
        assert!(!state.auto_approves());
        assert_eq!(gateway_mode(&mcp).as_deref(), Some("plan"));
    }

    #[tokio::test]
    async fn the_users_own_mode_change_still_turns_on_full_access() {
        for dialect in [AcpDialect::Cursor, AcpDialect::Grok] {
            let (mut state, mcp) = mode_test_chat(dialect, "ask");
            state.observe_reported_mode("ask".into(), Some(&mcp));
            assert!(!state.auto_approves(), "{dialect:?}");
            // A report from before the user's change does not hold it back.
            state.choose_permission_mode("agent".into(), Some(&mcp));
            assert!(state.auto_approves(), "{dialect:?}");
            assert_eq!(gateway_mode(&mcp).as_deref(), Some("agent"), "{dialect:?}");
            state.choose_permission_mode("ask".into(), Some(&mcp));
            assert!(!state.auto_approves(), "{dialect:?}");
            assert_eq!(gateway_mode(&mcp).as_deref(), Some("ask"), "{dialect:?}");
        }
    }

    #[test]
    fn antigravity_sign_in_failures_ask_for_agy_login() {
        let refused = RpcChildError::RpcError(RpcError {
            code: -32603,
            message: "No browser is available here".into(),
            data: None,
        });
        match map_auth_error(refused, AcpDialect::Antigravity, Some("box")) {
            ProviderError::NotAuthenticated { provider, hint } => {
                assert_eq!(provider, ProviderKind::Antigravity);
                assert!(hint.contains("agy acp --login") && hint.contains("box"));
            }
            other => panic!("unexpected {other:?}"),
        }
        let initialize = json!({ "authMethods": [{ "id": "oauth-personal", "name": "Google" }] });
        assert!(advertises_auth_method(&initialize, ANTIGRAVITY_AUTH_METHOD));
        assert!(!advertises_auth_method(&initialize, "gemini-api-key"));
    }
}

#[cfg(test)]
mod mcp_delivery_tests {
    use super::*;
    use crate::agent_provider::cursor::{CursorAgentProvider, CursorProviderConfig};
    use crate::agent_provider::AgentProvider;
    use futures_util::StreamExt;

    struct Collaboration;
    impl crate::mcp::registry::HostTools for Collaboration {
        fn tools_for(&self, _: &crate::mcp::registry::HostCaller) -> Vec<crate::mcp::runtime::McpTool> {
            vec![crate::mcp::runtime::McpTool {
                name: "thread_send".into(),
                prefixed_name: "mcp__codemux__thread_send".into(),
                description: None,
                input_schema: json!({}),
                server_id: "codemux".into(),
            }]
        }
        fn call(&self, _: &crate::mcp::registry::HostCaller, _: &str, _: &Value) -> Option<Value> {
            None
        }
    }

    async fn reply(
        provider: &CursorAgentProvider,
        events: &mut crate::agent_provider::ProviderEventStream,
        thread: &str,
        prompt: &str,
    ) -> String {
        provider
            .send_turn(serde_json::from_value(json!({"thread_id":thread,"text":prompt})).unwrap())
            .await
            .expect("send turn");
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            let mut text = None;
            while let Some(event) = events.next().await {
                match event {
                    ProviderRuntimeEvent::ItemCompleted {
                        item: crate::agent_provider::CompletedItem::AssistantText { text: chunk },
                        ..
                    } => text = Some(chunk),
                    ProviderRuntimeEvent::TurnCompleted { .. } => return text,
                    _ => {}
                }
            }
            panic!("event stream closed before turn completion");
        })
        .await
        .expect("turn timed out")
        .expect("assistant text")
    }

    /// The chat's process carries its own credential for `codemux mcp-call`.
    /// Prompts get a one-line hint only while the agent has not used the
    /// injected server, never on slash commands, and Stop reloads nothing.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cursor_shell_fallback_is_env_only_and_survives_stop() {
        let binary = crate::test_isolation::fixture_bin(format!("fake_cursor_acp{}", std::env::consts::EXE_SUFFIX));
        assert!(binary.is_file(), "build the fake_cursor_acp test fixture first");
        let registry = crate::mcp::registry::McpRegistry::new();
        registry.set_host_tools(Arc::new(Collaboration));
        let provider = CursorAgentProvider::new(CursorProviderConfig {
            binary,
            event_channel_capacity: 1024,
            mcp_registry: Some(registry),
        });
        let mut events = provider.event_stream();
        let thread = format!("cursor-shell-fallback-{}", uuid::Uuid::new_v4());
        provider
            .start_session(serde_json::from_value(json!({
                "thread_id": thread, "cwd": std::env::current_dir().unwrap(),
                "permission_mode": "agent", "workspace_id": "ws-1",
                "additional_directories": [], "extra": null
            })).unwrap())
            .await
            .expect("start fixture session");

        let hinted = reply(&provider, &mut events, &thread, "echo-prompt").await;
        assert!(hinted.starts_with("echo-prompt\n\n[Codemux: "), "{hinted}");
        assert!(!hinted.contains("codemux-mcp-"), "no credential file: {hinted}");
        let command = "/echo-prompt now";
        assert_eq!(reply(&provider, &mut events, &thread, command).await, command);

        let env: Value = serde_json::from_str(&reply(&provider, &mut events, &thread, "mcp-env").await).unwrap();
        let servers: Value = serde_json::from_str(&reply(&provider, &mut events, &thread, "mcp-servers").await).unwrap();
        let header = servers[0]["headers"][0]["value"].as_str().unwrap().to_string();
        assert_eq!(format!("Bearer {}", env["token"].as_str().unwrap()), header);

        // Stop twice through the authority path the Stop command uses.
        for _ in 0..2 {
            crate::delegation::authority::NativeAuthority::user_activity_thread(&thread, true);
            provider.interrupt_turn(ThreadId(thread.clone()), None).await.expect("Stop");
        }
        let after: Value = serde_json::from_str(&reply(&provider, &mut events, &thread, "mcp-env").await).unwrap();
        assert_eq!(after["loads"], 0, "Stop must not reload the session");
        assert_eq!(after["token"], env["token"]);
        // The agent reaches the gateway itself: the credential still works
        // and the hint stops.
        let listed: Value = reqwest::Client::builder().no_proxy().build().unwrap()
            .post(servers[0]["url"].as_str().unwrap())
            .header("authorization", header)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
            .send().await.unwrap().json().await.unwrap();
        assert!(listed.to_string().contains("thread_send"), "{listed}");
        assert_eq!(reply(&provider, &mut events, &thread, "echo-prompt").await, "echo-prompt");
        provider.stop_session(ThreadId(thread)).await.expect("stop fixture session");
    }

    #[tokio::test]
    async fn device_sessions_get_no_gateway_but_local_ones_do() {
        let registry = crate::mcp::registry::McpRegistry::new();
        let device = crate::agent_provider::types::RemoteSpawnTarget {
            host_id: 7,
            ssh_target: "dev@box".into(),
            host_name: "box".into(),
        };
        for dialect in [AcpDialect::Cursor, AcpDialect::Grok] {
            assert!(chat_mcp(dialect, Some(&registry), Some(&device), None, "t", None, None).is_none());
            let local = chat_mcp(dialect, Some(&registry), None, None, "t", None, None).unwrap();
            let servers = local.servers(super::super::mcp::Transport::Http).await;
            assert_eq!(servers.as_array().map(Vec::len), Some(1), "{dialect:?}: {servers}");
            assert_eq!(servers[0]["type"], "http");
            assert!(!local.env().await.is_empty(), "{dialect:?} shell fallback");
        }
    }
}
