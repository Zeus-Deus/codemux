//! Long-lived JSON-RPC-over-stdio child-process helper.
//!
//! Many of the CLI-backed agents the chat runtime talks to follow the same
//! pattern: a long-running subprocess that speaks newline-delimited JSON-RPC
//! 2.0 on its stdin/stdout. Codex's `app-server` uses exactly this
//! protocol, the Agent Client Protocol does, and future sidecars likely
//! will too.
//!
//! Rather than re-implement the framing + routing + timeout logic inside
//! each adapter, this module provides a reusable [`JsonRpcChild`] handle:
//!
//! * [`JsonRpcChild::request`] — send a request, await a typed response.
//! * [`JsonRpcChild::notify`] — fire-and-forget outgoing notification.
//! * [`JsonRpcChild::notifications`] — subscribe to incoming notifications.
//! * [`JsonRpcChild::incoming_requests`] — receive server-initiated
//!   requests (tool approvals, etc.) and answer them with
//!   [`JsonRpcChild::respond`].
//! * [`JsonRpcChild::shutdown`] — graceful EOF-then-kill teardown.
//!
//! The module is intentionally protocol-layer only. It knows nothing about
//! Codex's method names, Claude's SDK events, or any other provider; higher
//! layers decide what methods mean.
//!
//! # Exit-drain guarantee
//!
//! **Messages the child successfully wrote before dying are always routed;
//! pending requests are failed only after the stdout pipe is fully
//! drained.** A child's final response/notification can still be sitting in
//! the kernel pipe buffer when `child.wait()` returns — the watchdog used to
//! fail all pending requests the instant the child died, which could drop a
//! response whose bytes had already been written (e.g. a sidecar that emits
//! its final turn result and then exits). The watchdog now waits for the
//! reader task to reach EOF (bounded by [`stdout_drain_timeout`], protecting
//! against a grandchild inheriting the stdout fd and holding the pipe open)
//! before failing whatever is genuinely still outstanding. This applies to
//! both the voluntary-exit and graceful-shutdown paths.

pub mod dispatch;
#[cfg(test)]
pub(crate) static TEST_WRITE_GATES: std::sync::LazyLock<
    Mutex<HashMap<String, Arc<TestWriteGate>>>,
> = std::sync::LazyLock::new(Default::default);
#[cfg(test)]
#[derive(Debug)]
pub(crate) struct TestWriteGate {
    pub partial: bool,
    pub entered: tokio::sync::Notify,
    pub released: AtomicBool,
    pub waker: futures_util::task::AtomicWaker,
}
#[cfg(test)]
impl TestWriteGate {
    pub fn release(&self) {
        self.released.store(true, Ordering::SeqCst);
        self.waker.wake();
    }
}
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{broadcast, mpsc, oneshot, watch};

/// Maximum number of stderr bytes the helper retains as diagnostic context
/// for [`RpcChildError::ChildExited`].
const STDERR_TAIL_CAPACITY: usize = 8 * 1024;
/// How long `shutdown()` waits for a cooperative exit after closing stdin
/// before resorting to `kill()`.
const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
/// Time allowed to drain a pipe after the child exits, including when a
/// descendant inherited the pipe and keeps it open.
const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
/// How long pending requests wait after stdout EOF for the process exit to
/// be observed before they fail anyway. A child that closes stdout but keeps
/// running would otherwise strand them until their own timeout.
const STDOUT_EOF_EXIT_GRACE: Duration = Duration::from_secs(1);
/// Depth of the incoming-request mpsc queue. Higher values absorb bursty
/// providers at the cost of more memory; the value is a conservative ceiling
/// well above what any current CLI uses.
const INCOMING_REQUEST_CHANNEL_CAPACITY: usize = 256;
/// Depth of the notifications broadcast channel. Lagging subscribers
/// observe a `Lagged` error rather than blocking the reader task.
const NOTIFICATION_CHANNEL_CAPACITY: usize = 512;
/// Bound the time stdout can wait for an ordered consumer to make progress.
const ORDERED_MESSAGE_TIMEOUT: Duration = Duration::from_secs(5);

fn stdout_drain_timeout(ordered: bool) -> Duration {
    if ordered {
        // Give a blocked enqueue its own full deadline, plus time to
        // read the response and EOF once the consumer makes room.
        ORDERED_MESSAGE_TIMEOUT + PIPE_DRAIN_TIMEOUT
    } else {
        PIPE_DRAIN_TIMEOUT
    }
}
/// Shared by the managed sidecar readers. Includes JSON escaping, envelope and LF.
const MANAGED_MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
/// Largest stdout line, counting its trailing newline, accepted from a strict
/// (custom ACP) child; one longer cannot be framed safely.
const STRICT_MAX_FRAME_BYTES: u64 = 32 * 1024 * 1024;
/// Largest stdout line, counting its trailing newline, accepted from a
/// tolerant child (Claude, Codex). Codex
/// `thread/resume` and `thread/read` return a whole thread history in one
/// line, so this cap only stops runaway output; it must not cut off a long
/// but healthy thread. Tests use a smaller value to keep the fixture cheap.
const TOLERANT_MAX_FRAME_BYTES: u64 =
    if cfg!(test) { 40 * 1024 * 1024 } else { 256 * 1024 * 1024 };

fn max_frame_bytes(strict: bool) -> u64 {
    if strict { STRICT_MAX_FRAME_BYTES } else { TOLERANT_MAX_FRAME_BYTES }
}

/// Retained transport health, separate from untrusted protocol notifications.
/// Contains no peer bytes, stderr, credentials or environment values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportFailure {
    MalformedJson,
    InvalidEnvelope,
    CallbackOverflow,
    CallbackReceiverClosed,
    OrderedMessageStalled,
    OrderedMessageReceiverClosed,
    OrderedMessageDrainTimedOut,
    ReadFailed,
    FrameTooLarge,
}

impl TransportFailure {
    fn ordered_message_error(self) -> Option<&'static str> {
        match self {
            Self::OrderedMessageStalled => Some("ACP message queue stalled; the stream is incomplete"),
            Self::OrderedMessageReceiverClosed => Some("ACP message consumer closed; the stream is incomplete"),
            Self::OrderedMessageDrainTimedOut => Some("ACP stdout did not drain after exit; the stream is incomplete"),
            _ => None,
        }
    }
}

/// Parameters for spawning a JSON-RPC child process.
#[derive(Clone)]
pub struct SpawnConfig {
    /// Executable path to spawn.
    pub program: PathBuf,
    /// Arguments passed to the executable.
    pub args: Vec<String>,
    /// Environment variables overlaid onto the inherited env.
    pub env: HashMap<String, String>,
    /// Working directory, or inherit when `None`.
    pub cwd: Option<PathBuf>,
    /// Default per-request timeout used by
    /// [`JsonRpcChild::request`]. Individual callers can override via
    /// [`JsonRpcChild::request_with_timeout`].
    pub default_timeout: Duration,
}
impl std::fmt::Debug for SpawnConfig {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {
        f.debug_struct("SpawnConfig").field("program",&self.program).field("args",&self.args).field("env_keys",&self.env.keys().collect::<Vec<_>>()).field("cwd",&self.cwd).field("default_timeout",&self.default_timeout).finish()
    }
}

/// JSON-RPC notification (a message with a `method` but no `id`) received
/// from the child.
#[derive(Debug, Clone)]
pub struct Notification {
    pub method: String,
    pub params: Value,
}

/// Reader-assigned wire position; protocol values remain unchanged.
#[derive(Debug, Clone)]
pub struct SequencedNotification {
    pub sequence: u64,
    pub notification: Notification,
}

/// A server-initiated JSON-RPC request (has both `method` and `id`). The
/// consumer answers by calling [`JsonRpcChild::respond`] with the same `id`.
#[derive(Debug, Clone)]
pub struct IncomingRequest {
    pub id: Value,
    pub method: String,
    pub params: Value,
}

pub(crate) enum ChildMessage {
    Notification(Notification),
    Request(IncomingRequest),
}

/// JSON-RPC error payload as sent over the wire.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "rpc error {}: {}", self.code, self.message)
    }
}

impl std::error::Error for RpcError {}

/// Every way [`JsonRpcChild`] operations can fail.
#[derive(Debug)]
pub enum RpcChildError {
    /// Command::spawn failed: no executable started. Post-spawn setup failures
    /// use a different variant and must not be classified as known-zero.
    SpawnFailed(std::io::Error),
    /// The subprocess exited before a pending operation could complete.
    ChildExited {
        /// Exit code when available.
        code: Option<i32>,
        /// Last ~8KB of stderr captured for diagnostics.
        stderr_tail: String,
    },
    /// Generic I/O failure on stdin/stdout.
    IoError(std::io::Error),
    /// The child emitted a line that failed to parse as JSON.
    JsonParseError {
        line: String,
        source: serde_json::Error,
    },
    /// An awaited request exceeded its timeout budget.
    Timeout { method: String, elapsed: Duration },
    /// The child violated the JSON-RPC framing we expect (e.g. a response to
    /// an id we never issued, missing required field, ...).
    ProtocolError(String),
    /// The remote responded with a structured JSON-RPC error payload.
    RpcError(RpcError),
    /// The handle has already been shut down.
    AlreadyShutdown,
    /// The opt-in caller withdrew authority before any request byte was written.
    CancelledBeforeWrite,
}

impl std::fmt::Display for RpcChildError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SpawnFailed(err) => write!(f, "failed to spawn child process: {err}"),
            Self::ChildExited { code, stderr_tail } => {
                let code_display = code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "<signal>".into());
                if stderr_tail.is_empty() {
                    write!(f, "child process exited with code {code_display}")
                } else {
                    write!(
                        f,
                        "child process exited with code {code_display}; stderr tail: {stderr_tail}"
                    )
                }
            }
            Self::IoError(err) => write!(f, "io error: {err}"),
            Self::JsonParseError { line, source } => {
                write!(f, "failed to parse JSON line {line:?}: {source}")
            }
            Self::Timeout { method, elapsed } => {
                write!(f, "request {method:?} timed out after {elapsed:?}")
            }
            Self::ProtocolError(msg) => write!(f, "protocol error: {msg}"),
            Self::RpcError(err) => write!(f, "{err}"),
            Self::AlreadyShutdown => write!(f, "rpc child has already been shut down"),
            Self::CancelledBeforeWrite => write!(f, "request cancelled before writing"),
        }
    }
}

impl std::error::Error for RpcChildError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::SpawnFailed(err) | Self::IoError(err) => Some(err),
            Self::JsonParseError { source, .. } => Some(source),
            Self::RpcError(err) => Some(err),
            _ => None,
        }
    }
}

type PendingResult = Result<(Value, u64), RpcChildError>;

/// Internal pending-request bookkeeping.
#[derive(Default)]
struct PendingMap {
    inner: HashMap<u64, oneshot::Sender<PendingResult>>,
}

impl PendingMap {
    fn insert(&mut self, id: u64, tx: oneshot::Sender<PendingResult>) {
        self.inner.insert(id, tx);
    }

    fn remove(&mut self, id: u64) -> Option<oneshot::Sender<PendingResult>> {
        self.inner.remove(&id)
    }

    /// Drain all outstanding senders so the reader can notify everyone that
    /// the child died.
    fn drain(&mut self) -> Vec<oneshot::Sender<PendingResult>> {
        self.inner.drain().map(|(_, tx)| tx).collect()
    }
}

/// Removes a request from the routing table when its awaiting future is
/// dropped. Most calls live until a response or timeout, but vendor ACP
/// protocols can provide a notification-based completion fallback (xAI's
/// prompt-complete extension does); abandoning the standard response future
/// must not leak its sender for the lifetime of the subprocess.
struct PendingRequestGuard {
    pending: Arc<Mutex<PendingMap>>,
    id: u64,
}

impl Drop for PendingRequestGuard {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(self.id);
        }
    }
}

/// Bounded FIFO buffer of the last-N stderr bytes.
#[derive(Default)]
struct StderrTail {
    buf: VecDeque<u8>,
}

impl StderrTail {
    fn push(&mut self, chunk: &[u8]) {
        for &b in chunk {
            if self.buf.len() == STDERR_TAIL_CAPACITY {
                self.buf.pop_front();
            }
            self.buf.push_back(b);
        }
    }

    fn snapshot(&self) -> String {
        String::from_utf8_lossy(&self.buf.iter().copied().collect::<Vec<u8>>()).into_owned()
    }
}

/// Reasons the reader task may signal that the child has gone away. Used to
/// route a uniform `ChildExited` into every outstanding caller.
#[derive(Debug, Clone)]
struct ExitInfo {
    code: Option<i32>,
    stderr_tail: String,
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct CallbackWriteGate {
    pub held: tokio::sync::Notify,
    pub release: tokio::sync::Notify,
    pub request_waiting: tokio::sync::Notify,
    pub cancel_waiting: tokio::sync::Notify,
}

/// Scheduling only: park one actual prompt after the writer owner releases,
/// but before admission. No turn flags or transport results are synthesized.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct PromptWriteGate {
    pub request_waiting: tokio::sync::Notify,
    pub held: tokio::sync::Notify,
    pub release: tokio::sync::Notify,
    pub partial: bool,
    pub partial_written: tokio::sync::Notify,
    pub finish_frame: tokio::sync::Notify,
}

/// Quarantine an owned stream when cancellation leaves a partial frame.
struct PartialFrame {
    started: bool,
    complete: bool,
    alive: Arc<AtomicBool>,
    shutdown_tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
    shutdown_started: Arc<AtomicBool>,
}
impl Drop for PartialFrame {
    fn drop(&mut self) {
        if self.started && !self.complete {
            // Cancellation/error cannot put another RPC behind a truncated
            // frame. Quarantine synchronously before releasing the writer;
            // the existing R5 watchdog owns actual kill/wait/reap.
            self.alive.store(false, Ordering::SeqCst);
            signal_shutdown(&self.shutdown_started, &self.shutdown_tx);
        }
    }
}

fn signal_shutdown(started: &AtomicBool, sender: &Mutex<Option<oneshot::Sender<()>>>) {
    if !started.swap(true, Ordering::SeqCst) {
        if let Some(tx) = sender.lock().ok().and_then(|mut slot| slot.take()) {
            let _ = tx.send(());
        }
    }
}

/// Return whether the watchdog had to abort a pipe task at its deadline.
async fn drain_pipe(mut task: tokio::task::JoinHandle<()>, timeout: Duration) -> bool {
    if tokio::time::timeout(timeout, &mut task).await.is_ok() {
        return false;
    }
    task.abort();
    task.await.is_err_and(|error| error.is_cancelled())
}

/// Handle to a running JSON-RPC child.
///
/// Cheaply shareable — all internal state is `Arc`-guarded — so adapters can
/// wrap the handle in an `Arc` and hand it to background tasks freely.
pub struct JsonRpcChild {
    writer: Arc<tokio::sync::Mutex<Option<ChildStdin>>>,
    #[cfg(test)]
    pub(crate) callback_write_gate: Mutex<Option<(Value, Arc<CallbackWriteGate>)>>,
    #[cfg(test)]
    pub(crate) prompt_write_gate: Mutex<Option<Arc<PromptWriteGate>>>,
    #[cfg(test)]
    pub(crate) reader_gate: Arc<tokio::sync::Mutex<()>>,
    pending: Arc<Mutex<PendingMap>>,
    next_id: Arc<AtomicU64>,
    default_timeout: Duration,
    notifications_tx: broadcast::Sender<Notification>,
    sequenced_notifications_tx: broadcast::Sender<SequencedNotification>,
    failure_rx: watch::Receiver<Option<TransportFailure>>,
    incoming_rx: Arc<Mutex<Option<mpsc::Receiver<IncomingRequest>>>>,
    ordered_messages_tx: Arc<Mutex<Option<mpsc::Sender<ChildMessage>>>>,
    alive: Arc<AtomicBool>,
    exit_info: Arc<Mutex<Option<ExitInfo>>>,
    shutdown_tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
    /// The first shutdown poll synchronously signals the retained watchdog.
    /// All callers then join its actual process-reap and pipe-drain boundary.
    shutdown_started: Arc<AtomicBool>,
    /// Only workflow-owned children get their own process group. Regular
    /// chat sessions retain their existing lifecycle.
    managed_group: Option<u32>,
    /// The process id at spawn, when the OS reported one.
    pid: Option<u32>,
    // Closed on stdout EOF, even if the child has not yet exited.
    reader_done: watch::Receiver<()>,
    // Published only after actual child wait and all owned pipe joins.
    reaped_rx: tokio::sync::watch::Receiver<Option<Result<(), String>>>,
}

/// Created before spawning the watchdog, so even an unpolled task owns group
/// cleanup. Drop runs before the inner Child can reap/release its leader PID.
struct OwnedRpcProcess {
    inner: tokio::process::Child,
    managed_group: Option<u32>,
}

impl Drop for OwnedRpcProcess {
    fn drop(&mut self) {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if let Some(group) = self.managed_group {
            if self.inner.id() == Some(group) {
                let _ = signal_owned_managed_group(group);
            }
        }
    }
}

/// Cancelling startup must stop its owned child even if a callback/task still
/// holds an Arc. Successful insertion explicitly transfers lifecycle ownership.
pub(crate) struct ManagedStartupGuard {
    child: Arc<JsonRpcChild>,
    task_shutdown: Option<broadcast::Sender<()>>,
    armed: bool,
}

impl ManagedStartupGuard {
    pub(crate) fn set_task_shutdown(&mut self, sender: broadcast::Sender<()>) {
        self.task_shutdown = Some(sender);
    }
    pub(crate) fn disarm(&mut self) { self.armed = false; }
}

impl Drop for ManagedStartupGuard {
    fn drop(&mut self) {
        if self.armed {
            if let Some(sender) = &self.task_shutdown { let _ = sender.send(()); }
            self.child.request_managed_shutdown();
        }
    }
}

impl JsonRpcChild {
    pub(crate) fn managed_startup_guard(self: &Arc<Self>) -> Option<ManagedStartupGuard> {
        self.managed_group.map(|_| ManagedStartupGuard {
            child: Arc::clone(self), task_shutdown: None, armed: true,
        })
    }

    pub(crate) fn request_managed_shutdown(&self) {
        if self.managed_group.is_some() {
            if let Some(sender) = self.shutdown_tx.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = sender.send(());
            }
        }
    }
    /// Spawn a child process and return a handle attached to its stdio.
    ///
    /// Fails with [`RpcChildError::SpawnFailed`] if the executable cannot start.
    /// An unexpected pipe-capture failure after spawn is a protocol error.
    pub async fn spawn(config: SpawnConfig) -> Result<Self, RpcChildError> {
        Self::spawn_mode(config, false, false, false, None, false).await
    }

    /// Standards-driven peers fail closed on malformed framing or callback
    /// loss. Existing native adapters retain their tolerant transport mode.
    pub async fn spawn_strict(config: SpawnConfig) -> Result<Self, RpcChildError> {
        Self::spawn_mode(config, true, false, false, None, false).await
    }

    pub async fn spawn_managed(config: SpawnConfig) -> Result<Self, RpcChildError> {
        Self::spawn_mode(config, false, true, false, None, false).await
    }

    /// Skip EOF grace on stop. Linux and macOS contain the peer in an owned
    /// process group; other platforms immediately terminate the owned child.
    pub async fn spawn_immediate(config: SpawnConfig) -> Result<Self, RpcChildError> {
        Self::spawn_mode(config, false, cfg!(target_os = "linux"), false, None, true).await
    }

    /// App-owned bearer credentials require a minimal inherited environment.
    /// Existing adapters retain their ordinary overlay semantics.
    pub async fn spawn_isolated(config: SpawnConfig) -> Result<Self, RpcChildError> {
        Self::spawn_mode(config, false, false, true, None, false).await
    }

    pub(crate) async fn spawn_owned(
        config: SpawnConfig,
        isolated: bool,
        lease: Arc<std::fs::File>,
    ) -> Result<Self, RpcChildError> {
        Self::spawn_mode(config, false, false, isolated, Some(lease), false).await
    }

    pub(crate) async fn spawn_managed_owned(
        config: SpawnConfig,
        isolated: bool,
        lease: Arc<std::fs::File>,
    ) -> Result<Self, RpcChildError> {
        Self::spawn_mode(config, false, true, isolated, Some(lease), false).await
    }

    async fn spawn_mode(
        config: SpawnConfig,
        strict: bool,
        managed: bool,
        isolated: bool,
        owner_lease: Option<Arc<std::fs::File>>,
        immediate: bool,
    ) -> Result<Self, RpcChildError> {
        #[cfg(target_os = "linux")]
        let _ = immediate;
        let mut cmd = Command::new(&config.program);
        cmd.args(&config.args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        if managed || (immediate && cfg!(target_os = "macos")) {
            cmd.process_group(0);
        }
        #[cfg(not(target_os = "linux"))]
        if managed {
            return Err(RpcChildError::ProtocolError(
                "managed process containment is unavailable on this platform".into(),
            ));
        }

        // Agent CLIs are ordinary host binaries: under an AppImage they would
        // otherwise inherit AppRun's LD_LIBRARY_PATH and link against our
        // bundled libraries. Applied before the caller's overlay so an explicit
        // env pair from `config` still wins. No-op outside an AppImage.
        crate::execution::sanitize_appimage_env_tokio(&mut cmd);

        if isolated {
            cmd.env_clear();
            for key in ["HOME","USER","LOGNAME","PATH","SHELL","LANG","LC_ALL","LC_CTYPE","TERM","COLORTERM","TMPDIR","TMP","TEMP","XDG_RUNTIME_DIR","WAYLAND_DISPLAY","DISPLAY","DBUS_SESSION_BUS_ADDRESS"] {
                if let Some(value) = std::env::var_os(key) {
                    // Clearing the environment also cleared the AppImage fixups above.
                    if key == "PATH" {
                        cmd.env(key, crate::execution::sanitized_child_path());
                    } else {
                        cmd.env(key, value);
                    }
                }
            }
        }
        // Every child here runs for an agent (provider CLIs, sidecars, probes,
        // MCP servers Codemux launches), so it and everything it starts carry
        // the marker. Set after the isolated clear and before the overlay, so
        // a provider's own value wins.
        cmd.env(crate::control_identity::AGENT_PROCESS_ENV, "1");
        // A runtime started from a Codemux terminal (a `codemux-remote task`
        // worker, say) inherits that terminal's Claude Code plugin; its
        // agents get their own tools per session, so they never inherit it.
        // The user's own plugin dirs stay.
        if let Some(kept) = crate::claude_plugin::inherited_without_codemux_dirs() {
            if kept.is_empty() {
                cmd.env_remove(crate::claude_plugin::PLUGIN_DIRS_ENV);
            } else {
                cmd.env(crate::claude_plugin::PLUGIN_DIRS_ENV, kept);
            }
        }
        for (k, v) in &config.env {
            cmd.env(k, v);
        }
        // Every Claude sidecar starts here (desktop and codemux-remote) and
        // relies on the bundled binary's default role, so a role selector
        // must not reach it from the process or from a chat's env overlay;
        // hence after the overlay. The plugin host, the only role selected
        // through the environment, is started elsewhere
        // (`plugins::platform_runtime`).
        cmd.env_remove(crate::bundled_sidecar::ROLE_ENV);
        if let Some(cwd) = &config.cwd {
            cmd.current_dir(cwd);
        }

        let child = cmd.spawn().map_err(RpcChildError::SpawnFailed)?;
        let pid = child.id();
        if let Some(pid) = pid {
            crate::control_identity::register_agent_process(pid);
        }
        let managed_group = if managed || (immediate && cfg!(target_os = "macos")) { child.id() } else { None };
        let mut child = OwnedRpcProcess { inner: child, managed_group };
        let stdin = child.inner.stdin.take().ok_or_else(|| {
            RpcChildError::ProtocolError("spawned child stdin pipe not captured".into())
        })?;
        let stdout = child.inner.stdout.take().ok_or_else(|| {
            RpcChildError::ProtocolError("spawned child stdout pipe not captured".into())
        })?;
        let stderr = child.inner.stderr.take().ok_or_else(|| {
            RpcChildError::ProtocolError("spawned child stderr pipe not captured".into())
        })?;

        let writer = Arc::new(tokio::sync::Mutex::new(Some(stdin)));
        #[cfg(test)]
        let reader_gate = Arc::new(tokio::sync::Mutex::new(()));
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(PendingMap::default()));
        let next_id = Arc::new(AtomicU64::new(1));
        let (notifications_tx, _) = broadcast::channel(NOTIFICATION_CHANNEL_CAPACITY);
        let (sequenced_notifications_tx, _) = broadcast::channel(NOTIFICATION_CHANNEL_CAPACITY);
        let (failure_tx, failure_rx) = watch::channel(None);
        let (incoming_tx, incoming_rx) = mpsc::channel(INCOMING_REQUEST_CHANNEL_CAPACITY);
        let ordered_messages_tx = Arc::new(Mutex::new(None));
        let alive = Arc::new(AtomicBool::new(true));
        let exit_info: Arc<Mutex<Option<ExitInfo>>> = Arc::new(Mutex::new(None));
        let stderr_tail = Arc::new(Mutex::new(StderrTail::default()));
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let shutdown_tx = Arc::new(Mutex::new(Some(shutdown_tx)));
        let shutdown_started = Arc::new(AtomicBool::new(false));
        let (reaped_tx, reaped_rx) = tokio::sync::watch::channel(None);

        // Stderr drain task: accumulates the tail buffer and finishes on EOF.
        let stderr_handle = {
            let stderr_tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                let mut stderr = stderr;
                loop {
                    match stderr.read(&mut buf).await {
                        Ok(0) => break,
                        Ok(n) => {
                            if let Ok(mut tail) = stderr_tail.lock() {
                                tail.push(&buf[..n]);
                            }
                        }
                        Err(_) => break,
                    }
                }
            })
        };

        #[cfg(test)]
        let test_exit_cwd = config.cwd.clone();

        // Reader task: parses stdout lines and routes them. The JoinHandle
        // is handed to the watchdog so it can await EOF before failing
        // pending requests (the module-level "Exit-drain guarantee").
        let (reader_lifetime, reader_done) = watch::channel(());
        let reader_handle = {
            let pending_reader = Arc::clone(&pending);
            let notifications_tx_reader = notifications_tx.clone();
            let sequenced_notifications_tx_reader = sequenced_notifications_tx.clone();
            let failure_tx_reader = failure_tx.clone();
            let incoming_tx_reader = incoming_tx.clone();
            let ordered_messages_tx_reader = ordered_messages_tx.clone();
            let shutdown_tx_reader = Arc::downgrade(&shutdown_tx);
            let shutdown_started_reader = shutdown_started.clone();
            let alive_reader = Arc::clone(&alive);
            let exit_info_reader = Arc::clone(&exit_info);
            #[cfg(test)]
            let reader_gate_reader = reader_gate.clone();
            tokio::spawn(async move {
                let _reader_lifetime = reader_lifetime;
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                let mut sequence = 0u64;
                let frame_limit = max_frame_bytes(strict);
                loop {
                    line.clear();
                    let read = (&mut reader).take(frame_limit + 1).read_line(&mut line).await;
                    match read {
                        Ok(0) => break, // EOF
                        Ok(_) => {
                            #[cfg(test)]
                            let _schedule = reader_gate_reader.lock().await;
                            if line.len() as u64 > frame_limit {
                                // The rest of the line would be misread as new
                                // frames. Fail outstanding work and stop the child.
                                eprintln!("[json_rpc_child] stdout frame exceeds {frame_limit} bytes; stopping child");
                                failure_tx_reader.send_replace(Some(TransportFailure::FrameTooLarge));
                                alive_reader.store(false, Ordering::SeqCst);
                                let pending = pending_reader.lock().map(|mut map| map.drain()).unwrap_or_default();
                                for tx in pending {
                                    let _ = tx.send(Err(RpcChildError::ProtocolError(format!("child stdout frame exceeds {} MiB", frame_limit / (1024 * 1024)))));
                                }
                                if let Some(shutdown_tx) = shutdown_tx_reader.upgrade() {
                                    signal_shutdown(&shutdown_started_reader, &shutdown_tx);
                                }
                                return;
                            }
                            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                            if trimmed.is_empty() {
                                continue;
                            }
                            sequence += 1;
                            if let Err(failure) = route_incoming_line(
                                trimmed,
                                &pending_reader,
                                &notifications_tx_reader,
                                &incoming_tx_reader,
                                strict,
                                sequence,
                                &sequenced_notifications_tx_reader,
                                &ordered_messages_tx_reader,
                            )
                            .await {
                                if let Some(message) = failure.ordered_message_error() {
                                    // A later response cannot certify a turn whose
                                    // earlier state updates could not be delivered.
                                    failure_tx_reader.send_replace(Some(failure));
                                    alive_reader.store(false, Ordering::SeqCst);
                                    let pending = pending_reader.lock().map(|mut map| map.drain()).unwrap_or_default();
                                    for tx in pending {
                                        let _ = tx.send(Err(RpcChildError::ProtocolError(message.into())));
                                    }
                                    if let Some(shutdown_tx) = shutdown_tx_reader.upgrade() {
                                        signal_shutdown(&shutdown_started_reader, &shutdown_tx);
                                    }
                                    return;
                                }
                                if strict {
                                    failure_tx_reader.send_replace(Some(failure));
                                    break;
                                }
                            }
                        }
                        Err(_) => {
                            if strict {
                                failure_tx_reader.send_replace(Some(TransportFailure::ReadFailed));
                            }
                            break;
                        }
                    }
                }
                alive_reader.store(false, Ordering::SeqCst);
                // Nothing can answer a pending request once stdout is gone,
                // but the process may outlive its stdout indefinitely and the
                // watchdog only fails requests after the exit. Fail them here
                // unless the exit lands within a short grace; the watchdog
                // then owns the drain and its more informative error.
                tokio::spawn(async move {
                    tokio::time::sleep(STDOUT_EOF_EXIT_GRACE).await;
                    let stranded = {
                        let Ok(exit) = exit_info_reader.lock() else { return };
                        if exit.is_some() {
                            return;
                        }
                        pending_reader.lock().map(|mut m| m.drain()).unwrap_or_default()
                    };
                    for tx in stranded {
                        let _ = tx.send(Err(RpcChildError::IoError(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "child closed its stdout",
                        ))));
                    }
                });
                // Dropping `incoming_tx_reader` (the only remaining sender
                // besides the watchdog-held clone) will eventually close the
                // channel once watchdog drops its clone too.
            })
        };

        // Watchdog task: owns the Child, waits for either a voluntary exit or
        // a shutdown request, then populates exit_info and wakes pending
        // waiters.
        {
            let pending_watchdog = Arc::clone(&pending);
            let alive_watchdog = Arc::clone(&alive);
            let exit_info_watchdog = Arc::clone(&exit_info);
            let stderr_tail_watchdog = Arc::clone(&stderr_tail);
            let writer_watchdog = Arc::clone(&writer);
            let ordered_messages_tx_watchdog = Arc::clone(&ordered_messages_tx);
            // We intentionally keep the incoming sender inside the watchdog
            // so that the incoming-request channel does not close until the
            // child has truly gone away.
            let _incoming_keepalive = incoming_tx;
            tokio::spawn(async move {
                let exit_status = {
                    #[cfg(any(target_os = "linux", target_os = "macos"))]
                    if let Some(group) = managed_group {
                        wait_managed_child(&mut child, group, shutdown_rx).await
                    } else {
                        tokio::select! {
                            status = child.inner.wait() => status,
                            _ = shutdown_rx => {
                                // The total grace budget includes acquiring stdin: a
                                // blocked write must not delay the owned kill timer.
                                // This cleanup outlives cancellation of any caller.
                                match tokio::time::timeout(GRACEFUL_SHUTDOWN_TIMEOUT, async {
                                    *writer_watchdog.lock().await = None;
                                    child.inner.wait().await
                                }).await {
                                    Ok(s) => s,
                                    Err(_) => {
                                        let _ = child.inner.kill().await;
                                        child.inner.wait().await
                                    }
                                }
                            }
                        }
                    }
                    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                    {
                        tokio::select! {
                            status = child.inner.wait() => status,
                            _ = shutdown_rx => {
                                if immediate {
                                    let _ = child.inner.start_kill();
                                    child.inner.wait().await
                                } else {
                                // The total grace budget includes acquiring stdin: a
                                // blocked write must not delay the owned kill timer.
                                // This cleanup outlives cancellation of any caller.
                                match tokio::time::timeout(GRACEFUL_SHUTDOWN_TIMEOUT, async {
                                    *writer_watchdog.lock().await = None;
                                    child.inner.wait().await
                                }).await {
                                    Ok(s) => s,
                                    Err(_) => {
                                        let _ = child.inner.kill().await;
                                        child.inner.wait().await
                                    }
                                }
                                }
                            }
                        }
                    }
                };

                if exit_status.is_ok() { drop(owner_lease); }
                else if let Some(lease)=owner_lease{std::mem::forget(lease);} // fail closed if OS reap cannot be confirmed
                alive_watchdog.store(false, Ordering::SeqCst);

                let reap_result = exit_status
                    .as_ref()
                    .map(|_| ())
                    .map_err(|e| format!("owned child wait failed: {e}"));
                let code = exit_status.ok().and_then(|s| s.code());
                // Publish exit info immediately so requests arriving from
                // here on fail with the informative `ChildExited` rather
                // than `AlreadyShutdown` while the drain below runs.
                {
                    let tail_snapshot = stderr_tail_watchdog
                        .lock()
                        .map(|t| t.snapshot())
                        .unwrap_or_default();
                    if let Ok(mut slot) = exit_info_watchdog.lock() {
                        *slot = Some(ExitInfo {
                            code,
                            stderr_tail: tail_snapshot,
                        });
                    }
                }

                // Exit-drain guarantee (see module docs): a response the
                // child wrote just before exiting can still be sitting in
                // the kernel pipe buffer. Failing pending requests NOW would
                // drop it — the caller would see "child process exited" for
                // a request the child actually answered (and the reader
                // would later log the orphaned response as an unknown id).
                // Wait for the reader to reach EOF so every buffered message
                // is routed first; bounded because a grandchild inheriting
                // the stdout fd can hold the pipe open indefinitely.
                let ordered = ordered_messages_tx_watchdog.lock().is_ok_and(|route| route.is_some());
                let (stdout_aborted, _) = tokio::join!(
                    drain_pipe(reader_handle, stdout_drain_timeout(ordered)),
                    drain_pipe(stderr_handle, PIPE_DRAIN_TIMEOUT),
                );
                if ordered && stdout_aborted {
                    failure_tx.send_if_modified(|failure| {
                        if failure.is_some() {
                            return false;
                        }
                        *failure = Some(TransportFailure::OrderedMessageDrainTimedOut);
                        true
                    });
                }

                // Refresh the stderr tail: the drain window may have let the
                // stderr task capture the child's final diagnostics too.
                let tail_snapshot = stderr_tail_watchdog
                    .lock()
                    .map(|t| t.snapshot())
                    .unwrap_or_default();
                if let Ok(mut slot) = exit_info_watchdog.lock() {
                    *slot = Some(ExitInfo {
                        code,
                        stderr_tail: tail_snapshot.clone(),
                    });
                }

                #[cfg(test)]
                if let Some(barrier) = exit_drain_test_barrier(test_exit_cwd.as_deref()) {
                    barrier.entered.notify_one();
                    barrier.release.acquire().await.unwrap().forget();
                }

                // Fail every request that is GENUINELY still outstanding —
                // anything the child answered has already been resolved and
                // removed from the map by the reader during the drain.
                let pending_list = pending_watchdog
                    .lock()
                    .map(|mut m| m.drain())
                    .unwrap_or_default();
                let ordered_error = failure_tx.borrow().and_then(TransportFailure::ordered_message_error);
                for tx in pending_list {
                    let error = match ordered_error {
                        Some(message) => RpcChildError::ProtocolError(message.into()),
                        None => RpcChildError::ChildExited { code, stderr_tail: tail_snapshot.clone() },
                    };
                    let _ = tx.send(Err(error));
                }
                // Reference the sender in this closure so it is actually
                // retained until the owned child and pending requests settle.
                drop(_incoming_keepalive);
                drop(failure_tx);
                let _ = reaped_tx.send(Some(reap_result));
            });
        }

        Ok(Self {
            writer,
            #[cfg(test)]
            reader_gate,
            pending,
            next_id,
            default_timeout: config.default_timeout,
            notifications_tx,
            sequenced_notifications_tx,
            failure_rx,
            incoming_rx: Arc::new(Mutex::new(Some(incoming_rx))),
            ordered_messages_tx,
            alive,
            exit_info,
            shutdown_tx,
            shutdown_started,
            reader_done,
            reaped_rx,
            managed_group,
            pid,
            #[cfg(test)]
            callback_write_gate: Mutex::new(None),
            #[cfg(test)]
            prompt_write_gate: Mutex::new(None),
        })
    }

    /// Send a request, awaiting a response bounded by the handle's default
    /// timeout.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, RpcChildError> {
        self.request_with_timeout(method, params, self.default_timeout)
            .await
    }

    /// Send a request with an explicit timeout override.
    pub async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, RpcChildError> {
        self.request_with_sequence(method, params, timeout).await.map(|(value, _)| value)
    }

    /// Await a response together with its actual stdout wire position.
    /// Ordered consumers can reject an older snapshot applied after a drain.
    pub async fn request_with_sequence(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<(Value, u64), RpcChildError> {
        self.request_with_sequence_guarded(method, params, timeout, || async { true }).await
    }

    /// Opt-in authority check under the acquired writer, before the first byte.
    /// Writer acquisition and admission precede the shared write/response deadline.
    /// Callers should retain admitted requests through authority revocation; dropping
    /// a request or expiring its deadline retires any partially written stream.
    pub(crate) async fn request_with_sequence_guarded<G, F>(
        &self, method: &str, params: Value, timeout: Duration, admit: G,
    ) -> Result<(Value, u64), RpcChildError>
    where G: FnOnce() -> F, F: std::future::Future<Output = bool> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(self.exit_or_shutdown());
        }

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel::<PendingResult>();
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| RpcChildError::ProtocolError("pending map poisoned".into()))?;
            map.insert(id, tx);
        }
        let _pending_guard = PendingRequestGuard {
            pending: Arc::clone(&self.pending),
            id,
        };

        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let started = self.write_line_guarded_timed(&request, admit, Some(timeout)).await?;

        match tokio::time::timeout_at(started + timeout, rx).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(err))) => Err(err),
            Ok(Err(_canceled)) => Err(self.exit_or_shutdown()),
            Err(_elapsed) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(id);
                }
                Err(RpcChildError::Timeout {
                    method: method.to_string(),
                    elapsed: timeout,
                })
            }
        }
    }

    pub async fn request_guarded(
        &self,
        method: &str,
        params: Value,
        guard: &dyn dispatch::DispatchGuard,
    ) -> Result<Value, RpcChildError> {
        let timeout = self.default_timeout;
        if !self.alive.load(Ordering::SeqCst) {
            return Err(self.exit_or_shutdown());
        }

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel::<PendingResult>();
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| RpcChildError::ProtocolError("pending map poisoned".into()))?;
            map.insert(id, tx);
        }
        let _pending_guard = PendingRequestGuard {
            pending: Arc::clone(&self.pending),
            id,
        };

        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let written = match tokio::time::timeout(timeout, self.write_line_dispatch_guarded(&request, guard)).await {
            Ok(result) => result,
            Err(_) => Err(RpcChildError::Timeout { method: format!("guarded write: {method}"), elapsed: timeout }),
        };
        if let Err(err) = written {
            // Roll back the pending entry so it does not leak.
            if let Ok(mut map) = self.pending.lock() {
                map.remove(id);
            }
            return Err(err);
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok((result, _)))) => Ok(result),
            Ok(Ok(Err(err))) => Err(err),
            Ok(Err(_canceled)) => Err(self.exit_or_shutdown()),
            Err(_elapsed) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(id);
                }
                Err(RpcChildError::Timeout {
                    method: method.to_string(),
                    elapsed: timeout,
                })
            }
        }
    }

    /// Send an outgoing notification (no response expected).
    pub async fn notify(&self, method: &str, params: Value) -> Result<(), RpcChildError> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(self.exit_or_shutdown());
        }
        let notification = serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.write_line(&notification).await
    }

    /// Take ownership of the single receiver that yields server-initiated
    /// requests. Only the first call returns `Some`; later calls get `None`
    /// so the receiver is not aliased.
    pub fn incoming_requests(&self) -> Option<mpsc::Receiver<IncomingRequest>> {
        self.incoming_rx
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
    }

    /// Route requests and notifications to one consumer in stdout order.
    /// Once selected, the previous receivers contain only messages already
    /// routed before the switch.
    pub(crate) fn ordered_messages(&self) -> Option<mpsc::Receiver<ChildMessage>> {
        let (tx, rx) =
            mpsc::channel(NOTIFICATION_CHANNEL_CAPACITY + INCOMING_REQUEST_CHANNEL_CAPACITY);
        let mut slot = self.ordered_messages_tx.lock().ok()?;
        if slot.is_some() {
            return None;
        }
        *slot = Some(tx);
        Some(rx)
    }

    /// Answer a server-initiated request, mirroring JSON-RPC 2.0's response
    /// shape: either `result` or `error` is populated. The caller provides
    /// the original request id verbatim.
    pub async fn respond(
        &self,
        incoming_id: Value,
        result: Result<Value, RpcError>,
    ) -> Result<(), RpcChildError> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(self.exit_or_shutdown());
        }
        let response = match result {
            Ok(value) => serde_json::json!({
                "jsonrpc": "2.0",
                "id": incoming_id,
                "result": value,
            }),
            Err(err) => serde_json::json!({
                "jsonrpc": "2.0",
                "id": incoming_id,
                "error": err,
            }),
        };
        let response = if self.managed_group.is_some() {
            bound_managed_response(response)?
        } else {
            response
        };
        self.write_line(&response).await
    }

    /// Subscribe to the broadcast stream of incoming notifications.
    pub fn notifications(&self) -> broadcast::Receiver<Notification> {
        self.notifications_tx.subscribe()
    }

    pub fn sequenced_notifications(&self) -> broadcast::Receiver<SequencedNotification> {
        self.sequenced_notifications_tx.subscribe()
    }

    /// A late subscriber still sees a retained transport failure.
    pub fn transport_failures(&self) -> watch::Receiver<Option<TransportFailure>> {
        self.failure_rx.clone()
    }

    /// Close stdin, wait up to 2s for the child to exit on its own, and
    /// then kill it if it has not.
    ///
    /// Idempotent: exactly one caller starts shutdown; concurrent callers
    /// wait for the same actual process-reap and pipe-drain boundary.
    pub async fn shutdown(&self) -> Result<(), RpcChildError> {
        // The watchdog, not this cancellable caller, closes/kills/reaps.
        signal_shutdown(&self.shutdown_started, &self.shutdown_tx);
        let mut receipt = self.reaped_rx.clone();
        let ordered = self.ordered_messages_tx.lock().is_ok_and(|route| route.is_some());
        let timeout = GRACEFUL_SHUTDOWN_TIMEOUT + stdout_drain_timeout(ordered) + Duration::from_secs(1);
        let cleanup = async {
            loop {
                if let Some(result) = receipt.borrow().clone() {
                    return result.map_err(RpcChildError::ProtocolError);
                }
                receipt.changed().await.map_err(|_| RpcChildError::ProtocolError(
                    "child reap watchdog disappeared without acknowledgement".into(),
                ))?;
            }
        };
        tokio::time::timeout(timeout, cleanup).await.map_err(|_| RpcChildError::Timeout {
            method: "shutdown/reap".into(), elapsed: timeout,
        })?
    }

    /// Owned credential processes join the same reap and pipe-drain boundary.
    /// Shutdown initiation is retained by the watchdog if the caller cancels.
    pub(crate) async fn shutdown_owned(&self) -> Result<(), RpcChildError> {
        self.shutdown().await
    }
    /// The child's process id at spawn, when the OS reported one.
    pub(crate) fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// Closes after the last stdout frame is routed, even for late subscribers.
    /// A receiver does not keep the child alive.
    pub(crate) fn disconnect_signal(&self) -> watch::Receiver<()> {
        self.reader_done.clone()
    }

    /// Whether the child process is still running (best-effort).
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// Verify the owned process group is gone. A stop RPC or a closed
    /// session map is insufficient evidence for releasing workflow leases.
    pub async fn shutdown_managed(&self) -> Result<(), RpcChildError> {
        let Some(group) = self.managed_group else {
            return Err(RpcChildError::ProtocolError(
                "child was not spawned as a managed attempt".into(),
            ));
        };
        #[cfg(unix)]
        {
            // The watchdog signals the group before reaping its owned leader,
            // on both voluntary exit and shutdown. Never signal a numeric PGID
            // here: the leader may already be reaped and its PID reused.
            // Request stop before waiting for the writer lock: a sidecar that
            // stopped reading can leave a write blocked on pipe backpressure.
            self.request_managed_shutdown();
            self.shutdown().await?;
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            loop {
                let exists = unsafe { libc::kill(-(group as i32), 0) } == 0
                    || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH);
                if !self.is_alive() && !exists {
                    return Ok(());
                }
                if std::time::Instant::now() >= deadline {
                    return Err(RpcChildError::ProtocolError(
                        "managed process group quiescence is unconfirmed".into(),
                    ));
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        #[cfg(not(unix))]
        {
            let _ = group;
            Err(RpcChildError::ProtocolError(
                "managed containment unavailable".into(),
            ))
        }
    }

    pub fn managed_evidence(&self) -> Result<Value, RpcChildError> {
        let group = self.managed_group.ok_or_else(|| {
            RpcChildError::ProtocolError("unmanaged child has no workflow evidence".into())
        })?;
        #[cfg(target_os = "linux")]
        {
            fn start(pid: u32) -> Result<u64, RpcChildError> {
                let stat = std::fs::read_to_string(format!("/proc/{pid}/stat"))
                    .map_err(RpcChildError::IoError)?;
                stat.rsplit_once(") ")
                    .and_then(|(_, tail)| tail.split_whitespace().nth(19))
                    .and_then(|v| v.parse().ok())
                    .ok_or_else(|| {
                        RpcChildError::ProtocolError("process start identity is unavailable".into())
                    })
            }
            let boot_id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
                .map_err(RpcChildError::IoError)?;
            Ok(
                serde_json::json!({"kind":"linux_process_group","pid":group,"start_time_ticks":start(group)?,"boot_id":boot_id.trim(),
                "host_pid":std::process::id(),"host_start_time_ticks":start(std::process::id())?}),
            )
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = group;
            Err(RpcChildError::ProtocolError(
                "durable managed process identity is unavailable on this platform".into(),
            ))
        }
    }

    async fn write_line(&self, value: &Value) -> Result<(), RpcChildError> {
        self.write_line_guarded(value, || async { true }).await
    }
    async fn write_line_guarded<G, F>(&self, value: &Value, admit: G) -> Result<(), RpcChildError>
    where G: FnOnce() -> F, F: std::future::Future<Output = bool> {
        self.write_line_guarded_timed(value, admit, None).await.map(|_| ())
    }

    /// Return the transport start so requests retain one budget through the ACK.
    /// Notifications keep their existing unbounded write policy.
    async fn write_line_guarded_timed<G, F>(
        &self, value: &Value, admit: G, timeout: Option<Duration>,
    ) -> Result<tokio::time::Instant, RpcChildError>
    where G: FnOnce() -> F, F: std::future::Future<Output = bool> {
        #[cfg(test)]
        let schedule = self.callback_write_gate.lock().unwrap().clone();
        #[cfg(test)]
        let prompt_schedule = if value["method"] == "session/prompt" {
            self.prompt_write_gate.lock().unwrap().take()
        } else { None };
        #[cfg(test)]
        if let Some(gate) = &prompt_schedule { gate.request_waiting.notify_one(); }
        #[cfg(test)]
        if let Some((_, gate)) = &schedule {
            if matches!(value["method"].as_str(), Some("session/set_config_option" | "session/set_model")) {
                gate.request_waiting.notify_one();
            }
            if value["method"] == "session/cancel" { gate.cancel_waiting.notify_one(); }
        }
        let mut guard = self.writer.lock().await;
        #[cfg(test)]
        if let Some(gate) = &prompt_schedule {
            gate.held.notify_one();
            gate.release.notified().await;
        }
        #[cfg(test)]
        if let Some((id, gate)) = schedule {
            if value.get("method").is_none() && value["id"] == id {
                gate.held.notify_one();
                gate.release.notified().await;
            }
        }
        let writer = guard.as_mut().ok_or(RpcChildError::AlreadyShutdown)?;
        let line = encode_frame(value, self.managed_group.is_some())?;
        if !admit().await { return Err(RpcChildError::CancelledBeforeWrite); }
        // A guarded writer can quarantine a partial frame while this caller
        // waits for stdin. Never append another frame to that broken stream.
        if !self.alive.load(Ordering::SeqCst) { return Err(self.exit_or_shutdown()); }
        let started = tokio::time::Instant::now();
        let write = async {
            // Count successful writes: cancellation before any byte is harmless,
            // but a real prefix must quarantine before the writer is released.
            let mut frame = PartialFrame {
                started: false,
                complete: false,
                alive: self.alive.clone(),
                shutdown_tx: self.shutdown_tx.clone(),
                shutdown_started: self.shutdown_started.clone(),
            };
            let mut offset = 0;
            while offset < line.len() {
                let bytes = &line[offset..];
                #[cfg(test)]
                let bytes = if offset == 0 && prompt_schedule.as_ref().is_some_and(|gate| gate.partial) {
                    &bytes[..1]
                } else { bytes };
                let n = writer.write(bytes).await.map_err(RpcChildError::IoError)?;
                if n == 0 {
                    return Err(RpcChildError::IoError(std::io::ErrorKind::WriteZero.into()));
                }
                frame.started = true;
                offset += n;
                #[cfg(test)]
                if let Some(gate) = &prompt_schedule {
                    if gate.partial && offset == 1 {
                        gate.partial_written.notify_one();
                        gate.finish_frame.notified().await;
                    }
                }
            }
            frame.complete = true;
            writer.flush().await.map_err(RpcChildError::IoError)
        };
        match timeout {
            Some(timeout) => tokio::time::timeout_at(started + timeout, write).await.map_err(|_| RpcChildError::Timeout {
                method: value["method"].as_str().unwrap_or("write").to_owned(),
                elapsed: timeout,
            })?,
            None => write.await,
        }?;
        Ok(started)
    }

    async fn write_line_dispatch_guarded(
        &self,
        value: &Value,
        admission: &dyn dispatch::DispatchGuard,
    ) -> Result<(), RpcChildError> {
        use std::{pin::Pin, task::Poll};
        use tokio::io::AsyncWrite;
        let line = encode_frame(value, self.managed_group.is_some())?;
        #[cfg(test)]
        let test_gate = TEST_WRITE_GATES
            .lock()
            .unwrap()
            .iter()
            .find(|(key, _)| String::from_utf8_lossy(&line).contains(key.as_str()))
            .map(|(_, g)| g.clone());
        let mut guard = self.writer.lock().await;
        if !self.alive.load(Ordering::SeqCst) {
            return Err(self.exit_or_shutdown());
        }
        let writer = guard.as_mut().ok_or(RpcChildError::AlreadyShutdown)?;
        let mut frame = PartialFrame {
            started: false,
            complete: false,
            alive: self.alive.clone(),
            shutdown_tx: self.shutdown_tx.clone(),
            shutdown_started: self.shutdown_started.clone(),
        };
        let mut offset = 0;
        // Once bytes cross stdin, finish the frame under the writer lock.
        // Never leave a partial frame in the shared ordinary RPC stream.
        while offset < line.len() {
            let n = std::future::poll_fn(|cx| {
                if offset == 0 {
                    admission.register(cx.waker());
                }
                let mut write = || {
                    #[cfg(test)]
                    if let Some(gate) = &test_gate {
                        if (offset > 0 || !gate.partial) && !gate.released.load(Ordering::SeqCst) {
                            gate.waker.register(cx.waker());
                            gate.entered.notify_one();
                            if !gate.released.load(Ordering::SeqCst) {
                                return Poll::Pending;
                            }
                        }
                        if offset == 0 && gate.partial {
                            return Pin::new(&mut *writer).poll_write(cx, &line[..8]);
                        }
                    }
                    Pin::new(&mut *writer).poll_write(cx, &line[offset..])
                };
                if offset == 0 {
                    match admission.poll_first(&mut write) {
                        Ok(poll) => poll.map_err(RpcChildError::IoError),
                        Err(error) => Poll::Ready(Err(RpcChildError::ProtocolError(error))),
                    }
                } else {
                    write().map_err(RpcChildError::IoError)
                }
            })
            .await?;
            if n == 0 {
                return Err(RpcChildError::IoError(std::io::ErrorKind::WriteZero.into()));
            }
            frame.started = true;
            offset += n;
        }
        frame.complete = true;
        writer.flush().await.map_err(RpcChildError::IoError)
    }

    /// Pick the most informative error given that [`alive`] has flipped
    /// false: either a real `ChildExited` with diagnostics, or the generic
    /// `AlreadyShutdown` if exit info is not yet populated.
    fn exit_or_shutdown(&self) -> RpcChildError {
        if let Some(message) = self.failure_rx.borrow().and_then(TransportFailure::ordered_message_error) {
            return RpcChildError::ProtocolError(message.into());
        }
        if let Ok(slot) = self.exit_info.lock() {
            if let Some(info) = slot.clone() {
                return RpcChildError::ChildExited {
                    code: info.code,
                    stderr_tail: info.stderr_tail,
                };
            }
        }
        RpcChildError::AlreadyShutdown
    }
}

// Scheduling-only, keyed by the disposable child CWD. Hold the actual
// watchdog between alive=false and pending-RPC cleanup; never fabricate EOF
// or a cancellation result. Production compilation contains no hook.
#[cfg(test)]
pub(crate) struct ExitDrainTestBarrier {
    pub entered: tokio::sync::Notify,
    pub release: tokio::sync::Semaphore,
}
#[cfg(test)]
fn exit_drain_test_barriers() -> &'static Mutex<std::collections::HashMap<std::path::PathBuf, Arc<ExitDrainTestBarrier>>> {
    static BARRIERS: std::sync::OnceLock<Mutex<std::collections::HashMap<std::path::PathBuf, Arc<ExitDrainTestBarrier>>>> = std::sync::OnceLock::new();
    BARRIERS.get_or_init(Default::default)
}
#[cfg(test)]
pub(crate) fn install_exit_drain_test_barrier(cwd: &std::path::Path) -> Arc<ExitDrainTestBarrier> {
    let barrier = Arc::new(ExitDrainTestBarrier { entered: Default::default(), release: tokio::sync::Semaphore::new(0) });
    assert!(exit_drain_test_barriers().lock().unwrap().insert(cwd.to_path_buf(), barrier.clone()).is_none());
    barrier
}
#[cfg(test)]
fn exit_drain_test_barrier(cwd: Option<&std::path::Path>) -> Option<Arc<ExitDrainTestBarrier>> {
    cwd.and_then(|cwd| exit_drain_test_barriers().lock().unwrap().remove(cwd))
}

fn encode_frame(value: &Value, managed: bool) -> Result<Vec<u8>, RpcChildError> {
    let mut line = serde_json::to_vec(value).map_err(|err| {
        RpcChildError::ProtocolError(format!("failed to encode outgoing message: {err}"))
    })?;
    line.push(b'\n');
    if managed && line.len() > MANAGED_MAX_FRAME_BYTES {
        return Err(RpcChildError::ProtocolError(
            "managed RPC frame exceeds 2 MiB wire limit".into(),
        ));
    }
    Ok(line)
}

fn bound_managed_response(response: Value) -> Result<Value, RpcChildError> {
    if encode_frame(&response, false)?.len() <= MANAGED_MAX_FRAME_BYTES {
        return Ok(response);
    }
    let error = serde_json::json!({"jsonrpc":"2.0","id":response.get("id"),
        "error":{"code":-32000,"message":"Managed tool response exceeds 2 MiB wire limit; reduce response size or split requests"}});
    // A hostile oversized request ID must not turn the bounded error into
    // another oversized frame.
    encode_frame(&error, true)?;
    Ok(error)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn managed_leader_exited(pid: u32) -> std::io::Result<bool> {
    loop {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(libc::P_PID, pid as libc::id_t, &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT)
        };
        if result == 0 {
            #[cfg(target_os = "linux")]
            let exited_pid = unsafe { info.si_pid() };
            #[cfg(target_os = "macos")]
            let exited_pid = info.si_pid;
            return Ok(exited_pid == pid as i32);
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
async fn wait_managed_child(
    child: &mut OwnedRpcProcess,
    group: u32,
    shutdown: oneshot::Receiver<()>,
) -> std::io::Result<std::process::ExitStatus> {
    let exited = async {
        loop {
            if managed_leader_exited(group)? { return Ok::<_, std::io::Error>(()); }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::select! {
        result = exited => result?,
        _ = shutdown => { managed_leader_exited(group)?; }
    }
    // WNOWAIT keeps the owned leader (including a zombie) unreaped. Its PID
    // cannot be reused until this sole owner calls child.wait() below, so the
    // negative-PGID signal cannot target a recycled, unrelated process group.
    signal_owned_managed_group(group)?;
    let status = child.inner.wait().await;
    if status.is_ok() { child.managed_group = None; }
    status
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn signal_owned_managed_group(group: u32) -> std::io::Result<()> {
    managed_leader_exited(group)?;
    let result = unsafe { libc::kill(-(group as i32), libc::SIGKILL) };
    if result != 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ESRCH) { return Err(error); }
    }
    Ok(())
}

#[cfg(test)]
#[path = "../../tests/helpers/custom_acp_python.rs"]
mod test_python;
#[cfg(test)]
mod ordered_message_tests {
    use super::*;
    use serde_json::json;

    async fn burst_peer(exit_after_response: bool) -> (JsonRpcChild, mpsc::Receiver<ChildMessage>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let script = r#"
import json, sys

def send(frame):
    print(json.dumps({"jsonrpc": "2.0", **frame}), flush=True)

prompt = json.loads(sys.stdin.readline())
for index in range(int(sys.argv[1])):
    send({"method": "session/update", "params": {"update": {
        "sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": str(index)}
    }}})
send({"method": "session/update", "params": {"update": {
    "sessionUpdate": "tool_call_update", "toolCallId": "shell", "status": "completed",
    "rawOutput": {"text": "final shell output", "exitCode": 7}
}}})
send({"id": prompt["id"], "result": {"stopReason": "end_turn"}})
if sys.argv[2] == "stay":
    sys.stdin.read()
"#;
        let child = JsonRpcChild::spawn(SpawnConfig {
            program: test_python::executable().into(),
            args: vec![
                "-I".into(), "-u".into(), "-c".into(), script.into(),
                (NOTIFICATION_CHANNEL_CAPACITY + INCOMING_REQUEST_CHANNEL_CAPACITY).to_string(),
                if exit_after_response { "exit" } else { "stay" }.into(),
            ],
            env: HashMap::new(),
            cwd: Some(dir.path().into()),
            default_timeout: Duration::from_secs(15),
        }).await.unwrap();
        let messages = child.ordered_messages().unwrap();
        (child, messages, dir)
    }

    async fn assert_burst_delivers_final_result(exit_after_response: bool) {
        let (child, mut messages, _dir) = burst_peer(exit_after_response).await;
        let capacity = messages.max_capacity();
        let prompt = child.request("session/prompt", json!({}));
        tokio::pin!(prompt);
        tokio::select! {
            response = &mut prompt => panic!("response overtook the full message queue: {response:?}"),
            result = tokio::time::timeout(Duration::from_secs(10), async {
                while messages.len() < capacity {
                    tokio::task::yield_now().await;
                }
            }) => result.expect("the fixture must fill the queue"),
        }
        if exit_after_response {
            tokio::time::timeout(PIPE_DRAIN_TIMEOUT, async {
                while child.exit_info.lock().unwrap().is_none() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }).await.expect("the peer must exit after flushing the prompt response");
            tokio::time::sleep(PIPE_DRAIN_TIMEOUT + Duration::from_millis(250)).await;
        }
        assert!(futures_util::poll!(&mut prompt).is_pending());
        let drain = async {
            for index in 0..capacity {
                let Some(ChildMessage::Notification(notification)) = messages.recv().await else {
                    panic!("expected notification {index}");
                };
                assert_eq!(notification.params["update"]["content"]["text"], index.to_string());
            }
            let Some(ChildMessage::Notification(terminal)) = messages.recv().await else {
                panic!("expected terminal shell update");
            };
            assert_eq!(terminal.params["update"]["status"], "completed");
            assert_eq!(terminal.params["update"]["rawOutput"], json!({
                "text": "final shell output", "exitCode": 7
            }));
        };
        let (response, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(prompt, drain)
        }).await.expect("the reader must resume after the queue drains");
        assert_eq!(response.unwrap()["stopReason"], "end_turn");
        child.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn ordered_message_burst_delivers_terminal_shell_update_before_prompt_response() {
        assert_burst_delivers_final_result(false).await;
    }

    #[tokio::test]
    async fn ordered_message_burst_recovers_after_the_child_exits() {
        assert_burst_delivers_final_result(true).await;
    }

    async fn assert_stalled_queue_fails_prompt(exit_after_response: bool) {
        let (child, messages, _dir) = burst_peer(exit_after_response).await;
        let error = child.request("session/prompt", json!({})).await.unwrap_err();
        assert_eq!(messages.len(), messages.max_capacity());
        assert!(matches!(error, RpcChildError::ProtocolError(message) if message.contains("stream is incomplete")));
        assert_eq!(*child.transport_failures().borrow(), Some(TransportFailure::OrderedMessageStalled));
        assert!(!child.is_alive());
        child.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn stalled_ordered_message_queue_fails_the_prompt() {
        assert_stalled_queue_fails_prompt(false).await;
    }

    #[tokio::test]
    async fn stalled_ordered_message_queue_fails_the_prompt_after_exit() {
        assert_stalled_queue_fails_prompt(true).await;
    }
}

#[cfg(test)]
mod admission_tests {
    use super::*;
    use serde_json::json;
    async fn peer(strict: bool, pause_read: bool) -> (JsonRpcChild, tempfile::TempDir, u64) {
        let dir = tempfile::tempdir().unwrap();
        let config = SpawnConfig {
            program: test_python::executable().into(),
            args: vec!["-I".into(), "-u".into(), "-c".into(), r#"import json,os,sys,time
print(json.dumps({'jsonrpc':'2.0','method':'ready','params':{'pid':os.getpid()}}),flush=True)
if sys.argv[1]=='pause':
    deadline=time.monotonic()+10
    while not os.path.exists('read') and time.monotonic()<deadline: time.sleep(.005)
for line in sys.stdin:
    q=json.loads(line)
    time.sleep(q['params'].get('delay',0))
    print(json.dumps({'jsonrpc':'2.0','id':q['id'],'result':{'bytes':len(q['params'].get('text',''))}}),flush=True)
"#.into(), if pause_read { "pause" } else { "read" }.into()],
            cwd: Some(dir.path().to_owned()),
            env: HashMap::from([("HOME".into(),dir.path().to_string_lossy().into_owned()),("TMPDIR".into(),dir.path().to_string_lossy().into_owned())]),
            default_timeout: Duration::from_secs(4),
        };
        let child = if strict { JsonRpcChild::spawn_strict(config).await } else { JsonRpcChild::spawn(config).await }.unwrap();
        let ready = tokio::time::timeout(Duration::from_secs(2), child.notifications().recv()).await.unwrap().unwrap();
        (child, dir, ready.params["pid"].as_u64().unwrap())
    }
    fn reaped(pid: u64) {
        #[cfg(target_os = "linux")]
        assert!(!PathBuf::from(format!("/proc/{pid}")).exists());
        #[cfg(not(target_os = "linux"))]
        let _ = pid;
    }
    async fn writer_admission(strict: bool) {
        let (child, _dir, pid) = peer(strict, false).await;
        let writer = child.writer.lock().await;
        let admitted = AtomicBool::new(true);
        let request = child.request_with_sequence_guarded("guarded", json!({}), Duration::from_secs(4), || async { admitted.load(Ordering::SeqCst) });
        tokio::pin!(request);
        assert!(futures_util::poll!(&mut request).is_pending());
        assert_eq!(child.pending.lock().unwrap().inner.len(), 1);
        admitted.store(false, Ordering::SeqCst);
        drop(writer);
        let denied = request.await;
        assert!(matches!(denied, Err(RpcChildError::CancelledBeforeWrite)));
        assert!(child.pending.lock().unwrap().inner.is_empty(), "denied request must release exact correlation ID");
        assert!(child.transport_failures().borrow().is_none(), "local admission denial is not transport health");
        // Ordinary built-ins ignore the unrelated revoked authority and still
        // write/settle with their original numeric correlation, on either mode.
        let default = child.request("default", json!({"text":"ok"})).await.unwrap();
        assert_eq!(default["bytes"], json!(2));
        let accepted = child.request_with_sequence_guarded("accepted", json!({"text":"yes"}), Duration::from_secs(4), || async { true }).await.unwrap();
        assert_eq!(accepted.0["bytes"], json!(3));
        assert!(child.pending.lock().unwrap().inner.is_empty());
        child.shutdown().await.unwrap();
        reaped(pid);
    }
    async fn oversized_frame_fails_the_child(strict: bool) {
        let dir = tempfile::tempdir().unwrap();
        let config = SpawnConfig {
            program: test_python::executable().into(),
            args: vec!["-I".into(), "-u".into(), "-c".into(), format!(r#"import sys
sys.stdin.readline()
sys.stdout.write('x'*{}+'\n'+'{{"jsonrpc":"2.0","id":1,"result":{{}}}}\n')
sys.stdout.flush()
sys.stdin.read()
"#, max_frame_bytes(strict) + 1)],
            cwd: Some(dir.path().to_owned()),
            env: HashMap::from([("HOME".into(),dir.path().to_string_lossy().into_owned()),("TMPDIR".into(),dir.path().to_string_lossy().into_owned())]),
            default_timeout: Duration::from_secs(20),
        };
        let child = if strict { JsonRpcChild::spawn_strict(config).await } else { JsonRpcChild::spawn(config).await }.unwrap();
        let result = child.request("big", json!({})).await;
        assert!(matches!(result, Err(RpcChildError::ProtocolError(ref message)) if message.contains(&format!("{} MiB", max_frame_bytes(strict) / (1024 * 1024)))), "{result:?}");
        assert_eq!(*child.transport_failures().borrow(), Some(TransportFailure::FrameTooLarge));
        assert!(!child.is_alive());
        tokio::time::timeout(Duration::from_secs(10), async { while child.exit_info.lock().unwrap().is_none() { tokio::time::sleep(Duration::from_millis(20)).await; } }).await.expect("oversized frame stops the child");
    }
    #[tokio::test]
    async fn oversized_frame_fails_tolerant_child() { oversized_frame_fails_the_child(false).await; }
    #[tokio::test]
    async fn oversized_frame_fails_strict_child() { oversized_frame_fails_the_child(true).await; }
    #[tokio::test]
    async fn renewed_guarded_denial_leaves_tolerant_default_requests_unchanged() { writer_admission(false).await; }
    #[tokio::test]
    async fn renewed_guarded_denial_leaves_strict_default_requests_unchanged() { writer_admission(true).await; }
    #[tokio::test]
    async fn renewed_guarded_partial_write_keeps_owned_frame_after_revocation() {
        let (child, dir, pid) = peer(true, true).await;
        let admitted = AtomicBool::new(true);
        let checked = AtomicBool::new(false);
        let request = child.request_with_sequence_guarded("large", json!({"text":"x".repeat(4 * 1024 * 1024)}), Duration::from_secs(4), || async {
            checked.store(true, Ordering::SeqCst);
            admitted.load(Ordering::SeqCst)
        });
        tokio::pin!(request);
        assert!(futures_util::poll!(&mut request).is_pending(), "actual nonreading stdin must block the owned frame");
        assert!(checked.load(Ordering::SeqCst));
        assert!(child.writer.try_lock().is_err(), "frame already owns writer, not merely its queue");
        admitted.store(false, Ordering::SeqCst);
        std::fs::write(dir.path().join("read"), b"release").unwrap();
        let result = tokio::time::timeout(Duration::from_secs(4), request).await.unwrap().unwrap();
        assert_eq!(result.0["bytes"], json!(4 * 1024 * 1024), "revocation after admission must retain whole frame and ACK");
        assert!(child.pending.lock().unwrap().inner.is_empty());
        child.shutdown().await.unwrap();
        reaped(pid);
    }

    async fn stalled_request_times_out(strict: bool) {
        let (child, _dir, pid) = peer(strict, true).await;
        let timeout = Duration::from_millis(200);
        let result = tokio::time::timeout(Duration::from_secs(2), child.request_with_timeout(
            "stalled", json!({"text": "x".repeat(4 * 1024 * 1024)}), timeout,
        )).await;
        let retired = !child.is_alive();
        let pending_empty = child.pending.lock().unwrap().inner.is_empty();
        let writer_released = child.writer.try_lock().is_ok();
        // Clean up even on the unfixed implementation's outer timeout.
        child.shutdown().await.unwrap();
        reaped(pid);
        assert!(matches!(result, Ok(Err(RpcChildError::Timeout { method, elapsed }))
            if method == "stalled" && elapsed == timeout), "stalled stdin outlived the request deadline");
        assert!(retired, "timing out a partial frame must retire the stream");
        assert!(pending_empty, "timed-out request retained its correlation ID");
        assert!(writer_released, "timed-out write retained the writer lock");
    }

    #[tokio::test]
    async fn rpc_deadline_bounds_stalled_tolerant_stdin() { stalled_request_times_out(false).await; }

    #[tokio::test]
    async fn rpc_deadline_bounds_stalled_strict_stdin() { stalled_request_times_out(true).await; }

    async fn admission_wait_preserves_budget(allow: bool) {
        let (child, _dir, pid) = peer(true, false).await;
        let writer = child.writer.lock().await;
        let checked = AtomicBool::new(false);
        let release = tokio::sync::Notify::new();
        let request = child.request_with_sequence_guarded(
            "queued", json!({"text": "ok"}), Duration::from_millis(100), || async {
                checked.store(true, Ordering::SeqCst);
                release.notified().await;
                allow
            },
        );
        tokio::pin!(request);
        assert!(tokio::time::timeout(Duration::from_millis(200), request.as_mut()).await.is_err());
        assert!(!checked.load(Ordering::SeqCst), "authority must be checked under the acquired writer");
        drop(writer);
        assert!(tokio::time::timeout(Duration::from_millis(200), request.as_mut()).await.is_err(), "admission waits do not consume the transport budget");
        assert!(checked.load(Ordering::SeqCst));
        assert!(child.is_alive(), "no request bytes crossed stdin");
        release.notify_one();
        let result = request.await;
        assert!(child.pending.lock().unwrap().inner.is_empty());
        let next = child.request("next", json!({"text": "ok"})).await;
        child.shutdown().await.unwrap();
        reaped(pid);
        if allow {
            assert_eq!(result.unwrap().0["bytes"], json!(2));
        } else {
            assert!(matches!(result, Err(RpcChildError::CancelledBeforeWrite)));
        }
        assert_eq!(next.unwrap()["bytes"], json!(2));
    }

    #[tokio::test]
    async fn rpc_deadline_excludes_waits_before_acceptance() { admission_wait_preserves_budget(true).await; }

    #[tokio::test]
    async fn rpc_deadline_excludes_waits_before_denial() { admission_wait_preserves_budget(false).await; }

    #[tokio::test]
    async fn rpc_deadline_is_shared_by_write_and_response() {
        let (child, dir, pid) = peer(true, true).await;
        let gate = Arc::new(PromptWriteGate { partial: true, ..Default::default() });
        *child.prompt_write_gate.lock().unwrap() = Some(gate.clone());
        gate.release.notify_one();
        let request = child.request_with_sequence("session/prompt", json!({"delay": 0.3}), Duration::from_millis(450));
        tokio::pin!(request);
        tokio::select! {
            _ = gate.partial_written.notified() => {},
            result = request.as_mut() => panic!("request settled before the partial-write barrier: {result:?}"),
            _ = tokio::time::sleep(Duration::from_secs(2)) => panic!("partial-write barrier not reached"),
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        std::fs::write(dir.path().join("read"), b"release").unwrap();
        gate.finish_frame.notify_one();
        let result = request.await;
        assert!(child.pending.lock().unwrap().inner.is_empty());
        assert!(child.is_alive(), "a complete frame awaiting its response must not retire the child");
        // The late response has its old ID and must not satisfy this request.
        let next = child.request("next", json!({"text": "next"})).await;
        child.shutdown().await.unwrap();
        reaped(pid);
        assert!(matches!(result, Err(RpcChildError::Timeout { .. })), "write and response received separate timeout budgets: {result:?}");
        assert_eq!(next.unwrap()["bytes"], json!(4));
    }

    #[tokio::test]
    async fn rpc_deadline_cancelled_partial_frame_retires_before_queued_writer() {
        let (child, _dir, pid) = peer(true, true).await;
        let gate = Arc::new(PromptWriteGate { partial: true, ..Default::default() });
        *child.prompt_write_gate.lock().unwrap() = Some(gate.clone());
        gate.release.notify_one();
        let queued = child.request("queued", json!({}));
        tokio::pin!(queued);
        {
            let partial = child.request("session/prompt", json!({"text": "partial"}));
            tokio::pin!(partial);
            tokio::select! {
                _ = gate.partial_written.notified() => {},
                result = partial.as_mut() => panic!("request settled before the partial-write barrier: {result:?}"),
                _ = tokio::time::sleep(Duration::from_secs(2)) => panic!("partial-write barrier not reached"),
            }
            assert!(child.writer.try_lock().is_err());
            assert!(futures_util::poll!(&mut queued).is_pending());
            assert_eq!(child.pending.lock().unwrap().inner.len(), 2);
        } // Drop the actual request after a real prefix crossed ChildStdin.
        let retired = !child.is_alive();
        assert_eq!(child.pending.lock().unwrap().inner.len(), 1, "cancelled request must release only its own correlation ID");
        let result = tokio::time::timeout(Duration::from_millis(200), queued.as_mut()).await;
        drop(queued);
        child.shutdown().await.unwrap();
        reaped(pid);
        assert!(retired, "partial-frame cancellation must quarantine synchronously");
        assert!(matches!(result, Ok(Err(RpcChildError::AlreadyShutdown | RpcChildError::ChildExited { .. }))), "queued writer reused a truncated stream: {result:?}");
        assert!(child.pending.lock().unwrap().inner.is_empty());
    }
}

/// Parse and dispatch a single line of stdout.
async fn route_incoming_line(
    line: &str,
    pending: &Arc<Mutex<PendingMap>>,
    notifications_tx: &broadcast::Sender<Notification>,
    incoming_tx: &mpsc::Sender<IncomingRequest>,
    strict: bool,
    sequence: u64,
    sequenced_notifications_tx: &broadcast::Sender<SequencedNotification>,
    ordered_messages_tx: &Mutex<Option<mpsc::Sender<ChildMessage>>>,
) -> Result<(), TransportFailure> {
    let value: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(err) => {
            if !strict {
                eprintln!("[json_rpc_child] dropping malformed line: {err}");
            }
            return Err(TransportFailure::MalformedJson);
        }
    };

    // Only object-shaped messages are part of JSON-RPC; ignore anything else.
    let obj = match value.as_object() {
        Some(o) => o.clone(),
        None => {
            if !strict { eprintln!("[json_rpc_child] dropping non-object JSON"); }
            return Err(TransportFailure::InvalidEnvelope);
        }
    };

    let id = obj.get("id").cloned();
    let method = obj.get("method").and_then(|v| v.as_str()).map(String::from);

    if strict && (
        obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || obj.contains_key("method") && method.is_none()
        || method.is_some() && (obj.contains_key("result") || obj.contains_key("error"))
        || method.is_none() && (id.is_none() || obj.contains_key("result") == obj.contains_key("error"))
        || id.as_ref().is_some_and(|id| !id.is_null() && !id.is_string() && id.as_i64().is_none() && id.as_u64().is_none())
        || obj.get("error").is_some_and(|error| serde_json::from_value::<RpcError>(error.clone()).is_err())
        || obj.get("params").is_some_and(|params| !params.is_null() && !params.is_object() && !params.is_array())
    ) {
        return Err(TransportFailure::InvalidEnvelope);
    }

    let message = match (id, method) {
        // Response: has id + (result | error), no method.
        (Some(id_val), None) => {
            let id_u64 = match id_val.as_u64() {
                Some(n) => n,
                None => {
                    if strict { return Err(TransportFailure::InvalidEnvelope); }
                    eprintln!("[json_rpc_child] ignoring response with non-u64 id");
                    return Ok(());
                }
            };
            let sender = pending.lock().ok().and_then(|mut m| m.remove(id_u64));
            let Some(tx) = sender else {
                eprintln!(
                    "[json_rpc_child] response for unknown id {id_u64} (possibly timed out)"
                );
                return Ok(());
            };
            let outcome: PendingResult = if let Some(err_val) = obj.get("error") {
                match serde_json::from_value::<RpcError>(err_val.clone()) {
                    Ok(err) => Err(RpcChildError::RpcError(err)),
                    Err(_) => Err(RpcChildError::RpcError(RpcError {
                        code: -32000,
                        message: format!("unparseable error payload: {err_val}"),
                        data: None,
                    })),
                }
            } else {
                Ok((obj.get("result").cloned().unwrap_or(Value::Null), sequence))
            };
            let _ = tx.send(outcome);
            return Ok(());
        }
        // Server-initiated request: has both id and method.
        (Some(id_val), Some(method_name)) => {
            let params = obj.get("params").cloned().unwrap_or(Value::Null);
            ChildMessage::Request(IncomingRequest {
                id: id_val,
                method: method_name,
                params,
            })
        }
        // Notification: has method but no id.
        (None, Some(method_name)) => {
            let params = obj.get("params").cloned().unwrap_or(Value::Null);
            ChildMessage::Notification(Notification {
                method: method_name,
                params,
            })
        }
        // No method and no id — unusable.
        (None, None) => {
            eprintln!("[json_rpc_child] dropping message with neither id nor method");
            return Err(TransportFailure::InvalidEnvelope);
        }
    };
    let ordered_tx = {
        // Route startup messages while holding this lock so that switching
        // to the ordered receiver leaves the old queues ready to drain.
        let route = ordered_messages_tx.lock().map_err(|_| TransportFailure::OrderedMessageReceiverClosed)?;
        match route.as_ref() {
            Some(tx) => tx.clone(),
            None => {
                match message {
                    ChildMessage::Notification(notification) => {
                        let _ = notifications_tx.send(notification.clone());
                        let _ = sequenced_notifications_tx.send(SequencedNotification { sequence, notification });
                    }
                    ChildMessage::Request(request) => {
                        match incoming_tx.try_send(request) {
                            Ok(()) => {}
                            Err(mpsc::error::TrySendError::Full(_)) => {
                                eprintln!("[json_rpc_child] incoming request queue full; dropping");
                                return Err(TransportFailure::CallbackOverflow);
                            }
                            Err(mpsc::error::TrySendError::Closed(_)) => {
                                return Err(TransportFailure::CallbackReceiverClosed);
                            }
                        }
                    }
                }
                return Ok(());
            }
        }
    };
    // The stdout reader must enqueue this frame before reading any later
    // frame, including a prompt response.
    match ordered_tx.try_send(message) {
        Ok(()) => Ok(()),
        Err(mpsc::error::TrySendError::Full(message)) => {
            tokio::time::timeout(ORDERED_MESSAGE_TIMEOUT, ordered_tx.send(message))
                .await
                .map_err(|_| TransportFailure::OrderedMessageStalled)?
                .map_err(|_| TransportFailure::OrderedMessageReceiverClosed)
        }
        Err(mpsc::error::TrySendError::Closed(_)) => Err(TransportFailure::OrderedMessageReceiverClosed),
    }
}

// This fixture probes owned Unix process liveness with kill(pid, 0).
#[cfg(all(test, unix))]
mod safety_tests {
    use super::*;

    #[tokio::test]
    async fn agent_runtimes_are_marked_as_agent_processes() {
        let script = "import json,os,sys\nfor line in sys.stdin:\n    request=json.loads(line)\n    print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'marker':os.environ.get('CODEMUX_AGENT_PROCESS'),'pid':os.getpid()}}),flush=True)\n";
        let config = |env: HashMap<String, String>| SpawnConfig {
            program: which::which("python3").unwrap(),
            args: vec!["-u".into(), "-c".into(), script.into()],
            env, cwd: None, default_timeout: Duration::from_secs(5),
        };
        let plain = JsonRpcChild::spawn(config(HashMap::new())).await.unwrap();
        let reply = plain.request("env", serde_json::json!({})).await.unwrap();
        assert_eq!(reply["marker"], "1");
        #[cfg(target_os = "linux")]
        assert!(crate::control_identity::is_agent_descendant(reply["pid"].as_u64().unwrap() as u32), "registered at spawn");
        plain.shutdown().await.unwrap();
        let overlay = HashMap::from([(crate::control_identity::AGENT_PROCESS_ENV.to_string(), "claude".to_string())]);
        let overridden = JsonRpcChild::spawn(config(overlay)).await.unwrap();
        assert_eq!(overridden.request("env", serde_json::json!({})).await.unwrap()["marker"], "claude", "a provider's value wins");
        overridden.shutdown().await.unwrap();
        let isolated = JsonRpcChild::spawn_isolated(config(HashMap::new())).await.unwrap();
        assert_eq!(isolated.request("env", serde_json::json!({})).await.unwrap()["marker"], "1", "the isolated clear keeps the marker");
        isolated.shutdown().await.unwrap();
    }
    #[tokio::test]
    async fn children_never_get_a_sidecar_role_even_from_the_overlay() {
        let script = "import json,os,sys\nfor line in sys.stdin:\n    request=json.loads(line)\n    print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'role':os.environ.get('CODEMUX_SIDECAR_ROLE')}}),flush=True)\n";
        let overlay = HashMap::from([(crate::bundled_sidecar::ROLE_ENV.to_string(), "plugin-host".to_string())]);
        let child = JsonRpcChild::spawn(SpawnConfig {
            program: which::which("python3").unwrap(),
            args: vec!["-u".into(), "-c".into(), script.into()],
            env: overlay, cwd: None, default_timeout: Duration::from_secs(5),
        }).await.unwrap();
        assert_eq!(child.request("env", serde_json::json!({})).await.unwrap()["role"], serde_json::Value::Null);
        child.shutdown().await.unwrap();
    }
    #[tokio::test]
    async fn queued_ordinary_writer_cannot_append_after_partial_frame_cancellation() {
        #[derive(Debug)]
        struct Allow;
        impl dispatch::DispatchGuard for Allow {
            fn poll_first(&self, write: &mut dyn FnMut() -> dispatch::WritePoll) -> Result<dispatch::WritePoll, String> {
                Ok(write())
            }
        }
        let child = Arc::new(JsonRpcChild::spawn(SpawnConfig {
            program: which::which("python3").unwrap(),
            args: vec!["-c".into(), "import sys; sys.stdin.buffer.read()".into()],
            env: HashMap::new(), cwd: None, default_timeout: Duration::from_secs(5),
        }).await.unwrap());
        let key = format!("partial-stream-{}", uuid::Uuid::new_v4());
        let gate = Arc::new(TestWriteGate {
            partial: true, entered: Default::default(), released: AtomicBool::new(false), waker: Default::default(),
        });
        TEST_WRITE_GATES.lock().unwrap().insert(key.clone(), gate.clone());
        let writing = child.clone();
        let request_key = key.clone();
        let guarded = tokio::spawn(async move {
            writing.request_guarded("partial", serde_json::json!({"key":request_key}), &Allow).await
        });
        tokio::time::timeout(Duration::from_secs(2), gate.entered.notified()).await.unwrap();
        // The gate parks after real prefix bytes cross ChildStdin, retaining
        // the native writer lock. Poll the ordinary writer into that queue.
        let ordinary_frame = serde_json::json!({"method":"ordinary"});
        let ordinary = child.write_line_guarded(&ordinary_frame, || async { true });
        tokio::pin!(ordinary);
        assert!(tokio::time::timeout(Duration::from_millis(30), ordinary.as_mut()).await.is_err());
        guarded.abort();
        assert!(guarded.await.unwrap_err().is_cancelled());
        let denied = ordinary.await;
        child.shutdown().await.unwrap();
        TEST_WRITE_GATES.lock().unwrap().remove(&key);
        assert!(matches!(denied, Err(RpcChildError::AlreadyShutdown)), "queued writer appended to a quarantined stream: {denied:?}");
    }

    #[tokio::test]
    async fn pending_request_fails_when_stdout_closes_before_exit() {
        // Reads the request, closes stdout, and keeps running.
        let child = JsonRpcChild::spawn(SpawnConfig {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "read line; exec 1>&-; sleep 30".into()],
            env: HashMap::new(), cwd: None, default_timeout: Duration::from_secs(30),
        }).await.unwrap();
        let started = std::time::Instant::now();
        let result = child.request("stranded", serde_json::json!({})).await;
        assert!(
            matches!(&result, Err(RpcChildError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof),
            "expected stdout EOF failure, got {result:?}",
        );
        assert!(started.elapsed() < Duration::from_secs(10), "request waited for its own timeout");
        child.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn r5_stdout_eof_and_concurrent_shutdown_require_owned_reap() {
        let dir = tempfile::TempDir::new().unwrap();
        let pid_file = dir.path().join("pid");
        let child = Arc::new(JsonRpcChild::spawn(SpawnConfig {
            program: which::which("python3").unwrap(),
            args: vec!["-c".into(), "import os,sys,time; open(sys.argv[1],'w').write(str(os.getpid())); os.close(1); time.sleep(30)".into(), pid_file.to_string_lossy().into()],
            env: HashMap::new(), cwd: Some(dir.path().into()), default_timeout: Duration::from_secs(1),
        }).await.unwrap());
        tokio::time::timeout(Duration::from_secs(3), async {
            while !pid_file.exists() || child.is_alive() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let pid: i32 = std::fs::read_to_string(&pid_file).unwrap().parse().unwrap();
        // stdout EOF is deliberately not process death.
        assert_eq!(unsafe { libc::kill(pid, 0) }, 0);
        let a = child.clone();
        let b = child.clone();
        let (first, second) = tokio::join!(a.shutdown(), b.shutdown());
        let was_reaped = unsafe { libc::kill(pid, 0) } != 0;
        // Keep failing RED runs from leaving the test-owned child behind.
        tokio::time::timeout(Duration::from_secs(5), async {
            while unsafe { libc::kill(pid, 0) } == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(first.is_ok() && second.is_ok());
        assert!(
            was_reaped,
            "successful shutdown (including concurrent caller) preceded actual owned child reaping"
        );
    }
}

impl std::fmt::Debug for JsonRpcChild {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsonRpcChild")
            .field("alive", &self.alive.load(Ordering::SeqCst))
            .field("default_timeout", &self.default_timeout)
            .finish()
    }
}

#[cfg(all(test, target_os = "linux"))]
mod managed_tests {
    use super::*;

    fn fake_config() -> SpawnConfig {
        SpawnConfig {
            program: PathBuf::from("/bin/cat"),
            args: Vec::new(),
            env: HashMap::new(),
            cwd: None,
            default_timeout: Duration::from_secs(1),
        }
    }

    #[tokio::test]
    async fn managed_child_group_shutdown_is_verified() {
        let child = JsonRpcChild::spawn_managed(fake_config()).await.unwrap();
        let evidence = child.managed_evidence().unwrap();
        let group = evidence["pid"].as_u64().unwrap() as i32;
        assert_ne!(group, unsafe { libc::getpgrp() });
        assert_eq!(unsafe { libc::getpgid(group) }, group);
        assert!(evidence["start_time_ticks"].as_u64().is_some());
        assert_eq!(
            evidence["host_pid"].as_u64(),
            Some(std::process::id().into())
        );
        child.shutdown_managed().await.unwrap();
        assert!(!child.is_alive());
        assert_eq!(unsafe { libc::kill(-group, 0) }, -1);
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );

        let ordinary = JsonRpcChild::spawn(fake_config()).await.unwrap();
        assert!(ordinary.managed_evidence().is_err());
        assert!(ordinary.shutdown_managed().await.is_err());
        assert!(ordinary.is_alive());
        ordinary.shutdown().await.unwrap();
    }

    #[test]
    fn managed_frames_bound_escaped_content_and_full_envelopes() {
        for content in ["\0".repeat(1024 * 1024), "x".repeat(MANAGED_MAX_FRAME_BYTES - 1)] {
            let response = bound_managed_response(serde_json::json!({"jsonrpc":"2.0","id":"tool","result":{"content":content}})).unwrap();
            assert!(response.get("error").is_some());
            assert!(encode_frame(&response, true).unwrap().len() <= MANAGED_MAX_FRAME_BYTES);
        }
        let response = bound_managed_response(serde_json::json!({"jsonrpc":"2.0","id":"tool","result":{"content":"x".repeat(MANAGED_MAX_FRAME_BYTES - 1024)}})).unwrap();
        assert!(response.get("result").is_some());
        assert!(encode_frame(&response, true).unwrap().len() <= MANAGED_MAX_FRAME_BYTES);
        assert!(encode_frame(&serde_json::json!({"text":"\0".repeat(1024 * 1024)}), true).is_err());
        assert!(managed_leader_exited(std::process::id()).is_err(), "an unrelated PID is not waitable ownership");
    }

    #[tokio::test]
    async fn managed_oversized_tool_reply_is_recoverable_on_same_transport() {
        let config = SpawnConfig { program: "python3".into(), args: vec!["-u".into(), "-c".into(), r#"
import json,sys
for line in sys.stdin:
 request=json.loads(line)
 for name in ['escaped','near-limit','within-limit']:
  print(json.dumps({'jsonrpc':'2.0','id':name,'method':'tool','params':{}}),flush=True)
  response=json.loads(sys.stdin.readline())
  assert ('error' in response) == (name != 'within-limit')
  if name=='within-limit':assert response['result']['content'].startswith('x')
 print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'usable':True}}),flush=True)
"#.into()], env: HashMap::new(), cwd: None, default_timeout: Duration::from_secs(5) };
        let child = Arc::new(JsonRpcChild::spawn_managed(config).await.unwrap());
        let mut incoming = child.incoming_requests().unwrap();
        let request_child = Arc::clone(&child);
        let request = tokio::spawn(async move { request_child.request("exercise", Value::Null).await });
        for content in ["\0".repeat(1024 * 1024), "x".repeat(MANAGED_MAX_FRAME_BYTES - 1), "x".repeat(MANAGED_MAX_FRAME_BYTES - 1024)] {
            let call = incoming.recv().await.unwrap();
            child.respond(call.id, Ok(serde_json::json!({"content":content}))).await.unwrap();
        }
        assert_eq!(request.await.unwrap().unwrap(), serde_json::json!({"usable":true}));
        assert!(child.is_alive());
        child.shutdown_managed().await.unwrap();
    }

    #[tokio::test]
    async fn managed_shutdown_stops_child_with_blocked_pipe_writer() {
        let child = Arc::new(JsonRpcChild::spawn_managed(SpawnConfig {
            program: "python3".into(), args: vec!["-c".into(), "import time;time.sleep(600)".into()],
            env: HashMap::new(), cwd: None, default_timeout: Duration::from_secs(5),
        }).await.unwrap());
        let group = child.managed_group.unwrap() as i32;
        let mut cleanup = child.managed_startup_guard().unwrap();
        let writer_child = Arc::clone(&child);
        let writer = tokio::spawn(async move {
            writer_child.notify("backpressure", serde_json::json!({"content":"x".repeat(1024 * 1024)})).await
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while child.writer.try_lock().is_ok() {
            assert!(!writer.is_finished(), "fixture write completed without pipe backpressure");
            assert!(std::time::Instant::now() < deadline, "fixture did not acquire the writer");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!writer.is_finished());
        tokio::time::timeout(Duration::from_secs(3), child.shutdown_managed()).await
            .expect("managed shutdown waited behind the blocked writer").unwrap();
        assert!(writer.await.unwrap().is_err());
        assert_eq!(unsafe { libc::kill(-group, 0) }, -1);
        assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        cleanup.disarm();
    }

    #[tokio::test]
    async fn managed_cancelled_startup_stops_child_despite_retained_arc() {
        let child = Arc::new(JsonRpcChild::spawn_managed(fake_config()).await.unwrap());
        let retained = Arc::clone(&child);
        let group = child.managed_group.unwrap() as i32;
        drop(child.managed_startup_guard().unwrap());
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while unsafe { libc::kill(-group, 0) } == 0 {
            assert!(std::time::Instant::now() < deadline, "cancelled startup retained its group");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        retained.shutdown_managed().await.unwrap();
    }

    async fn run_under_isolated_subreaper(name: &str) -> bool {
        if std::env::var("CODEMUX_MANAGED_ORPHAN_TEST_CHILD").ok().as_deref() != Some(name) {
            // An isolated subreaper owns fixture orphans. Never change the
            // application's/global test process reaping policy or leave zombies.
            let script = r#"
import ctypes,os,signal,subprocess,sys,time
assert ctypes.CDLL(None,use_errno=True).prctl(36,1,0,0,0)==0
child=subprocess.Popen([sys.argv[1],'--exact',sys.argv[2],'--nocapture'],env={**os.environ,'CODEMUX_MANAGED_ORPHAN_TEST_CHILD':sys.argv[2]})
result=1;deadline=time.monotonic()+15
try:
 while time.monotonic()<deadline:
  try:pid,status=os.waitpid(-1,os.WNOHANG)
  except ChildProcessError:break
  if pid==child.pid:result=os.waitstatus_to_exitcode(status);break
  time.sleep(.01)
finally:
 # These are direct unreaped children of this fixture's subreaper only.
 with open('/proc/self/task/%s/children'%os.getpid()) as source:owned=source.read().split()
 for pid in owned:
  try:os.kill(int(pid),signal.SIGKILL)
  except ProcessLookupError:pass
 while True:
  try:os.waitpid(-1,0)
  except ChildProcessError:break
sys.exit(result)
"#;
            let status = Command::new("python3").args(["-c", script]).arg(std::env::current_exe().unwrap()).arg(name).status().await.unwrap();
            assert!(status.success());
            return true;
        }
        false
    }

    #[tokio::test]
    async fn managed_unpolled_watchdog_drop_stops_leader_and_descendant() {
        if run_under_isolated_subreaper("json_rpc_child::managed_tests::managed_unpolled_watchdog_drop_stops_leader_and_descendant").await { return; }
        let script = r#"
import os,sys,time
descendant=os.fork()
if descendant==0:
 time.sleep(600)
 os._exit(0)
print(descendant,flush=True)
sys.stdin.readline()
"#;
        let child = Command::new("python3").args(["-u", "-c", script])
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped())
            .kill_on_drop(true).process_group(0).spawn().unwrap();
        let group = child.id().unwrap();
        let mut child = OwnedRpcProcess { inner:child,managed_group:Some(group) };
        let mut output = BufReader::new(child.inner.stdout.take().unwrap());
        let mut line = String::new(); output.read_line(&mut line).await.unwrap();
        let descendant: u32 = line.trim().parse().unwrap();
        let (_shutdown, shutdown_rx) = oneshot::channel();
        let unpolled = async move { wait_managed_child(&mut child, group, shutdown_rx).await };
        // The async body never runs. Its captured ownership wrapper must stop
        // the group before Child's drop can release the original PID.
        drop(unpolled);
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        loop {
            // There is deliberately no watchdog left to await Child::wait().
            // Reap only this fixture's direct child, whose dropped Tokio handle
            // may otherwise leave it queued as a zombie until runtime teardown.
            let mut status = 0;
            let reaped = unsafe { libc::waitpid(group as i32, &mut status, libc::WNOHANG) };
            if reaped == group as i32 {
                assert!(libc::WIFSIGNALED(status));
                assert_eq!(libc::WTERMSIG(status), libc::SIGKILL);
            } else if reaped == -1 {
                assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ECHILD));
            }
            if unsafe { libc::kill(-(group as i32), 0) } != 0 { break; }
            assert!(std::time::Instant::now() < deadline, "unpolled watchdog left an owned group");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        assert!(!PathBuf::from(format!("/proc/{descendant}")).exists());
    }

    #[tokio::test]
    async fn managed_group_stops_descendants_after_leader_exit() {
        if run_under_isolated_subreaper("json_rpc_child::managed_tests::managed_group_stops_descendants_after_leader_exit").await { return; }
        let script = r#"
import json,os,sys,time
request=json.loads(sys.stdin.readline())
descendant=os.fork()
if descendant==0:
 time.sleep(600)
 os._exit(0)
print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'descendant':descendant}}),flush=True)
os._exit(0)
"#;
        let child = JsonRpcChild::spawn_managed(SpawnConfig { program:"python3".into(), args:vec!["-u".into(),"-c".into(),script.into()],env:HashMap::new(),cwd:None,default_timeout:Duration::from_secs(5) }).await.unwrap();
        let group = child.managed_group.unwrap() as i32;
        let response = child.request("fork", Value::Null).await.unwrap();
        child.shutdown_managed().await.unwrap();
        assert_eq!(unsafe { libc::kill(-group, 0) }, -1);
        assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        assert!(!PathBuf::from(format!("/proc/{}", response["descendant"].as_u64().unwrap())).exists());
    }
}
