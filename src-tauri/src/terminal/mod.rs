use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::env;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::io::{AsRawFd, BorrowedFd, OwnedFd, RawFd};

/// Opaque poll handle passed to `batched_reader_loop`. On Unix this is the
/// reader's own duplicate of the PTY master fd (see [`reader_poll_fd`]), used
/// by `poll()`; on Windows it is unused because the placeholder reader does
/// blocking reads.
#[cfg(unix)]
type PollFd = OwnedFd;
#[cfg(windows)]
type PollFd = ();
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Emitter, Manager, Runtime, State};
use uuid::Uuid;

#[cfg(unix)]
use crate::database::daemon_closes::{DaemonWorkspaceRoute, PendingDaemonClose};
use crate::project::current_project_root;
use crate::settings_sync;
use crate::state::{self, AppStateStore, TerminalSessionState};
use crate::workspace_service::Checkpoint;

/// Persistent-agent path: routes spawns through `codemux pty-daemon` so
/// they survive the app being closed. Unix-only — Windows builds use the
/// in-process path exclusively.
#[cfg(unix)]
pub mod daemon_backed;

fn strip_ansi_codes(s: &str) -> String {
    let mut result = String::new();
    let mut in_escape = false;
    let mut first = false;
    let mut in_osc = false; // OSC (ESC ]) ends only on BEL or ST, never a letter
    let mut osc_saw_esc = false; // inside OSC, saw ESC — awaiting '\' for ST

    for c in s.chars() {
        if !in_escape {
            if c == '\x1b' {
                in_escape = true;
                first = true;
                in_osc = false;
                osc_saw_esc = false;
            } else {
                result.push(c);
            }
            continue;
        }

        if first {
            first = false;
            if c == ']' {
                in_osc = true;
                continue;
            }
        }

        if in_osc {
            // OSC command strings terminate only on BEL (0x07) or ST (ESC \),
            // NOT on the letters in their payload (e.g. a window title).
            if osc_saw_esc {
                osc_saw_esc = false;
                if c == '\\' || c == '\x07' {
                    in_escape = false;
                } else if c == '\x1b' {
                    osc_saw_esc = true;
                }
            } else if c == '\x07' {
                in_escape = false;
            } else if c == '\x1b' {
                osc_saw_esc = true;
            }
            continue;
        }

        // CSI / other escapes end on a final letter (or @/`), or on ST/BEL.
        if c.is_ascii_lowercase() || c.is_ascii_uppercase() || c == '@' || c == '`' {
            in_escape = false;
        } else if c == '\\' || c == '\x07' {
            in_escape = false;
        }
    }
    result
}

const DEFAULT_ROWS: u16 = 24;
const DEFAULT_COLS: u16 = 80;
#[cfg(not(test))]
const OUTPUT_BUFFER_BYTE_LIMIT: usize = 256 * 1024 * 1024;
#[cfg(test)]
const OUTPUT_BUFFER_BYTE_LIMIT: usize = 1024;
const PTY_BATCH_SIZE: usize = 32_768;
const PTY_BATCH_INTERVAL: Duration = Duration::from_millis(16);
const FLOW_MAX_PARK: Duration = Duration::from_secs(10);
const FLOW_PARK_POLL: Duration = Duration::from_millis(10);
const MAX_STARTUP_SESSIONS: usize = 50;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalLifecycleState {
    Starting,
    Migrating,
    Ready,
    Exited,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
pub struct TerminalStatusPayload {
    pub session_id: String,
    pub state: TerminalLifecycleState,
    pub message: Option<String>,
    pub exit_code: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TerminalStatusView {
    #[serde(flatten)]
    status: TerminalStatusPayload,
    restart_token: String,
}

static NEXT_OUTPUT_GENERATION: AtomicU64 = AtomicU64::new(1);

pub struct OutputSubscriber {
    pub generation: u64,
    pub channel: Channel<Vec<u8>>,
    pub flow_paused: bool,
}

pub struct SessionRuntime {
    pub writer: Option<Box<dyn Write + Send>>,
    #[cfg(unix)]
    pub(crate) daemon_writer: Option<daemon_backed::DaemonWriter>,
    pub master: Option<Box<dyn MasterPty + Send>>,
    pub output_subscribers: Vec<OutputSubscriber>,
    pub pending_output: VecDeque<Vec<u8>>,
    pub pending_output_bytes: usize,
    /// Cumulative count of chunks evicted from `pending_output` because the
    /// buffer hit `OUTPUT_BUFFER_BYTE_LIMIT` while no consumer was attached.
    ///
    /// `terminal-cache.ts` deliberately detaches the output channel when a
    /// workspace is parked (this trade was made to eliminate cross-workspace
    /// typing lag — hidden panes used to push bytes through Tauri IPC and
    /// xterm parsing on the renderer main thread, contending with the
    /// foreground pane). While detached, PTY output accumulates here; if the
    /// user stays away long enough for the byte cap to overflow, the oldest
    /// scrollback is dropped. A non-zero value here is the regression signal
    /// for "scrollback was lost while a workspace was parked." Persisted
    /// across attach/detach cycles so the cumulative loss across a session
    /// is observable, not just the most recent overflow.
    pub dropped_chunks: u64,
    pub flow_paused: Arc<AtomicBool>,
    pub last_status: TerminalStatusPayload,
    pub child_pid: Option<u32>,
    pub skip_preset_launch: bool,
    pub resume_command: Option<String>,
    /// True from the moment a spawn caller has reserved this session id (under
    /// the `PtyState::sessions` lock) to the moment the spawn either succeeds
    /// or fails. While `is_spawning` is true, `is_session_spawn_active` returns
    /// `true` and concurrent spawn attempts skip — closing the TOCTOU race
    /// where two callers both passed the "writer/master is None" check while
    /// the slow ConPTY initialization was in flight on Windows.
    pub is_spawning: bool,
    close_fence: Option<Arc<TerminalCloseSignal>>,
    restart_token: Uuid,
    #[cfg(unix)]
    daemon_reconciliation: Option<Arc<DaemonReconciliation>>,
    /// Set when this session is owned by the `codemux pty-daemon` process
    /// instead of the in-process portable-pty path. The PID stored in
    /// `child_pid` belongs to a process the daemon spawned — NOT a direct
    /// child of the Tauri app. Implications:
    ///
    /// - `terminate_pty_session` must NOT call `killpg` for these sessions
    ///   (we don't own the process group; the daemon does).
    /// - On window close, persistent sessions detach from the daemon
    ///   instead of getting torn down.
    /// - Drop is a no-op for persistent sessions; the daemon outlives us.
    pub persistent: bool,
    /// The daemon client this session was spawned through. Set on every
    /// daemon-backed spawn (local or tunneled-remote).
    ///
    /// Resize and close MUST route through this client, not through
    /// `ensure_daemon()` directly — `ensure_daemon` always returns the
    /// LOCAL daemon, which doesn't know about sessions that live on a
    /// remote host's daemon. Pre-fix, every resize/close on a remote
    /// session hit `unknown session` because the command went to the
    /// wrong daemon.
    ///
    /// `#[cfg(unix)]` because the `pty_daemon` module is Unix-only
    /// (the daemon talks Unix sockets, the cloud-push feature is
    /// Unix-only). Keeping the field absent on Windows avoids a
    /// stub type and matches how the rest of the daemon plumbing
    /// gates itself.
    #[cfg(unix)]
    pub daemon_client: Option<Arc<crate::pty_daemon::PtyDaemonClient>>,
    #[cfg(unix)]
    daemon_shell_id: Option<Uuid>,
    #[cfg(unix)]
    daemon_route: Option<DaemonWorkspaceRoute>,
}

#[cfg(unix)]
struct DaemonReconciliation {
    route: DaemonWorkspaceRoute,
    target: tokio::sync::Mutex<DaemonReconciliationTarget>,
    shells: Mutex<DaemonReconciliationShells>,
    retired_local_shell: std::sync::OnceLock<RetiredLocalDaemonShell>,
}

#[cfg(unix)]
#[derive(Clone, Copy)]
struct RetiredLocalDaemonShell {
    shell_id: Option<Uuid>,
}

#[cfg(unix)]
struct DaemonReconciliationTarget {
    client: Option<Arc<crate::pty_daemon::PtyDaemonClient>>,
}

#[cfg(unix)]
struct DaemonReconciliationShells {
    closing: bool,
    unresolved: Vec<Uuid>,
}

#[cfg(unix)]
impl DaemonReconciliation {
    fn new(
        route: DaemonWorkspaceRoute,
        shell_id: Option<Uuid>,
        client: Option<Arc<crate::pty_daemon::PtyDaemonClient>>,
    ) -> Self {
        Self {
            route,
            target: tokio::sync::Mutex::new(DaemonReconciliationTarget { client }),
            shells: Mutex::new(DaemonReconciliationShells {
                closing: false,
                unresolved: shell_id.into_iter().collect(),
            }),
            retired_local_shell: std::sync::OnceLock::new(),
        }
    }

    fn register_shell(&self, shell_id: Uuid) -> bool {
        let mut shells = self.shells.lock().unwrap_or_else(|error| error.into_inner());
        if shells.closing {
            return false;
        }
        if !shells.unresolved.contains(&shell_id) {
            shells.unresolved.push(shell_id);
        }
        true
    }

    fn acknowledge_shell_closed(&self, shell_id: Uuid) {
        self.shells.lock().unwrap_or_else(|error| error.into_inner())
            .unresolved.retain(|id| *id != shell_id);
    }

    fn retain_shell(&self, shell_id: Uuid) {
        self.shells.lock().unwrap_or_else(|error| error.into_inner())
            .unresolved.retain(|id| *id == shell_id);
    }

    fn shells_for_close(&self) -> Vec<Uuid> {
        self.shells.lock().unwrap_or_else(|error| error.into_inner()).unresolved.clone()
    }

    fn seal_for_close(&self) {
        let mut shells = self.shells.lock().unwrap_or_else(|error| error.into_inner());
        shells.closing = true;
        shells.unresolved.clear();
    }
}

impl SessionRuntime {
    pub(crate) fn new(session_id: &str) -> Self {
        Self {
            writer: None,
            #[cfg(unix)]
            daemon_writer: None,
            master: None,
            output_subscribers: Vec::new(),
            pending_output: VecDeque::new(),
            pending_output_bytes: 0,
            dropped_chunks: 0,
            flow_paused: Arc::new(AtomicBool::new(false)),
            last_status: TerminalStatusPayload {
                session_id: session_id.to_string(),
                state: TerminalLifecycleState::Starting,
                message: Some("Starting shell...".into()),
                exit_code: None,
            },
            child_pid: None,
            skip_preset_launch: false,
            resume_command: None,
            is_spawning: false,
            close_fence: None,
            restart_token: Uuid::nil(),
            #[cfg(unix)]
            daemon_reconciliation: None,
            persistent: false,
            #[cfg(unix)]
            daemon_client: None,
            #[cfg(unix)]
            daemon_shell_id: None,
            #[cfg(unix)]
            daemon_route: None,
        }
    }

    fn reserve_spawn(&mut self) -> Result<Uuid, SessionSpawnBlocked> {
        if self.spawn_active() {
            return Err(SessionSpawnBlocked::Superseded);
        }
        if let Some(blocked) = self.pending_spawn_close() {
            return Err(blocked);
        }
        self.is_spawning = true;
        self.restart_token = Uuid::new_v4();
        Ok(self.restart_token)
    }

    fn spawn_active(&self) -> bool {
        self.writer.is_some() || self.master.is_some() || self.is_spawning
    }

    fn pending_spawn_close(&self) -> Option<SessionSpawnBlocked> {
        self.close_fence.as_ref().map(|fence| SessionSpawnBlocked::ClosePending {
            fence: fence.clone(),
            restart_token: self.restart_token,
        })
    }

    fn status_view(&self) -> TerminalStatusView {
        TerminalStatusView {
            status: self.last_status.clone(),
            restart_token: self.restart_token.to_string(),
        }
    }
}

impl Drop for SessionRuntime {
    fn drop(&mut self) {
        if let Some(pid) = self.child_pid.take() {
            if self.persistent {
                return;
            }
            eprintln!(
                "[codemux::terminal] SessionRuntime dropped with live child_pid={pid} — \
                 normal close path was skipped. Killing process group as last resort."
            );
            kill_session_tree(pid);
        }
    }
}

#[derive(Default)]
pub struct PtyState {
    pub sessions: Arc<Mutex<HashMap<String, SessionRuntime>>>,
    #[cfg(unix)]
    pending_daemon_closes: Arc<daemon_backed::PendingDaemonCloses>,
    #[cfg(unix)]
    daemon_ownership: Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>,
}

impl PtyState {
    #[cfg(unix)]
    fn daemon_ownership_gate(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut gates = self.daemon_ownership.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(gate) = gates.get(session_id).and_then(std::sync::Weak::upgrade) {
            return gate;
        }
        gates.retain(|_, gate| gate.strong_count() > 0);
        let gate = Arc::new(Mutex::new(()));
        gates.insert(session_id.to_owned(), Arc::downgrade(&gate));
        gate
    }

    pub fn get_session_pids(&self) -> HashMap<String, u32> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .iter()
            .filter_map(|(id, runtime)| runtime.child_pid.map(|pid| (id.clone(), pid)))
            .collect()
    }
}

fn remove_session_runtime(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
) -> Option<SessionRuntime> {
    let mut sessions = sessions.lock().unwrap_or_else(|e| e.into_inner());
    if sessions.get(session_id).is_some_and(|runtime| runtime.close_fence.is_some()) {
        return None;
    }
    sessions.remove(session_id)
}

fn try_reserve_in_process_spawn(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    expected: Option<Uuid>,
) -> Result<Uuid, SessionSpawnBlocked> {
    let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    if expected.is_some_and(|token| {
        guard.get(session_id).map_or(Uuid::nil(), |runtime| runtime.restart_token) != token
    }) {
        return Err(SessionSpawnBlocked::Superseded);
    }
    let runtime = guard
        .entry(session_id.to_string())
        .or_insert_with(|| SessionRuntime::new(session_id));
    #[cfg(unix)]
    if runtime.daemon_reconciliation.is_some() {
        return Err(SessionSpawnBlocked::Superseded);
    }
    runtime.reserve_spawn()
}

#[cfg(test)]
fn try_reserve_session_spawn(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
) -> Option<Uuid> {
    try_reserve_in_process_spawn(sessions, session_id, None).ok()
}

fn release_failed_spawn(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    restart_token: Uuid,
) {
    with_existing_session_runtime(sessions, session_id, |runtime| {
        if runtime.restart_token == restart_token {
            runtime.is_spawning = false;
        }
    });
}

fn finish_in_process_session(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    restart_token: Uuid,
    status: &TerminalStatusPayload,
) -> Option<SessionRuntime> {
    with_existing_session_runtime(sessions, &status.session_id, |runtime| {
        if runtime.restart_token != restart_token {
            return None;
        }
        let mut exited = SessionRuntime::new(&status.session_id);
        exited.restart_token = restart_token;
        exited.last_status = status.clone();
        exited.close_fence = runtime.close_fence.clone();
        Some(std::mem::replace(runtime, exited))
    }).flatten()
}

struct SessionSpawnReservation {
    sessions: Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: String,
    restart_token: Uuid,
    #[cfg(unix)]
    reconciliation: Option<Arc<DaemonReconciliation>>,
    remove_on_drop: bool,
    committed: bool,
}

#[derive(Debug)]
enum SessionSpawnBlocked {
    ClosePending {
        fence: Arc<TerminalCloseSignal>,
        restart_token: Uuid,
    },
    Superseded,
}

impl SessionSpawnReservation {
    #[cfg(any(unix, test))]
    fn try_new(
        sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
        session_id: &str,
        expected: Option<Uuid>,
    ) -> Result<Self, SessionSpawnBlocked> {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        if expected.is_some_and(|token| {
            guard.get(session_id).map_or(Uuid::nil(), |runtime| runtime.restart_token) != token
        }) {
            return Err(SessionSpawnBlocked::Superseded);
        }
        let remove_on_drop = !guard.contains_key(session_id);
        let runtime = guard
            .entry(session_id.to_string())
            .or_insert_with(|| SessionRuntime::new(session_id));
        let restart_token = runtime.reserve_spawn()?;
        #[cfg(unix)]
        let reconciliation = runtime.daemon_reconciliation.clone();
        drop(guard);
        Ok(Self {
            sessions: sessions.clone(),
            session_id: session_id.to_string(),
            restart_token,
            #[cfg(unix)]
            reconciliation,
            remove_on_drop,
            committed: false,
        })
    }

    fn commit(&mut self) {
        self.committed = true;
    }

    #[cfg(unix)]
    fn is_current(&self) -> bool {
        self.with_current_runtime(|_| ()).is_some()
    }

    #[cfg(unix)]
    async fn wait_for_close(&self) {
        while let Some(fence) = self.with_current_runtime(|runtime| runtime.close_fence.clone()).flatten() {
            if fence.wait_for_commit().await {
                break;
            }
        }
    }

    #[cfg(unix)]
    fn with_current_runtime<T>(&self, f: impl FnOnce(&mut SessionRuntime) -> T) -> Option<T> {
        with_existing_session_runtime(&self.sessions, &self.session_id, |runtime| {
            (runtime.restart_token == self.restart_token).then(|| f(runtime))
        }).flatten()
    }

    #[cfg(unix)]
    fn publish_daemon_reconciliation(&mut self, reconciliation: Arc<DaemonReconciliation>) -> bool {
        let published = self.with_current_runtime(|runtime| {
            runtime.daemon_reconciliation = Some(reconciliation.clone());
        }).is_some();
        if published {
            self.reconciliation = Some(reconciliation);
            self.remove_on_drop = false;
        }
        published
    }

    fn for_restart(
        sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
        session_id: &str,
        expected: Option<Uuid>,
        workspace: Option<(&state::PtyHydrationWorkspace, Option<String>)>,
    ) -> Option<(Self, Option<SessionRuntime>)> {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        let current = guard.get(session_id);
        let observed = current.map_or(Uuid::nil(), |runtime| runtime.restart_token);
        if current.is_some_and(|runtime| runtime.is_spawning || runtime.close_fence.is_some()) {
            return None;
        }
        if let Some(expected) = expected {
            if expected != observed || current.is_some_and(|runtime| {
                if observed.is_nil() {
                    return false;
                }
                match runtime.last_status.state {
                    TerminalLifecycleState::Exited | TerminalLifecycleState::Failed => false,
                    _ => true,
                }
            }) {
                return None;
            }
        }
        #[cfg(unix)]
        let reconciliation = current.and_then(|runtime| {
            runtime.daemon_reconciliation.clone().or_else(|| {
                let route = if let Some(route) = &runtime.daemon_route {
                    route.clone()
                } else {
                    let (workspace, configured_target) = workspace.filter(|_| runtime.persistent)?;
                    let (host_id, ssh_target) = match runtime.daemon_client.as_ref() {
                        Some(client) => {
                            let target = client.ssh_target().map(str::to_owned);
                            (workspace.host_id.filter(|_| target.is_some()), target)
                        }
                        None => (workspace.host_id, configured_target),
                    };
                    DaemonWorkspaceRoute {
                        workspace_id: workspace.workspace_id.clone(),
                        host_id,
                        ssh_target,
                    }
                };
                Some(Arc::new(DaemonReconciliation::new(
                    route,
                    runtime.daemon_shell_id,
                    runtime.daemon_client.clone(),
                )))
            })
        });
        #[cfg(not(unix))]
        let _ = workspace;
        let mut replacement = SessionRuntime::new(session_id);
        #[cfg(unix)]
        {
            replacement.daemon_reconciliation = reconciliation.clone();
        }
        let restart_token = replacement.reserve_spawn().expect("fresh runtime is idle");
        if let Some(runtime) = guard.get_mut(session_id) {
            replacement.output_subscribers = std::mem::take(&mut runtime.output_subscribers);
            recompute_flow_paused(&replacement);
        }
        let old = guard.insert(session_id.to_string(), replacement);
        Some((Self {
            sessions: sessions.clone(),
            session_id: session_id.to_string(),
            restart_token,
            #[cfg(unix)]
            reconciliation,
            remove_on_drop: true,
            committed: false,
        }, old))
    }

    fn release_for_spawn(mut self) -> bool {
        let released = with_existing_session_runtime(&self.sessions, &self.session_id, |runtime| {
            if runtime.restart_token != self.restart_token {
                return false;
            }
            runtime.is_spawning = false;
            #[cfg(unix)]
            {
                runtime.daemon_reconciliation = None;
            }
            true
        });
        self.commit();
        released.unwrap_or(false)
    }

    #[cfg(unix)]
    fn restore_after_failed_close(&mut self, mut old: SessionRuntime) -> bool {
        let restored = with_existing_session_runtime(&self.sessions, &self.session_id, |runtime| {
            if runtime.restart_token != self.restart_token {
                return false;
            }
            old.output_subscribers.append(&mut runtime.output_subscribers);
            old.close_fence = runtime.close_fence.clone();
            recompute_flow_paused(&old);
            *runtime = old;
            true
        }).unwrap_or(false);
        if restored {
            self.commit();
        }
        restored
    }

}

impl Drop for SessionSpawnReservation {
    fn drop(&mut self) {
        if !self.committed {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let remove_placeholder = guard
                .get_mut(&self.session_id)
                .filter(|runtime| runtime.restart_token == self.restart_token)
                .map(|runtime| {
                    runtime.is_spawning = false;
                    self.remove_on_drop && runtime.close_fence.is_none() && !spawn_placeholder_is_observable(runtime)
                })
                .unwrap_or(false);
            if remove_placeholder {
                guard.remove(&self.session_id);
            }
        }
    }
}

fn spawn_placeholder_is_observable(runtime: &SessionRuntime) -> bool {
    !runtime.output_subscribers.is_empty()
        || !runtime.pending_output.is_empty()
        || runtime.dropped_chunks > 0
        || !matches!(&runtime.last_status.state, TerminalLifecycleState::Starting)
        || runtime.last_status.message.as_deref() != Some("Starting shell...")
}

fn is_session_spawn_active(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
) -> bool {
    let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .get(session_id)
        .map(SessionRuntime::spawn_active)
        .unwrap_or(false)
}

#[cfg(unix)]
fn idle_restart_token(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
) -> Result<Uuid, SessionSpawnBlocked> {
    let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    let Some(runtime) = guard.get(session_id) else {
        return Ok(Uuid::nil());
    };
    if runtime.spawn_active() {
        return Err(SessionSpawnBlocked::Superseded);
    }
    if let Some(blocked) = runtime.pending_spawn_close() {
        return Err(blocked);
    }
    Ok(runtime.restart_token)
}

fn map_status_state(state: &TerminalLifecycleState) -> TerminalSessionState {
    match state {
        TerminalLifecycleState::Starting => TerminalSessionState::Starting,
        TerminalLifecycleState::Migrating => TerminalSessionState::Starting,
        TerminalLifecycleState::Ready => TerminalSessionState::Ready,
        TerminalLifecycleState::Exited => TerminalSessionState::Exited,
        TerminalLifecycleState::Failed => TerminalSessionState::Failed,
    }
}

fn resolve_session_cwd(scrollback_working_dir: &str, fallback: &str) -> String {
    if !scrollback_working_dir.is_empty() && std::path::Path::new(scrollback_working_dir).is_dir() {
        scrollback_working_dir.to_string()
    } else {
        fallback.to_string()
    }
}

fn build_resume_launch_command(original_command: &str, resume_args: &str) -> String {
    let original = original_command.trim();
    let args = resume_args.trim();

    if original.is_empty() {
        return args.to_string();
    }
    if args.is_empty() {
        return original.to_string();
    }

    format!("{original} {args}")
}

fn resolve_resume_command_from_original(
    original_command: Option<String>,
    meta: &crate::scrollback::ScrollbackMeta,
    adapter_state: &crate::session_adapters::AdapterState,
) -> Option<String> {
    let original_command = original_command?;

    let adapter_id = meta
        .adapter_id
        .clone()
        .or_else(|| adapter_state.match_adapter_id_for_command(&original_command))?;

    let adapter_match = adapter_state.get_adapter_match(&adapter_id, &meta.adapter_captures)?;
    let resume_args = adapter_match.resume_args?;

    Some(build_resume_launch_command(&original_command, &resume_args))
}

fn with_session_runtime<T>(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    default: impl FnOnce() -> SessionRuntime,
    f: impl FnOnce(&mut SessionRuntime) -> T,
) -> T {
    let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    let runtime = guard.entry(session_id.to_string()).or_insert_with(default);
    f(runtime)
}

fn with_existing_session_runtime<T>(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    f: impl FnOnce(&mut SessionRuntime) -> T,
) -> Option<T> {
    let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    guard.get_mut(session_id).map(f)
}

/// Emit `Exited` for `session_id` ONLY if the runtime's `daemon_client`
/// still points at `client` (Arc::ptr_eq). Otherwise we're a stale
/// read task whose session was already replaced by a fresh spawn —
/// emitting Exited here would overwrite the new spawn's Ready and
/// leave the user with a permanent "Shell ended" overlay on a session
/// that's actually alive.
///
/// Called from the daemon-backed read tasks (agent + shell) when
/// their mpsc returns None. The race is real and easy to trigger:
/// push → `terminate_pty_session_keep_channel` tells the daemon to
/// close the old session (background task), spawn_missing_ptys
/// respawns and emits Ready, then the old session's close finally
/// flushes its rx → read task ends → without this check, we'd emit
/// a stale Exited and clobber Ready.
/// Pure-function core of the "is this read task still relevant" check.
/// Extracted from `emit_exited_if_client_owner` so the Arc-pointer
/// comparison logic can be unit-tested without needing a real
/// `tauri::AppHandle` or `PtyDaemonClient`.
///
/// Returns:
/// - `true` if the runtime exists AND its `daemon_client` is the
///   same Arc allocation as `client` (pointer-equal). The caller is
///   the current owner and should emit.
/// - `false` if the runtime is missing, its `daemon_client` is None,
///   or it points to a different Arc (the caller is a stale read
///   task from a previous spawn).
#[cfg(unix)]
pub(crate) fn is_runtime_owned_by_client(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    client: &Arc<crate::pty_daemon::PtyDaemonClient>,
) -> bool {
    with_existing_session_runtime(sessions, session_id, |rt| {
        rt.daemon_client
            .as_ref()
            .map(|c| Arc::ptr_eq(c, client))
            .unwrap_or(false)
    })
    .unwrap_or(false)
}

#[cfg(unix)]
pub(crate) fn emit_exited_if_client_owner<R: Runtime>(
    app: &AppHandle<R>,
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    client: &Arc<crate::pty_daemon::PtyDaemonClient>,
    restart_token: Uuid,
    message: &str,
) {
    if !is_runtime_owned_by_client(sessions, session_id, client) {
        eprintln!(
            "[codemux::terminal] skip Exited for {session_id}: stale read task \
             (runtime daemon_client is None or differs — session was respawned)"
        );
        return;
    }
    emit_terminal_status_if_current(
        app,
        sessions,
        TerminalStatusPayload {
            session_id: session_id.to_string(),
            state: TerminalLifecycleState::Exited,
            message: Some(message.to_string()),
            exit_code: None,
        },
        Some(restart_token),
    );
}

fn emit_terminal_status<R: Runtime>(
    app: &AppHandle<R>,
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    payload: TerminalStatusPayload,
) {
    emit_terminal_status_if_current(app, sessions, payload, None);
}

fn emit_terminal_status_if_current<R: Runtime>(
    app: &AppHandle<R>,
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    payload: TerminalStatusPayload,
    expected: Option<Uuid>,
) {
    let restart_token = {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        let current = guard.get(&payload.session_id).map_or(Uuid::nil(), |runtime| runtime.restart_token);
        if expected.is_some_and(|token| token != current) {
            return;
        }
        let runtime = match payload.state {
            TerminalLifecycleState::Failed | TerminalLifecycleState::Exited => {
                guard.get_mut(&payload.session_id)
            }
            _ => Some(guard.entry(payload.session_id.clone()).or_insert_with(|| {
                SessionRuntime::new(&payload.session_id)
            })),
        };
        if let Some(runtime) = runtime {
            runtime.last_status = payload.clone();
        }
        current.to_string()
    };

    let app_state: State<'_, AppStateStore> = app.state();
    let session_changed = app_state.update_terminal_session_status(
        &payload.session_id,
        map_status_state(&payload.state),
        payload.message.clone(),
        payload.exit_code,
    );

    if matches!(
        payload.state,
        TerminalLifecycleState::Exited | TerminalLifecycleState::Failed
    ) {
        if let Some(delta) =
            app_state.clear_transient_pane_status_by_session_delta(&payload.session_id)
        {
            state::emit_app_state_delta(app, delta);
        }
    }

    if session_changed {
        state::schedule_emit_app_state(app);
    }

    if let Err(error) = app.emit("terminal-status", TerminalStatusView { status: payload, restart_token }) {
        eprintln!("[codemux::terminal] Failed to emit terminal status: {error}");
    }
}

fn recompute_flow_paused(runtime: &SessionRuntime) -> bool {
    let effective = !runtime.output_subscribers.is_empty()
        && runtime.output_subscribers.iter().all(|s| s.flow_paused);
    runtime.flow_paused.store(effective, Ordering::Relaxed);
    effective
}

fn queue_or_send_output(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    chunk: Vec<u8>,
) {
    queue_or_send_output_if_current(sessions, session_id, chunk, None);
}

fn queue_or_send_output_if_current(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    chunk: Vec<u8>,
    expected: Option<Uuid>,
) {
    let queue = |runtime: &mut SessionRuntime| {
        runtime.pending_output_bytes = runtime.pending_output_bytes.saturating_add(chunk.len());
        runtime.pending_output.push_back(chunk.clone());
        while runtime.pending_output_bytes > OUTPUT_BUFFER_BYTE_LIMIT {
            let Some(evicted) = runtime.pending_output.pop_front() else {
                runtime.pending_output_bytes = 0;
                break;
            };
            runtime.pending_output_bytes =
                runtime.pending_output_bytes.saturating_sub(evicted.len());
            if runtime.output_subscribers.is_empty() {
                let dropped = runtime.dropped_chunks.saturating_add(1);
                runtime.dropped_chunks = dropped;
                if dropped == 1 || dropped.is_power_of_two() {
                    eprintln!(
                        "[codemux::terminal] session={session_id} dropped pending_output \
                         chunk (cumulative={dropped}). Indicates no consumer was \
                         attached when the buffer overflowed."
                    );
                }
            }
        }

        runtime
            .output_subscribers
            .iter()
            .map(|s| (s.generation, s.channel.clone()))
            .collect::<Vec<_>>()
    };
    let subscribers_to_send = if let Some(token) = expected {
        let subscribers = with_existing_session_runtime(sessions, session_id, |runtime| {
            (runtime.restart_token == token).then(|| queue(runtime))
        });
        let Some(subscribers) = subscribers.flatten() else {
            return;
        };
        subscribers
    } else {
        with_session_runtime(sessions, session_id, || SessionRuntime::new(session_id), queue)
    };

    if subscribers_to_send.is_empty() {
        return;
    }

    // Tauri IPC delivery can be slower than the in-memory bookkeeping above,
    // especially when the WebView is busy parsing terminal output. Never hold
    // the global sessions mutex while sending, otherwise active keystrokes
    // (`write_to_pty`) block behind unrelated PTY output from other sessions.
    //
    // Fan out to every subscriber; collect the generations whose send failed so
    // they can be pruned. A failure means that consumer's channel is dead (the
    // webview navigated away, a mirror client dropped) — evicting it by
    // generation can never touch a newer subscriber that attached concurrently.
    let mut failed: Vec<u64> = Vec::new();
    for (generation, channel) in subscribers_to_send {
        if let Err(error) = channel.send(chunk.clone()) {
            eprintln!("[codemux::terminal] Failed to send terminal output: {error}");
            failed.push(generation);
        }
    }

    if !failed.is_empty() {
        with_existing_session_runtime(sessions, session_id, |runtime| {
            runtime
                .output_subscribers
                .retain(|s| !failed.contains(&s.generation));
            recompute_flow_paused(runtime);
        });
        // Keep a daemon-backed session's flow gate in step with the pruned set.
        // For daemon sessions this runs on the daemon read task (a tokio
        // context); for in-process sessions there is no daemon client, so it is
        // a no-op that never spawns. Cheap: only reached when a send failed.
        forward_flow_control_to_daemon(sessions, session_id);
    }
}

fn flush_pty_batch(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    batch: &mut Vec<u8>,
    last_flush: &mut Instant,
) {
    if !batch.is_empty() {
        let chunk = std::mem::take(batch);
        queue_or_send_output(sessions, session_id, chunk);
        *last_flush = Instant::now();
    }
}

/// Poll a file descriptor for read-readiness with a timeout.
/// Returns true if data is available (POLLIN) or the fd is dead (POLLHUP/POLLERR),
/// meaning the caller should attempt read() to get data or discover the error.
/// Returns false on timeout (no events within timeout_ms).
/// Retries on EINTR (signal interruption).
#[cfg(unix)]
fn poll_read_ready(fd: RawFd, timeout_ms: i32) -> bool {
    let mut pfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        // Safety: pfd is a valid pollfd struct on the stack.
        let ret = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if ret < 0 {
            let errno = std::io::Error::last_os_error();
            if errno.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            // Other poll error (e.g. EBADF) — return true so caller
            // hits read() which will surface the actual error.
            return true;
        }
        return ret > 0 && (pfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0;
    }
}

/// The descriptor a reader thread polls: a duplicate of the master fd that the
/// thread owns and closes when its loop ends. The master itself lives in the
/// session runtime, which closes it when the session ends while the reader can
/// still be running, and the kernel hands its number to the next file opened.
/// Polling that number would poll whatever file took it, and a parked `poll()`
/// keeps that file open: once it held the write end of a `git` output pipe, so
/// the git call never saw EOF.
#[cfg(unix)]
fn reader_poll_fd(master: &dyn MasterPty) -> std::io::Result<PollFd> {
    let fd = master
        .as_raw_fd()
        .ok_or_else(|| std::io::Error::other("the PTY master has no fd"))?;
    // Safety: `master` owns `fd` and is borrowed for the whole call.
    unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()
}

#[cfg(unix)]
fn batched_reader_loop(
    reader: &mut dyn Read,
    poll_fd: PollFd,
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    flow_paused: &Arc<AtomicBool>,
    mut pre_read_hook: impl FnMut(&[u8]),
) {
    let mut buf = [0u8; 4096];
    let mut batch: Vec<u8> = Vec::with_capacity(PTY_BATCH_SIZE);
    let mut last_flush = Instant::now();
    let timeout_ms = PTY_BATCH_INTERVAL.as_millis() as i32;
    let mut paused_since: Option<Instant> = None;

    loop {
        if flow_paused.load(Ordering::Relaxed) {
            flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
            while flow_paused.load(Ordering::Relaxed) {
                let since = *paused_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= FLOW_MAX_PARK {
                    eprintln!(
                        "[codemux::terminal] session {session_id} flow-paused for >{}s — \
                         force-resuming (renderer wedged or resume frame lost)",
                        FLOW_MAX_PARK.as_secs()
                    );
                    flow_paused.store(false, Ordering::Relaxed);
                    break;
                }
                std::thread::sleep(FLOW_PARK_POLL);
            }
            paused_since = None;
        }

        let poll_timeout = if batch.is_empty() { -1 } else { timeout_ms };

        if !poll_read_ready(poll_fd.as_raw_fd(), poll_timeout) {
            flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
            continue;
        }

        match reader.read(&mut buf) {
            Ok(n) if n > 0 => {
                let data = &buf[..n];
                pre_read_hook(data);
                batch.extend_from_slice(data);
                if batch.len() >= PTY_BATCH_SIZE || last_flush.elapsed() >= PTY_BATCH_INTERVAL {
                    flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
                }
            }
            Ok(_) => {
                flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
                break;
            }
            Err(error) => {
                flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
                eprintln!("[codemux::terminal] PTY read error: {error}");
                break;
            }
        }
    }
}

#[cfg(windows)]
fn batched_reader_loop(
    reader: &mut dyn Read,
    _poll_fd: PollFd,
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    flow_paused: &Arc<AtomicBool>,
    mut pre_read_hook: impl FnMut(&[u8]),
) {
    // Windows placeholder: Windows pipes are blocking with no poll() equivalent,
    // so we use a simple blocking read loop that flushes every read. No 16ms
    // batching yet — that needs a Tokio-based rewrite.
    let mut buf = [0u8; 4096];
    let mut batch: Vec<u8> = Vec::with_capacity(PTY_BATCH_SIZE);
    let mut last_flush = Instant::now();
    let mut paused_since: Option<Instant> = None;
    loop {
        // Flow-control gate (see the Unix variant for the rationale). While
        // paused we stop reading; the ConPTY pipe buffer fills and the child's
        // next write blocks — back-pressure to the producer. `FLOW_MAX_PARK`
        // force-resumes a never-resumed pause.
        if flow_paused.load(Ordering::Relaxed) {
            flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
            while flow_paused.load(Ordering::Relaxed) {
                let since = *paused_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= FLOW_MAX_PARK {
                    eprintln!(
                        "[codemux::terminal] session {session_id} flow-paused for >{}s — \
                         force-resuming (renderer wedged or resume frame lost)",
                        FLOW_MAX_PARK.as_secs()
                    );
                    flow_paused.store(false, Ordering::Relaxed);
                    break;
                }
                std::thread::sleep(FLOW_PARK_POLL);
            }
            paused_since = None;
        }

        match reader.read(&mut buf) {
            Ok(n) if n > 0 => {
                let data = &buf[..n];
                pre_read_hook(data);
                batch.extend_from_slice(data);
                flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
            }
            Ok(_) => {
                flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
                break;
            }
            Err(error) => {
                flush_pty_batch(sessions, session_id, &mut batch, &mut last_flush);
                eprintln!("[codemux::terminal] PTY read error: {error}");
                break;
            }
        }
    }
}

/// OS-specific PATH entry separator: `;` on Windows, `:` on Unix.
///
/// Exposed as a constant-returning function (not a `const`) so tests can
/// drive the PATH-prepend logic with an explicit separator without caring
/// about the host OS. Production callers get the right value via
/// `path_separator()` which resolves at compile time.
fn path_separator() -> &'static str {
    if cfg!(windows) {
        ";"
    } else {
        ":"
    }
}

fn prepend_shim_to_path(shim_dir: &str, current_path: &str) -> String {
    if current_path.is_empty() {
        shim_dir.to_string()
    } else {
        format!("{shim_dir}{}{current_path}", path_separator())
    }
}

/// Build the final PATH value passed to a PTY child process.
///
/// Always prepends the codemux shim dir so `codemux …` CLI commands work
/// inside the user's terminal. On Windows, **also** prepends
/// `%USERPROFILE%\.local\bin` — the install location used by the Claude
/// Code native installer (`irm https://claude.ai/install.ps1 | iex`) and
/// every other per-user CLI installer that targets Windows with a POSIX
/// layout. Codemux's own environment block may miss a freshly-added
/// `.local\bin` because Windows PATH changes made by installers broadcast
/// via `WM_SETTINGCHANGE`, which a running process may not pick up. Adding
/// the directory here ensures that the shell spawned inside the PTY can
/// find binaries users just installed, regardless of whether Codemux
/// itself saw the PATH update.
///
/// On Unix this is a pass-through to `prepend_shim_to_path` — Unix
/// installers update `~/.bashrc` / `~/.zshrc`, so the user's login shell
/// already picks up `.local/bin` via the `PATH` they export from their
/// rc file. Replicating the prepend on Unix would be redundant at best.
fn build_child_path(shim_dir: &str, current_path: &str) -> String {
    let base = prepend_shim_to_path(shim_dir, current_path);
    #[cfg(windows)]
    {
        if let Some(local_bin) = windows_user_local_bin() {
            return prepend_shim_to_path(&local_bin, &base);
        }
    }
    base
}

/// Returns `%USERPROFILE%\.local\bin` as a string if `USERPROFILE` is set.
/// Does NOT verify that the directory exists — the caller only needs the
/// path string to stuff into PATH, and a non-existent entry in PATH is
/// harmless (Windows PATH parsing silently skips missing dirs).
#[cfg(windows)]
fn windows_user_local_bin() -> Option<String> {
    std::env::var_os("USERPROFILE").map(|p| {
        std::path::Path::new(&p)
            .join(".local")
            .join("bin")
            .display()
            .to_string()
    })
}

#[cfg(unix)]
pub(crate) fn default_shell() -> String {
    env::var("SHELL")
        .ok()
        .filter(|shell| !shell.trim().is_empty())
        .unwrap_or_else(|| "/bin/bash".to_string())
}

#[cfg(windows)]
pub(crate) fn default_shell() -> String {
    resolve_windows_shell(
        |cmd| which::which(cmd).ok().map(|p| p.display().to_string()),
        env::var("COMSPEC").ok(),
    )
}

/// Resolve the default Windows shell from a PATH resolver and a COMSPEC
/// value. Pure function, extracted from `default_shell()` so the fallback
/// chain can be unit-tested on any platform (Linux CI compiles it under
/// `cfg(test)`).
///
/// Fallback order:
///   1. `pwsh.exe` — PowerShell 7+, the modern cross-platform shell.
///      Only present if the user installed it explicitly, but preferred
///      when available because it ships current language features and
///      matches the pwsh most users on macOS/Linux already know.
///   2. `powershell.exe` — Windows PowerShell 5.1, pre-installed on every
///      supported Windows version (Server 2016+ and Windows 10+). This is
///      the safe default that should almost always succeed.
///   3. `COMSPEC` — typically `C:\Windows\System32\cmd.exe`. Honored so
///      corporate images that point COMSPEC at a custom cmd wrapper still
///      work on the cmd.exe path.
///   4. Literal `"cmd.exe"` — last-resort relative name, resolved by
///      `CreateProcessW` against `PATH` at spawn time.
#[cfg(any(windows, test))]
fn resolve_windows_shell<F>(resolve: F, comspec: Option<String>) -> String
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(path) = resolve("pwsh") {
        return path;
    }
    if let Some(path) = resolve("powershell") {
        return path;
    }
    comspec
        .filter(|shell| !shell.trim().is_empty())
        .unwrap_or_else(|| "cmd.exe".to_string())
}

#[cfg(unix)]
fn ensure_cli_shims() -> Option<(String, String)> {
    let current_exe = std::env::current_exe().ok()?;
    let current_exe = current_exe.display().to_string();
    let shim_dir = crate::private_dir::user_private_dir("cli-shims").ok()?;

    let shim_path = shim_dir.join("codemux");
    let script = format!(
        "#!/bin/sh\nexec \"{}\" \"$@\"\n",
        current_exe.replace('"', "\\\"")
    );

    let needs_write = match std::fs::read_to_string(&shim_path) {
        Ok(existing) => existing != script,
        Err(_) => true,
    };
    if needs_write {
        std::fs::write(&shim_path, &script).ok()?;
        let mut perms = std::fs::metadata(&shim_path).ok()?.permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&shim_path, perms).ok()?;
    }

    Some((shim_dir.display().to_string(), current_exe))
}

#[cfg(windows)]
fn ensure_cli_shims() -> Option<(String, String)> {
    let current_exe = std::env::current_exe().ok()?;
    let current_exe = current_exe.display().to_string();
    let shim_dir = std::env::temp_dir().join(format!("{}-cli-shims", crate::APP_DIR_NAME));
    std::fs::create_dir_all(&shim_dir).ok()?;

    let shim_path = shim_dir.join("codemux.bat");
    let script = format!(
        "@echo off\r\n\"{}\" %*\r\n",
        current_exe.replace('"', "\\\"")
    );

    // Skip the rewrite if the shim already matches what we would write.
    // Avoids per-spawn disk churn on Windows where every session hydration
    // would otherwise touch %TEMP%.
    let needs_write = match std::fs::read_to_string(&shim_path) {
        Ok(existing) => existing != script,
        Err(_) => true,
    };
    if needs_write {
        std::fs::write(&shim_path, &script).ok()?;
    }

    Some((shim_dir.display().to_string(), current_exe))
}

#[cfg(not(any(unix, windows)))]
fn ensure_cli_shims() -> Option<(String, String)> {
    None
}

fn find_owning_workspace<'a>(
    snapshot: &'a crate::state::AppStateSnapshot,
    session_id: &str,
) -> Option<&'a crate::state::WorkspaceSnapshot> {
    snapshot.workspaces.iter().find(|ws| {
        ws.surfaces
            .iter()
            .any(|s| crate::state::find_terminal_pane_id(&s.root, session_id).is_some())
    })
}

fn session_pty_size(snapshot: &crate::state::AppStateSnapshot, session_id: &str) -> PtySize {
    let session = snapshot
        .terminal_sessions
        .iter()
        .find(|session| session.session_id.0 == session_id);
    PtySize {
        cols: session
            .map(|session| session.cols)
            .filter(|cols| *cols > 0)
            .unwrap_or(DEFAULT_COLS)
            .max(2),
        rows: session
            .map(|session| session.rows)
            .filter(|rows| *rows > 0)
            .unwrap_or(DEFAULT_ROWS),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn session_working_dir(app_state: &State<'_, AppStateStore>, session_id: &str) -> String {
    app_state
        .with_canonical_snapshot(|snapshot| {
            snapshot
                .terminal_sessions
                .iter()
                .find(|session| session.session_id.0 == session_id)
                .map(|session| session.cwd.clone())
        })
        .unwrap_or_else(|| current_project_root().display().to_string())
}

/// Kill a PTY child and its entire process group with a single SIGKILL.
///
/// **Why no SIGTERM grace period.** A previous version did SIGTERM → 200ms
/// sleep → SIGKILL. That grace window is exactly the adversarial case for
/// PID recycling: the shell handles SIGTERM and exits in ~50ms, the waiter
/// thread reaps the zombie, the kernel recycles the PID to an unrelated
/// process, then our SIGKILL lands on the wrong process group. Going
/// straight to SIGKILL collapses the window between `remove_session_runtime`
/// and the signal call to microseconds, eliminates the per-session 200ms
/// block on the Tauri worker thread, and is the correct semantic for a
/// "close this pane" user action where no flush is needed.
///
/// Does **not** call `waitpid` — the waiter thread at the bottom of
/// `spawn_pty_for_session` owns the `Box<dyn Child>`
/// and is blocked in `child.wait()`. When SIGKILL lands, that `wait()`
/// returns and the waiter thread reaps the child normally. Reaping from
/// two places would race and produce `ECHILD`.
///
/// Because `portable-pty`'s Unix spawn path calls `libc::setsid()` in its
/// `pre_exec` hook, every PTY child is a session leader whose PGID equals
/// its PID. That means `killpg(pid, ...)` sends the signal to the shell
/// **and** everything the shell spawned (Claude CLI, MCP servers,
/// rust-analyzer, ...) as long as those children have not themselves called
/// `setsid` to detach into a new process group. This handles the common
/// leak pattern — the setsid-detach limitation is documented in
/// `test_killpg_does_not_reach_setsid_detached_grandchild` and tracked as a
/// `/proc`-walking fallback follow-up if we ever observe it in practice.
///
/// `ESRCH` is treated as success: it means the process was already gone
/// (likely reaped by the waiter thread first).
#[cfg(unix)]
fn kill_session_tree(pid: u32) {
    if pid <= 1 {
        eprintln!(
            "[codemux::terminal] kill_session_tree refusing pid={pid} (<=1 is never a PTY child)"
        );
        return;
    }
    let pid_i32 = pid as i32;

    // SAFETY: `killpg` is an async-signal-safe POSIX call that takes a
    // plain integer PGID. There is no memory aliasing or lifetime concern.
    //
    // PID recycling is theoretically possible between `remove_session_runtime`
    // (which dropped the `SessionRuntime` in `terminate_pty_session`) and
    // this call, but the window is microseconds (no sleep). On a system
    // with `pid_max` >= 32768, recycling in this window requires ~32k
    // process spawns between our two instructions, which is not realistic.
    // See the doc comment above for the history of why this is not a
    // SIGTERM-then-SIGKILL dance.
    let ret = unsafe { libc::killpg(pid_i32, libc::SIGKILL) };
    if ret != 0 {
        let errno = std::io::Error::last_os_error();
        if errno.raw_os_error() != Some(libc::ESRCH) {
            eprintln!("[codemux::terminal] killpg({pid}, SIGKILL) failed: {errno}");
        }
        // ESRCH means the waiter thread already reaped — success.
    }
}

/// Windows stub. Codemux is Linux-primary; Windows is tracked as a follow-up
/// in the windows-support plan. Until we have a Job Object implementation,
/// this path is a no-op with a warning.
#[cfg(not(unix))]
fn kill_session_tree(pid: u32) {
    eprintln!(
        "[codemux::terminal] kill_session_tree({pid}) is a no-op on non-Unix; \
         PTY children will leak until app exit (TODO: Windows Job Object support)"
    );
}

struct ChildGuard {
    child: Option<Box<dyn portable_pty::Child + Send + Sync>>,
}

impl ChildGuard {
    fn new(child: Box<dyn portable_pty::Child + Send + Sync>) -> Self {
        Self { child: Some(child) }
    }

    fn disarm(mut self) -> Box<dyn portable_pty::Child + Send + Sync> {
        self.child.take().expect("ChildGuard already disarmed")
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            eprintln!("[codemux::terminal] Killing orphaned child process");
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Remove the WebKitGTK renderer transport vars from a child's environment.
///
/// Those vars configure how *this* process hands composited frames to the
/// compositor; they are meaningless to a shell and actively harmful to any
/// GTK/WebKit app launched from one (including another Codemux, which would
/// read the inherited values as a user override and drop to CPU rendering).
/// `GDK_BACKEND` and the `CODEMUX*` vars are deliberately left in place —
/// children are expected to inherit those. (The AppImage layer separately drops
/// a `GDK_BACKEND=x11` that came from `AppRun`, which is AppRun's value rather
/// than ours or the user's; see `execution::appimage_env_fixups`.)
pub(crate) fn strip_renderer_env(cmd: &mut CommandBuilder) {
    for key in crate::webview_tuning::RENDERER_ENV_VARS {
        cmd.env_remove(key);
    }
}

/// `CLAUDE_CODE_PLUGIN_DIRS` for a local user terminal: this app's Claude Code
/// plugin first (see `claude_plugin`). Never part of [`workspace_pty_env`]:
/// chat sidecars share that, and managed chats get their tools per launch.
pub(crate) fn claude_plugin_env() -> Option<(&'static str, String)> {
    use crate::claude_plugin::{plugin_dirs_value, PLUGIN_DIRS_ENV};
    let dir = crate::claude_plugin::local_plugin_dir()?;
    let value = plugin_dirs_value(dir, std::env::var_os(PLUGIN_DIRS_ENV).as_deref());
    Some((PLUGIN_DIRS_ENV, value.to_string_lossy().into_owned()))
}

pub(crate) fn strip_agent_identity_env(cmd: &mut CommandBuilder) {
    for key in crate::control_identity::AGENT_IDENTITY_ENV_VARS {
        cmd.env_remove(key);
    }
    cmd.env_remove(crate::bundled_sidecar::ROLE_ENV);
}

pub(crate) fn workspace_pty_env(ws: &crate::state::WorkspaceSnapshot) -> Vec<(String, String)> {
    workspace_pty_env_at(ws, None)
}

pub(crate) fn workspace_pty_env_at(
    ws: &crate::state::WorkspaceSnapshot,
    device_dir: Option<&str>,
) -> Vec<(String, String)> {
    let paths = env_paths(
        &EnvPathFields {
            on_device: ws.host_id.is_some(),
            attach_only: ws.attach_only,
            cwd: &ws.cwd,
            project_root: ws.project_root.as_deref(),
            project_uid: ws.project_uid.as_deref(),
            worktree_path: ws.worktree_path.as_deref(),
            git_branch: ws.git_branch.as_deref(),
            remote_root: ws.remote_root.as_deref(),
            remote_cwd: ws.remote_cwd.as_deref(),
        },
        device_dir,
    );
    workspace_pty_env_from_fields(
        &ws.workspace_id.0,
        &ws.title,
        &paths.dir,
        paths.root.as_deref(),
        paths.worktree.as_deref(),
        ws.git_branch.as_deref(),
    )
}

pub(crate) fn device_workspace_dir(ws: &crate::state::WorkspaceSnapshot) -> String {
    if let Some(remote_cwd) = ws
        .remote_cwd
        .as_deref()
        .filter(|path| !path.trim().is_empty())
    {
        return remote_cwd.to_string();
    }
    if ws.attach_only {
        return ws.cwd.clone();
    }
    let project_name = ws
        .project_root
        .as_deref()
        .and_then(|root| std::path::Path::new(root).file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("workspace");
    let is_root = ws.worktree_path.is_none() && ws.workspace_kind.as_deref() == Some("main");
    let path = if is_root {
        crate::workspace_paths::conventional_remote_root_path_keyed(
            ws.project_uid.as_deref(),
            project_name,
        )
    } else {
        crate::workspace_paths::conventional_remote_path_keyed(
            ws.project_uid.as_deref(),
            project_name,
            ws.git_branch.as_deref().unwrap_or("main"),
        )
    };
    path.to_string_lossy().into_owned()
}

pub(crate) fn hydration_workspace_pty_env(
    ws: &crate::state::PtyHydrationWorkspace,
    device_dir: Option<&str>,
) -> Vec<(String, String)> {
    let paths = env_paths(
        &EnvPathFields {
            on_device: ws.host_id.is_some(),
            attach_only: ws.attach_only,
            cwd: &ws.cwd,
            project_root: ws.project_root.as_deref(),
            project_uid: ws.project_uid.as_deref(),
            worktree_path: ws.worktree_path.as_deref(),
            git_branch: ws.git_branch.as_deref(),
            remote_root: ws.remote_root.as_deref(),
            remote_cwd: ws.remote_cwd.as_deref(),
        },
        device_dir,
    );
    workspace_pty_env_from_fields(
        &ws.workspace_id,
        &ws.title,
        &paths.dir,
        paths.root.as_deref(),
        paths.worktree.as_deref(),
        ws.git_branch.as_deref(),
    )
}

struct EnvPathFields<'a> {
    on_device: bool,
    attach_only: bool,
    cwd: &'a str,
    project_root: Option<&'a str>,
    project_uid: Option<&'a str>,
    worktree_path: Option<&'a str>,
    git_branch: Option<&'a str>,
    remote_root: Option<&'a str>,
    remote_cwd: Option<&'a str>,
}

#[derive(Debug, PartialEq)]
struct EnvPaths {
    dir: String,
    root: Option<String>,
    worktree: Option<String>,
}

fn env_paths(ws: &EnvPathFields<'_>, device_dir: Option<&str>) -> EnvPaths {
    if !ws.on_device {
        return EnvPaths {
            dir: ws.cwd.to_string(),
            root: ws.project_root.map(str::to_string),
            worktree: ws.worktree_path.map(str::to_string),
        };
    }
    let dir = device_dir
        .or(ws.remote_cwd.filter(|path| !path.trim().is_empty()))
        .map(str::to_string)
        .unwrap_or_else(|| {
            if ws.attach_only {
                return ws.cwd.to_string();
            }
            let project_name = ws
                .project_root
                .and_then(|root| std::path::Path::new(root).file_name())
                .and_then(|name| name.to_str())
                .unwrap_or("workspace");
            crate::workspace_paths::conventional_remote_path_keyed(
                ws.project_uid,
                project_name,
                ws.git_branch.unwrap_or("main"),
            )
            .to_string_lossy()
            .into_owned()
        });
    let root = ws
        .remote_root
        .or(ws.project_root.filter(|_| ws.attach_only))
        .map_or_else(|| dir.clone(), str::to_string);
    let worktree = (dir != root).then(|| dir.clone());
    EnvPaths {
        dir,
        root: Some(root),
        worktree,
    }
}

fn workspace_pty_env_from_fields(
    workspace_id: &str,
    title: &str,
    cwd: &str,
    project_root: Option<&str>,
    worktree_path: Option<&str>,
    git_branch: Option<&str>,
) -> Vec<(String, String)> {
    let root = project_root.map(str::to_string).unwrap_or_else(|| {
        crate::scripts::resolve_root_path(std::path::Path::new(cwd))
            .to_string_lossy()
            .to_string()
    });
    let port = crate::scripts::allocate_workspace_port(workspace_id);

    let mut vars: Vec<(String, String)> = crate::scripts::script_env(
        std::path::Path::new(cwd),
        std::path::Path::new(&root),
        git_branch,
        Some(port),
    )
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();

    vars.push(("CODEMUX_WORKSPACE_NAME".to_string(), title.to_string()));
    vars.push((
        "CODEMUX_AGENT_CONTEXT".to_string(),
        crate::agent_context::build_agent_context(
            Some(title),
            worktree_path,
            git_branch,
            Some(&root),
        ),
    ));

    vars
}

#[cfg(unix)]
async fn terminal_hydration_placement<R: Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
) -> Option<(tokio::sync::OwnedRwLockReadGuard<()>, crate::state::PtyHydrationPlan)> {
    let state: State<'_, AppStateStore> = app.state();
    loop {
        let workspace_id = state.workspace_id_for_terminal_session(session_id)?;
        let placement =
            crate::commands::agent_chat::wait_for_workspace_placement(Some(&workspace_id)).await?;
        let plan = state.pty_hydration_plan_for_session(session_id)?;
        if plan.workspace.workspace_id == workspace_id {
            return Some((placement, plan));
        }
    }
}

pub fn spawn_pty_for_session<R: Runtime>(app: AppHandle<R>, session_id: String) {
    #[cfg(unix)]
    {
        if daemon_path_viable() {
            tauri::async_runtime::spawn(async move {
                let Some((_placement, plan)) =
                    terminal_hydration_placement(&app, &session_id).await
                else {
                    return;
                };
                let is_remote = plan.workspace.host_id.is_some();
                if let Err(error) =
                    daemon_backed::spawn_pty_for_session_via_daemon(app.clone(), plan).await
                {
                    handle_daemon_spawn_failure(app, session_id, error, is_remote).await;
                }
            });
            return;
        }
    }
    spawn_pty_for_session_in_process(app, session_id, None, false);
}

#[cfg(unix)]
async fn handle_daemon_spawn_failure<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
    error: daemon_backed::DaemonHydrationFailure,
    is_remote: bool,
) {
    if error.is_already_reserved() {
        return;
    }
    let pty_state: State<'_, PtyState> = app.state();
    let (spawn_active, reconciliation_token) =
        with_existing_session_runtime(&pty_state.sessions, &session_id, |runtime| {
            (
                runtime.spawn_active(),
                runtime.daemon_reconciliation.as_ref().map(|_| runtime.restart_token),
            )
        }).unwrap_or_default();
    if spawn_active {
        return;
    }
    if let Some(token) = reconciliation_token {
        emit_terminal_status_if_current(
            &app,
            &pty_state.sessions,
            daemon_spawn_failure_status(session_id, error, is_remote),
            Some(token),
        );
        return;
    }
    if is_remote || !error.allows_local_fallback() {
        with_session_runtime(
            &pty_state.sessions,
            &session_id,
            || SessionRuntime::new(&session_id),
            |runtime| {
                runtime.writer = None;
                runtime.daemon_writer = None;
                runtime.master = None;
                runtime.child_pid = None;
                runtime.persistent = false;
                runtime.is_spawning = false;
                runtime.skip_preset_launch = false;
                runtime.resume_command = None;
                runtime.daemon_client = None;
                runtime.daemon_shell_id = None;
                runtime.daemon_route = None;
            },
        );
        emit_terminal_status(
            &app,
            &pty_state.sessions,
            daemon_spawn_failure_status(session_id, error, is_remote),
        );
        return;
    }

    eprintln!("[codemux::terminal] persistent-shell path failed; falling back to in-process spawn");
    let legacy_daemon_fallback = matches!(error, daemon_backed::DaemonHydrationFailure::LegacyDaemonLocalFallback);
    let _ = tauri::async_runtime::spawn_blocking(move || {
        spawn_pty_for_session_in_process(app, session_id, None, legacy_daemon_fallback);
    })
    .await;
}

#[cfg(unix)]
fn daemon_spawn_failure_status(
    session_id: String,
    error: daemon_backed::DaemonHydrationFailure,
    is_remote: bool,
) -> TerminalStatusPayload {
    let message = if matches!(error,
        daemon_backed::DaemonHydrationFailure::RequiresGuardedRecovery
        | daemon_backed::DaemonHydrationFailure::OwnershipUnavailable(_)
    ) {
        error.to_string()
    } else if is_remote {
        format!(
            "Couldn't reach the remote host: {error}. Try Test Connection in \
             Settings → Connections → Devices, or right-click → Pull back."
        )
    } else {
        format!(
            "Persistent shell outcome is uncertain: {error}. Retry to reattach \
             without starting a duplicate shell."
        )
    };
    TerminalStatusPayload {
        session_id,
        state: TerminalLifecycleState::Failed,
        message: Some(message),
        exit_code: None,
    }
}

fn retry_in_process_spawn_after_close<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
    fence: Arc<TerminalCloseSignal>,
    restart_token: Uuid,
    legacy_daemon_fallback: bool,
) {
    tauri::async_runtime::spawn(async move {
        #[cfg(all(unix, test))]
        tests::notify_hydration_waiting_for_close(&session_id);
        if !fence.wait_for_commit().await {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                spawn_pty_for_session_in_process(app, session_id, Some(restart_token), legacy_daemon_fallback);
            }).await;
        }
    });
}

fn spawn_pty_for_session_in_process<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
    expected: Option<Uuid>,
    legacy_daemon_fallback: bool,
) -> bool {
    let terminal_state = app.state::<PtyState>();
    let sessions = terminal_state.sessions.clone();
    let restart_token = match try_reserve_in_process_spawn(&sessions, &session_id, expected) {
        Ok(token) => token,
        Err(SessionSpawnBlocked::Superseded) => return false,
        Err(SessionSpawnBlocked::ClosePending { fence, restart_token }) => {
            retry_in_process_spawn_after_close(app, session_id, fence, restart_token, legacy_daemon_fallback);
            return false;
        }
    };
    let app_state: State<'_, AppStateStore> = app.state();
    if app_state.pty_hydration_plan_for_session(&session_id).is_none() {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.get(&session_id).is_some_and(|rt| rt.restart_token == restart_token) {
            guard.remove(&session_id);
        }
        return false;
    }
    #[cfg(unix)]
    if legacy_daemon_fallback {
        let gate = terminal_state.daemon_ownership_gate(&session_id);
        let _lease = gate.lock().unwrap_or_else(|error| error.into_inner());
        let close_fence = with_existing_session_runtime(&sessions, &session_id, |runtime| {
            (runtime.restart_token == restart_token).then(|| runtime.close_fence.clone())
        }).flatten();
        match close_fence {
            None => return false,
            Some(Some(fence)) => {
                release_failed_spawn(&sessions, &session_id, restart_token);
                retry_in_process_spawn_after_close(app, session_id, fence, restart_token, true);
                return false;
            }
            Some(None) => {}
        }
        let proof = app_state.pty_hydration_plan_for_session(&session_id)
            .filter(|plan| plan.workspace.host_id.is_none())
            .ok_or_else(|| "The terminal moved or closed while starting. Retry to reconnect.".to_owned())
            .and_then(|plan| {
                let db = app.try_state::<crate::database::DatabaseStore>()
                    .ok_or_else(|| "The terminal fallback database is unavailable".to_owned())?;
                let workspace_id = &plan.workspace.workspace_id;
                if plan.sessions.iter().any(|session| session.daemon_unused) {
                    db.remember_local_terminal_fallback(workspace_id, &session_id)
                } else if db.has_local_terminal_fallback(workspace_id, &session_id)? {
                    Ok(())
                } else {
                    Err("Update the terminal daemon on its host before retrying this shell".into())
                }
            });
        if let Err(message) = proof {
            emit_terminal_status_if_current(
                &app,
                &sessions,
                TerminalStatusPayload {
                    session_id: session_id.clone(),
                    state: TerminalLifecycleState::Failed,
                    message: Some(message),
                    exit_code: None,
                },
                Some(restart_token),
            );
            release_failed_spawn(&sessions, &session_id, restart_token);
            return false;
        }
    }

    emit_terminal_status(
        &app,
        &sessions,
        TerminalStatusPayload {
            session_id: session_id.clone(),
            state: TerminalLifecycleState::Starting,
            message: Some("Starting shell...".into()),
            exit_code: None,
        },
    );

    // A restored shell must agree with the pane before its first prompt is
    // printed. Opening ConPTY at 80×24 and resizing after output attachment
    // can leave PowerShell's input cursor behind its already-rendered prompt.
    let snapshot = app_state.snapshot();
    let pty_system = native_pty_system();
    let pty_pair = match pty_system.openpty(session_pty_size(&snapshot, &session_id)) {
        Ok(pair) => pair,
        Err(error) => {
            emit_terminal_status(
                &app,
                &sessions,
                TerminalStatusPayload {
                    session_id: session_id.clone(),
                    state: TerminalLifecycleState::Failed,
                    message: Some(format!("Failed to open PTY: {error}")),
                    exit_code: None,
                },
            );
            release_failed_spawn(&sessions, &session_id, restart_token);
            return false;
        }
    };

    let shell = default_shell();
    app_state.update_terminal_session_shell(&session_id, shell.clone(), false);

    let mut cwd = session_working_dir(&app_state, &session_id);
    let mut cmd = CommandBuilder::new(shell.clone());
    cmd.cwd(&cwd);

    crate::execution::sanitize_appimage_env_pty(&mut cmd);

    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "codemux");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));

    // Find the workspace that owns this session by walking each workspace's
    // pane tree.  Orphaned sessions (no workspace references them) get only
    // session-level env vars — no workspace-specific injection, to avoid
    // silently using the wrong workspace's context.
    let owning_ws = find_owning_workspace(&snapshot, &session_id);

    cmd.env("CODEMUX", "1");
    cmd.env("CODEMUX_VERSION", env!("CARGO_PKG_VERSION"));
    cmd.env("CODEMUX_SURFACE_ID", session_id.clone());
    cmd.env("CODEMUX_SESSION_ID", session_id.clone());
    cmd.env("CODEMUX_BROWSER_CMD", "codemux browser");
    if !crate::owner_auth::lock_enabled() {
        cmd.env("BROWSER", "codemux browser open");
    }

    if let Some(ws) = owning_ws {
        cmd.env("CODEMUX_WORKSPACE_ID", &ws.workspace_id.0);
        for (key, val) in workspace_pty_env(ws) {
            cmd.env(&key, val);
        }
    } else {
        eprintln!(
            "[codemux::terminal] No owning workspace found for session {session_id}; \
             skipping workspace env injection"
        );
        cmd.env(
            "CODEMUX_AGENT_CONTEXT",
            crate::agent_context::build_agent_context(None, None, None, None),
        );
    }

    let mut auto_resume_command: Option<String> = None;
    let pane_id = owning_ws.and_then(|ws| {
        ws.surfaces.iter()
            .find_map(|surface| crate::state::find_terminal_pane_id(&surface.root, &session_id))
    });
    if let Some(pane_id) = &pane_id {
        cmd.env("CODEMUX_PANE_ID", &pane_id.0);
    }

    let session_restore_enabled = settings_sync::load_cache()
        .map(|s| s.session_restore.enabled)
        .unwrap_or(true);
    if session_restore_enabled {
        if let Some(adapter_state) = app.try_state::<crate::session_adapters::AdapterState>() {
            let session = snapshot.terminal_sessions.iter()
                .find(|session| session.session_id.0 == session_id);
            let metadata = crate::scrollback::find_scrollback_meta_for_session(&session_id)
                .or_else(|| {
                    let workspace = owning_ws.filter(|workspace| workspace.host_id.is_none())?;
                    let predecessor_id = session?.restore_predecessor_session_id.as_deref()?;
                    crate::scrollback::load_scrollback_meta_for_predecessor(
                        &workspace.workspace_id.0,
                        &pane_id.as_ref()?.0,
                        predecessor_id,
                    )
                });
            if let Some((ws_id, pane_id, meta)) = metadata {
                let effective_cwd = resolve_session_cwd(
                    &meta.working_directory,
                    &session_working_dir(&app_state, &session_id),
                );
                cmd.cwd(&effective_cwd);
                cwd = effective_cwd;
                cmd.env("CODEMUX_PANE_ID", &pane_id);
                let original_command = meta.original_command.clone()
                    .or_else(|| session.and_then(|session| session.original_command.clone()));
                if let Some(resume_command) =
                    resolve_resume_command_from_original(original_command, &meta, &adapter_state)
                {
                    eprintln!(
                        "[codemux::terminal] Skipping auto-launch for {session_id}: restored session found at {ws_id}/{pane_id}"
                    );
                    auto_resume_command = Some(resume_command);
                } else {
                    eprintln!(
                        "[codemux::terminal] Restored session metadata found for {session_id} at {ws_id}/{pane_id} but no resume command could be built"
                    );
                }
            } else {
                eprintln!(
                    "[codemux::terminal] No scrollback metadata found for restored session {session_id}"
                );
            }
        }
    }
    if let Some((endpoint, token)) = crate::hooks::hook_endpoint() {
        cmd.env("CODEMUX_HOOK_ENDPOINT", endpoint);
        cmd.env("CODEMUX_HOOK_TOKEN", token);
    }

    // Add codemux CLI shim to PATH so `codemux` commands work in user terminals.
    // On Windows, `build_child_path` also prepends `%USERPROFILE%\.local\bin`
    // so Claude Code and similar per-user installs are discoverable even if
    // Codemux's own environment missed the installer's PATH broadcast.
    //
    // This must stay AFTER `sanitize_appimage_env_pty` (called near the top of
    // this function): the sanitizer may set its own cleaned `PATH`, and this
    // block's `PATH` — built from `sanitized_child_path()` — has to be the one
    // that wins.
    if let Some((shim_dir, current_exe)) = ensure_cli_shims() {
        let current_path = crate::execution::sanitized_child_path();
        let prefixed = build_child_path(&shim_dir, &current_path);
        cmd.env("PATH", prefixed);
        cmd.env("CODEMUX_CLI_SAFE_PATH", current_exe);
    }

    // Claude Code typed in this shell gets Codemux's tools, and none from an
    // entry an older build wrote above its folder. A host's shell gets the
    // host's own plugin from its daemon instead.
    if !owning_ws.is_some_and(|ws| ws.host_id.is_some()) {
        crate::mcp_cleanup::before_launch_blocking(std::path::Path::new(&cwd));
        if let Some((key, value)) = claude_plugin_env() {
            cmd.env(key, value);
        }
    }

    strip_renderer_env(&mut cmd);
    strip_agent_identity_env(&mut cmd);

    let child = match pty_pair.slave.spawn_command(cmd) {
        Ok(child) => child,
        Err(error) => {
            emit_terminal_status(
                &app,
                &sessions,
                TerminalStatusPayload {
                    session_id: session_id.clone(),
                    state: TerminalLifecycleState::Failed,
                    message: Some(format!("Failed to spawn shell {shell}: {error}")),
                    exit_code: None,
                },
            );
            release_failed_spawn(&sessions, &session_id, restart_token);
            return false;
        }
    };

    // Wrap child in a guard that kills+waits on drop, preventing zombies
    // if a subsequent step fails before the waiter thread is spawned.
    let guard = ChildGuard::new(child);

    let child_pid = match guard.child.as_ref().and_then(|c| c.process_id()) {
        Some(pid) => pid,
        None => {
            emit_terminal_status(
                &app,
                &sessions,
                TerminalStatusPayload {
                    session_id: session_id.clone(),
                    state: TerminalLifecycleState::Failed,
                    message: Some(
                        "portable_pty returned a child with no process_id(); \
                         refusing to start an unkillable session"
                            .into(),
                    ),
                    exit_code: None,
                },
            );
            release_failed_spawn(&sessions, &session_id, restart_token);
            return false;
        }
    };

    drop(pty_pair.slave);

    let mut reader = match pty_pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            emit_terminal_status(
                &app,
                &sessions,
                TerminalStatusPayload {
                    session_id: session_id.clone(),
                    state: TerminalLifecycleState::Failed,
                    message: Some(format!("Failed to clone PTY reader: {error}")),
                    exit_code: None,
                },
            );
            release_failed_spawn(&sessions, &session_id, restart_token);
            return false;
        }
    };

    let writer = match pty_pair.master.take_writer() {
        Ok(writer) => writer,
        Err(error) => {
            emit_terminal_status(
                &app,
                &sessions,
                TerminalStatusPayload {
                    session_id: session_id.clone(),
                    state: TerminalLifecycleState::Failed,
                    message: Some(format!("Failed to take PTY writer: {error}")),
                    exit_code: None,
                },
            );
            release_failed_spawn(&sessions, &session_id, restart_token);
            return false;
        }
    };

    #[cfg(unix)]
    let poll_fd: PollFd = match reader_poll_fd(&*pty_pair.master) {
        Ok(fd) => fd,
        Err(error) => {
            emit_terminal_status(
                &app,
                &sessions,
                TerminalStatusPayload {
                    session_id: session_id.clone(),
                    state: TerminalLifecycleState::Failed,
                    message: Some(format!("Failed to duplicate the PTY fd for polling: {error}")),
                    exit_code: None,
                },
            );
            release_failed_spawn(&sessions, &session_id, restart_token);
            return false;
        }
    };
    #[cfg(windows)]
    let poll_fd: PollFd = ();

    let Some(flow_paused) = with_existing_session_runtime(
        &sessions,
        &session_id,
        |runtime| {
            if runtime.restart_token != restart_token {
                return None;
            }
            runtime.writer = Some(writer);
            #[cfg(unix)]
            {
                runtime.daemon_writer = None;
            }
            runtime.master = Some(pty_pair.master);
            runtime.child_pid = Some(child_pid);
            runtime.skip_preset_launch = auto_resume_command.is_some();
            runtime.resume_command = auto_resume_command.clone();
            runtime.flow_paused.store(false, Ordering::Relaxed);
            runtime.is_spawning = false;
            Some(runtime.flow_paused.clone())
        },
    ).flatten() else {
        return false;
    };

    let mut child = guard.disarm();

    if let Some(command) = auto_resume_command {
        let sessions_for_command = sessions.clone();
        let session_id_for_command = session_id.clone();
        crate::commands::presets::write_command_when_ready(
            sessions_for_command,
            session_id_for_command,
            command,
            120,
        );
    }

    emit_terminal_status_if_current(
        &app,
        &sessions,
        TerminalStatusPayload {
            session_id: session_id.clone(),
            state: TerminalLifecycleState::Ready,
            message: Some(format!("Shell ready: {shell}")),
            exit_code: None,
        },
        Some(restart_token),
    );

    let adapter_clone: Option<crate::session_adapters::AdapterState> = app
        .try_state::<crate::session_adapters::AdapterState>()
        .map(|s| s.inner().clone());
    let original_cmd = app_state.with_canonical_snapshot(|snapshot| {
        snapshot
            .terminal_sessions
            .iter()
            .find(|s| s.session_id.0 == session_id)
            .and_then(|s| s.original_command.clone())
    });

    let has_scanner = if let (Some(ref adapter), Some(ref cmd)) = (&adapter_clone, &original_cmd) {
        adapter.start_scanner(&session_id, cmd).is_some()
    } else {
        false
    };

    let read_sessions = sessions.clone();
    let read_session_id = session_id.clone();
    let read_flow_paused = flow_paused;
    let scanner_session_id = session_id.clone();
    let mut line_buf = Vec::<u8>::new();

    std::thread::spawn(move || {
        batched_reader_loop(
            &mut reader,
            poll_fd,
            &read_sessions,
            &read_session_id,
            &read_flow_paused,
            |data: &[u8]| {
                if !has_scanner {
                    return;
                }
                let Some(ref adapter) = adapter_clone else {
                    return;
                };

                for &byte in data {
                    if byte == b'\n' {
                        let line = String::from_utf8_lossy(&line_buf);
                        let clean = strip_ansi_codes(&line);
                        adapter.scan_line(&scanner_session_id, &clean);
                        line_buf.clear();
                    } else if byte != b'\r' {
                        line_buf.push(byte);
                    }
                }
            },
        );
    });

    let wait_app = app.clone();
    let wait_sessions = sessions.clone();
    let wait_session_id = session_id.clone();
    std::thread::spawn(move || {
        let payload = match child.wait() {
            Ok(status) => TerminalStatusPayload {
                session_id: wait_session_id.clone(),
                state: TerminalLifecycleState::Exited,
                message: Some(if status.success() {
                    "Shell exited successfully".into()
                } else {
                    format!("Shell exited with code {}", status.exit_code())
                }),
                exit_code: Some(status.exit_code()),
            },
            Err(error) => TerminalStatusPayload {
                session_id: wait_session_id.clone(),
                state: TerminalLifecycleState::Failed,
                message: Some(format!("Failed while waiting for shell: {error}")),
                exit_code: None,
            },
        };

        let Some(mut runtime) = finish_in_process_session(&wait_sessions, restart_token, &payload) else {
            return;
        };
        const TERMINAL_RESET: &[u8] =
            b"\x1b[?1049l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[0m";
        for subscriber in &runtime.output_subscribers {
            let _ = subscriber.channel.send(TERMINAL_RESET.to_vec());
        }
        runtime.child_pid = None;
        runtime.flow_paused.store(false, Ordering::Relaxed);
        drop(runtime);
        emit_terminal_status_if_current(&wait_app, &wait_sessions, payload, Some(restart_token));

        state::emit_app_state(&wait_app);
    });
    with_existing_session_runtime(&sessions, &session_id, |runtime| {
        runtime.restart_token == restart_token
            && matches!(runtime.last_status.state, TerminalLifecycleState::Ready)
    }).unwrap_or(false)
}

fn collect_workspace_session_ids(
    snapshot: &crate::state::AppStateSnapshot,
    workspace_id: &str,
) -> Vec<String> {
    snapshot
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id)
        .map(|w| crate::state::collect_terminal_sessions(&w.surfaces))
        .unwrap_or_default()
}

pub fn spawn_missing_ptys_for_workspace<R: Runtime>(app: AppHandle<R>, workspace_id: &str) {
    #[cfg(unix)]
    if daemon_path_viable() {
        let workspace_id = workspace_id.to_string();
        tauri::async_runtime::spawn(async move {
            hydrate_workspace_terminals(app, &workspace_id).await;
        });
        return;
    }

    if let Some(plan) = workspace_pty_hydration_plan(&app, workspace_id) {
        for session in plan.sessions {
            spawn_pty_for_session(app.clone(), session.session_id);
        }
    }
}

fn workspace_pty_hydration_plan<R: Runtime>(
    app: &AppHandle<R>,
    workspace_id: &str,
) -> Option<crate::state::PtyHydrationPlan> {
    let read_started = std::time::Instant::now();
    let app_state: State<'_, AppStateStore> = app.state();
    let plan = app_state.pty_hydration_plan_for_workspace(workspace_id);
    crate::diagnostics::record_perf_timing("pty.hydration-state-read", read_started.elapsed());
    let mut plan = plan?;

    if plan.sessions.len() > MAX_STARTUP_SESSIONS {
        eprintln!(
            "[codemux::terminal] Workspace {workspace_id} has {} sessions; \
             spawning only the first {} to avoid blocking the IPC thread",
            plan.sessions.len(),
            MAX_STARTUP_SESSIONS
        );
        plan.sessions.truncate(MAX_STARTUP_SESSIONS);
    }
    Some(plan)
}

#[cfg(unix)]
async fn hydrate_workspace_terminals<R: Runtime>(app: AppHandle<R>, workspace_id: &str) {
    use futures_util::StreamExt as _;

    let _placement =
        crate::commands::agent_chat::wait_for_workspace_placement(Some(workspace_id)).await;
    let Some(plan) = workspace_pty_hydration_plan(&app, workspace_id) else {
        return;
    };
    let is_remote = plan.workspace.host_id.is_some();
    let pty_state: State<'_, PtyState> = app.state();
    let missing_session_ids: Vec<String> = plan
        .sessions
        .iter()
        .filter(|session| !is_session_spawn_active(&pty_state.sessions, &session.session_id))
        .map(|session| session.session_id.clone())
        .collect();
    let failures = match daemon_backed::hydrate_workspace_via_daemon(app.clone(), plan, None).await {
        Ok(outcome) => outcome.failures,
        Err(error) => missing_session_ids
            .into_iter()
            .map(|session_id| (session_id, error.clone()))
            .collect(),
    };
    futures_util::stream::iter(failures)
        .for_each_concurrent(4, |(session_id, error)| {
            let app = app.clone();
            async move {
                handle_daemon_spawn_failure(app, session_id, error, is_remote).await;
            }
        })
        .await;
}

pub fn emit_migrating_for_workspace<R: Runtime>(
    app: &AppHandle<R>,
    workspace_id: &str,
    message: &str,
) {
    let app_state: State<'_, AppStateStore> = app.state();
    let pty_state: State<'_, PtyState> = app.state();
    let session_ids = app_state
        .with_canonical_snapshot(|snapshot| collect_workspace_session_ids(snapshot, workspace_id));
    for session_id in session_ids {
        emit_terminal_status(
            app,
            &pty_state.sessions,
            TerminalStatusPayload {
                session_id,
                state: TerminalLifecycleState::Migrating,
                message: Some(message.to_string()),
                exit_code: None,
            },
        );
    }
}

/// Startup PTY hydration. Restores PTY children only for sessions that belong
/// to the **active** workspace, leaving inactive workspaces' sessions to be
/// materialized lazily by `spawn_missing_ptys_for_workspace` when the user
/// switches into them via `activate_workspace`.
///
/// **Why active-only.** The previous implementation walked every persisted
/// `terminal_sessions` entry and called `spawn_pty_for_session` for each, up
/// to `MAX_STARTUP_SESSIONS = 50`. On Linux this is microsecond-cheap and
/// invisible. On Windows ConPTY init takes hundreds of milliseconds per
/// child, so a saved state with N sessions blocked the synchronous IPC
/// thread for N × ~300ms during startup, producing the observed "23 ConPTY
/// children spawning at once → app frozen → force-close" failure mode.
///
/// **What "active" means at startup.** `state::AppStateStore` loads the
/// persisted active workspace id from disk during startup, **before** this
/// function runs (via `lib.rs` setup), so by the time `spawn_missing_ptys`
/// is called the snapshot's `active_workspace_id` is the same workspace
/// id the user was on when they last closed the app. If the persisted
/// active workspace id doesn't resolve to a real workspace (e.g. it was
/// deleted between sessions, or no workspaces exist yet) we spawn nothing
/// — the next user-driven action will spawn its own PTY.
///
/// Other workspaces' sessions are not lost: their persisted scrollback +
/// metadata stays on disk, and `spawn_missing_ptys_for_workspace` rehydrates
/// them on workspace switch.
pub fn spawn_missing_ptys<R: Runtime>(app: AppHandle<R>) {
    let app_state: State<'_, AppStateStore> = app.state();
    let active_workspace_id = app_state.active_workspace_id();

    if active_workspace_id.is_empty() {
        return;
    }

    spawn_missing_ptys_for_workspace(app, &active_workspace_id);
}

#[tauri::command]
pub fn create_terminal_session<R: Runtime>(
    app: AppHandle<R>,
    app_state: State<'_, AppStateStore>,
) -> Result<String, String> {
    let session_id = app_state.create_terminal_session()?;
    state::emit_app_state(&app);
    spawn_pty_for_session(app, session_id.0.clone());
    Ok(session_id.0)
}

#[tauri::command]
pub fn activate_terminal_session<R: Runtime>(
    app: AppHandle<R>,
    app_state: State<'_, AppStateStore>,
    session_id: String,
    select: Option<bool>,
) -> Result<(), String> {
    if app_state.activate_terminal_session_with_selection(&session_id, select.unwrap_or(true)) {
        state::emit_app_state(&app);
        Ok(())
    } else {
        Err(format!("No terminal session found for {session_id}"))
    }
}

#[cfg(test)]
fn terminate_pty_session<R: Runtime>(
    _app: &AppHandle<R>,
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
) {
    if let Some(runtime) = remove_session_runtime(sessions, session_id) {
        terminate_removed_session(runtime, session_id);
    }
}

#[derive(Debug)]
pub(crate) enum TerminalCloseError {
    Failed(String),
    Authorization(String),
}

impl From<String> for TerminalCloseError {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

impl From<TerminalCloseError> for String {
    fn from(error: TerminalCloseError) -> Self {
        match error {
            TerminalCloseError::Failed(message) | TerminalCloseError::Authorization(message) => message,
        }
    }
}

pub(crate) struct CommittedTerminalClose {
    fence: TerminalCloseFence,
    #[cfg(unix)]
    daemon: Option<daemon_backed::CommittedDaemonClose>,
}

impl CommittedTerminalClose {
    pub(crate) fn finish<R: Runtime>(self, app: &AppHandle<R>) {
        let runtimes: Vec<_> = {
            let mut sessions = self.fence.sessions.as_ref().map(|sessions| {
                sessions.lock().unwrap_or_else(|error| error.into_inner())
            });
            #[cfg(unix)]
            if let Some(daemon) = &self.daemon {
                daemon.seal();
            }
            self.fence.ids.iter().filter_map(|(id, _)| {
                let runtime = sessions.as_mut()?.remove(&id.0)?;
                #[cfg(unix)]
                if runtime.daemon_reconciliation.is_some()
                    || (runtime.daemon_route.is_some() && runtime.daemon_shell_id.is_some())
                {
                    return None;
                }
                Some((id.clone(), runtime))
            }).collect()
        };
        self.fence.pending.committed.store(true, Ordering::Release);
        drop(self.fence);
        #[cfg(unix)]
        if let Some(daemon) = self.daemon {
            daemon.finish(app);
        }
        #[cfg(not(unix))]
        let _ = app;
        for (id, runtime) in runtimes {
            terminate_removed_session(runtime, &id.0);
        }
    }
}

#[derive(Debug)]
struct TerminalCloseSignal {
    completed: tokio::sync::Semaphore,
    committed: AtomicBool,
}

impl TerminalCloseSignal {
    fn new() -> Self {
        Self {
            completed: tokio::sync::Semaphore::new(0),
            committed: AtomicBool::new(false),
        }
    }

    async fn wait_for_commit(&self) -> bool {
        let _ = self.completed.acquire().await;
        self.committed.load(Ordering::Acquire)
    }
}

struct TerminalCloseFence {
    sessions: Option<Arc<Mutex<HashMap<String, SessionRuntime>>>>,
    ids: Vec<(state::SessionId, bool)>,
    pending: Arc<TerminalCloseSignal>,
}

impl Drop for TerminalCloseFence {
    fn drop(&mut self) {
        if let Some(sessions) = &self.sessions {
            let mut sessions = sessions.lock().unwrap_or_else(|error| error.into_inner());
            for (id, inserted) in &self.ids {
                if let Some(runtime) = sessions.get_mut(&id.0) {
                    let owns_fence = runtime.close_fence.as_ref()
                        .is_some_and(|pending| Arc::ptr_eq(pending, &self.pending));
                    if owns_fence {
                        runtime.close_fence = None;
                        if *inserted && !runtime.spawn_active() && !spawn_placeholder_is_observable(runtime) {
                            sessions.remove(&id.0);
                        }
                    }
                }
            }
        }
        self.pending.completed.close();
    }
}

/// Fence only the affected terminal reservations. SQLite runs outside the
/// app-state and sessions mutexes, on the caller's blocking worker.
pub(crate) fn commit_terminal_close<'a, R: Runtime>(
    app: &AppHandle<R>,
    state: &'a AppStateStore,
    sessions: Option<&Arc<Mutex<HashMap<String, SessionRuntime>>>>,
    mut intent: state::LayoutCloseIntent,
    checkpoint: &Checkpoint,
) -> Result<(state::TerminalCloseScope<'a>, CommittedTerminalClose), TerminalCloseError> {
    let pending = Arc::new(TerminalCloseSignal::new());
    let (scope, (workspace_id, session_ids, fence, ready, requires_journal)) = state.prepare_terminal_layout_close(&intent, |workspace_id, ids| {
        let mut fence = TerminalCloseFence { sessions: sessions.cloned(), ids: Vec::new(), pending: pending.clone() };
        let mut runtimes = sessions.map(|sessions| sessions.lock().unwrap_or_else(|error| error.into_inner()));
        #[cfg(unix)]
        let mut ready = Vec::new();
        #[cfg(not(unix))]
        let ready = ();
        let mut requires_journal = false;
        for id in ids {
            if let Some(runtimes) = &mut runtimes {
                let inserted = !runtimes.contains_key(&id.0);
                let runtime = runtimes.entry(id.0.clone()).or_insert_with(|| SessionRuntime::new(&id.0));
                runtime.close_fence = Some(pending.clone());
                fence.ids.push((id.clone(), inserted));
                #[cfg(unix)]
                {
                    let recovery = runtime.daemon_reconciliation.clone().or_else(|| Some(Arc::new(
                        DaemonReconciliation::new(
                            runtime.daemon_route.clone()?,
                            Some(runtime.daemon_shell_id?),
                            runtime.daemon_client.clone(),
                        ),
                    )));
                    if let Some(recovery) = recovery {
                        ready.push(daemon_backed::prepare_closed_pane_cleanup(&id.0, &recovery));
                    }
                    let known_untracked = runtime.daemon_reconciliation.is_none() && runtime.daemon_shell_id.is_none()
                        && if runtime.persistent { runtime.daemon_client.is_some() } else { runtime.child_pid.is_some() };
                    requires_journal |= !known_untracked;
                }
            } else {
                requires_journal = true;
            }
        }
        (workspace_id.to_owned(), ids.to_vec(), fence, ready, requires_journal)
    })?;
    if let state::LayoutCloseIntent::Session { workspace_id: owner, .. } = &mut intent {
        owner.clone_from(&workspace_id);
    }
    #[cfg(unix)]
    if let Some(pty) = app.try_state::<PtyState>() {
        for id in &session_ids {
            let gate = pty.daemon_ownership_gate(&id.0);
            let _settled = gate.lock().unwrap_or_else(|error| error.into_inner());
        }
    }
    #[cfg(unix)]
    let daemon = if let Some(db) = app.try_state::<crate::database::DatabaseStore>()
        .filter(|db| db.has_durable_close_journal())
    {
        Some(daemon_backed::commit_layout_close(&db, intent, &workspace_id, &session_ids, ready, checkpoint)?)
    } else {
        checkpoint.check().map_err(TerminalCloseError::Authorization)?;
        if requires_journal {
            return Err(TerminalCloseError::Failed(
                "Cannot close terminal sessions while the durable close journal is unavailable".into(),
            ));
        }
        None
    };
    #[cfg(not(unix))]
    {
        let _ = (workspace_id, ready, requires_journal);
        checkpoint.check().map_err(TerminalCloseError::Authorization)?;
        if let Some(db) = app.try_state::<crate::database::DatabaseStore>() {
            db.record_recovery_layout_close(&intent)?;
        }
    }
    Ok((scope, CommittedTerminalClose {
        fence,
        #[cfg(unix)]
        daemon,
    }))
}

pub(crate) fn terminate_removed_session(mut runtime: SessionRuntime, session_id: &str) {
    // Persistent (daemon-backed) sessions: the PID is owned by the
    // `codemux pty-daemon` process, not us. killpg would either signal a
    // process group we don't own (no-op + spurious EPERM in stderr) or, if
    // PIDs got recycled into something we *do* own, send SIGKILL to the
    // wrong process. The correct teardown for a persistent session is to
    // ask the daemon to close it via the socket. We do that here on a
    // detached tokio task so the close path stays sync.
    let was_persistent = runtime.persistent;
    let pid = runtime.child_pid.take();
    // Persistent (daemon-backed) sessions are Unix-only — the
    // pty_daemon module is `#[cfg(unix)]`. On Windows `was_persistent`
    // is always false (the daemon path never runs to set the flag),
    // so this branch is effectively dead on Windows; we cfg-gate it
    // so the compiler doesn't try to resolve `pty_daemon` or the
    // (also cfg-gated) `daemon_client` field there.
    #[cfg(unix)]
    {
        let daemon_client = runtime.daemon_client.take();
        let shell_id = runtime.daemon_shell_id.take();
        if was_persistent {
            runtime.output_subscribers.clear();
            runtime.pending_output.clear();
            runtime.pending_output_bytes = 0;
            drop(runtime);
            let session_id = session_id.to_string();
            tauri::async_runtime::spawn(async move {
                let client_res = if let Some(c) = daemon_client {
                    Ok(c)
                } else {
                    crate::pty_daemon::ensure_daemon().await
                };
                match client_res {
                    Ok(client) => {
                        let close = match shell_id {
                            Some(shell_id) => client.close_owned(session_id.clone(), shell_id).await,
                            None => client.close(session_id.clone()).await,
                        };
                        if let Err(error) = close {
                            eprintln!(
                                "[codemux::terminal] daemon close failed for persistent session \
                                 {session_id}: {error}"
                            );
                        }
                    }
                    Err(error) => {
                        eprintln!(
                            "[codemux::terminal] cannot reach daemon to close persistent session \
                             {session_id}: {error}"
                        );
                    }
                }
            });
            return;
        }
    }
    #[cfg(not(unix))]
    let _ = was_persistent;

    runtime.output_subscribers.clear();
    runtime.pending_output.clear();
    runtime.pending_output_bytes = 0;
    if let Some(master) = runtime.master.as_mut() {
        let _ = master.resize(PtySize {
            rows: 1,
            cols: 1,
            pixel_width: 0,
            pixel_height: 0,
        });
    }
    // Drop the runtime *before* signalling: `kill_session_tree` sleeps 200ms
    // between SIGTERM and SIGKILL and there is no point holding PTY handles
    // across that sleep.
    drop(runtime);

    match pid {
        Some(pid) => kill_session_tree(pid),
        None => {
            eprintln!(
                "[codemux::terminal] terminate_pty_session({session_id}): no child_pid \
                 (spawn returned None or waiter-thread race)"
            );
        }
    }
}

#[tauri::command]
pub async fn close_terminal_session<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
    select: Option<bool>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let terminal_state = app.state::<PtyState>();
        let app_state = app.state::<AppStateStore>();
        close_terminal_session_sync(app.clone(), terminal_state, app_state, session_id, select)
    }).await.map_err(|error| error.to_string())?
}

fn close_terminal_session_sync<R: Runtime>(
    app: AppHandle<R>,
    terminal_state: State<'_, PtyState>,
    app_state: State<'_, AppStateStore>,
    session_id: String,
    select: Option<bool>,
) -> Result<String, String> {
    let (fallback_session, close) = state::with_terminal_close_layout_lock(|| {
        let intent = state::LayoutCloseIntent::Session { workspace_id: String::new(), session_id: session_id.clone() };
        let (_scope, close) = commit_terminal_close(
            &app, &app_state, Some(&terminal_state.sessions), intent, &Checkpoint::default(),
        )?;
        let fallback = app_state.close_terminal_session_with_selection(&session_id, select.unwrap_or(true))
            .unwrap_or_else(|_| {
                if let Some(plan) = app_state.pty_hydration_plan_for_session(&session_id) {
                    if let Some(pane_id) = plan.sessions.first().and_then(|session| session.pane_id.as_deref()) {
                        let _ = app_state.close_pane_with_selection(pane_id, select.unwrap_or(true));
                    }
                }
                app_state.active_terminal_session_id().unwrap_or_else(|| state::SessionId(String::new()))
            });
        Ok::<_, String>((fallback, close))
    })?;
    close.finish(&app);
    state::emit_app_state(&app);
    Ok(fallback_session.0)
}

/// Like `terminate_pty_session` but preserves `output_subscribers` +
/// `pending_output` for daemon-backed (persistent) sessions, so the
/// frontend's xterm stays connected across the kill-and-respawn that
/// happens on workspace push/pull.
///
/// Without this, terminate removes the runtime entirely; the next
/// spawn creates a fresh runtime with no output channel; all of the
/// respawned PTY's output (including the agent's UI) goes into
/// `pending_output` and only becomes visible when the user tab-
/// switches away and back, which triggers `attach_pty_output` to
/// reattach the channel and flush the buffer.
///
/// Falls back to the regular `terminate_pty_session` for non-
/// persistent sessions — the in-process path doesn't have the same
/// "respawn into same session id" pattern and its terminate semantics
/// should stay unchanged.
#[cfg(unix)]
pub(crate) fn terminate_pty_session_keep_channel<R: Runtime>(
    app: &AppHandle<R>,
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
) -> Option<tauri::async_runtime::JoinHandle<()>> {
    let handled = with_existing_session_runtime(sessions, session_id, |rt| {
        if rt.close_fence.is_some() {
            return Some((None, None, None));
        }
        if !rt.persistent {
            return None;
        }
        let daemon_client = rt.daemon_client.take();
        let shell_id = rt.daemon_shell_id.take();
        let daemon_route = rt.daemon_route.take();
        rt.child_pid = None;
        rt.writer = None;
        rt.daemon_writer = None;
        rt.master = None;
        rt.persistent = false;
        rt.is_spawning = false;
        rt.restart_token = Uuid::new_v4();
        rt.skip_preset_launch = false;
        rt.resume_command = None;
        Some((daemon_client, shell_id, daemon_route))
    })
    .flatten();

    match handled {
        Some((daemon_client, shell_id, daemon_route)) => {
            daemon_client.map(|client| {
                let app = app.clone();
                let session_id = session_id.to_string();
                tauri::async_runtime::spawn(async move {
                    let close = match shell_id {
                        Some(shell_id) => client.close_owned(session_id.clone(), shell_id).await,
                        None => client.close(session_id.clone()).await,
                    };
                    match close {
                        Ok(()) => {
                            if let Some((route, shell_id)) = daemon_route.zip(shell_id) {
                                forget_closed_daemon_shell(&app, route, &session_id, shell_id);
                            }
                        }
                        Err(error) => eprintln!(
                            "[codemux::terminal] daemon close (keep-channel) failed for \
                             {session_id}: {error}"
                        ),
                    }
                })
            })
        }
        None => {
            if let Some(runtime) = remove_session_runtime(sessions, session_id) {
                terminate_removed_session(runtime, session_id);
            }
            None
        }
    }
}

#[cfg(unix)]
fn forget_closed_daemon_shell<R: Runtime>(
    app: &AppHandle<R>,
    route: DaemonWorkspaceRoute,
    session_id: &str,
    shell_id: Uuid,
) {
    if let Some(db) = app.try_state::<crate::database::DatabaseStore>() {
        let shell = PendingDaemonClose {
            route,
            session_id: session_id.to_owned(),
            shell_id,
        };
        if let Err(error) = db.forget_daemon_shell(&shell) {
            log::error!("Could not retire closed daemon shell for {session_id}: {error}");
        }
    }
}

#[cfg(unix)]
#[derive(Clone, Copy)]
enum LocalRestartJournalStep {
    Prepare,
    ConfirmRetirement,
}

#[cfg(unix)]
async fn persist_local_shell_restart<R: Runtime>(
    app: &AppHandle<R>,
    reservation: &SessionSpawnReservation,
    shell_id: Option<Uuid>,
    step: LocalRestartJournalStep,
) -> Result<bool, String> {
    let recovery = reservation.reconciliation.as_ref().expect("legacy restart has a daemon route");
    let acknowledged = shell_id.map(|shell_id| PendingDaemonClose {
        route: recovery.route.clone(),
        session_id: reservation.session_id.clone(),
        shell_id,
    });
    let workspace_id = recovery.route.workspace_id.clone();
    let session_id = reservation.session_id.clone();
    let restart_token = reservation.restart_token;
    let gate = app.state::<PtyState>().daemon_ownership_gate(&session_id);
    loop {
        reservation.wait_for_close().await;
        if !reservation.is_current() {
            return Ok(false);
        }
        let recorded = {
            let app = app.clone();
            let gate = gate.clone();
            let sessions = reservation.sessions.clone();
            let workspace_id = workspace_id.clone();
            let session_id = session_id.clone();
            let acknowledged = acknowledged.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _lease = gate.lock().unwrap_or_else(|error| error.into_inner());
                let admitted = with_existing_session_runtime(&sessions, &session_id, |runtime| {
                    runtime.restart_token == restart_token && runtime.close_fence.is_none()
                }).unwrap_or(false);
                if !admitted {
                    return Ok(false);
                }
                let plan = app.state::<AppStateStore>().pty_hydration_plan_for_session(&session_id);
                if !plan.is_some_and(|plan| {
                    plan.workspace.workspace_id == workspace_id && plan.workspace.host_id.is_none()
                }) {
                    return Err("The terminal moved or closed while restarting".to_owned());
                }
                let db = app.try_state::<crate::database::DatabaseStore>()
                    .ok_or_else(|| "The terminal fallback database is unavailable".to_owned())?;
                match step {
                    LocalRestartJournalStep::Prepare => {
                        db.begin_local_terminal_restart(&workspace_id, &session_id, shell_id)?;
                    }
                    LocalRestartJournalStep::ConfirmRetirement => {
                        if db.pending_local_terminal_restart(&workspace_id, &session_id)?
                            .is_some_and(|pending| !pending.acknowledged)
                        {
                            db.acknowledge_local_terminal_restart(&workspace_id, &session_id, shell_id)?;
                        }
                        db.remember_local_terminal_fallback_after_daemon_close(
                            &workspace_id, &session_id, acknowledged.as_ref(),
                        )?;
                    }
                }
                Ok(true)
            }).await.map_err(|error| error.to_string()).and_then(|result| result)
        };
        match recorded {
            Ok(false) => continue,
            result => return result,
        }
    }
}

#[cfg(unix)]
async fn restart_retired_local_shell<R: Runtime>(
    app: AppHandle<R>,
    mut reservation: SessionSpawnReservation,
) -> Result<bool, String> {
    let shell_id = reservation.reconciliation.as_ref()
        .and_then(|recovery| recovery.retired_local_shell.get())
        .expect("legacy shell retirement was acknowledged").shell_id;
    let restart_token = reservation.restart_token;
    let session_id = reservation.session_id.clone();
    reservation.remove_on_drop = false;
    match persist_local_shell_restart(&app, &reservation, shell_id, LocalRestartJournalStep::ConfirmRetirement).await {
        Ok(true) => {}
        Ok(false) => return Ok(false),
        Err(error) => {
            let message = format!("Could not save local shell restart: {error}");
            emit_terminal_status_if_current(
                &app,
                &reservation.sessions,
                TerminalStatusPayload {
                    session_id,
                    state: TerminalLifecycleState::Failed,
                    message: Some(message.clone()),
                    exit_code: None,
                },
                Some(restart_token),
            );
            return Err(message);
        }
    }
    spawn_retired_local_shell(app, reservation).await
}

#[cfg(unix)]
async fn spawn_retired_local_shell<R: Runtime>(
    app: AppHandle<R>,
    reservation: SessionSpawnReservation,
) -> Result<bool, String> {
    let session_id = reservation.session_id.clone();
    let restart_token = reservation.restart_token;
    if !reservation.release_for_spawn() {
        return Ok(false);
    }
    tauri::async_runtime::spawn_blocking(move || {
        spawn_pty_for_session_in_process(app, session_id, Some(restart_token), true)
    }).await.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn restart_terminal_session<R: Runtime>(
    app: AppHandle<R>,
    terminal_state: State<'_, PtyState>,
    session_id: String,
    expected_restart_token: Option<String>,
) -> Result<bool, String> {
    let expected = expected_restart_token.as_deref().map(Uuid::parse_str).transpose()
        .map_err(|_| "Invalid terminal restart token".to_string())?;
    #[cfg(unix)]
    let Some((placement, plan)) = terminal_hydration_placement(&app, &session_id).await else {
        return Ok(false);
    };
    #[cfg(not(unix))]
    let Some(plan) = app.state::<AppStateStore>().pty_hydration_plan_for_session(&session_id) else {
        return Ok(false);
    };
    #[cfg(unix)]
    let configured_target = plan.workspace.host_id.and_then(|host_id| {
        app.try_state::<crate::database::DatabaseStore>()?.list_hosts()
            .into_iter().find(|host| host.id == host_id).map(|host| host.ssh_target)
    });
    #[cfg(not(unix))]
    let configured_target = None;
    let Some((reservation, old)) = SessionSpawnReservation::for_restart(
        &terminal_state.sessions, &session_id, expected, Some((&plan.workspace, configured_target)),
    ) else {
        return Ok(false);
    };
    #[cfg(unix)]
    let mut reservation = reservation;
    #[cfg(unix)]
    if reservation.reconciliation.as_ref().is_some_and(|recovery| recovery.retired_local_shell.get().is_some()) {
        return restart_retired_local_shell(app, reservation).await;
    }
    #[cfg(unix)]
    let mut reconcile_daemon = false;
    #[cfg(unix)]
    let mut restart_daemon = false;
    if let Some(runtime) = old {
        #[cfg(unix)]
        if runtime.persistent {
            reconcile_daemon = true;
            if let Some(client) = runtime.daemon_client.clone() {
                let recovery = reservation.reconciliation.as_ref()
                    .expect("persistent restart has a daemon route").clone();
                let shell_id = runtime.daemon_shell_id;
                let legacy_local = !client.supports_prepared_spawn()
                    && client.ssh_target().is_none()
                    && plan.workspace.host_id.is_none()
                    && recovery.route.host_id.is_none()
                    && recovery.route.ssh_target.is_none()
                    && recovery.route.workspace_id == plan.workspace.workspace_id;
                if legacy_local {
                    match persist_local_shell_restart(&app, &reservation, shell_id, LocalRestartJournalStep::Prepare).await {
                        Ok(true) => {}
                        Ok(false) => return Ok(false),
                        Err(error) => {
                            if reservation.restore_after_failed_close(runtime) {
                                forward_flow_control_to_daemon(&terminal_state.sessions, &session_id);
                            }
                            return Err(format!("Could not journal local shell restart: {error}"));
                        }
                    }
                }
                let mut target = recovery.target.lock().await;
                if !reservation.is_current() {
                    return Ok(false);
                }
                let close = match shell_id {
                    Some(shell_id) => client.close_owned(session_id.clone(), shell_id).await,
                    None => client.close(session_id.clone()).await,
                };
                if close.is_ok() {
                    if let Some(shell_id) = shell_id {
                        recovery.acknowledge_shell_closed(shell_id);
                        if !legacy_local {
                            forget_closed_daemon_shell(&app, recovery.route.clone(), &session_id, shell_id);
                        }
                    }
                    target.client = None;
                    if legacy_local {
                        let _ = recovery.retired_local_shell.set(RetiredLocalDaemonShell { shell_id });
                    }
                }
                drop(target);
                if legacy_local && close.is_ok() {
                    if shell_id.is_none() {
                        let detached_session = session_id.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = client.detach(detached_session.clone()).await {
                                log::debug!("Could not detach retired daemon shell {detached_session}: {error}");
                            }
                        });
                    }
                    return restart_retired_local_shell(app, reservation).await;
                }
                match close {
                    Ok(()) if shell_id.is_some() => {
                        reconcile_daemon = false;
                        restart_daemon = client.supports_prepared_spawn() && daemon_path_viable();
                    }
                    Ok(()) => match client.detach(session_id.clone()).await {
                        Ok(()) => reconcile_daemon = false,
                        Err(_) if client.is_closed() => {}
                        Err(error) => return Err(error.to_string()),
                    },
                    Err(_) if client.is_closed() => {}
                    Err(error) => {
                        if reservation.restore_after_failed_close(runtime) {
                            forward_flow_control_to_daemon(&terminal_state.sessions, &session_id);
                            return Err(error.to_string());
                        }
                    }
                }
            }
        } else {
            reconcile_daemon = runtime.daemon_reconciliation.is_some();
            terminate_removed_session(runtime, &session_id);
        }
        #[cfg(not(unix))]
        terminate_removed_session(runtime, &session_id);
    }
    #[cfg(unix)]
    if reconcile_daemon || restart_daemon {
        if !reservation.is_current() {
            return Ok(false);
        }
        reservation.remove_on_drop = false;
        let token = reservation.restart_token;
        let is_remote = plan.workspace.host_id.is_some();
        let sessions = terminal_state.sessions.clone();
        let hydrate = async move {
            let _placement = placement;
            let result = daemon_backed::hydrate_workspace_via_daemon(app.clone(), plan, Some(reservation)).await;
            let error = match result {
                Ok(outcome) if outcome.restarted_locally => return true,
                Ok(outcome) => outcome.failures.into_iter().next().map(|(_, error)| error),
                Err(error) => Some(error),
            };
            if let Some(error) = error.filter(|error| !error.is_already_reserved()) {
                if restart_daemon && !is_remote && error.allows_local_fallback() {
                    let current = with_existing_session_runtime(&sessions, &session_id, |runtime| {
                        if runtime.restart_token != token {
                            return false;
                        }
                        runtime.daemon_reconciliation = None;
                        true
                    }).unwrap_or(false);
                    if current {
                        handle_daemon_spawn_failure(app, session_id, error, is_remote).await;
                    }
                    return false;
                }
                emit_terminal_status_if_current(
                    &app,
                    &sessions,
                    daemon_spawn_failure_status(session_id, error, is_remote),
                    Some(token),
                );
            }
            false
        };
        if restart_daemon {
            tauri::async_runtime::spawn(async move {
                hydrate.await;
            });
            return Ok(true);
        }
        return Ok(hydrate.await);
    }
    let _ = plan;
    if app.state::<AppStateStore>().pty_hydration_plan_for_session(&session_id).is_none()
        || !reservation.release_for_spawn()
    {
        return Ok(false);
    }
    spawn_pty_for_session(app, session_id);
    Ok(true)
}

#[tauri::command]
pub fn get_terminal_status(
    terminal_state: State<'_, PtyState>,
    app_state: State<'_, AppStateStore>,
    session_id: Option<String>,
) -> Result<TerminalStatusView, String> {
    let session_id = session_id
        .or_else(|| {
            app_state
                .active_terminal_session_id()
                .map(|session| session.0)
        })
        .ok_or_else(|| "No active terminal session found".to_string())?;

    let status = with_existing_session_runtime(&terminal_state.sessions, &session_id, |runtime| {
        runtime.status_view()
    })
    .unwrap_or_else(|| TerminalStatusView {
        status: TerminalStatusPayload {
            session_id: session_id.clone(),
            state: TerminalLifecycleState::Exited,
            message: Some("Session is no longer running".into()),
            exit_code: None,
        },
        restart_token: Uuid::nil().to_string(),
    });

    Ok(status)
}

#[tauri::command]
pub fn attach_pty_output(
    terminal_state: State<'_, PtyState>,
    app_state: State<'_, AppStateStore>,
    channel: Channel<Vec<u8>>,
    session_id: Option<String>,
    skip_pending: Option<bool>,
) -> Result<u64, String> {
    let session_id = session_id
        .or_else(|| {
            app_state
                .active_terminal_session_id()
                .map(|session| session.0)
        })
        .ok_or_else(|| "No active terminal session found".to_string())?;

    let (generation, pending_chunks) = with_session_runtime(
        &terminal_state.sessions,
        &session_id,
        || SessionRuntime::new(&session_id),
        |runtime| {
            let generation = NEXT_OUTPUT_GENERATION.fetch_add(1, Ordering::Relaxed);
            runtime.output_subscribers.push(OutputSubscriber {
                generation,
                channel: channel.clone(),
                flow_paused: false,
            });
            recompute_flow_paused(runtime);
            let pending = if skip_pending.unwrap_or(false) {
                vec![]
            } else {
                runtime.pending_output.iter().cloned().collect::<Vec<_>>()
            };
            (generation, pending)
        },
    );

    forward_flow_control_to_daemon(&terminal_state.sessions, &session_id);

    for chunk in pending_chunks {
        channel
            .send(chunk)
            .map_err(|error| format!("Failed to flush buffered PTY output: {error}"))?;
    }

    Ok(generation)
}

#[tauri::command]
pub fn detach_pty_output(
    terminal_state: State<'_, PtyState>,
    app_state: State<'_, AppStateStore>,
    session_id: Option<String>,
    generation: Option<u64>,
) -> Result<(), String> {
    let session_id = session_id
        .or_else(|| {
            app_state
                .active_terminal_session_id()
                .map(|session| session.0)
        })
        .ok_or_else(|| "No active terminal session found".to_string())?;

    with_existing_session_runtime(&terminal_state.sessions, &session_id, |runtime| {
        match generation {
            Some(generation) => runtime
                .output_subscribers
                .retain(|s| s.generation != generation),
            None => runtime.output_subscribers.clear(),
        }
        recompute_flow_paused(runtime);
    });

    forward_flow_control_to_daemon(&terminal_state.sessions, &session_id);

    Ok(())
}

pub fn retain_output_subscribers(state: &PtyState, keep: impl Fn(u32) -> bool) -> usize {
    let mut removed = 0;
    let touched: Vec<String> = {
        let mut guard = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .iter_mut()
            .filter_map(|(session_id, runtime)| {
                let before = runtime.output_subscribers.len();
                runtime
                    .output_subscribers
                    .retain(|subscriber| keep(subscriber.channel.id()));
                let dropped = before - runtime.output_subscribers.len();
                if dropped == 0 {
                    return None;
                }
                removed += dropped;
                recompute_flow_paused(runtime);
                Some(session_id.clone())
            })
            .collect()
    };
    for session_id in &touched {
        forward_flow_control_to_daemon(&state.sessions, session_id);
    }
    removed
}

/// Pause one subscriber's view of a session's PTY output (terminal flow
/// control). The renderer calls this when a fast producer outruns its xterm
/// write queue. Pausing does not stop the reader outright: the child only
/// blocks on `write()` (real back-pressure) once EVERY subscriber has paused —
/// a caught-up mirror consumer keeps the stream flowing. `Some(generation)` is
/// the token returned by [`attach_pty_output`], identifying the calling
/// subscriber; `None` pauses every subscriber for the session (legacy).
///
/// Works on BOTH spawn paths: the recomputed "all paused" verdict drives the
/// in-process `batched_reader_loop`'s shared flag and is forwarded to the
/// daemon's read loop for daemon-backed sessions. Both paths self-heal (resume
/// on attach/detach + a max-park backstop) so a paused PTY can never wedge even
/// if the matching resume is never delivered.
#[tauri::command]
pub fn pause_pty_output(
    terminal_state: State<'_, PtyState>,
    session_id: String,
    generation: Option<u64>,
) -> Result<(), String> {
    set_pty_flow_paused(&terminal_state.sessions, &session_id, generation, true);
    Ok(())
}

/// Resolve the *live* working directory of each requested session's shell.
///
/// This is the fallback half of the terminal-header cwd feature. The
/// preferred source is OSC 7, which the shell pushes on every prompt — but
/// that needs shell integration the user may not have (a bare zsh commonly
/// emits nothing). Reading `/proc/<pid>/cwd` needs no shell cooperation at
/// all, so between the two every local session gets a directory.
///
/// The pid is the session's **shell**, not whatever is running in the
/// foreground, which is exactly what we want: `cd` moves the shell, and a
/// long-running child (a build, an agent) leaves the shell's cwd alone, so
/// the header stays stable instead of following a subprocess around.
///
/// Sessions with no entry in the response are simply unknown to this source
/// and are left to OSC 7:
/// - **remote/SSH panes** — the pid lives on another machine, and reading a
///   local `/proc` entry for it would report an unrelated process's
///   directory. Those sessions have no local `child_pid`, so they drop out
///   here rather than reporting a wrong path.
/// - **non-Linux hosts** — no `/proc`; the whole body compiles out.
/// - **dead or exited sessions** — the readlink fails and is skipped.
///
/// Returns a map rather than erroring per-session so one dead pid in a
/// batch can't fail the poll for every other pane.
///
/// Async + `spawn_blocking` because this is a polled path doing filesystem
/// I/O: a sync command would run the readlink loop on the GTK main thread
/// every tick (see the invariant note in `commands/files.rs`). The pid
/// snapshot is taken before handing off so the mutex guard never crosses
/// into the blocking task.
#[tauri::command]
pub async fn terminal_session_cwds(
    terminal_state: State<'_, PtyState>,
    session_ids: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    if session_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let pids = terminal_state.get_session_pids();
    tokio::task::spawn_blocking(move || read_cwds_for_sessions(&pids, &session_ids))
        .await
        .map_err(|e| format!("terminal_session_cwds task join failed: {e}"))
}

/// Resolve `session_id -> cwd` for the requested sessions given a
/// `session_id -> pid` map. Split out from the command so it can be unit
/// tested without a Tauri `State`.
///
/// Sessions with no pid, or whose pid can't be read, are omitted rather
/// than reported with a placeholder — the caller keeps its previous value,
/// which is strictly better than blanking a header on a transient failure.
fn read_cwds_for_sessions(
    pids: &HashMap<String, u32>,
    session_ids: &[String],
) -> HashMap<String, String> {
    let mut out = HashMap::with_capacity(session_ids.len());
    for session_id in session_ids {
        let Some(pid) = pids.get(session_id).copied() else {
            continue;
        };
        if let Some(cwd) = read_process_cwd(pid) {
            out.insert(session_id.clone(), cwd);
        }
    }
    out
}

fn read_process_cwd(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        // `/proc/<pid>/cwd` is a symlink to the process's working directory.
        // readlink is a single cheap syscall and needs no ptrace-level
        // privilege for a process we own.
        std::fs::read_link(format!("/proc/{pid}/cwd"))
            .ok()?
            .to_str()
            .map(str::to_string)
    }
    #[cfg(not(target_os = "linux"))]
    {
        // No `/proc`; OSC 7 is the only cwd source on these platforms.
        let _ = pid;
        None
    }
}

#[tauri::command]
pub async fn terminal_foreground_jobs(
    terminal_state: State<'_, PtyState>,
    session_ids: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    if session_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let pids = terminal_state.get_session_pids();
    tokio::task::spawn_blocking(move || {
        session_ids
            .into_iter()
            .filter_map(|id| {
                let job = read_foreground_job(*pids.get(&id)?)?;
                Some((id, job))
            })
            .collect()
    })
    .await
    .map_err(|e| format!("terminal_foreground_jobs task join failed: {e}"))
}

pub(crate) fn parse_stat_pgrp_tpgid(stat: &str) -> Option<(i32, i32)> {
    let after_comm = stat.get(stat.rfind(')')? + 1..)?;
    let mut fields = after_comm.split_whitespace().skip(2);
    let pgrp = fields.next()?.parse().ok()?;
    let tpgid = fields.nth(2)?.parse().ok()?;
    Some((pgrp, tpgid))
}

fn read_foreground_job(shell_pid: u32) -> Option<String> {
    let (pgrp, tpgid) = read_pgrp_tpgid(shell_pid)?;
    if tpgid <= 0 || tpgid == pgrp {
        return None;
    }
    let name = std::fs::read_to_string(format!("/proc/{tpgid}/comm"))
        .map(|comm| comm.trim().to_string())
        .unwrap_or_default();
    Some(if name.is_empty() { "process".to_string() } else { name })
}

pub(crate) fn read_pgrp_tpgid(pid: u32) -> Option<(i32, i32)> {
    #[cfg(target_os = "linux")]
    {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        parse_stat_pgrp_tpgid(&stat)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

#[tauri::command]
pub fn resume_pty_output(
    terminal_state: State<'_, PtyState>,
    session_id: String,
    generation: Option<u64>,
) -> Result<(), String> {
    set_pty_flow_paused(&terminal_state.sessions, &session_id, generation, false);
    Ok(())
}

fn set_pty_flow_paused(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    generation: Option<u64>,
    paused: bool,
) {
    with_existing_session_runtime(sessions, session_id, |runtime| {
        match generation {
            Some(generation) => {
                if let Some(sub) = runtime
                    .output_subscribers
                    .iter_mut()
                    .find(|s| s.generation == generation)
                {
                    sub.flow_paused = paused;
                }
            }
            None => {
                for sub in runtime.output_subscribers.iter_mut() {
                    sub.flow_paused = paused;
                }
            }
        }
        recompute_flow_paused(runtime);
    });

    forward_flow_control_to_daemon(sessions, session_id);
}

fn forward_flow_control_to_daemon(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
) {
    let snapshot = with_existing_session_runtime(sessions, session_id, |runtime| {
        let effective = runtime.flow_paused.load(Ordering::Relaxed);
        #[cfg(unix)]
        {
            (effective, runtime.daemon_client.clone())
        }
        #[cfg(not(unix))]
        {
            (effective, Option::<()>::None)
        }
    });

    #[cfg(unix)]
    if let Some((effective, Some(client))) = snapshot {
        let session_id = session_id.to_string();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = client.set_flow_paused(session_id.clone(), effective).await {
                eprintln!(
                    "[codemux::terminal] flow-control set_flow_paused(paused={effective}) \
                     for {session_id} failed (benign if the session just exited): {error}"
                );
            }
        });
    }
    #[cfg(not(unix))]
    {
        let _ = snapshot;
    }
}

#[tauri::command]
pub async fn write_to_pty(
    terminal_state: State<'_, PtyState>,
    app_state: State<'_, AppStateStore>,
    data: String,
    session_id: Option<String>,
) -> Result<(), String> {
    let session_id = session_id
        .or_else(|| {
            app_state
                .active_terminal_session_id()
                .map(|session| session.0)
        })
        .ok_or_else(|| "No active terminal session found".to_string())?;

    admit_pty_input(&terminal_state.sessions, &session_id, data.as_bytes())
}

type PtyWriteAck = tokio::sync::oneshot::Receiver<std::io::Result<()>>;

fn queue_pty_input(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    data: &[u8],
) -> Result<Option<PtyWriteAck>, String> {
    with_existing_session_runtime(sessions, session_id, |runtime| {
        let writer = runtime
            .writer
            .as_mut()
            .ok_or_else(|| format!("Terminal shell {session_id} is not currently writable"))?;

        #[cfg(unix)]
        if let Some(daemon_writer) = &runtime.daemon_writer {
            return daemon_writer
                .enqueue(data)
                .map(Some)
                .map_err(|error| format!("Failed to write to PTY: {error}"));
        }

        writer
            .write_all(data)
            .map_err(|error| format!("Failed to write to PTY: {error}"))?;
        writer
            .flush()
            .map_err(|error| format!("Failed to flush PTY writer: {error}"))?;
        Ok(None)
    })
    .unwrap_or_else(|| {
        Err(format!(
            "Terminal shell {session_id} is not currently writable"
        ))
    })
}

pub(crate) fn admit_pty_input(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    data: &[u8],
) -> Result<(), String> {
    #[cfg(unix)]
    let earlier_failure = with_existing_session_runtime(sessions, session_id, |runtime| {
        runtime
            .daemon_writer
            .as_ref()
            .and_then(daemon_backed::DaemonWriter::take_unawaited_failure)
    })
    .flatten();
    queue_pty_input(sessions, session_id, data)?;
    #[cfg(unix)]
    if let Some(error) = earlier_failure {
        return Err(format!("Failed to write earlier PTY input: {error}"));
    }
    Ok(())
}

pub(crate) fn write_pty_input_sync(
    sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
    session_id: &str,
    data: &[u8],
) -> Result<(), String> {
    if let Some(ack) = queue_pty_input(sessions, session_id, data)? {
        let wait = || ack.blocking_recv();
        let result = if tokio::runtime::Handle::try_current().is_ok_and(|handle| {
            handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread
        }) {
            tokio::task::block_in_place(wait)
        } else {
            wait()
        };
        result
            .map_err(|_| "PTY daemon writer stopped before acknowledgement".to_string())?
            .map_err(|error| format!("Failed to write to PTY: {error}"))?;
    }
    Ok(())
}

/// Write data to a PTY by session ID (non-Tauri helper for internal use).
pub fn write_to_pty_by_session(
    pty_state: &State<'_, PtyState>,
    session_id: &str,
    data: &str,
) -> Result<(), String> {
    write_pty_input_sync(&pty_state.sessions, session_id, data.as_bytes())
}

/// Hard cap on `lines` that `read_terminal_output` will return. Guards against
/// an MCP client asking for the entire 256 MiB pending-output buffer in one
/// shot, which would (a) be useless to the agent and (b) bloat the JSON-RPC
/// response over the stdio transport. Matches `terminal_read` MCP-tool docs.
pub const READ_TERMINAL_MAX_LINES: usize = 5000;

pub const READ_TERMINAL_DEFAULT_LINES: usize = 200;

#[derive(Debug, Clone, serde::Serialize)]
pub struct ReadTerminalOutput {
    pub session_id: String,
    pub data: String,
    pub lines_returned: usize,
    pub total_lines: usize,
    pub truncated: bool,
}

pub fn read_terminal_output(
    terminal_state: &PtyState,
    app_state: &AppStateStore,
    requested_lines: Option<usize>,
    session_id: Option<String>,
) -> Result<ReadTerminalOutput, String> {
    let session_id = session_id
        .or_else(|| {
            app_state
                .active_terminal_session_id()
                .map(|session| session.0)
        })
        .ok_or_else(|| "No active terminal session found".to_string())?;

    let line_cap = requested_lines
        .unwrap_or(READ_TERMINAL_DEFAULT_LINES)
        .min(READ_TERMINAL_MAX_LINES)
        .max(1);

    let chunks = {
        let guard = terminal_state
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let runtime = guard
            .get(&session_id)
            .ok_or_else(|| format!("Terminal session {session_id} not found"))?;
        runtime
            .pending_output
            .iter()
            .cloned()
            .collect::<Vec<Vec<u8>>>()
    };

    let total_bytes: usize = chunks.iter().map(|c| c.len()).sum();
    let mut combined = Vec::with_capacity(total_bytes);
    for chunk in &chunks {
        combined.extend_from_slice(chunk);
    }
    let (data, total_lines, lines_returned, truncated) = tail_pty_output(&combined, line_cap);

    Ok(ReadTerminalOutput {
        session_id,
        data,
        lines_returned,
        total_lines,
        truncated,
    })
}

/// Pure helper used by `read_terminal_output` (and exercised directly in unit
/// tests). Decodes raw PTY bytes with `from_utf8_lossy`, strips trailing
/// `\r` from CRLF-terminated lines, and returns the last `line_cap` lines
/// joined with `\n`.
///
/// Returns `(joined_text, total_lines, lines_returned, truncated)`. `truncated`
/// is true iff we dropped any leading lines to fit under the cap.
///
/// Split out from `read_terminal_output` so the line-tailing contract can be
/// tested without standing up a `PtyState` + `AppStateStore` + `tauri::State`
/// — the rest of the read path is just lookup + state plumbing.
pub fn tail_pty_output(raw: &[u8], line_cap: usize) -> (String, usize, usize, bool) {
    let text = String::from_utf8_lossy(raw);
    let lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let total_lines = lines.len();
    let cap = line_cap.max(1);
    let start = total_lines.saturating_sub(cap);
    let returned = &lines[start..];
    let data = returned.join("\n");
    let lines_returned = returned.len();
    (data, total_lines, lines_returned, start > 0)
}

#[tauri::command]
pub fn resize_pty<R: Runtime>(
    _app: AppHandle<R>,
    terminal_state: State<'_, PtyState>,
    app_state: State<'_, AppStateStore>,
    rows: u16,
    cols: u16,
    session_id: Option<String>,
) -> Result<(), String> {
    if rows == 0 || cols == 0 {
        return Ok(());
    }

    let session_id = session_id
        .or_else(|| {
            app_state
                .active_terminal_session_id()
                .map(|session| session.0)
        })
        .ok_or_else(|| "No active terminal session found".to_string())?;

    // Persistent (daemon-backed) sessions have `master: None` because the
    // daemon owns the PTY. Route the resize over the socket instead. We
    // do this on a tokio task so the sync command handler returns
    // immediately; resize is fire-and-forget at the terminal level
    // anyway (xterm doesn't wait for an ack). Unix-only because the
    // daemon doesn't exist on Windows.
    #[cfg(unix)]
    {
        let (persistent, daemon_client) = with_session_runtime(
            &terminal_state.sessions,
            &session_id,
            || SessionRuntime::new(&session_id),
            |runtime| Ok::<_, String>((runtime.persistent, runtime.daemon_client.clone())),
        )?;
        if persistent {
            let session_id_clone = session_id.clone();
            tauri::async_runtime::spawn(async move {
                let client_res = if let Some(c) = daemon_client {
                    Ok(c)
                } else {
                    crate::pty_daemon::ensure_daemon().await
                };
                match client_res {
                    Ok(client) => {
                        if let Err(error) =
                            client.resize(session_id_clone.clone(), rows, cols).await
                        {
                            eprintln!(
                                "[codemux::terminal] daemon resize failed for \
                                 {session_id_clone}: {error}"
                            );
                        }
                    }
                    Err(error) => {
                        eprintln!(
                            "[codemux::terminal] cannot reach daemon to resize \
                             {session_id_clone}: {error}"
                        );
                    }
                }
            });
            app_state.update_terminal_session_size(&session_id, cols, rows);
            return Ok(());
        }
    }

    with_session_runtime(
        &terminal_state.sessions,
        &session_id,
        || SessionRuntime::new(&session_id),
        |runtime| {
            let master = runtime
                .master
                .as_mut()
                .ok_or_else(|| format!("Terminal shell {session_id} is not currently resizable"))?;

            master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|error| format!("Failed to resize PTY: {error}"))
        },
    )?;

    app_state.update_terminal_session_size(&session_id, cols, rows);

    Ok(())
}

#[tauri::command]
pub fn clear_agent_status<R: Runtime>(
    session_id: String,
    app_state: State<'_, AppStateStore>,
    app: AppHandle<R>,
) {
    if let Some(delta) = app_state.clear_transient_pane_status_by_session_delta(&session_id) {
        state::emit_app_state_delta(&app, delta);
    }
}

/// Decide whether to try the persistent-PTY-daemon path for this spawn.
///
/// Default app behavior: **always try the daemon first**. The only reasons
/// to skip it are:
///
/// - The platform isn't wired yet (Windows IPC TBD — falls back cleanly to
///   the in-process path so Windows users get the old behavior with zero
///   regression).
/// - The crash circuit breaker is open (daemon has been failing in a tight
///   loop; we stop trying for the rest of this app run).
/// - An env-var kill switch is set (`CODEMUX_DISABLE_PTY_DAEMON=1`), so we
///   have a panic button if a release ships and something goes badly wrong
///   in the field. Users never need to touch this in normal operation.
///
/// There is **no user-facing setting**. Persistent agents are the default
/// because the future cloud-push feature builds on the same mechanism, and
/// "your agent didn't die when the app closed" is a strict UX upgrade.
fn daemon_path_viable() -> bool {
    if std::env::var_os("CODEMUX_DISABLE_PTY_DAEMON").is_some() {
        return false;
    }
    #[cfg(not(unix))]
    {
        // Windows path: scaffolded but unvalidated. Until the named-pipe
        // server is wired and tested on a real Windows box, fall back to
        // in-process so Windows users keep the existing behavior. This
        // returns `false` unconditionally; flip when Windows support
        // lands.
        return false;
    }
    #[cfg(unix)]
    {
        !crate::pty_daemon::supervisor::circuit_is_open()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn workspace_activation_waits_for_push_terminal_cleanup() {
        let app = tauri::test::mock_app();
        let state = AppStateStore::default();
        let workspace_id = state.active_workspace_id();
        let session_id = state.active_terminal_session_id().unwrap().0;
        state.set_workspace_host_id(&workspace_id, Some(1)).unwrap();
        app.manage(state);
        app.manage(PtyState::default());
        app.manage(crate::database::DatabaseStore::new_in_memory());
        let handle = app.handle();
        let sessions = &app.state::<PtyState>().inner().sessions;
        let status = || {
            with_existing_session_runtime(sessions, &session_id, |runtime| {
                runtime.last_status.clone()
            })
            .unwrap()
        };

        let migration = crate::commands::agent_chat::begin_workspace_migration(&workspace_id).await;
        emit_migrating_for_workspace(handle, &workspace_id, "Switching to the device");
        let mut activation =
            std::pin::pin!(hydrate_workspace_terminals(handle.clone(), &workspace_id));

        assert!(futures_util::poll!(activation.as_mut()).is_pending());
        assert!(matches!(status().state, TerminalLifecycleState::Migrating));

        let stalled_history = std::future::pending::<Result<(), String>>();
        let result = crate::ssh::history_process::within_deadline(
            Duration::from_millis(20),
            stalled_history,
        ).await;
        assert!(result.unwrap_err().contains("history sync exceeded"));
        assert!(futures_util::poll!(activation.as_mut()).is_pending());

        handle
            .state::<AppStateStore>()
            .set_workspace_host_id(&workspace_id, Some(2))
            .unwrap();
        drop(migration);
        activation.await;
        let status = status();
        assert!(matches!(status.state, TerminalLifecycleState::Failed));
        assert!(status.message.unwrap().contains("host 2"));
    }

    #[test]
    fn user_terminals_never_carry_an_agent_identity() {
        let mut cmd = CommandBuilder::new("sh");
        for key in crate::control_identity::AGENT_IDENTITY_ENV_VARS {
            cmd.env(key, "inherited");
        }
        cmd.env(crate::bundled_sidecar::ROLE_ENV, "plugin-host");
        cmd.env("CODEMUX_WORKSPACE_ID", "ws");
        strip_agent_identity_env(&mut cmd);
        for key in crate::control_identity::AGENT_IDENTITY_ENV_VARS {
            assert_eq!(cmd.get_env(key), None, "{key} reached a user terminal");
        }
        assert_eq!(cmd.get_env(crate::bundled_sidecar::ROLE_ENV), None, "a sidecar role reached a user terminal");
        assert!(cmd.get_env("CODEMUX_WORKSPACE_ID").is_some(), "routing vars stay");
        let daemon_backed = include_str!("daemon_backed.rs");
        for key in crate::control_identity::AGENT_IDENTITY_ENV_VARS {
            assert!(!daemon_backed.contains(key), "daemon_backed.rs names {key}");
        }
        let in_process = include_str!("mod.rs").replace("\r\n", "\n");
        let spawn = &in_process[in_process.find("strip_renderer_env(&mut cmd);").unwrap()..];
        assert!(spawn.starts_with("strip_renderer_env(&mut cmd);\n    strip_agent_identity_env(&mut cmd);"));
        assert!(include_str!("../pty_daemon/server.rs").contains("crate::terminal::strip_agent_identity_env(&mut cmd);"));
        assert!(include_str!("../pty_daemon/supervisor.rs").contains("in crate::control_identity::AGENT_IDENTITY_ENV_VARS"));
    }

    #[test]
    fn restored_session_pty_starts_at_saved_size() {
        let app = AppStateStore::default();
        let id = app.active_terminal_session_id().unwrap().0;
        assert!(app.update_terminal_session_size(&id, 35, 38));
        let pair = native_pty_system()
            .openpty(session_pty_size(&app.snapshot(), &id))
            .unwrap();
        let size = pair.master.get_size().unwrap();
        assert_eq!((size.cols, size.rows), (35, 38));
    }

    #[test]
    fn session_pty_size_defaults_missing_or_invalid_geometry() {
        let app = AppStateStore::default();
        let id = app.active_terminal_session_id().unwrap().0;
        app.update_terminal_session_size(&id, 0, 0);
        for session in [&id[..], "missing"] {
            let size = session_pty_size(&app.snapshot(), session);
            assert_eq!((size.cols, size.rows), (80, 24));
        }
    }

    fn make_sessions() -> Arc<Mutex<HashMap<String, SessionRuntime>>> {
        Arc::new(Mutex::new(HashMap::new()))
    }

    /// Install a fresh output subscriber exactly the way `attach_pty_output`
    /// does (mint a generation, push an unpaused entry, recompute flow) and
    /// return its generation. Test-only mirror of the command body so the
    /// unit tests don't need a real Tauri `State`/`AppHandle`.
    fn attach_subscriber(
        sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
        session_id: &str,
        channel: Channel<Vec<u8>>,
    ) -> u64 {
        with_session_runtime(
            sessions,
            session_id,
            || SessionRuntime::new(session_id),
            |runtime| {
                let generation = NEXT_OUTPUT_GENERATION.fetch_add(1, Ordering::Relaxed);
                runtime.output_subscribers.push(OutputSubscriber {
                    generation,
                    channel,
                    flow_paused: false,
                });
                recompute_flow_paused(runtime);
                generation
            },
        )
    }

    fn detach_subscriber(
        sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
        session_id: &str,
        generation: u64,
    ) {
        with_existing_session_runtime(sessions, session_id, |runtime| {
            runtime
                .output_subscribers
                .retain(|s| s.generation != generation);
            recompute_flow_paused(runtime);
        });
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn read_cwds_for_sessions_resolves_live_pids_and_skips_the_rest() {
        let self_pid = std::process::id();
        let expected = std::env::current_dir()
            .expect("cwd")
            .to_str()
            .expect("utf8 cwd")
            .to_string();

        let mut pids = HashMap::new();
        pids.insert("live".to_string(), self_pid);
        pids.insert("dead".to_string(), u32::MAX);

        let requested = vec![
            "live".to_string(),
            "dead".to_string(),
            "remote".to_string(),
        ];
        let out = read_cwds_for_sessions(&pids, &requested);

        assert_eq!(out.get("live"), Some(&expected));
        assert!(!out.contains_key("dead"), "unreadable pid must be omitted");
        assert!(
            !out.contains_key("remote"),
            "session with no local pid must be omitted"
        );
    }

    #[test]
    fn parse_stat_pgrp_tpgid_counts_fields_after_the_last_paren() {
        let stat = "4242 (my (odd) cmd) S 1 4242 4242 34817 5150 4194560 0 0";
        assert_eq!(parse_stat_pgrp_tpgid(stat), Some((4242, 5150)));
        let stat = "7 (sleep) S 1 7 7 0 -1 4194560";
        assert_eq!(parse_stat_pgrp_tpgid(stat), Some((7, -1)));
        assert_eq!(parse_stat_pgrp_tpgid("7 (sleep) S 1"), None);
        assert_eq!(parse_stat_pgrp_tpgid("garbage"), None);
    }

    #[test]
    fn read_foreground_job_is_none_for_unreadable_pids() {
        assert_eq!(read_foreground_job(u32::MAX), None);
    }

    #[test]
    fn read_cwds_for_sessions_only_answers_what_was_asked() {
        let mut pids = HashMap::new();
        pids.insert("asked".to_string(), std::process::id());
        pids.insert("not_asked".to_string(), std::process::id());

        let out = read_cwds_for_sessions(&pids, &["asked".to_string()]);
        assert!(!out.contains_key("not_asked"));
    }

    #[test]
    fn migrating_state_serializes_to_migrating_discriminant() {
        let json = serde_json::to_string(&TerminalLifecycleState::Migrating).unwrap();
        assert_eq!(json, "\"migrating\"");
    }

    #[test]
    fn migrating_maps_to_starting_session_state() {
        assert!(matches!(
            map_status_state(&TerminalLifecycleState::Migrating),
            TerminalSessionState::Starting
        ));
    }

    #[test]
    fn strip_ansi_codes_handles_osc_sequences() {
        // OSC window-title (ESC ] 0 ; <title> BEL) is terminated by BEL, not by
        // the letters in its payload — the whole sequence must vanish.
        assert_eq!(strip_ansi_codes("\x1b]0;bash\x07"), "");
        assert_eq!(strip_ansi_codes("\x1b]0;bash\x07$ ls"), "$ ls");
        assert_eq!(strip_ansi_codes("\x1b]8;;http://x\x1b\\done"), "done");
        assert_eq!(strip_ansi_codes("\x1b[2J\x1b[Hhello"), "hello");
        assert_eq!(strip_ansi_codes("\x1b(Bplain"), "plain");
        assert_eq!(strip_ansi_codes("\x1bcreset"), "reset");
    }

    #[cfg(unix)]
    mod cross_machine_push {
        use super::*;

        #[tokio::test]
        async fn is_runtime_owned_by_client_requires_the_same_live_client() {
            let sessions = make_sessions();
            let client = crate::pty_daemon::PtyDaemonClient::new_for_test_arc_identity().await;
            let other = crate::pty_daemon::PtyDaemonClient::new_for_test_arc_identity().await;
            assert!(
                !is_runtime_owned_by_client(&sessions, "session-X", &client),
                "no runtime → no owner"
            );
            for (installed, owned) in [(Some(&client), true), (Some(&other), false), (None, false)] {
                sessions.lock().unwrap().insert("session-X".into(), {
                    let mut rt = SessionRuntime::new("session-X");
                    rt.daemon_client = installed.cloned();
                    rt
                });
                assert_eq!(
                    is_runtime_owned_by_client(&sessions, "session-X", &client),
                    owned,
                    "installed client same={:?}",
                    installed.map(|c| Arc::ptr_eq(c, &client))
                );
            }
        }

        /// `terminate_pty_session_keep_channel` for a daemon-backed
        /// (persistent) session must PRESERVE `output_subscribers` and
        /// `pending_output` so the frontend's xterm stays attached
        /// across the kill-and-respawn that happens on workspace push.
        /// Without this, the respawned PTY's output buffers in
        /// `pending_output` until a tab-switch forces re-attach.
        #[tokio::test]
        async fn terminate_keep_channel_preserves_channel_for_persistent_session() {
            let sessions = make_sessions();
            let client = crate::pty_daemon::PtyDaemonClient::new_for_test_arc_identity().await;
            let starting_payload = TerminalStatusPayload {
                session_id: "session-X".into(),
                state: TerminalLifecycleState::Ready,
                message: Some("ready".into()),
                exit_code: None,
            };
            {
                let mut guard = sessions.lock().unwrap();
                let mut rt = SessionRuntime::new("session-X");
                rt.persistent = true;
                rt.daemon_client = Some(client.clone());
                rt.child_pid = Some(12345);
                rt.last_status = starting_payload.clone();
                rt.pending_output.push_back(b"prior\n".to_vec());
                rt.pending_output_bytes = 6;
                guard.insert("session-X".into(), rt);
            }

            let app = tauri::test::mock_app();
            let _close = terminate_pty_session_keep_channel(app.handle(), &sessions, "session-X");
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;

            let guard = sessions.lock().unwrap();
            let rt = guard
                .get("session-X")
                .expect("runtime must still exist (the whole point of keep_channel)");
            assert!(
                rt.daemon_client.is_none(),
                "daemon_client must be taken (old client is dead)"
            );
            assert!(rt.writer.is_none(), "writer must be cleared");
            assert!(rt.child_pid.is_none(), "child_pid must be cleared");
            assert!(
                !rt.persistent,
                "persistent flag must flip false so try_reserve sees idle"
            );
            assert!(!rt.is_spawning, "is_spawning must be false");
            assert_eq!(
                rt.pending_output.len(),
                1,
                "pending_output must be preserved — clearing it loses any output \
             that arrived between terminate and the frontend's next attach"
            );
            assert!(
                matches!(rt.last_status.state, TerminalLifecycleState::Ready),
                "last_status must be preserved (don't overwrite the existing \
             lifecycle state with a synthetic Exited; the respawn will emit \
             its own Starting → Ready)"
            );
        }
    }

    #[test]
    fn test_prepend_shim_to_path_with_existing_path() {
        let result = prepend_shim_to_path("/opt/codemux/shims", "/usr/bin:/bin");
        #[cfg(unix)]
        assert_eq!(result, "/opt/codemux/shims:/usr/bin:/bin");
        #[cfg(windows)]
        assert_eq!(result, "/opt/codemux/shims;/usr/bin:/bin");
    }

    #[test]
    fn test_prepend_shim_to_path_with_empty_current() {
        // Edge case: PATH is empty or unset. Result must be the
        // shim_dir with NO trailing separator — an empty trailing
        // component would make the child process try to resolve
        // binaries from the empty path (which is CWD on some shells,
        // a security hazard).
        let result = prepend_shim_to_path("/opt/codemux/shims", "");
        assert_eq!(result, "/opt/codemux/shims");
        assert!(
            !result.ends_with(':') && !result.ends_with(';'),
            "empty current_path must not produce a trailing separator"
        );
    }
    // ── build_child_path + Windows user-local-bin tests ──────────────
    //
    // `build_child_path` is the cross-platform wrapper used by both
    // `spawn_pty_for_session`. On Unix it's
    // a pass-through to `prepend_shim_to_path`. On Windows it *also*
    // prepends `%USERPROFILE%\.local\bin` so Claude Code (installed
    // via `irm claude.ai/install.ps1 | iex`) and similar per-user
    // CLIs are discoverable even if Codemux's own PATH missed the
    // installer's `WM_SETTINGCHANGE` broadcast.

    #[cfg(unix)]
    #[test]
    fn test_build_child_path_unix_is_passthrough() {
        // On Unix, build_child_path must match prepend_shim_to_path
        // exactly — there's no additional prepend. Unix installers
        // update shell rc files, so PATH propagation is handled by
        // the user's login shell, not by Codemux.
        let a = build_child_path("/opt/codemux/shims", "/usr/bin:/bin");
        let b = prepend_shim_to_path("/opt/codemux/shims", "/usr/bin:/bin");
        assert_eq!(a, b);
    }

    #[cfg(unix)]
    #[test]
    fn cli_shim_dir_is_private_and_not_in_shared_temp() {
        use std::os::unix::fs::PermissionsExt;
        let (shim_dir, _) = ensure_cli_shims().expect("shim dir");
        let shim_dir = std::path::PathBuf::from(shim_dir);
        assert_ne!(
            shim_dir,
            std::env::temp_dir().join(format!("{}-cli-shims", crate::APP_DIR_NAME)),
        );
        let mode = |path: &std::path::Path| {
            std::fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
        };
        assert_eq!(mode(&shim_dir), 0o700);
        assert_eq!(mode(&shim_dir.join("codemux")), 0o755);
    }

    #[cfg(windows)]
    #[test]
    fn test_build_child_path_windows_prepends_user_local_bin() {
        // On Windows, the result must START with
        // `%USERPROFILE%\.local\bin` so that executables installed there
        // are preferred over anything else on PATH. The next component
        // is the codemux shim dir (from prepend_shim_to_path). The
        // remainder is the caller-supplied current_path.
        let result = build_child_path(r"C:\codemux\shims", r"C:\Windows\System32");
        let user_profile =
            std::env::var("USERPROFILE").expect("USERPROFILE must be set on Windows");
        let expected_local_bin = format!(r"{}\.local\bin", user_profile);
        assert!(
            result.starts_with(&expected_local_bin),
            "expected build_child_path to start with {expected_local_bin:?}, got {result:?}",
        );
        assert!(
            result.contains(r"C:\codemux\shims"),
            "shim dir must be preserved somewhere in the result, got {result:?}",
        );
        assert!(
            result.contains(r"C:\Windows\System32"),
            "original current_path must be preserved, got {result:?}",
        );
    }

    #[cfg(windows)]
    #[test]
    fn test_default_shell_windows_returns_powershell_or_cmd() {
        // default_shell() on Windows probes PATH for pwsh → powershell
        // (always pre-installed on Windows 10+ / Server 2016+) and only
        // falls back to COMSPEC / "cmd.exe" if neither PowerShell binary
        // is present. On a stock Windows runner the result will almost
        // always be powershell.exe; on a runner with PowerShell 7 it
        // will be pwsh.exe. It should never return a Unix shell path.
        let shell = default_shell();
        let lower = shell.to_lowercase();
        assert!(
            lower.ends_with("pwsh.exe")
                || lower.ends_with("powershell.exe")
                || lower.ends_with("cmd.exe"),
            "Windows default_shell should end with pwsh.exe, powershell.exe, or cmd.exe, got: {shell}"
        );
        assert!(
            !shell.contains("/bin/"),
            "Windows default_shell must not return a Unix shell path, got: {shell}"
        );
    }

    #[test]
    fn test_resolve_windows_shell_fallback_chain() {
        const PWSH: &str = r"C:\Program Files\PowerShell\7\pwsh.exe";
        const POWERSHELL: &str = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
        const CMD: &str = r"C:\Windows\System32\cmd.exe";
        let cases: [(bool, bool, Option<&str>, &str); 6] = [
            (true, true, Some(CMD), PWSH),
            (true, false, Some(r"C:\some\custom\cmd.exe"), PWSH),
            (false, true, Some(CMD), POWERSHELL),
            (false, false, Some(CMD), CMD),
            (false, false, Some("   "), "cmd.exe"),
            (false, false, None, "cmd.exe"),
        ];
        for (pwsh, powershell, comspec, expected) in cases {
            let result = resolve_windows_shell(
                |cmd| match cmd {
                    "pwsh" if pwsh => Some(PWSH.to_string()),
                    "powershell" if powershell => Some(POWERSHELL.to_string()),
                    _ => None,
                },
                comspec.map(String::from),
            );
            assert_eq!(result, expected, "pwsh={pwsh} powershell={powershell} comspec={comspec:?}");
        }
    }

    #[test]
    fn test_failed_status_does_not_create_ghost_entry() {
        let sessions = make_sessions();

        let result = with_existing_session_runtime(&sessions, "ghost-session", |runtime| {
            runtime.last_status.state = TerminalLifecycleState::Failed;
        });

        assert!(
            result.is_none(),
            "should not create entry for non-existent session"
        );
        let guard = sessions.lock().unwrap();
        assert!(
            !guard.contains_key("ghost-session"),
            "no ghost entry should exist"
        );
    }

    #[test]
    fn test_get_session_pids_no_stale_after_cleanup() {
        let pty_state = PtyState::default();
        let sessions = pty_state.sessions.clone();

        with_session_runtime(
            &sessions,
            "sess-1",
            || SessionRuntime::new("sess-1"),
            |runtime| {
                runtime.child_pid = Some(12345);
            },
        );
        assert_eq!(pty_state.get_session_pids().len(), 1);

        with_existing_session_runtime(&sessions, "sess-1", |runtime| {
            runtime.last_status.state = TerminalLifecycleState::Failed;
        });
        remove_session_runtime(&sessions, "sess-1");

        assert!(
            pty_state.get_session_pids().is_empty(),
            "no stale pids after cleanup"
        );
    }

    #[test]
    fn test_flush_pty_batch_sends_and_resets() {
        let sessions = make_sessions();
        with_session_runtime(&sessions, "sess", || SessionRuntime::new("sess"), |_| {});

        let mut batch = vec![1u8, 2, 3, 4, 5];
        let mut last_flush = Instant::now() - Duration::from_secs(1);

        flush_pty_batch(&sessions, "sess", &mut batch, &mut last_flush);

        assert!(batch.is_empty(), "batch should be cleared after flush");
        assert!(
            last_flush.elapsed() < Duration::from_millis(100),
            "last_flush should be recent"
        );

        let guard = sessions.lock().unwrap();
        let runtime = guard.get("sess").unwrap();
        assert_eq!(runtime.pending_output.len(), 1);
        assert_eq!(runtime.pending_output[0], vec![1, 2, 3, 4, 5]);
    }

    #[test]
    fn test_dropped_chunks_isolated_per_session() {
        let sessions = make_sessions();
        with_session_runtime(&sessions, "a", || SessionRuntime::new("a"), |_| {});
        with_session_runtime(&sessions, "b", || SessionRuntime::new("b"), |_| {});

        for i in 0..OUTPUT_BUFFER_BYTE_LIMIT + 3 {
            queue_or_send_output(&sessions, "a", vec![i as u8]);
        }
        for i in 0..5 {
            queue_or_send_output(&sessions, "b", vec![i]);
        }

        let guard = sessions.lock().unwrap();
        assert_eq!(guard.get("a").unwrap().dropped_chunks, 3);
        assert_eq!(guard.get("b").unwrap().dropped_chunks, 0);
    }

    #[test]
    fn test_dropped_chunks_persists_across_attach_detach() {
        let sessions = make_sessions();
        with_session_runtime(
            &sessions,
            "persist",
            || SessionRuntime::new("persist"),
            |_| {},
        );

        for i in 0..OUTPUT_BUFFER_BYTE_LIMIT + 7 {
            queue_or_send_output(&sessions, "persist", vec![i as u8]);
        }
        let after_first_overflow = {
            let guard = sessions.lock().unwrap();
            guard.get("persist").unwrap().dropped_chunks
        };
        assert_eq!(after_first_overflow, 7);

        // Simulate attach (mirrors attach_pty_output body): install a
        // subscriber, drain pending_output, then detach again. Reset the
        // byte counter alongside the deque to keep the invariant —
        // production code does this in `close_terminal_session`; tests
        // touching the deque directly must do the same.
        let channel: Channel<Vec<u8>> = Channel::new(|_| Ok(()));
        let generation = attach_subscriber(&sessions, "persist", channel);
        with_existing_session_runtime(&sessions, "persist", |runtime| {
            runtime.pending_output.clear();
            runtime.pending_output_bytes = 0;
        });
        detach_subscriber(&sessions, "persist", generation);

        let guard = sessions.lock().unwrap();
        assert_eq!(
            guard.get("persist").unwrap().dropped_chunks,
            7,
            "dropped_chunks must NOT reset on attach/detach"
        );
    }

    /// `dropped_chunks` increments exactly once per evicted chunk when the
    /// buffer overflows with no channel attached. This is the observability
    /// hook the cache architecture uses to detect a regression that would
    /// silently lose PTY data.
    #[test]
    fn test_dropped_chunks_counter_increments_on_overflow() {
        let sessions = make_sessions();
        with_session_runtime(&sessions, "drop", || SessionRuntime::new("drop"), |_| {});

        let extra = 5usize;
        for i in 0..OUTPUT_BUFFER_BYTE_LIMIT + extra {
            queue_or_send_output(&sessions, "drop", vec![i as u8]);
        }

        let guard = sessions.lock().unwrap();
        let runtime = guard.get("drop").unwrap();
        assert_eq!(runtime.pending_output.len(), OUTPUT_BUFFER_BYTE_LIMIT);
        assert_eq!(runtime.pending_output[0], vec![extra as u8]);
        assert_eq!(
            runtime.dropped_chunks, extra as u64,
            "dropped_chunks should record every eviction, not just the first"
        );
    }

    #[test]
    fn test_attached_channel_receives_live_writes() {
        use std::sync::Mutex as StdMutex;

        let sessions = make_sessions();
        with_session_runtime(&sessions, "live", || SessionRuntime::new("live"), |_| {});

        let captured: Arc<StdMutex<Vec<Vec<u8>>>> = Arc::new(StdMutex::new(Vec::new()));
        let captured_handler = captured.clone();
        let channel: Channel<Vec<u8>> = Channel::new(move |body| {
            let bytes = body.deserialize::<Vec<u8>>().expect("decode body");
            captured_handler.lock().unwrap().push(bytes);
            Ok(())
        });
        attach_subscriber(&sessions, "live", channel);

        for i in 0..OUTPUT_BUFFER_BYTE_LIMIT + 5 {
            queue_or_send_output(&sessions, "live", vec![i as u8]);
        }

        let received = captured.lock().unwrap().clone();
        assert_eq!(
            received.len(),
            OUTPUT_BUFFER_BYTE_LIMIT + 5,
            "channel should receive every chunk synchronously when attached"
        );
        for (i, chunk) in received.iter().enumerate() {
            assert_eq!(chunk, &vec![i as u8]);
        }

        let guard = sessions.lock().unwrap();
        let runtime = guard.get("live").unwrap();
        assert!(runtime.pending_output.len() <= OUTPUT_BUFFER_BYTE_LIMIT);
        assert_eq!(
            runtime.dropped_chunks, 0,
            "bounded replay eviction is not dropped live output while channel is attached"
        );
    }

    #[test]
    fn test_attached_channel_send_happens_outside_sessions_lock() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let sessions = make_sessions();
        with_session_runtime(
            &sessions,
            "live-lock",
            || SessionRuntime::new("live-lock"),
            |_| {},
        );

        let send_observed_unlocked_mutex = Arc::new(AtomicBool::new(false));
        let observed = send_observed_unlocked_mutex.clone();
        let sessions_for_handler = sessions.clone();
        let channel: Channel<Vec<u8>> = Channel::new(move |_| {
            if sessions_for_handler.try_lock().is_ok() {
                observed.store(true, Ordering::SeqCst);
            }
            Ok(())
        });

        attach_subscriber(&sessions, "live-lock", channel);

        queue_or_send_output(&sessions, "live-lock", vec![42]);

        assert!(
            send_observed_unlocked_mutex.load(Ordering::SeqCst),
            "channel.send must not run while the global sessions mutex is held"
        );
    }

    fn recording_channel() -> (Channel<Vec<u8>>, Arc<Mutex<Vec<Vec<u8>>>>) {
        let captured: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let handler = captured.clone();
        let channel: Channel<Vec<u8>> = Channel::new(move |body| {
            let bytes = body.deserialize::<Vec<u8>>().expect("decode body");
            handler.lock().unwrap().push(bytes);
            Ok(())
        });
        (channel, captured)
    }

    #[test]
    fn test_detach_one_leaves_other_streaming() {
        let sessions = make_sessions();
        let (ch_a, cap_a) = recording_channel();
        let (ch_b, cap_b) = recording_channel();
        let gen_a = attach_subscriber(&sessions, "detach", ch_a);
        attach_subscriber(&sessions, "detach", ch_b);

        queue_or_send_output(&sessions, "detach", vec![1]);
        assert_eq!(cap_a.lock().unwrap().len(), 1);
        assert_eq!(cap_b.lock().unwrap().len(), 1);

        detach_subscriber(&sessions, "detach", gen_a);
        with_existing_session_runtime(&sessions, "detach", |runtime| {
            assert_eq!(runtime.output_subscribers.len(), 1, "A removed");
        });

        queue_or_send_output(&sessions, "detach", vec![2]);
        queue_or_send_output(&sessions, "detach", vec![3]);

        assert_eq!(
            cap_a.lock().unwrap().clone(),
            vec![vec![1u8]],
            "detached A must receive nothing further"
        );
        assert_eq!(
            cap_b.lock().unwrap().clone(),
            vec![vec![1u8], vec![2u8], vec![3u8]],
            "B keeps streaming across A's detach"
        );
    }

    #[test]
    fn test_replay_on_attach_reaches_only_the_attacher() {
        let sessions = make_sessions();
        let (ch_a, cap_a) = recording_channel();
        attach_subscriber(&sessions, "join", ch_a);

        for i in 0..5u8 {
            queue_or_send_output(&sessions, "join", vec![i]);
        }
        assert_eq!(cap_a.lock().unwrap().len(), 5, "A streamed 5 chunks live");

        let (ch_b, cap_b) = recording_channel();
        let pending = with_session_runtime(
            &sessions,
            "join",
            || SessionRuntime::new("join"),
            |runtime| {
                let generation = NEXT_OUTPUT_GENERATION.fetch_add(1, Ordering::Relaxed);
                runtime.output_subscribers.push(OutputSubscriber {
                    generation,
                    channel: ch_b.clone(),
                    flow_paused: false,
                });
                runtime.pending_output.iter().cloned().collect::<Vec<_>>()
            },
        );
        for chunk in pending {
            ch_b.send(chunk).expect("replay send");
        }

        assert_eq!(
            cap_a.lock().unwrap().len(),
            5,
            "existing subscriber must not re-receive replayed history"
        );
        assert_eq!(
            cap_b.lock().unwrap().clone(),
            (0..5u8).map(|i| vec![i]).collect::<Vec<_>>(),
            "late joiner replays the full ring in order"
        );

        queue_or_send_output(&sessions, "join", vec![99]);
        assert_eq!(*cap_a.lock().unwrap().last().unwrap(), vec![99u8]);
        assert_eq!(*cap_b.lock().unwrap().last().unwrap(), vec![99u8]);
    }

    #[test]
    fn test_detach_with_stale_generation_is_noop() {
        let sessions = make_sessions();
        let (channel, captured) = recording_channel();
        let generation = attach_subscriber(&sessions, "stale-detach", channel);

        detach_subscriber(&sessions, "stale-detach", generation + 1);
        with_existing_session_runtime(&sessions, "stale-detach", |runtime| {
            assert_eq!(
                runtime.output_subscribers.len(),
                1,
                "stale detach must not remove the live subscriber"
            );
        });

        queue_or_send_output(&sessions, "stale-detach", vec![7]);
        assert_eq!(captured.lock().unwrap().clone(), vec![vec![7u8]]);

        detach_subscriber(&sessions, "stale-detach", generation);
        with_existing_session_runtime(&sessions, "stale-detach", |runtime| {
            assert!(
                runtime.output_subscribers.is_empty(),
                "matching detach removes"
            );
        });
    }

    #[test]
    fn test_flush_pty_batch_noop_on_empty() {
        let sessions = make_sessions();
        with_session_runtime(&sessions, "sess", || SessionRuntime::new("sess"), |_| {});

        let mut batch: Vec<u8> = Vec::new();
        let original_time = Instant::now() - Duration::from_secs(10);
        let mut last_flush = original_time;

        flush_pty_batch(&sessions, "sess", &mut batch, &mut last_flush);

        assert_eq!(
            last_flush, original_time,
            "last_flush should not change on empty batch"
        );
        let guard = sessions.lock().unwrap();
        let runtime = guard.get("sess").unwrap();
        assert_eq!(
            runtime.pending_output.len(),
            0,
            "no output should be queued"
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_batch_flushes_on_timeout_without_further_writes() {
        use portable_pty::{native_pty_system, PtySize};

        let sessions = make_sessions();
        with_session_runtime(
            &sessions,
            "test-pty",
            || SessionRuntime::new("test-pty"),
            |_| {},
        );

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 2,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("failed to open pty");

        let poll_fd = reader_poll_fd(&*pair.master).expect("poll fd");
        let mut reader = pair.master.try_clone_reader().expect("clone reader");
        let mut writer = pair.master.take_writer().expect("take writer");

        let read_sessions = sessions.clone();
        let flow_paused = Arc::new(AtomicBool::new(false));
        let reader_handle = std::thread::spawn(move || {
            batched_reader_loop(
                &mut reader,
                poll_fd,
                &read_sessions,
                "test-pty",
                &flow_paused,
                |_| {},
            );
        });

        // Write a small payload — well below PTY_BATCH_SIZE.
        //
        // IMPORTANT: do NOT drop `pair.slave` anywhere in this test. Keep
        // it alive for the full duration and let it drop naturally at
        // end-of-scope once `reader_handle.join()` has returned.
        //
        // Why: the reader thread reads from `pair.master`'s read side,
        // which on Linux receives data via the PTY's line discipline ECHO
        // behavior — bytes written to `master.writer` → slave's input →
        // line discipline echoes them back → `master.reader` returns them.
        // The line discipline is attached to the master/slave pair; if
        // we close the slave end while the reader is still running, the
        // discipline can transition into a "no slave" state where echo
        // stops working and `master.reader` either returns stale EOF or
        // never delivers the echoed bytes. GitHub Actions' ubuntu-latest
        // kernel hits this case; local dev machines don't, which is why
        // three prior fix attempts (widened sleep → polling loop → drop
        // after write) all passed locally and still failed on CI.
        //
        // The ONLY correct sequence is: keep slave open → write → let
        // echo deliver → read in background thread → assert pending_output
        // has the bytes → drop writer → join reader (reader sees EOF on
        // writer drop because the line discipline is still alive and
        // propagates it properly) → function returns → slave drops last.
        let payload = b"hello from pty test\r\n";
        writer.write_all(payload).expect("write failed");
        writer.flush().expect("flush failed");

        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut found = false;
        while std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
            {
                let guard = sessions.lock().unwrap();
                let runtime = guard.get("test-pty").unwrap();
                if !runtime.pending_output.is_empty() {
                    found = true;
                    break;
                }
            }
        }
        assert!(
            found,
            "data should appear in pending_output within 3s (PTY_BATCH_INTERVAL = {PTY_BATCH_INTERVAL:?})"
        );

        let content = {
            let guard = sessions.lock().unwrap();
            let runtime = guard.get("test-pty").unwrap();
            runtime
                .pending_output
                .iter()
                .flat_map(|c| c.iter().copied())
                .collect::<Vec<u8>>()
        };
        let content_str = String::from_utf8_lossy(&content);
        assert!(
            content_str.contains("hello from pty test"),
            "pending_output should contain the written payload, got: {content_str:?}"
        );

        // Clean up: the reader thread is blocked in poll()/read() on the
        // master's read side and will stay blocked until SOMETHING signals
        // EOF. Dropping `writer` alone is not enough — on Linux PTYs,
        // master.writer and master.reader are independent halves, so
        // closing the write side doesn't propagate EOF to the read side.
        // The slave is what we need to close: dropping `pair.slave` here
        // tears down the slave end of the PTY, which causes the kernel to
        // mark the master's read side with POLLHUP. The reader thread's
        // `poll_read_ready` returns true, `reader.read()` returns Ok(0),
        // the batched loop hits its `Ok(_) => break` branch, and the
        // thread exits cleanly — which is what `reader_handle.join()`
        // needs to return.
        //
        // Sequence matters: slave MUST stay alive until AFTER the payload
        // has been observed in pending_output (see the long comment above
        // the write block), but MUST be dropped before we try to join the
        // reader. Do both in the right order here.
        drop(pair.slave);
        drop(writer);
        reader_handle.join().expect("reader thread panicked");
    }

    /// Closing a terminal drops its session runtime, and with it the PTY
    /// master, before the shell is signalled, while the reader thread still
    /// runs. The loop must keep polling a descriptor it owns: the master's
    /// number is free from then on, and the next file opened takes it. Once
    /// that was the write end of the output pipe of the close's own
    /// `git worktree remove`; a parked `poll()` held it open, so that git
    /// call never saw EOF and the close never returned, holding the lock
    /// every workspace opening waits on.
    ///
    /// Here the master is dropped before the loop starts, so every poll the
    /// loop makes comes after the close: output written afterwards must
    /// still arrive. (Polling the stale number gets `POLLNVAL`, which the
    /// loop takes as "nothing to read", so the bytes never come.) Same
    /// slave-lifetime sequencing as
    /// `test_batch_flushes_on_timeout_without_further_writes`.
    #[cfg(unix)]
    #[test]
    fn reader_polls_its_own_fd_after_the_master_closes() {
        use portable_pty::{native_pty_system, PtySize};

        let sessions = make_sessions();
        with_session_runtime(&sessions, "closed-master", || SessionRuntime::new("closed-master"), |_| {});
        let pair = native_pty_system()
            .openpty(PtySize { rows: 2, cols: 80, pixel_width: 0, pixel_height: 0 })
            .expect("failed to open pty");
        let poll_fd = reader_poll_fd(&*pair.master).expect("poll fd");
        let mut reader = pair.master.try_clone_reader().expect("clone reader");
        let mut writer = pair.master.take_writer().expect("take writer");
        drop(pair.master);

        let read_sessions = sessions.clone();
        let flow_paused = Arc::new(AtomicBool::new(false));
        let reader_handle = std::thread::spawn(move || {
            batched_reader_loop(&mut reader, poll_fd, &read_sessions, "closed-master", &flow_paused, |_| {});
        });
        writer.write_all(b"after the master closed\r\n").expect("write failed");
        writer.flush().expect("flush failed");

        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut content = String::new();
        while std::time::Instant::now() < deadline && !content.contains("after the master closed") {
            std::thread::sleep(Duration::from_millis(5));
            let guard = sessions.lock().unwrap();
            let runtime = guard.get("closed-master").unwrap();
            content = String::from_utf8_lossy(&runtime.pending_output.iter().flat_map(|c| c.iter().copied()).collect::<Vec<u8>>())
                .into_owned();
        }
        assert!(content.contains("after the master closed"), "the reader stopped delivering output: {content:?}");

        drop(pair.slave);
        drop(writer);
        reader_handle.join().expect("reader thread panicked");
    }

    #[cfg(unix)]
    #[test]
    fn test_in_process_flow_control_pauses_and_resumes_reader() {
        use portable_pty::{native_pty_system, PtySize};

        let sessions = make_sessions();
        with_session_runtime(
            &sessions,
            "flow-pty",
            || SessionRuntime::new("flow-pty"),
            |_| {},
        );

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 2,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("failed to open pty");

        let poll_fd = reader_poll_fd(&*pair.master).expect("poll fd");
        let mut reader = pair.master.try_clone_reader().expect("clone reader");
        let mut writer = pair.master.take_writer().expect("take writer");

        let flow_paused = Arc::new(AtomicBool::new(true));
        let read_sessions = sessions.clone();
        let read_flow_paused = flow_paused.clone();
        let reader_handle = std::thread::spawn(move || {
            batched_reader_loop(
                &mut reader,
                poll_fd,
                &read_sessions,
                "flow-pty",
                &read_flow_paused,
                |_| {},
            );
        });

        let payload = b"paused output should not drain\r\n";
        writer.write_all(payload).expect("write failed");
        writer.flush().expect("flush failed");

        std::thread::sleep(Duration::from_millis(250));
        {
            let guard = sessions.lock().unwrap();
            let runtime = guard.get("flow-pty").unwrap();
            assert!(
                runtime.pending_output.is_empty(),
                "paused reader must not drain the master fd, but pending_output \
                 had {} chunk(s)",
                runtime.pending_output.len()
            );
        }

        flow_paused.store(false, Ordering::Relaxed);

        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut found = false;
        while std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
            {
                let guard = sessions.lock().unwrap();
                let runtime = guard.get("flow-pty").unwrap();
                if !runtime.pending_output.is_empty() {
                    found = true;
                    break;
                }
            }
        }
        assert!(
            found,
            "after resume, buffered output should drain into pending_output within 3s"
        );

        let content = {
            let guard = sessions.lock().unwrap();
            let runtime = guard.get("flow-pty").unwrap();
            runtime
                .pending_output
                .iter()
                .flat_map(|c| c.iter().copied())
                .collect::<Vec<u8>>()
        };
        let content_str = String::from_utf8_lossy(&content);
        assert!(
            content_str.contains("paused output should not drain"),
            "resumed output should contain the written payload, got: {content_str:?}"
        );

        drop(pair.slave);
        drop(writer);
        reader_handle.join().expect("reader thread panicked");
    }

    #[cfg(unix)]
    #[test]
    fn test_firehose_backpressure_bounds_backend_with_consumer_attached() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::sync::atomic::AtomicUsize;

        let sessions = make_sessions();
        with_session_runtime(&sessions, "fire", || SessionRuntime::new("fire"), |_| {});

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty");
        let mut child = pair
            .slave
            .spawn_command(CommandBuilder::new("yes"))
            .expect("spawn yes");

        let poll_fd = reader_poll_fd(&*pair.master).expect("poll fd");
        let mut reader = pair.master.try_clone_reader().expect("clone reader");

        let received = Arc::new(AtomicUsize::new(0));
        let received_handler = received.clone();
        let channel: Channel<Vec<u8>> = Channel::new(move |body| {
            let bytes = body.deserialize::<Vec<u8>>().expect("decode body");
            received_handler.fetch_add(bytes.len(), Ordering::SeqCst);
            Ok(())
        });

        attach_subscriber(&sessions, "fire", channel);
        let flow_paused =
            with_existing_session_runtime(&sessions, "fire", |runtime| runtime.flow_paused.clone())
                .expect("runtime exists");

        let read_sessions = sessions.clone();
        let read_flow_paused = flow_paused.clone();
        let reader_handle = std::thread::spawn(move || {
            batched_reader_loop(
                &mut reader,
                poll_fd,
                &read_sessions,
                "fire",
                &read_flow_paused,
                |_| {},
            );
        });

        let assert_bounded = |sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>| {
            let guard = sessions.lock().unwrap();
            let rt = guard.get("fire").unwrap();
            assert_eq!(
                rt.dropped_chunks, 0,
                "with a consumer attached the dropped-chunk counter must stay 0"
            );
            assert!(
                rt.pending_output_bytes <= OUTPUT_BUFFER_BYTE_LIMIT,
                "pending_output must stay bounded by the ring cap, got {} > {}",
                rt.pending_output_bytes,
                OUTPUT_BUFFER_BYTE_LIMIT
            );
        };

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while received.load(Ordering::SeqCst) < 64 * 1024 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            received.load(Ordering::SeqCst) >= 64 * 1024,
            "consumer should receive the firehose while running (got {} bytes)",
            received.load(Ordering::SeqCst)
        );
        assert_bounded(&sessions);

        flow_paused.store(true, Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(200));
        let at_pause = received.load(Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(500));
        let after_pause = received.load(Ordering::SeqCst);
        assert_eq!(
            after_pause, at_pause,
            "while paused the consumer must receive NOTHING further (producer is \
             blocked on write) — got {at_pause} then {after_pause}"
        );
        assert_bounded(&sessions);

        flow_paused.store(false, Ordering::Relaxed);
        let resume_deadline = std::time::Instant::now() + Duration::from_secs(5);
        while received.load(Ordering::SeqCst) <= after_pause
            && std::time::Instant::now() < resume_deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            received.load(Ordering::SeqCst) > after_pause,
            "consumer must receive again after resume (no permanent stall): \
             {after_pause} then {}",
            received.load(Ordering::SeqCst)
        );
        assert_bounded(&sessions);

        flow_paused.store(false, Ordering::Relaxed);
        let _ = child.kill();
        let _ = child.wait();
        drop(pair.slave);
        reader_handle.join().expect("reader thread panicked");
    }

    #[test]
    fn test_set_pty_flow_paused_toggles_in_process_flag() {
        let sessions = make_sessions();
        let channel: Channel<Vec<u8>> = Channel::new(|_| Ok(()));
        let generation = attach_subscriber(&sessions, "inproc", channel);
        let flag = with_existing_session_runtime(&sessions, "inproc", |runtime| {
            runtime.flow_paused.clone()
        })
        .expect("runtime exists");
        assert!(
            !flag.load(Ordering::Relaxed),
            "a fresh subscriber starts unpaused"
        );

        set_pty_flow_paused(&sessions, "inproc", Some(generation), true);
        assert!(
            flag.load(Ordering::Relaxed),
            "pausing the only subscriber must set the in-process flow_paused flag"
        );

        set_pty_flow_paused(&sessions, "inproc", Some(generation), false);
        assert!(
            !flag.load(Ordering::Relaxed),
            "resume must clear the in-process flow_paused flag"
        );

        set_pty_flow_paused(&sessions, "inproc", Some(generation), true);
        assert!(flag.load(Ordering::Relaxed));
        let channel2: Channel<Vec<u8>> = Channel::new(|_| Ok(()));
        attach_subscriber(&sessions, "inproc", channel2);
        assert!(
            !flag.load(Ordering::Relaxed),
            "a fresh attach must clear a stale pause (new subscriber is unpaused)"
        );
    }

    #[test]
    fn test_retain_output_subscribers_drops_rejected_channels() {
        let sessions = make_sessions();
        let dead_page: Channel<Vec<u8>> = Channel::new(|_| Ok(()));
        let remote: Channel<Vec<u8>> = Channel::new(|_| Ok(()));
        let remote_id = remote.id();
        attach_subscriber(&sessions, "a", dead_page);
        let remote_gen = attach_subscriber(&sessions, "a", remote);
        attach_subscriber(&sessions, "b", Channel::new(|_| Ok(())));
        set_pty_flow_paused(&sessions, "a", Some(remote_gen), true);
        let flag = with_existing_session_runtime(&sessions, "a", |runtime| {
            runtime.flow_paused.clone()
        })
        .expect("runtime exists");
        assert!(!flag.load(Ordering::Relaxed), "the dead subscriber blocks parking");

        let state = PtyState { sessions: sessions.clone(), ..PtyState::default() };
        assert_eq!(retain_output_subscribers(&state, |id| id == remote_id), 2);

        let left = |session: &str| {
            with_existing_session_runtime(&sessions, session, |runtime| {
                runtime
                    .output_subscribers
                    .iter()
                    .map(|subscriber| subscriber.channel.id())
                    .collect::<Vec<_>>()
            })
            .expect("runtime exists")
        };
        assert_eq!(left("a"), vec![remote_id]);
        assert!(left("b").is_empty());
        assert!(flag.load(Ordering::Relaxed), "the remaining paused reader parks the PTY");
        assert_eq!(retain_output_subscribers(&state, |id| id == remote_id), 0, "idempotent");
    }

    #[test]
    fn test_flow_parks_only_when_all_subscribers_paused() {
        let sessions = make_sessions();
        let ch_a: Channel<Vec<u8>> = Channel::new(|_| Ok(()));
        let ch_b: Channel<Vec<u8>> = Channel::new(|_| Ok(()));
        let gen_a = attach_subscriber(&sessions, "multi", ch_a);
        let gen_b = attach_subscriber(&sessions, "multi", ch_b);
        let flag = with_existing_session_runtime(&sessions, "multi", |runtime| {
            runtime.flow_paused.clone()
        })
        .expect("runtime exists");

        set_pty_flow_paused(&sessions, "multi", Some(gen_a), true);
        assert!(
            !flag.load(Ordering::Relaxed),
            "one paused subscriber must not park the reader while another is live"
        );

        set_pty_flow_paused(&sessions, "multi", Some(gen_b), true);
        assert!(
            flag.load(Ordering::Relaxed),
            "reader must park once every subscriber has paused"
        );

        set_pty_flow_paused(&sessions, "multi", Some(gen_a), false);
        assert!(
            !flag.load(Ordering::Relaxed),
            "reader must resume as soon as any subscriber resumes"
        );

        set_pty_flow_paused(&sessions, "multi", Some(gen_a), true);
        assert!(flag.load(Ordering::Relaxed), "both paused → parked");
        detach_subscriber(&sessions, "multi", gen_b);
        assert!(
            flag.load(Ordering::Relaxed),
            "only the paused subscriber remains → still parked"
        );
        detach_subscriber(&sessions, "multi", gen_a);
        assert!(
            !flag.load(Ordering::Relaxed),
            "no subscribers left → reader must run (empty set never parks)"
        );
    }

    #[test]
    fn test_set_pty_flow_paused_missing_session_or_stale_generation_is_noop() {
        let sessions = make_sessions();
        set_pty_flow_paused(&sessions, "ghost", Some(1), true);
        assert!(
            sessions.lock().unwrap().get("ghost").is_none(),
            "flow control on a missing session must not materialize a runtime"
        );

        let channel: Channel<Vec<u8>> = Channel::new(|_| Ok(()));
        let generation = attach_subscriber(&sessions, "stale", channel);
        let flag = with_existing_session_runtime(&sessions, "stale", |runtime| {
            runtime.flow_paused.clone()
        })
        .expect("runtime exists");
        set_pty_flow_paused(&sessions, "stale", Some(generation + 999), true);
        assert!(
            !flag.load(Ordering::Relaxed),
            "a pause aimed at a non-existent generation must not park the reader"
        );
    }

    fn test_workspace(
        id: &str,
        title: &str,
        cwd: &str,
        git_branch: Option<&str>,
        worktree_path: Option<&str>,
        project_root: Option<&str>,
    ) -> crate::state::WorkspaceSnapshot {
        use crate::state::*;
        WorkspaceSnapshot {
            workspace_id: WorkspaceId(id.to_string()),
            is_git: true,
            title: title.to_string(),
            workspace_type: WorkspaceType::Standard,
            cwd: cwd.to_string(),
            git_branch: git_branch.map(String::from),
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            notification_count: 0,
            latest_agent_state: None,
            worktree_path: worktree_path.map(String::from),
            project_root: project_root.map(String::from),
            project_uid: None,
            workspace_kind: None,
            protected: false,
            divergent_copy: false,
            pr_number: None,
            pr_state: None,
            pr_url: None,
            pr_head_branch: None,
            prs: Vec::new(),
            base_branch: None,
            provider_kind: None,
            linked_issue: None,
            notifications_muted: false,
            pinned_at: None,
            tabs: Vec::new(),
            active_tab_id: String::new(),
            active_surface_id: SurfaceId(String::new()),
            surfaces: Vec::new(),
            host_id: None,
            remote_cwd: None,
            remote_root: None,
            attach_only: false,
            imported_snapshot_only: Some(false),
            last_active_at: None,
            last_visited_at: None,
            parent_workspace_id: None,
        }
    }

    fn env_map(ws: &crate::state::WorkspaceSnapshot) -> std::collections::HashMap<String, String> {
        workspace_pty_env(ws).into_iter().collect()
    }

    #[test]
    fn pty_env_sets_worktree_vars() {
        let ws = test_workspace(
            "ws-123",
            "my-feature",
            "/home/user/.codemux/worktrees/repo/my-feature",
            Some("feat/my-feature"),
            Some("/home/user/.codemux/worktrees/repo/my-feature"),
            Some("/home/user/projects/repo"),
        );
        let m = env_map(&ws);

        assert_eq!(m["CODEMUX_ROOT_PATH"], "/home/user/projects/repo");
        assert_eq!(
            m["CODEMUX_WORKSPACE_PATH"],
            "/home/user/.codemux/worktrees/repo/my-feature"
        );
        assert_eq!(m["CODEMUX_BRANCH"], "feat/my-feature");
        assert!(m.contains_key("CODEMUX_PORT"));
        assert_eq!(m["CODEMUX_WORKSPACE_NAME"], "my-feature");

        let ctx = &m["CODEMUX_AGENT_CONTEXT"];
        assert!(ctx.contains("Your workspace: my-feature"));
        assert!(ctx.contains(
            "Your working directory: /home/user/.codemux/worktrees/repo/my-feature"
        ));
        assert!(ctx.contains("Your branch: feat/my-feature"));
        assert!(ctx.contains("Original repo (reference only): /home/user/projects/repo"));
        assert!(ctx.contains("Do NOT create additional git worktrees"));
        assert!(ctx.contains("Do NOT cd to the original repo path"));
    }

    #[test]
    fn pty_env_omits_branch_when_none() {
        let ws = test_workspace(
            "ws-456",
            "main",
            "/home/user/projects/repo",
            None,
            None,
            Some("/home/user/projects/repo"),
        );
        let m = env_map(&ws);

        assert!(!m.contains_key("CODEMUX_BRANCH"));
        assert_eq!(m["CODEMUX_ROOT_PATH"], "/home/user/projects/repo");
        assert_eq!(m["CODEMUX_WORKSPACE_PATH"], "/home/user/projects/repo");
    }

    #[test]
    fn pty_env_resolves_root_from_cwd_when_project_root_missing() {
        let ws = test_workspace("ws-789", "test-ws", "/tmp/no-git-here", None, None, None);
        let m = env_map(&ws);

        assert_eq!(m["CODEMUX_ROOT_PATH"], "/tmp/no-git-here");
    }

    #[test]
    fn pty_env_agent_context_omits_worktree_when_not_worktree() {
        let ws = test_workspace(
            "ws-456",
            "main",
            "/home/user/projects/repo",
            Some("main"),
            None,
            Some("/home/user/projects/repo"),
        );
        let m = env_map(&ws);
        let ctx = &m["CODEMUX_AGENT_CONTEXT"];

        assert!(ctx.contains("Your workspace: main"));
        assert!(!ctx.contains("Your worktree:"));
        assert!(ctx.contains("Your branch: main"));
        assert!(ctx.contains("codemux browser"));
    }

    fn device_thread_workspace() -> crate::state::WorkspaceSnapshot {
        let mut ws = test_workspace(
            "ws-dev",
            "feat-x",
            "/home/deus/.codemux/worktrees/app/feat-x",
            Some("feat-x"),
            None,
            Some("/home/zeus/projects/app"),
        );
        ws.host_id = Some(4);
        ws.attach_only = true;
        ws.remote_cwd = Some(ws.cwd.clone());
        ws.remote_root = Some("/home/deus/.codemux/projects/app-1a2b3c4d".into());
        ws
    }

    #[test]
    fn pty_env_on_a_device_names_the_device_checkout() {
        let ws = device_thread_workspace();
        let m = env_map(&ws);

        assert_eq!(
            m["CODEMUX_ROOT_PATH"],
            "/home/deus/.codemux/projects/app-1a2b3c4d"
        );
        assert_eq!(
            m["CODEMUX_WORKSPACE_PATH"],
            "/home/deus/.codemux/worktrees/app/feat-x"
        );
        let ctx = &m["CODEMUX_AGENT_CONTEXT"];
        assert!(!ctx.contains("/home/zeus/projects/app"), "{ctx}");
        assert!(ctx.contains("Your working directory: /home/deus/.codemux/worktrees/app/feat-x"));
        assert!(ctx.contains(
            "Original repo (reference only): /home/deus/.codemux/projects/app-1a2b3c4d"
        ));

        let hydration = crate::state::PtyHydrationWorkspace {
            workspace_id: ws.workspace_id.0.clone(),
            title: ws.title.clone(),
            cwd: ws.cwd.clone(),
            git_branch: ws.git_branch.clone(),
            worktree_path: ws.worktree_path.clone(),
            project_root: ws.project_root.clone(),
            project_uid: ws.project_uid.clone(),
            host_id: ws.host_id,
            remote_cwd: ws.remote_cwd.clone(),
            remote_root: ws.remote_root.clone(),
            attach_only: ws.attach_only,
        };
        let hydrated: std::collections::HashMap<_, _> =
            hydration_workspace_pty_env(&hydration, ws.remote_cwd.as_deref())
                .into_iter()
                .collect();
        assert_eq!(hydrated, m);
    }

    #[test]
    fn pty_env_on_a_device_falls_back_to_the_remote_cwd() {
        let mut ws = device_thread_workspace();
        ws.remote_root = Some(ws.cwd.clone());
        let m = env_map(&ws);
        assert_eq!(m["CODEMUX_ROOT_PATH"], ws.cwd);
        assert!(m["CODEMUX_AGENT_CONTEXT"]
            .contains("Project root: /home/deus/.codemux/worktrees/app/feat-x"));

        ws.remote_root = None;
        ws.project_root = Some("/home/deus/src/app".into());
        assert_eq!(env_map(&ws)["CODEMUX_ROOT_PATH"], "/home/deus/src/app");

        ws.project_root = None;
        assert_eq!(env_map(&ws)["CODEMUX_ROOT_PATH"], ws.cwd);
    }

    #[test]
    fn pty_env_for_a_pushed_workspace_names_the_device_copy() {
        let local_worktree = "/home/zeus/.codemux/worktrees/app/feat-x";
        let mut ws = test_workspace(
            "ws-pushed",
            "feat-x",
            local_worktree,
            Some("feat-x"),
            Some(local_worktree),
            Some("/home/zeus/projects/app"),
        );
        ws.host_id = Some(4);
        let no_local_paths = |m: &std::collections::HashMap<String, String>| {
            for (key, value) in m {
                assert!(!value.contains("/home/zeus"), "{key}={value}");
            }
        };

        let m = env_map(&ws);
        no_local_paths(&m);
        assert_eq!(
            m["CODEMUX_WORKSPACE_PATH"],
            "~/.codemux/worktrees/app/feat-x"
        );
        let hydration = crate::state::PtyHydrationWorkspace {
            workspace_id: ws.workspace_id.0.clone(),
            title: ws.title.clone(),
            cwd: ws.cwd.clone(),
            git_branch: ws.git_branch.clone(),
            worktree_path: ws.worktree_path.clone(),
            project_root: ws.project_root.clone(),
            project_uid: ws.project_uid.clone(),
            host_id: ws.host_id,
            remote_cwd: ws.remote_cwd.clone(),
            remote_root: ws.remote_root.clone(),
            attach_only: ws.attach_only,
        };

        let device_dir = "/home/deus/.codemux/worktrees/app/feat-x";
        let m: std::collections::HashMap<_, _> = workspace_pty_env_at(&ws, Some(device_dir))
            .into_iter()
            .collect();
        no_local_paths(&m);
        assert_eq!(m["CODEMUX_WORKSPACE_PATH"], device_dir);
        assert_eq!(m["CODEMUX_ROOT_PATH"], device_dir);
        assert!(m["CODEMUX_AGENT_CONTEXT"].contains(&format!("Project root: {device_dir}")));
        for (key, value) in &m {
            assert!(!value.contains("~/"), "{key}={value}");
        }
        let hydrated: std::collections::HashMap<_, _> =
            hydration_workspace_pty_env(&hydration, Some(device_dir))
                .into_iter()
                .collect();
        assert_eq!(hydrated, m);

        ws.host_id = None;
        let m = env_map(&ws);
        assert_eq!(m["CODEMUX_WORKSPACE_PATH"], local_worktree);
        assert_eq!(m["CODEMUX_ROOT_PATH"], "/home/zeus/projects/app");
    }

    #[test]
    fn pty_env_on_a_device_names_the_resolved_directory() {
        let ws = device_thread_workspace();
        let m: std::collections::HashMap<_, _> = workspace_pty_env_at(&ws, Some(&ws.cwd))
            .into_iter()
            .collect();
        assert_eq!(m, env_map(&ws));

        let mut ws = test_workspace(
            "ws-root",
            "app",
            "/home/zeus/projects/app",
            Some("main"),
            None,
            Some("/home/zeus/projects/app"),
        );
        ws.host_id = Some(4);
        ws.workspace_kind = Some("main".into());
        assert_eq!(device_workspace_dir(&ws), "~/.codemux/projects/app");
        let m: std::collections::HashMap<_, _> =
            workspace_pty_env_at(&ws, Some("/home/deus/.codemux/projects/app"))
                .into_iter()
                .collect();
        assert_eq!(
            m["CODEMUX_WORKSPACE_PATH"],
            "/home/deus/.codemux/projects/app"
        );
        assert_eq!(m["CODEMUX_ROOT_PATH"], "/home/deus/.codemux/projects/app");
    }

    fn test_workspace_with_pane(
        id: &str,
        title: &str,
        cwd: &str,
        git_branch: Option<&str>,
        worktree_path: Option<&str>,
        project_root: Option<&str>,
        session_id: &str,
    ) -> crate::state::WorkspaceSnapshot {
        use crate::state::*;
        let mut ws = test_workspace(id, title, cwd, git_branch, worktree_path, project_root);
        ws.surfaces = vec![SurfaceSnapshot {
            surface_id: SurfaceId(format!("surf-{id}")),
            title: "Terminal".into(),
            root: PaneNodeSnapshot::Terminal {
                pane_id: PaneId(format!("pane-{session_id}")),
                session_id: SessionId(session_id.into()),
                title: "shell".into(),
            },
            active_pane_id: PaneId(format!("pane-{session_id}")),
        }];
        ws
    }

    fn test_snapshot(
        active_id: &str,
        workspaces: Vec<crate::state::WorkspaceSnapshot>,
    ) -> crate::state::AppStateSnapshot {
        use crate::state::*;
        AppStateSnapshot {
            schema_version: 1,
            snapshot_revision: 0,
            snapshot_instance: String::new(),
            active_workspace_id: WorkspaceId(active_id.into()),
            workspaces,
            terminal_sessions: Vec::new(),
            browser_sessions: Vec::new(),
            persistence: PersistenceSchema {
                schema_version: 1,
                stores_layout_metadata: true,
                stores_terminal_metadata: true,
                stores_live_process_state: false,
            },
            config: CodemuxConfigSnapshot {
                config_version: 1,
                default_shell: None,
                theme_source: "system".into(),
                linux_first: false,
                notification_sound_enabled: false,
                ai_commit_message_enabled: false,
                ai_commit_message_cli: None,
                ai_commit_message_model: None,
                ai_resolver_enabled: false,
                ai_resolver_cli: None,
                ai_resolver_model: None,
                ai_resolver_strategy: "smart_merge".into(),
            },
            detected_ports: Vec::new(),
            notifications: Vec::new(),
            pane_statuses: std::collections::HashMap::new(),
            manual_monitors: std::collections::HashMap::new(),
            agent_browser_sessions: Vec::new(),
            archived_workspaces: Vec::new(),
        }
    }

    #[test]
    fn find_owning_workspace_returns_none_for_orphan() {
        let ws_a = test_workspace_with_pane("ws-a", "ws-a", "/a", None, None, None, "sess-a");
        let snapshot = test_snapshot("ws-a", vec![ws_a]);

        assert!(find_owning_workspace(&snapshot, "sess-orphan").is_none());
        let empty = test_workspace("ws-empty", "empty", "/e", None, None, None);
        assert!(find_owning_workspace(&test_snapshot("ws-empty", vec![empty]), "sess-any").is_none());
    }

    #[test]
    fn find_owning_workspace_searches_split_panes() {
        use crate::state::*;
        let mut ws = test_workspace("ws-split", "split", "/s", None, None, None);
        ws.surfaces = vec![SurfaceSnapshot {
            surface_id: SurfaceId("surf-split".into()),
            title: "Terminal".into(),
            root: PaneNodeSnapshot::Split {
                pane_id: PaneId("split-root".into()),
                direction: SplitDirection::Horizontal,
                child_sizes: vec![0.5, 0.5],
                children: vec![
                    PaneNodeSnapshot::Split {
                        pane_id: PaneId("split-inner".into()),
                        direction: SplitDirection::Vertical,
                        child_sizes: vec![0.5, 0.5],
                        children: vec![
                            PaneNodeSnapshot::Terminal {
                                pane_id: PaneId("pane-deep".into()),
                                session_id: SessionId("sess-deep".into()),
                                title: "deep".into(),
                            },
                            PaneNodeSnapshot::Terminal {
                                pane_id: PaneId("pane-1".into()),
                                session_id: SessionId("sess-1".into()),
                                title: "left-bottom".into(),
                            },
                        ],
                    },
                    PaneNodeSnapshot::Terminal {
                        pane_id: PaneId("pane-2".into()),
                        session_id: SessionId("sess-2".into()),
                        title: "right".into(),
                    },
                ],
            },
            active_pane_id: PaneId("pane-1".into()),
        }];
        let snapshot = test_snapshot("ws-split", vec![ws]);

        assert!(find_owning_workspace(&snapshot, "sess-deep").is_some());
        assert!(find_owning_workspace(&snapshot, "sess-1").is_some());
        assert!(find_owning_workspace(&snapshot, "sess-2").is_some());
        assert!(find_owning_workspace(&snapshot, "sess-3").is_none());
    }

    #[test]
    fn owning_workspace_env_vars_use_correct_workspace() {
        let ws_a = test_workspace_with_pane(
            "ws-a",
            "main-ws",
            "/home/user/projects/repo",
            Some("main"),
            None,
            Some("/home/user/projects/repo"),
            "sess-a",
        );
        let ws_b = test_workspace_with_pane(
            "ws-b",
            "feature-ws",
            "/home/user/.codemux/worktrees/repo/feature",
            Some("feat/feature"),
            Some("/home/user/.codemux/worktrees/repo/feature"),
            Some("/home/user/projects/repo"),
            "sess-b",
        );
        let snapshot = test_snapshot("ws-a", vec![ws_a, ws_b]);

        let owner = find_owning_workspace(&snapshot, "sess-b").unwrap();
        assert_eq!(owner.workspace_id.0, "ws-b");

        let env = env_map(owner);
        assert_eq!(
            env["CODEMUX_WORKSPACE_PATH"],
            "/home/user/.codemux/worktrees/repo/feature"
        );
        assert_eq!(env["CODEMUX_BRANCH"], "feat/feature");
        assert_eq!(env["CODEMUX_ROOT_PATH"], "/home/user/projects/repo");
        assert_eq!(env["CODEMUX_WORKSPACE_NAME"], "feature-ws");

        let owner_a = find_owning_workspace(&snapshot, "sess-a").unwrap();
        let env_a = env_map(owner_a);
        assert_eq!(env_a["CODEMUX_WORKSPACE_PATH"], "/home/user/projects/repo");
        assert_eq!(env_a["CODEMUX_BRANCH"], "main");
    }

    #[test]
    fn resolve_session_cwd_falls_back_unless_the_saved_dir_exists() {
        // `std::env::temp_dir()` exists on every platform (`/tmp` does not
        // on Windows).
        let temp = std::env::temp_dir().to_string_lossy().into_owned();
        assert_eq!(resolve_session_cwd(&temp, "/fallback"), temp);
        for missing in ["/nonexistent/worktree/that/was/deleted", ""] {
            assert_eq!(resolve_session_cwd(missing, "/home/fallback"), "/home/fallback", "{missing:?}");
        }
    }

    // ── Spawn-reservation TOCTOU tests (Bug 1b) ───────────────────

    fn make_spawn_sessions() -> Arc<Mutex<HashMap<String, SessionRuntime>>> {
        Arc::new(Mutex::new(HashMap::new()))
    }

    #[test]
    fn restart_guard_rejects_a_delayed_request_across_live_and_exited_replacements() {
        let sessions = make_spawn_sessions();
        let id = "restart-race";
        let exited = TerminalStatusPayload {
            session_id: id.into(),
            state: TerminalLifecycleState::Exited,
            message: None,
            exit_code: Some(0),
        };
        let old = try_reserve_session_spawn(&sessions, id).unwrap();
        finish_in_process_session(&sessions, old, &exited).unwrap();
        let stale_generation = attach_subscriber(&sessions, id, Channel::new(|_| Ok(())));
        let (restart, _) = SessionSpawnReservation::for_restart(&sessions, id, Some(old), None).unwrap();
        assert!(SessionSpawnReservation::for_restart(&sessions, id, Some(old), None).is_none());
        assert!(try_reserve_session_spawn(&sessions, id).is_none());
        assert!(restart.release_for_spawn());
        assert!(SessionSpawnReservation::try_new(&sessions, id, Some(old)).is_err());

        let replacement = try_reserve_session_spawn(&sessions, id).unwrap();
        assert!(SessionSpawnReservation::for_restart(&sessions, id, Some(replacement), None).is_none());
        with_existing_session_runtime(&sessions, id, |runtime| {
            runtime.is_spawning = false;
            runtime.writer = Some(Box::new(std::io::sink()));
            runtime.last_status.state = TerminalLifecycleState::Ready;
        }).unwrap();
        let replacement_generation = attach_subscriber(&sessions, id, Channel::new(|_| Ok(())));
        assert_ne!(stale_generation, replacement_generation);
        detach_subscriber(&sessions, id, stale_generation);
        assert_eq!(
            with_existing_session_runtime(&sessions, id, |runtime| runtime.output_subscribers.len()),
            Some(1)
        );
        assert!(SessionSpawnReservation::for_restart(&sessions, id, Some(old), None).is_none());
        assert!(SessionSpawnReservation::for_restart(&sessions, id, Some(replacement), None).is_none());
        assert!(finish_in_process_session(&sessions, old, &exited).is_none());

        finish_in_process_session(&sessions, replacement, &exited).unwrap();
        assert!(SessionSpawnReservation::for_restart(&sessions, id, Some(old), None).is_none());
        assert!(SessionSpawnReservation::for_restart(&sessions, id, Some(replacement), None).is_some());
    }

    #[test]
    fn restart_guard_does_not_spawn_after_the_pane_is_closed() {
        let sessions = make_spawn_sessions();
        let id = "closed-during-restart";
        let (restart, _) = SessionSpawnReservation::for_restart(&sessions, id, Some(Uuid::nil()), None).unwrap();
        remove_session_runtime(&sessions, id);
        assert!(!restart.release_for_spawn());
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_keeps_reconciliation_daemon_only() {
        let sessions = make_spawn_sessions();
        let state = AppStateStore::default();
        let session_id = state.active_terminal_session_id().unwrap().0;
        let id = session_id.as_str();
        let plan = state.pty_hydration_plan_for_session(id).unwrap();
        with_session_runtime(&sessions, id, || SessionRuntime::new(id), |runtime| {
            runtime.persistent = true;
        });
        let (mut restart, _) = SessionSpawnReservation::for_restart(&sessions, id, None, Some((&plan.workspace, None))).unwrap();
        restart.remove_on_drop = false;
        drop(restart);
        assert!(try_reserve_session_spawn(&sessions, id).is_none());
        {
            let _attempt = SessionSpawnReservation::try_new(&sessions, id, None).unwrap();
        }
        assert!(try_reserve_session_spawn(&sessions, id).is_none());
        assert!(SessionSpawnReservation::try_new(&sessions, id, None).is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restart_guard_keeps_the_original_ssh_destination_for_cleanup() {
        let sessions = make_spawn_sessions();
        let state = AppStateStore::default();
        let id = state.active_terminal_session_id().unwrap().0;
        let mut plan = state.pty_hydration_plan_for_session(&id).unwrap();
        plan.workspace.host_id = Some(42);
        let client = crate::pty_daemon::PtyDaemonClient::new_for_test_arc_identity().await;
        client.set_ssh_target("original.example");
        with_session_runtime(&sessions, &id, || SessionRuntime::new(&id), |runtime| {
            runtime.persistent = true;
            runtime.daemon_client = Some(client);
        });

        let (restart, _) = SessionSpawnReservation::for_restart(
            &sessions, &id, None, Some((&plan.workspace, Some("updated.example".into()))),
        ).unwrap();
        let route = &restart.reconciliation.as_ref().unwrap().route;
        assert_eq!(route.workspace_id, plan.workspace.workspace_id);
        assert_eq!(route.ssh_target.as_deref(), Some("original.example"));
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_preserves_daemon_shell_ownership_on_close_failure() {
        let sessions = make_spawn_sessions();
        let id = "daemon-close-failure";
        let token = try_reserve_session_spawn(&sessions, id).unwrap();
        with_existing_session_runtime(&sessions, id, |runtime| {
            runtime.is_spawning = false;
            runtime.persistent = true;
            runtime.writer = Some(Box::new(std::io::sink()));
            runtime.last_status.state = TerminalLifecycleState::Failed;
        }).unwrap();
        let leaving = attach_subscriber(&sessions, id, Channel::new(|_| Ok(())));
        let staying = attach_subscriber(&sessions, id, Channel::new(|_| Ok(())));
        set_pty_flow_paused(&sessions, id, Some(leaving), true);
        set_pty_flow_paused(&sessions, id, Some(staying), true);

        let (mut restart, old) = SessionSpawnReservation::for_restart(&sessions, id, Some(token), None).unwrap();
        let old = old.unwrap();
        assert!(old.output_subscribers.is_empty());
        with_existing_session_runtime(&sessions, id, |runtime| {
            assert_eq!(runtime.output_subscribers.len(), 2);
            assert!(runtime.flow_paused.load(Ordering::Relaxed));
        }).unwrap();

        detach_subscriber(&sessions, id, leaving);
        let joining = attach_subscriber(&sessions, id, Channel::new(|_| Ok(())));
        assert!(restart.restore_after_failed_close(old));
        with_existing_session_runtime(&sessions, id, |runtime| {
            let subscribers: Vec<_> = runtime.output_subscribers.iter()
                .map(|subscriber| (subscriber.generation, subscriber.flow_paused))
                .collect();
            assert_eq!(subscribers, [(staying, true), (joining, false)]);
            assert!(!runtime.flow_paused.load(Ordering::Relaxed));
        }).unwrap();

        let (_, original) = SessionSpawnReservation::for_restart(&sessions, id, Some(token), None).unwrap();
        assert!(original.unwrap().persistent);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_reconnects_to_a_surviving_daemon_shell() {
        const TEST: &str = "terminal::tests::restart_guard_reconnects_to_a_surviving_daemon_shell";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::Resume);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_respects_a_pane_close_during_daemon_attach() {
        const TEST: &str = "terminal::tests::restart_guard_respects_a_pane_close_during_daemon_attach";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::CloseOnAttach);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_respects_a_pane_close_during_daemon_spawn() {
        const TEST: &str = "terminal::tests::restart_guard_respects_a_pane_close_during_daemon_spawn";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::CloseOnSpawn);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_a_new_terminal_before_spawn_reply_retires_its_shell() {
        const TEST: &str = "terminal::tests::closing_a_new_terminal_before_spawn_reply_retires_its_shell";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_initial_daemon_spawn(InitialSpawnCase::CloseBeforeReply).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn initial_daemon_spawn_stops_when_ownership_cannot_be_persisted() {
        const TEST: &str = "terminal::tests::initial_daemon_spawn_stops_when_ownership_cannot_be_persisted";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_initial_daemon_spawn(InitialSpawnCase::RejectOwnershipInsert).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn legacy_daemon_keeps_existing_shell_and_new_local_terminal() {
        const TEST: &str = "terminal::tests::legacy_daemon_keeps_existing_shell_and_new_local_terminal";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_initial_daemon_spawn(InitialSpawnCase::WithoutPreparedSpawn { guarded_shells: false }).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn guarded_daemon_without_permits_keeps_existing_shell_and_new_local_terminal() {
        const TEST: &str = "terminal::tests::guarded_daemon_without_permits_keeps_existing_shell_and_new_local_terminal";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_initial_daemon_spawn(InitialSpawnCase::WithoutPreparedSpawn { guarded_shells: true }).await;
    }

    #[cfg(unix)]
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum InitialSpawnCase {
        CloseBeforeReply,
        RejectOwnershipInsert,
        WithoutPreparedSpawn { guarded_shells: bool },
    }

    #[cfg(unix)]
    mod daemon_fixture {
        use super::*;
        use crate::pty_daemon::protocol::{ClientRequest, DaemonSessionInfo, ServerResponse};
        use tokio::io::{BufReader, Lines};
        use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

        type FixtureLines = Lines<BufReader<OwnedReadHalf>>;

        pub(super) async fn request(lines: &mut FixtureLines) -> ClientRequest {
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap()
        }

        pub(super) async fn attach_fixture_shell(
            lines: &mut FixtureLines,
            write: &mut OwnedWriteHalf,
            listed: &[DaemonSessionInfo],
        ) -> (String, u64) {
            let (request_id, session_id, shell_id) = match request(lines).await {
                ClientRequest::AttachOwned { request_id, session_id, shell_id } => {
                    (request_id, session_id, Some(shell_id))
                }
                ClientRequest::Attach { request_id, session_id } => {
                    (request_id, session_id, None)
                }
                other => panic!("expected an attachment to the existing shell: {other:?}"),
            };
            let shell = listed.iter().find(|shell| shell.session_id == session_id)
                .expect("the app should attach only to a listed terminal");
            assert_eq!(shell_id, shell.shell_id);
            send_daemon_fixture_response(write, ServerResponse::Attached {
                request_id,
                session_id: session_id.clone(),
            }).await;
            (session_id, request_id)
        }

        pub(super) async fn wait_for_fixture_terminal(
            sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
            session_id: &str,
        ) -> Uuid {
            loop {
                if let Some(token) = with_existing_session_runtime(sessions, session_id, |runtime| {
                    match runtime.last_status.state {
                        TerminalLifecycleState::Ready => Some(runtime.restart_token),
                        TerminalLifecycleState::Failed => panic!(
                            "terminal {session_id} failed to start: {:?}", runtime.last_status.message
                        ),
                        _ => None,
                    }
                }).flatten() {
                    return token;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }

        pub(super) fn assert_in_process_fixture_shell(sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>, session_id: &str) {
            assert_eq!(with_existing_session_runtime(sessions, session_id, |runtime| {
                !runtime.persistent && runtime.master.is_some() && runtime.child_pid.is_some()
            }), Some(true), "terminal {session_id} should have an in-process PTY");
        }

        pub(super) async fn assert_fixture_shell_accepts_input(
            lines: &mut FixtureLines,
            write: &mut OwnedWriteHalf,
            sessions: &Arc<Mutex<HashMap<String, SessionRuntime>>>,
            session_id: &str,
        ) {
            let ack = queue_pty_input(sessions, session_id, b"still attached").unwrap().unwrap();
            let write_request = request(lines).await;
            let ClientRequest::Write { request_id, session_id: target, .. } = write_request else {
                panic!("expected input on the daemon connection: {write_request:?}");
            };
            assert_eq!(target, session_id);
            send_daemon_fixture_response(write, ServerResponse::Written { request_id }).await;
            ack.await.unwrap().unwrap();
        }
    }

    #[cfg(unix)]
    async fn assert_initial_daemon_spawn(case: InitialSpawnCase) {
        use self::daemon_fixture::*;
        use crate::database::DatabaseStore;
        use crate::pty_daemon::manifest::{write_manifest, DaemonManifest};
        use crate::pty_daemon::protocol::{ClientRequest, DaemonSessionInfo, ServerResponse, PROTOCOL_VERSION};
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::net::UnixListener;

        tokio::time::timeout(Duration::from_secs(10), async {
            let root = crate::test_isolation::isolated_root().unwrap();
            let socket_path = root.join("initial-spawn.sock");
            let listener = UnixListener::bind(&socket_path).unwrap();
            let daemon_pid = std::process::id();
            let (guarded_shells, prepared_spawn) = match case {
                InitialSpawnCase::WithoutPreparedSpawn { guarded_shells } => (guarded_shells, false),
                _ => (true, true),
            };
            let version = if prepared_spawn { env!("CARGO_PKG_VERSION") } else { "0.0.0" }.to_owned();
            write_manifest(&DaemonManifest {
                pid: daemon_pid,
                socket_path,
                daemon_version: version.clone(),
                protocol_version: PROTOCOL_VERSION,
                started_at: 0,
            }).unwrap();

            let app = tauri::test::mock_app();
            app.manage(PtyState::default());
            let initial_layout = AppStateStore::default();
            let original = initial_layout.active_terminal_session_id().unwrap().0;
            let plan = initial_layout.pty_hydration_plan_for_session(&original).unwrap();
            let pane_id = plan.sessions[0].pane_id.clone().unwrap();
            let saved_session = if prepared_spawn {
                app.manage(initial_layout);
                None
            } else {
                let saved_session = initial_layout.split_pane(&pane_id, state::SplitDirection::Horizontal).unwrap().0;
                state::flush_persisted_state(&initial_layout).unwrap();
                let restored = AppStateStore::default();
                restored.replace_snapshot(state::load_persisted_state().unwrap());
                app.manage(restored);
                Some(saved_session)
            };
            let db_path = root.join("close.sqlite");
            let database = DatabaseStore::test_file(&db_path);
            if case == InitialSpawnCase::RejectOwnershipInsert {
                rusqlite::Connection::open(&db_path).unwrap().execute_batch(
                    "CREATE TRIGGER fail_shell_ownership BEFORE INSERT ON daemon_shell_ownership
                     BEGIN SELECT RAISE(ABORT, 'fixture rejected shell ownership'); END;",
                ).unwrap();
            }
            app.manage(database);
            let layout = app.state::<AppStateStore>();
            let new_session = if let Some(saved_session) = saved_session {
                spawn_pty_for_session(app.handle().clone(), saved_session.clone());
                saved_session
            } else {
                crate::commands::workspace::split_pane_impl(
                    app.handle().clone(), &layout, pane_id.clone(), "horizontal".to_owned(),
                ).unwrap()
            };

            let (socket, _) = listener.accept().await.unwrap();
            let (read, mut write) = socket.into_split();
            let mut lines = BufReader::new(read).lines();
            let ClientRequest::Hello { request_id } = request(&mut lines).await else {
                panic!("expected the initial daemon handshake");
            };
            send_daemon_fixture_response(&mut write, ServerResponse::Hello {
                request_id,
                protocol_version: PROTOCOL_VERSION,
                daemon_pid,
                daemon_version: version.clone(),
                host_claude_plugin: false,
                guarded_shells,
                prepared_spawn,
            }).await;
            let ClientRequest::List { request_id } = request(&mut lines).await else {
                panic!("expected a lookup for an existing shell");
            };
            send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                request_id,
                sessions: Vec::new(),
            }).await;

            let db = app.state::<DatabaseStore>();
            let expected_failure = match case {
                InitialSpawnCase::CloseBeforeReply => None,
                InitialSpawnCase::RejectOwnershipInsert => Some("fixture rejected shell ownership"),
                InitialSpawnCase::WithoutPreparedSpawn { .. } => Some("update the terminal daemon on its host"),
            };
            if let Some(expected_failure) = expected_failure {
                let terminal = app.state::<PtyState>();
                let failure = async {
                    loop {
                        let message = with_existing_session_runtime(&terminal.sessions, &new_session, |runtime| {
                            matches!(runtime.last_status.state, TerminalLifecycleState::Failed).then(|| {
                                assert!(!runtime.is_spawning, "pane must be able to retry");
                                assert!(runtime.writer.is_none(), "no shell should have started");
                                runtime.last_status.message.clone().unwrap()
                            })
                        }).flatten();
                        if let Some(message) = message {
                            break message;
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                };
                tokio::pin!(failure);
                let message = tokio::select! {
                    biased;
                    line = lines.next_line() => {
                        let line = line.unwrap();
                        assert!(line.is_none(), "rejected startup sent a daemon request: {line:?}");
                        failure.await
                    }
                    message = &mut failure => message,
                };
                assert!(message.contains(expected_failure), "{message}");
                assert!(layout.pty_hydration_plan_for_session(&new_session).is_some());
                assert!(db.daemon_shell_ownership().unwrap().is_empty());
                assert!(db.pending_daemon_closes().unwrap().is_empty());
                if !prepared_spawn {
                    let fallback = close_terminal_session(
                        app.handle().clone(), new_session.clone(), None,
                    ).await.unwrap();
                    assert_eq!(fallback, original);
                    assert!(layout.pty_hydration_plan_for_session(&new_session).is_none());
                    assert!(db.pending_daemon_closes().unwrap().is_empty());

                    spawn_pty_for_session(app.handle().clone(), original.clone());
                    let list = request(&mut lines).await;
                    let ClientRequest::List { request_id } = list else {
                        panic!("expected an inventory lookup for the existing pane: {list:?}");
                    };
                    let existing = DaemonSessionInfo {
                        session_id: original.clone(),
                        shell_id: guarded_shells.then(Uuid::new_v4),
                        workspace_id: plan.workspace.workspace_id.clone(),
                        pid: 4242,
                        argv: vec!["sh".into()],
                        cwd: "/".into(),
                        rows: 24,
                        cols: 80,
                        created_at: 0,
                    };
                    send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                        request_id,
                        sessions: vec![existing.clone()],
                    }).await;
                    attach_fixture_shell(&mut lines, &mut write, std::slice::from_ref(&existing)).await;
                    let original_restart_token = wait_for_fixture_terminal(&terminal.sessions, &original).await;

                    let local = crate::commands::workspace::split_pane_impl(
                        app.handle().clone(), &layout, pane_id, "horizontal".to_owned(),
                    ).unwrap();
                    let local_ready = wait_for_fixture_terminal(&terminal.sessions, &local);
                    tokio::pin!(local_ready);
                    let mut listed = false;
                    loop {
                        tokio::select! {
                            biased;
                            line = lines.next_line() => {
                                let line = line.unwrap().expect("the original daemon connection should stay open");
                                match serde_json::from_str::<ClientRequest>(&line).unwrap() {
                                    ClientRequest::List { request_id } if !listed => {
                                        listed = true;
                                        send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                                            request_id, sessions: vec![existing.clone()],
                                        }).await;
                                    }
                                    other => panic!("fresh local startup should send no daemon spawn: {other:?}"),
                                }
                            }
                            _ = &mut local_ready => break,
                        }
                    }
                    assert_in_process_fixture_shell(&terminal.sessions, &local);
                    assert_eq!(with_existing_session_runtime(&terminal.sessions, &original, |runtime| {
                        (runtime.persistent, runtime.restart_token, runtime.daemon_shell_id, runtime.child_pid)
                    }), Some((true, original_restart_token, existing.shell_id, Some(existing.pid))));
                    assert_fixture_shell_accepts_input(&mut lines, &mut write, &terminal.sessions, &original).await;

                    state::flush_persisted_state(&layout).unwrap();
                    terminate_pty_session(app.handle(), &terminal.sessions, &local);
                    let old_client = remove_session_runtime(&terminal.sessions, &original).unwrap()
                        .daemon_client.clone().unwrap();
                    drop(lines);
                    drop(write);
                    while !old_client.is_closed() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }

                    let restored = AppStateStore::default();
                    restored.replace_snapshot(state::load_persisted_state().unwrap());
                    let plan = restored.pty_hydration_plan_for_session(&local).unwrap();
                    assert!(!plan.sessions[0].daemon_unused, "layout must supply no in-memory proof");
                    let relaunched = tauri::test::mock_app();
                    relaunched.manage(PtyState::default());
                    relaunched.manage(restored);
                    relaunched.manage(DatabaseStore::test_file(&db_path));
                    spawn_missing_ptys(relaunched.handle().clone());

                    let (socket, _) = listener.accept().await.unwrap();
                    let (read, mut write) = socket.into_split();
                    let mut lines = BufReader::new(read).lines();
                    let ClientRequest::Hello { request_id } = request(&mut lines).await else {
                        panic!("expected the relaunched app to adopt the older daemon");
                    };
                    send_daemon_fixture_response(&mut write, ServerResponse::Hello {
                        request_id,
                        protocol_version: PROTOCOL_VERSION,
                        daemon_pid,
                        daemon_version: version,
                        host_claude_plugin: false,
                        guarded_shells,
                        prepared_spawn,
                    }).await;
                    let ClientRequest::List { request_id } = request(&mut lines).await else {
                        panic!("expected one inventory lookup for the restored workspace");
                    };
                    send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                        request_id,
                        sessions: vec![existing.clone()],
                    }).await;
                    attach_fixture_shell(&mut lines, &mut write, std::slice::from_ref(&existing)).await;

                    let terminal = relaunched.state::<PtyState>();
                    let ready = async {
                        tokio::join!(
                            wait_for_fixture_terminal(&terminal.sessions, &original),
                            wait_for_fixture_terminal(&terminal.sessions, &local),
                        );
                    };
                    tokio::select! {
                        biased;
                        line = lines.next_line() => {
                            panic!("restoring the fallback pane should send no daemon spawn: {:?}", line.unwrap());
                        }
                        () = ready => {}
                    }
                    assert_in_process_fixture_shell(&terminal.sessions, &local);
                    assert_eq!(with_existing_session_runtime(&terminal.sessions, &original, |runtime| {
                        (runtime.persistent, runtime.daemon_shell_id, runtime.child_pid)
                    }), Some((true, existing.shell_id, Some(existing.pid))));
                    assert_fixture_shell_accepts_input(&mut lines, &mut write, &terminal.sessions, &original).await;
                    terminate_pty_session(relaunched.handle(), &terminal.sessions, &local);
                }
                return;
            }

            let prepared = request(&mut lines).await;
            let ClientRequest::PrepareOwnedSpawn { request_id, session_id, shell_id } = prepared else {
                panic!("expected a revocable permit for the new pane: {prepared:?}");
            };
            assert_eq!(session_id, new_session);
            assert!(!shell_id.is_nil());
            let ownership = db.daemon_shell_ownership().unwrap();
            assert_eq!(ownership.len(), 1);
            assert_eq!(ownership[0].route.workspace_id, plan.workspace.workspace_id);
            assert_eq!(ownership[0].session_id, new_session);
            assert_eq!(ownership[0].shell_id, shell_id);
            send_daemon_fixture_response(&mut write, ServerResponse::SpawnPrepared { request_id }).await;

            let ClientRequest::SpawnOwned { request_id, session_id, shell_id: spawning, .. } = request(&mut lines).await else {
                panic!("expected a spawn using the prepared permit");
            };
            assert_eq!(session_id, new_session);
            assert_eq!(spawning, shell_id);
            let fallback = close_terminal_session_sync(
                app.handle().clone(), app.state(), app.state(), new_session.clone(), None,
            ).unwrap();
            assert_eq!(fallback, original);
            assert!(db.daemon_shell_ownership().unwrap().is_empty());
            assert_eq!(db.pending_daemon_closes().unwrap(), ownership);
            send_daemon_fixture_response(&mut write, ServerResponse::Spawned {
                request_id,
                session_id,
                pid: 4242,
            }).await;

            let close = request(&mut lines).await;
            let ClientRequest::CloseOwned { request_id, session_id, shell_id: closing } = close else {
                panic!("expected guarded close instead of attaching the removed pane: {close:?}");
            };
            assert_eq!(session_id, new_session);
            assert_eq!(closing, shell_id);
            send_daemon_fixture_response(&mut write, ServerResponse::Closed {
                request_id,
                attachment_id: None,
            }).await;
            while !db.pending_daemon_closes().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(layout.pty_hydration_plan_for_session(&new_session).is_none());
            let terminals = app.state::<PtyState>();
            assert!(with_existing_session_runtime(&terminals.sessions, &new_session, |_| ()).is_none());
        }).await.expect("initial daemon spawn fixture did not finish within the test deadline");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn legacy_daemon_restarts_inherited_shell_locally_after_close_and_detach() {
        const TEST: &str = "terminal::tests::legacy_daemon_restarts_inherited_shell_locally_after_close_and_detach";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::Tokenless).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn legacy_daemon_restarts_inherited_shell_locally_when_detach_fails() {
        const TEST: &str = "terminal::tests::legacy_daemon_restarts_inherited_shell_locally_when_detach_fails";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::TokenlessDetachFailure).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn guarded_daemon_without_permits_restarts_inherited_shell_locally_after_close_owned() {
        const TEST: &str = "terminal::tests::guarded_daemon_without_permits_restarts_inherited_shell_locally_after_close_owned";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::Guarded).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn inherited_shell_restart_retries_failed_fallback_storage_without_daemon_requests() {
        const TEST: &str = "terminal::tests::inherited_shell_restart_retries_failed_fallback_storage_without_daemon_requests";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::GuardedStorageFailure).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn inherited_shell_restart_recovers_failed_fallback_storage_after_relaunch() {
        const TEST: &str = "terminal::tests::inherited_shell_restart_recovers_failed_fallback_storage_after_relaunch";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::GuardedStorageFailureRelaunch).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn tokenless_shell_restart_uses_saved_ack_after_relaunch() {
        const TEST: &str = "terminal::tests::tokenless_shell_restart_uses_saved_ack_after_relaunch";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::TokenlessStorageFailureRelaunch).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn tokenless_shell_restart_uses_fresh_successor_after_losing_ack() {
        const TEST: &str = "terminal::tests::tokenless_shell_restart_uses_fresh_successor_after_losing_ack";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::TokenlessAckFailureRelaunch).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn inherited_shell_restart_replays_unrecorded_ack_after_relaunch() {
        const TEST: &str = "terminal::tests::inherited_shell_restart_replays_unrecorded_ack_after_relaunch";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::GuardedAckFailureRelaunch).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn inherited_guarded_restart_replays_close_after_losing_reply() {
        const TEST: &str = "terminal::tests::inherited_guarded_restart_replays_close_after_losing_reply";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::GuardedLostCloseReply).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn inherited_tokenless_restart_reattaches_when_close_was_not_applied() {
        const TEST: &str = "terminal::tests::inherited_tokenless_restart_reattaches_when_close_was_not_applied";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_inherited_daemon_shell_restarts(InheritedRestartCase::TokenlessLostCloseBeforeApplication).await;
    }

    #[cfg(unix)]
    enum InheritedRestartCase {
        Tokenless,
        TokenlessDetachFailure,
        TokenlessStorageFailureRelaunch,
        TokenlessAckFailureRelaunch,
        TokenlessLostCloseBeforeApplication,
        Guarded,
        GuardedStorageFailure,
        GuardedStorageFailureRelaunch,
        GuardedAckFailureRelaunch,
        GuardedLostCloseReply,
    }

    #[cfg(unix)]
    async fn assert_inherited_daemon_shell_restarts(case: InheritedRestartCase) {
        use self::daemon_fixture::*;
        use crate::database::DatabaseStore;
        use crate::pty_daemon::manifest::{write_manifest, DaemonManifest};
        use crate::pty_daemon::protocol::{ClientRequest, DaemonSessionInfo, Frame, ServerEvent, ServerResponse, PROTOCOL_VERSION};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixListener;

        let guarded_shells = !matches!(case,
            InheritedRestartCase::Tokenless
                | InheritedRestartCase::TokenlessDetachFailure
                | InheritedRestartCase::TokenlessStorageFailureRelaunch
                | InheritedRestartCase::TokenlessAckFailureRelaunch
                | InheritedRestartCase::TokenlessLostCloseBeforeApplication
        );
        tokio::time::timeout(Duration::from_secs(10), async {
            let root = crate::test_isolation::isolated_root().unwrap();
            let layout = AppStateStore::default();
            let workspace_id = layout.active_workspace_id();
            let plan = layout.pty_hydration_plan_for_workspace(&workspace_id).unwrap();
            let restarting = plan.sessions[0].session_id.clone();
            let pane = plan.sessions[0].pane_id.as_deref().unwrap();
            let sibling = layout.split_pane(pane, state::SplitDirection::Horizontal).unwrap().0;
            state::flush_persisted_state(&layout).unwrap();
            let restored = AppStateStore::default();
            restored.replace_snapshot(state::load_persisted_state().unwrap());

            let app = tauri::test::mock_app();
            app.manage(restored);
            app.manage(PtyState::default());
            let db_path = root.join("legacy-restart.sqlite");
            app.manage(DatabaseStore::test_file(&db_path));
            let db = app.state::<DatabaseStore>();
            let terminal = app.state::<PtyState>();
            let sessions = &terminal.sessions;
            let inherited = |session_id: &str, pid| DaemonSessionInfo {
                session_id: session_id.to_owned(),
                shell_id: guarded_shells.then(Uuid::new_v4),
                workspace_id: workspace_id.clone(),
                pid,
                argv: vec!["sh".into()],
                cwd: "/".into(),
                rows: 24,
                cols: 80,
                created_at: 0,
            };
            let exited = inherited(&restarting, 4242);
            let surviving = inherited(&sibling, 4243);
            let existing = vec![exited.clone(), surviving.clone()];

            let socket_path = root.join("legacy-restart.sock");
            let listener = UnixListener::bind(&socket_path).unwrap();
            let daemon_pid = std::process::id();
            write_manifest(&DaemonManifest {
                pid: daemon_pid,
                socket_path: socket_path.clone(),
                daemon_version: "0.0.0".into(),
                protocol_version: PROTOCOL_VERSION,
                started_at: 0,
            }).unwrap();
            spawn_missing_ptys(app.handle().clone());
            let (socket, _) = listener.accept().await.unwrap();
            let (read, mut write) = socket.into_split();
            let mut lines = BufReader::new(read).lines();
            let ClientRequest::Hello { request_id } = request(&mut lines).await else {
                panic!("expected adoption of the inherited daemon");
            };
            send_daemon_fixture_response(&mut write, ServerResponse::Hello {
                request_id,
                protocol_version: PROTOCOL_VERSION,
                daemon_pid,
                daemon_version: "0.0.0".into(),
                host_claude_plugin: false,
                guarded_shells,
                prepared_spawn: false,
            }).await;
            let ClientRequest::List { request_id } = request(&mut lines).await else {
                panic!("expected inventory for both inherited terminals");
            };
            send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                request_id,
                sessions: existing.clone(),
            }).await;
            let first = attach_fixture_shell(&mut lines, &mut write, &existing).await;
            let second = attach_fixture_shell(&mut lines, &mut write, &existing).await;
            let attachments = HashMap::from([first, second]);
            assert_eq!(attachments.len(), 2);
            let (old_token, sibling_token) = tokio::join!(
                wait_for_fixture_terminal(sessions, &restarting),
                wait_for_fixture_terminal(sessions, &sibling),
            );
            assert!(!db.has_local_terminal_fallback(&workspace_id, &restarting).unwrap());

            let start_restart = |token: Uuid| {
                let app = app.handle().clone();
                let session_id = restarting.clone();
                tokio::spawn(async move {
                    restart_terminal_session(app.clone(), app.state(), session_id, Some(token.to_string())).await
                })
            };
            let sibling_socket = if matches!(
                case,
                InheritedRestartCase::GuardedLostCloseReply
                    | InheritedRestartCase::TokenlessLostCloseBeforeApplication
            ) {
                use crate::pty_daemon::PtyDaemonClient;
                let client = PtyDaemonClient::connect(&socket_path).await.unwrap();
                let (peer, _) = listener.accept().await.unwrap();
                let (read, mut write) = peer.into_split();
                let mut lines = BufReader::new(read).lines();
                let attach = {
                    let client = client.clone();
                    let sibling = sibling.clone();
                    let shell_id = surviving.shell_id;
                    tokio::spawn(async move {
                        client.hello().await.unwrap();
                        match shell_id {
                            Some(shell_id) => client.attach_owned(sibling, shell_id).await.unwrap(),
                            None => client.attach(sibling).await.unwrap(),
                        }
                    })
                };
                let ClientRequest::Hello { request_id } = request(&mut lines).await else {
                    panic!("expected the sibling observer's handshake");
                };
                send_daemon_fixture_response(&mut write, ServerResponse::Hello {
                    request_id,
                    protocol_version: PROTOCOL_VERSION,
                    daemon_pid,
                    daemon_version: "0.0.0".into(),
                    host_claude_plugin: false,
                    guarded_shells,
                    prepared_spawn: false,
                }).await;
                attach_fixture_shell(&mut lines, &mut write, std::slice::from_ref(&surviving)).await;
                let output = attach.await.unwrap();
                let writer = daemon_backed::DaemonWriter::new(client.clone(), sibling.clone());
                with_existing_session_runtime(sessions, &sibling, |runtime| {
                    runtime.writer = Some(Box::new(writer.clone()));
                    runtime.daemon_writer = Some(writer);
                    runtime.daemon_client = Some(client);
                }).unwrap();
                Some((lines, write, output))
            } else {
                None
            };

            if matches!(case, InheritedRestartCase::TokenlessLostCloseBeforeApplication) {
                drop(lines);
                drop(write);
                while !matches!(
                    get_terminal_status(app.state(), app.state(), Some(restarting.clone())).unwrap().status.state,
                    TerminalLifecycleState::Exited,
                ) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let restart = start_restart(old_token);
                let (socket, _) = listener.accept().await.unwrap();
                let (read, next_write) = socket.into_split();
                let mut lines = BufReader::new(read).lines();
                let mut write = next_write;
                let ClientRequest::Hello { request_id } = request(&mut lines).await else {
                    panic!("expected the app to reconnect to the legacy daemon");
                };
                let pending = db.pending_local_terminal_restart(&workspace_id, &restarting).unwrap().unwrap();
                assert!(pending.shell_id.is_none() && !pending.acknowledged);
                send_daemon_fixture_response(&mut write, ServerResponse::Hello {
                    request_id,
                    protocol_version: PROTOCOL_VERSION,
                    daemon_pid,
                    daemon_version: "0.0.0".into(),
                    host_claude_plugin: false,
                    guarded_shells: false,
                    prepared_spawn: false,
                }).await;
                let ClientRequest::List { request_id } = request(&mut lines).await else {
                    panic!("expected to inspect the surviving terminals");
                };
                send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                    request_id,
                    sessions: existing,
                }).await;
                attach_fixture_shell(&mut lines, &mut write, std::slice::from_ref(&exited)).await;
                assert!(!restart.await.unwrap().unwrap(), "reattaching must not report a new shell");
                let reattached_token = wait_for_fixture_terminal(sessions, &restarting).await;
                assert_ne!(reattached_token, old_token);
                assert_eq!(with_existing_session_runtime(sessions, &restarting, |runtime| {
                    (runtime.persistent, runtime.child_pid)
                }), Some((true, Some(exited.pid))));
                assert_eq!(db.pending_local_terminal_restart(&workspace_id, &restarting).unwrap(), Some(pending));
                assert!(!db.has_local_terminal_fallback(&workspace_id, &restarting).unwrap());
                assert_fixture_shell_accepts_input(&mut lines, &mut write, sessions, &restarting).await;

                let (mut sibling_lines, mut sibling_write, _output) = sibling_socket.unwrap();
                assert_eq!(wait_for_fixture_terminal(sessions, &sibling).await, sibling_token);
                assert_fixture_shell_accepts_input(&mut sibling_lines, &mut sibling_write, sessions, &sibling).await;
                return;
            }

            let attachment_id = guarded_shells.then(|| attachments[&restarting]);
            let mut frame = serde_json::to_vec(&Frame::Event(ServerEvent::Exited {
                session_id: restarting.clone(),
                attachment_id,
                exit_code: 0,
            })).unwrap();
            frame.push(b'\n');
            write.write_all(&frame).await.unwrap();
            while !matches!(
                get_terminal_status(app.state(), app.state(), Some(restarting.clone())).unwrap().status.state,
                TerminalLifecycleState::Exited,
            ) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }

            let fault = match case {
                InheritedRestartCase::GuardedStorageFailure
                | InheritedRestartCase::GuardedStorageFailureRelaunch
                | InheritedRestartCase::TokenlessStorageFailureRelaunch => Some((
                    "CREATE TRIGGER reject_restart_storage BEFORE INSERT ON local_terminal_fallbacks
                     BEGIN SELECT RAISE(ABORT, 'fixture could not store fallback'); END;",
                    "fixture could not store fallback",
                )),
                InheritedRestartCase::GuardedAckFailureRelaunch | InheritedRestartCase::TokenlessAckFailureRelaunch => Some((
                    "CREATE TRIGGER reject_restart_storage BEFORE UPDATE OF acknowledged ON pending_local_terminal_restarts
                     BEGIN SELECT RAISE(ABORT, 'fixture could not record retirement'); END;",
                    "fixture could not record retirement",
                )),
                _ => None,
            }.map(|(trigger, expected_error)| {
                let fault = rusqlite::Connection::open(&db_path).unwrap();
                fault.execute_batch(trigger).unwrap();
                (fault, expected_error)
            });
            let restart = start_restart(old_token);
            let (request_id, closed_session, closed_shell) = match request(&mut lines).await {
                ClientRequest::Close { request_id, session_id } => (request_id, session_id, None),
                ClientRequest::CloseOwned { request_id, session_id, shell_id } => (request_id, session_id, Some(shell_id)),
                other => panic!("expected retirement of the observed shell: {other:?}"),
            };
            assert_eq!(closed_session, restarting);
            assert_eq!(closed_shell, exited.shell_id);
            if matches!(case, InheritedRestartCase::GuardedLostCloseReply) {
                let pending = db.pending_local_terminal_restart(&workspace_id, &restarting).unwrap().unwrap();
                assert_eq!(pending.shell_id, exited.shell_id);
                assert!(!pending.acknowledged);
                drop(lines);
                drop(write);
                let (socket, _) = listener.accept().await.unwrap();
                let (read, next_write) = socket.into_split();
                lines = BufReader::new(read).lines();
                write = next_write;
                let ClientRequest::Hello { request_id } = request(&mut lines).await else {
                    panic!("expected the original app to reconnect");
                };
                send_daemon_fixture_response(&mut write, ServerResponse::Hello {
                    request_id,
                    protocol_version: PROTOCOL_VERSION,
                    daemon_pid,
                    daemon_version: "0.0.0".into(),
                    host_claude_plugin: false,
                    guarded_shells: true,
                    prepared_spawn: false,
                }).await;
                let ClientRequest::List { request_id } = request(&mut lines).await else {
                    panic!("expected reconnect inventory after losing the close reply");
                };
                send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                    request_id,
                    sessions: vec![surviving.clone()],
                }).await;
                let replayed = request(&mut lines).await;
                let ClientRequest::CloseOwned { request_id, session_id, shell_id } = replayed else {
                    panic!("expected replay of the guarded close, received {replayed:?}");
                };
                assert_eq!(session_id, restarting);
                assert_eq!(Some(shell_id), exited.shell_id);
                send_daemon_fixture_response(&mut write, ServerResponse::Closed {
                    request_id, attachment_id: None,
                }).await;
            } else {
                send_daemon_fixture_response(&mut write, ServerResponse::Closed { request_id, attachment_id }).await;
            }
            if !guarded_shells {
                let ClientRequest::Detach { request_id, session_id } = request(&mut lines).await else {
                    panic!("expected the tokenless shell to detach after Close");
                };
                assert_eq!(session_id, restarting);
                let response = if matches!(case, InheritedRestartCase::TokenlessDetachFailure) {
                    ServerResponse::Error { request_id, message: "fixture rejected detach".into() }
                } else {
                    ServerResponse::Detached { request_id, session_id }
                };
                send_daemon_fixture_response(&mut write, response).await;
            }

            let restart = if let Some((fault, expected_error)) = fault {
                let error = tokio::select! {
                    biased;
                    line = lines.next_line() => {
                        panic!("failed fallback storage should send no daemon request: {:?}", line.unwrap());
                    }
                    result = restart => result.unwrap().unwrap_err(),
                };
                assert!(error.contains(expected_error), "{error}");
                let failed = get_terminal_status(app.state(), app.state(), Some(restarting.clone())).unwrap();
                assert!(matches!(failed.status.state, TerminalLifecycleState::Failed));
                assert_eq!(failed.status.message.as_deref(), Some(error.as_str()));
                let failed_token = Uuid::parse_str(&failed.restart_token).unwrap();
                assert_ne!(failed_token, old_token);
                assert!(!db.has_local_terminal_fallback(&workspace_id, &restarting).unwrap());
                let ownership = db.daemon_shell_ownership().unwrap();
                if let Some(shell_id) = exited.shell_id {
                    assert!(ownership.iter().any(|owner| {
                        owner.session_id == restarting && owner.shell_id == shell_id
                    }), "a failed transition must roll back the daemon ownership deletion");
                } else {
                    assert!(ownership.is_empty());
                }

                fault.execute_batch("DROP TRIGGER reject_restart_storage").unwrap();
                if matches!(case,
                    InheritedRestartCase::GuardedStorageFailureRelaunch
                        | InheritedRestartCase::GuardedAckFailureRelaunch
                        | InheritedRestartCase::TokenlessStorageFailureRelaunch
                        | InheritedRestartCase::TokenlessAckFailureRelaunch
                ) {
                    let replay_close = matches!(case, InheritedRestartCase::GuardedAckFailureRelaunch);
                    let use_successor = matches!(case, InheritedRestartCase::TokenlessAckFailureRelaunch);
                    let pending = db.pending_local_terminal_restart(&workspace_id, &restarting).unwrap().unwrap();
                    assert_eq!(pending.shell_id, exited.shell_id);
                    assert_eq!(pending.acknowledged, !replay_close && !use_successor);
                    let local_session = if use_successor {
                        assert!(!pending.replacement_active);
                        let replacement = format!("session-{}", pending.replacement_id.unwrap().simple());
                        assert_ne!(replacement, restarting);
                        replacement
                    } else {
                        restarting.clone()
                    };
                    drop(fault);
                    state::flush_persisted_state(&app.state::<AppStateStore>()).unwrap();
                    drop(remove_session_runtime(sessions, &restarting));
                    let client = remove_session_runtime(sessions, &sibling).unwrap().daemon_client.clone().unwrap();
                    drop(lines);
                    drop(write);
                    while !client.is_closed() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    assert_restored_daemon_restart(
                        &listener, &db_path, &exited, &surviving, &local_session, replay_close,
                    ).await;
                    return;
                }
                start_restart(failed_token)
            } else {
                restart
            };
            let restarted = async {
                assert!(restart.await.unwrap().unwrap());
                wait_for_fixture_terminal(sessions, &restarting).await
            };
            let replacement_token = tokio::select! {
                biased;
                line = lines.next_line() => {
                    panic!("local restart should make no additional daemon request: {:?}", line.unwrap());
                }
                token = restarted => token,
            };
            assert_ne!(replacement_token, old_token);
            assert_in_process_fixture_shell(sessions, &restarting);
            assert!(db.has_local_terminal_fallback(&workspace_id, &restarting).unwrap());
            assert!(!db.has_local_terminal_fallback(&workspace_id, &sibling).unwrap());
            let ownership = db.daemon_shell_ownership().unwrap();
            if guarded_shells {
                assert_eq!(ownership.len(), 1);
                assert_eq!(ownership[0].session_id, sibling);
                assert_eq!(Some(ownership[0].shell_id), surviving.shell_id);
            } else {
                assert!(ownership.is_empty());
            }
            assert_eq!(with_existing_session_runtime(sessions, &sibling, |runtime| {
                assert!(matches!(runtime.last_status.state, TerminalLifecycleState::Ready));
                (runtime.persistent, runtime.restart_token, runtime.daemon_shell_id, runtime.child_pid)
            }), Some((true, sibling_token, surviving.shell_id, Some(surviving.pid))));
            if let Some((mut lines, mut write, _output)) = sibling_socket {
                assert_fixture_shell_accepts_input(&mut lines, &mut write, sessions, &sibling).await;
            } else {
                assert_fixture_shell_accepts_input(&mut lines, &mut write, sessions, &sibling).await;
            }
            terminate_pty_session(app.handle(), sessions, &restarting);
        }).await.expect("an inherited local shell should restart without disturbing its sibling");
    }

    #[cfg(unix)]
    async fn assert_restored_daemon_restart(
        listener: &tokio::net::UnixListener,
        db_path: &std::path::Path,
        retired: &crate::pty_daemon::protocol::DaemonSessionInfo,
        surviving: &crate::pty_daemon::protocol::DaemonSessionInfo,
        local_session: &str,
        replay_close: bool,
    ) {
        use self::daemon_fixture::*;
        use crate::database::DatabaseStore;
        use crate::pty_daemon::protocol::{ClientRequest, ServerResponse, PROTOCOL_VERSION};
        use tokio::io::{AsyncBufReadExt, BufReader};

        let restored = AppStateStore::default();
        restored.replace_snapshot(state::load_persisted_state().unwrap());
        let saved = restored.pty_hydration_plan_for_session(&retired.session_id).unwrap();
        let saved_pane = &saved.sessions[0].pane_id;
        const RESUME_COMMAND: &str = "/bin/sh ./resume-fixture";
        const SAVED_RUN_ID: &str = "fixture-agent-run";
        let resume_probe = (local_session != retired.session_id).then(|| {
            let directory = db_path.parent().unwrap().join("previous-agent-cwd");
            std::fs::create_dir(&directory).unwrap();
            let directory = directory.canonicalize().unwrap();
            assert_ne!(directory.to_str().unwrap(), saved.sessions[0].cwd);
            std::fs::write(directory.join("resume-fixture"),
                r#"printf '%s\n' "$PWD" "$CODEMUX_SESSION_ID" "$CODEMUX_PANE_ID" "$@" > resume.tmp
/bin/mv resume.tmp resume.report
"#,
            ).unwrap();
            assert!(restored.update_terminal_session_command(&retired.session_id, RESUME_COMMAND.into()));
            crate::scrollback::save_scrollback(&crate::scrollback::ScrollbackPayload {
                pane_id: saved_pane.clone().unwrap(),
                session_id: retired.session_id.clone(),
                workspace_id: retired.workspace_id.clone(),
                working_directory: directory.to_str().unwrap().to_owned(),
                original_command: None,
                cols: 80,
                rows: 24,
                data: "previous terminal output".into(),
                adapter_captures: HashMap::from([("claude_session_id".into(), SAVED_RUN_ID.into())]),
                adapter_id: Some("claude-code".into()),
                alternate_buffer: false,
            }).unwrap();
            directory
        });
        let app = tauri::test::mock_app();
        app.manage(restored);
        app.manage(PtyState::default());
        app.manage(DatabaseStore::test_file(db_path));
        if resume_probe.is_some() {
            app.manage(crate::session_adapters::AdapterState::new());
        }
        spawn_missing_ptys(app.handle().clone());

        let (socket, _) = listener.accept().await.unwrap();
        let (read, mut write) = socket.into_split();
        let mut lines = BufReader::new(read).lines();
        let ClientRequest::Hello { request_id } = request(&mut lines).await else {
            panic!("expected the relaunched app to connect to the inherited daemon");
        };
        send_daemon_fixture_response(&mut write, ServerResponse::Hello {
            request_id,
            protocol_version: PROTOCOL_VERSION,
            daemon_pid: std::process::id(),
            daemon_version: "0.0.0".into(),
            host_claude_plugin: false,
            guarded_shells: surviving.shell_id.is_some(),
            prepared_spawn: false,
        }).await;

        let terminal = app.state::<PtyState>();
        let sessions = &terminal.sessions;
        let ready = async {
            tokio::join!(
                wait_for_fixture_terminal(sessions, local_session),
                wait_for_fixture_terminal(sessions, &surviving.session_id),
            );
        };
        tokio::pin!(ready);
        let mut replayed_close = false;
        let mut attached_sibling = false;
        loop {
            tokio::select! {
                biased;
                line = lines.next_line() => {
                    let line = line.unwrap().expect("the relaunched app should keep its daemon connection open");
                    match serde_json::from_str::<ClientRequest>(&line).unwrap() {
                        ClientRequest::CloseOwned { request_id, session_id, shell_id } if replay_close && !replayed_close => {
                            assert_eq!(session_id, retired.session_id);
                            assert_eq!(Some(shell_id), retired.shell_id);
                            replayed_close = true;
                            send_daemon_fixture_response(&mut write, ServerResponse::Closed {
                                request_id, attachment_id: None,
                            }).await;
                        }
                        ClientRequest::List { request_id } => {
                            send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                                request_id, sessions: vec![surviving.clone()],
                            }).await;
                        }
                        ClientRequest::AttachOwned { request_id, session_id, shell_id } if !attached_sibling => {
                            assert_eq!(session_id, surviving.session_id);
                            assert_eq!(Some(shell_id), surviving.shell_id);
                            attached_sibling = true;
                            send_daemon_fixture_response(&mut write, ServerResponse::Attached {
                                request_id, session_id,
                            }).await;
                        }
                        ClientRequest::Attach { request_id, session_id } if !attached_sibling && surviving.shell_id.is_none() => {
                            assert_eq!(session_id, surviving.session_id);
                            attached_sibling = true;
                            send_daemon_fixture_response(&mut write, ServerResponse::Attached {
                                request_id, session_id,
                            }).await;
                        }
                        other => panic!("unexpected daemon request during restart recovery: {other:?}"),
                    }
                }
                () = &mut ready => break,
            }
        }
        assert_eq!(replayed_close, replay_close, "startup may replay only an unrecorded guarded close");
        assert!(attached_sibling);
        assert_in_process_fixture_shell(sessions, local_session);
        let layout = app.state::<AppStateStore>();
        let active = layout.pty_hydration_plan_for_session(local_session).unwrap();
        assert_eq!(&active.sessions[0].pane_id, saved_pane);
        let db = app.state::<DatabaseStore>();
        assert!(db.has_local_terminal_fallback(&retired.workspace_id, local_session).unwrap());
        if local_session != retired.session_id {
            assert!(layout.pty_hydration_plan_for_session(&retired.session_id).is_none());
            assert!(!db.has_local_terminal_fallback(&retired.workspace_id, &retired.session_id).unwrap());
        }
        if let Some(directory) = resume_probe {
            let resume_command = format!("{RESUME_COMMAND} --resume {SAVED_RUN_ID}");
            assert_eq!(with_existing_session_runtime(sessions, local_session, |runtime| {
                (runtime.skip_preset_launch, runtime.resume_command.clone())
            }), Some((true, Some(resume_command))));
            let path = directory.join("resume.report");
            let report = loop {
                match std::fs::read_to_string(&path) {
                    Ok(report) => break report,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    Err(error) => panic!("could not read terminal resume report: {error}"),
                }
            };
            let fields = report.lines().collect::<Vec<_>>();
            assert_eq!(fields.len(), 5, "{report}");
            assert_eq!(std::fs::canonicalize(fields[0]).unwrap(), directory);
            assert_eq!(&fields[1..], &[local_session, saved_pane.as_deref().unwrap(), "--resume", SAVED_RUN_ID]);
        }
        let ownership = db.daemon_shell_ownership().unwrap();
        if let Some(shell_id) = surviving.shell_id {
            assert_eq!(ownership.len(), 1);
            assert_eq!(ownership[0].session_id, surviving.session_id);
            assert_eq!(ownership[0].shell_id, shell_id);
        } else {
            assert!(ownership.is_empty());
        }
        assert_fixture_shell_accepts_input(&mut lines, &mut write, sessions, &surviving.session_id).await;
        terminate_pty_session(app.handle(), sessions, local_session);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_cleans_up_a_replacement_after_successfully_closing_the_old_shell() {
        const TEST: &str = "terminal::tests::restart_guard_cleans_up_a_replacement_after_successfully_closing_the_old_shell";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::SuccessfulRestartCloseOnSpawn);
    }

    #[cfg(unix)]
    const INSTALLED_CLOSE_DB: &str = "installed-close.sqlite";

    #[cfg(unix)]
    const INACTIVE_CLOSE_DB: &str = "inactive-close.sqlite";

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn workspace_close_journal_contention_leaves_unrelated_terminal_responsive() {
        use crate::database::DatabaseStore;
        use crate::pty_daemon::manifest::{write_manifest, DaemonManifest};
        use crate::pty_daemon::protocol::{ClientRequest, ServerResponse, PROTOCOL_VERSION};
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::net::UnixListener;

        const TEST: &str = "terminal::tests::workspace_close_journal_contention_leaves_unrelated_terminal_responsive";
        if crate::test_isolation::isolated(TEST) {
            return;
        }

        static WRITER_BUSY: std::sync::OnceLock<tokio::sync::mpsc::UnboundedSender<()>> =
            std::sync::OnceLock::new();
        let (notify_busy, mut busy) = tokio::sync::mpsc::unbounded_channel();
        WRITER_BUSY.set(notify_busy).unwrap();
        let root = crate::test_isolation::isolated_root().unwrap();
        let db_path = root.join("contended-close.sqlite");
        let db = DatabaseStore::test_file(&db_path);
        db.test_busy_handler(|attempt| {
            if attempt == 0 {
                let _ = WRITER_BUSY.get().unwrap().send(());
            }
            std::thread::sleep(Duration::from_millis(10));
            attempt < 900
        });
        let (notify_ownership, mut ownership) = tokio::sync::mpsc::unbounded_channel();
        db.test_watch_daemon_ownership_writes(notify_ownership);

        let layout = AppStateStore::default();
        let active = layout.snapshot().active_workspace_id.0;
        let live = layout.active_terminal_session_id().unwrap().0;
        let folder = root.join("closing");
        std::fs::create_dir(&folder).unwrap();
        let closing = layout.create_workspace_with_layout(folder, state::WorkspacePresetLayout::Single).0;
        let closing_plan = layout.pty_hydration_plan_for_workspace(&closing).unwrap();
        let closing_pane = closing_plan.sessions[0].pane_id.clone().unwrap();
        let startup_workspace = layout.create_workspace_with_layout(root.clone(), state::WorkspacePresetLayout::Single);
        let startup_plan = layout.pty_hydration_plan_for_workspace(&startup_workspace.0).unwrap();
        let startup_session = startup_plan.sessions[0].session_id.clone();
        assert!(layout.activate_workspace(&active));
        let terminal = PtyState::default();
        let sessions = terminal.sessions.clone();
        let mut runtime = SessionRuntime::new(&live);
        runtime.writer = Some(Box::new(std::io::sink()));
        sessions.lock().unwrap().insert(live.clone(), runtime);
        let app = tauri::test::mock_app();
        app.manage(db);
        app.manage(layout);
        app.manage(terminal);

        let socket_path = root.join("contended-spawn.sock");
        let listener = UnixListener::bind(&socket_path).unwrap();
        let daemon_pid = std::process::id();
        let version = env!("CARGO_PKG_VERSION").to_owned();
        write_manifest(&DaemonManifest {
            pid: daemon_pid,
            socket_path,
            daemon_version: version.clone(),
            protocol_version: PROTOCOL_VERSION,
            started_at: 0,
        }).unwrap();
        let (finish_daemon, daemon_finished) = tokio::sync::oneshot::channel();
        let daemon = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            let mut prepared = None;
            for expected in ["hello", "list", "prepare", "spawn", "attach"] {
                let request = serde_json::from_str::<ClientRequest>(&lines.next_line().await.unwrap().unwrap()).unwrap();
                let response = match (expected, request) {
                    ("hello", ClientRequest::Hello { request_id }) => ServerResponse::Hello {
                        request_id,
                        protocol_version: PROTOCOL_VERSION,
                        daemon_pid,
                        daemon_version: version.clone(),
                        host_claude_plugin: false,
                        guarded_shells: true,
                        prepared_spawn: true,
                    },
                    ("list", ClientRequest::List { request_id }) => {
                        ServerResponse::Listed { request_id, sessions: Vec::new() }
                    }
                    ("prepare", ClientRequest::PrepareOwnedSpawn { request_id, session_id, shell_id }) => {
                        prepared = Some((session_id, shell_id));
                        ServerResponse::SpawnPrepared { request_id }
                    }
                    ("spawn", ClientRequest::SpawnOwned { request_id, session_id, shell_id, .. }) => {
                        assert_eq!(prepared, Some((session_id.clone(), shell_id)));
                        ServerResponse::Spawned { request_id, session_id, pid: 4242 }
                    }
                    ("attach", ClientRequest::AttachOwned { request_id, session_id, shell_id }) => {
                        assert_eq!(prepared, Some((session_id.clone(), shell_id)));
                        ServerResponse::Attached { request_id, session_id }
                    }
                    (step, request) => panic!("expected {step}, got {request:?}"),
                };
                send_daemon_fixture_response(&mut write, response).await;
            }
            let _ = daemon_finished.await;
        });

        let writer = rusqlite::Connection::open(&db_path).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let close = {
            let app = app.handle().clone();
            let closing = closing.clone();
            tokio::spawn(async move {
                crate::commands::workspace::close_workspace(
                    app.clone(), app.state(), app.state(), closing, Some(true),
                ).await
            })
        };
        tokio::time::timeout(Duration::from_secs(3), busy.recv()).await.unwrap().unwrap();
        let startup_plan = app
            .state::<AppStateStore>()
            .pty_hydration_plan_for_session(&startup_session)
            .unwrap();
        let spawning = tokio::spawn(daemon_backed::spawn_pty_for_session_via_daemon(
            app.handle().clone(), startup_plan,
        ));
        tokio::time::timeout(Duration::from_secs(5), ownership.recv()).await
            .expect("the unrelated spawn should reach its ownership write").unwrap();
        let input = tokio::task::spawn_blocking(move || admit_pty_input(&sessions, &live, b"input"));
        let inspect_layout = {
            let app = app.handle().clone();
            tokio::task::spawn_blocking(move || {
                let state = app.state::<AppStateStore>();
                let workspace_open = state.find_workspace(&closing).is_some();
                let split = state.split_pane(&closing_pane, state::SplitDirection::Horizontal);
                (workspace_open, split)
            })
        };
        let (input, inspect_layout) = tokio::join!(
            tokio::time::timeout(Duration::from_secs(2), input),
            tokio::time::timeout(Duration::from_secs(2), inspect_layout),
        );
        assert!(!spawning.is_finished(), "the ownership write must still be waiting for SQLite");
        writer.execute_batch("ROLLBACK").unwrap();
        assert_eq!(tokio::time::timeout(Duration::from_secs(5), close).await.unwrap().unwrap().unwrap(), active);
        tokio::time::timeout(Duration::from_secs(5), spawning).await.unwrap().unwrap().unwrap();
        finish_daemon.send(()).unwrap();
        daemon.await.unwrap();
        input.expect("journal wait held the terminal sessions lock").unwrap().unwrap();
        let (workspace_open, split) = inspect_layout.expect("journal wait held the app state lock").unwrap();
        assert!(workspace_open);
        assert!(split.is_err(), "the pending close must fence terminal creation within its workspace");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn inactive_workspace_close_leaves_state_intact_when_journal_insert_fails() {
        use crate::database::daemon_closes::PendingDaemonClose;
        use crate::database::DatabaseStore;

        const TEST: &str = "terminal::tests::inactive_workspace_close_leaves_state_intact_when_journal_insert_fails";
        if crate::test_isolation::isolated(TEST) {
            return;
        }

        let root = crate::test_isolation::isolated_root().unwrap();
        let db_path = root.join(INACTIVE_CLOSE_DB);
        let prior_layout = AppStateStore::default();
        let active = prior_layout.snapshot().active_workspace_id.0;
        let folder = root.join("inactive");
        std::fs::create_dir(&folder).unwrap();
        let inactive = prior_layout.create_workspace_with_layout(folder, state::WorkspacePresetLayout::Single).0;
        let plan = prior_layout.pty_hydration_plan_for_workspace(&inactive).unwrap();
        let dormant = &plan.sessions[0];
        let sibling = prior_layout.split_pane(dormant.pane_id.as_deref().unwrap(), state::SplitDirection::Horizontal).unwrap();
        assert!(prior_layout.activate_workspace(&active));
        state::flush_persisted_state(&prior_layout).unwrap();
        let path = root.join("layout.json");
        let saved = std::fs::read(&path).unwrap();

        let ownership = PendingDaemonClose {
            route: DaemonWorkspaceRoute { workspace_id: inactive.clone(), host_id: None, ssh_target: None },
            session_id: dormant.session_id.clone(),
            shell_id: Uuid::from_u128(1),
        };
        DatabaseStore::test_file(&db_path).remember_daemon_shell(&ownership).unwrap();
        let restored = AppStateStore::default();
        restored.replace_snapshot(state::load_persisted_state().unwrap());
        let app = tauri::test::mock_app();
        app.manage(restored);
        app.manage(PtyState::default());
        app.manage(DatabaseStore::test_file(&db_path));
        let db = app.state::<DatabaseStore>();
        let layout = app.state::<AppStateStore>();
        let sessions = &app.state::<PtyState>().inner().sessions;
        let sibling_token = try_reserve_session_spawn(sessions, &sibling.0).unwrap();
        let before = serde_json::to_value(layout.snapshot()).unwrap();
        let fault = rusqlite::Connection::open(&db_path).unwrap();
        fault.execute_batch(
            "CREATE TRIGGER reject_close_insert BEFORE INSERT ON pending_daemon_closes
             BEGIN SELECT RAISE(ABORT, 'fixture rejected pending close'); END;",
        ).unwrap();

        let close = || crate::commands::workspace::close_workspace(
            app.handle().clone(), app.state(), app.state(), inactive.clone(), Some(true),
        );
        let error = close().await.unwrap_err();
        assert!(error.contains("fixture rejected pending close"), "{error}");
        assert_eq!(serde_json::to_value(layout.snapshot()).unwrap(), before);
        assert_eq!(std::fs::read(&path).unwrap(), saved);
        assert_eq!(with_existing_session_runtime(sessions, &sibling.0, |runtime| {
            (runtime.restart_token, runtime.is_spawning)
        }), Some((sibling_token, true)));
        assert!(with_existing_session_runtime(sessions, &dormant.session_id, |_| ()).is_none());
        assert_eq!(db.daemon_shell_ownership().unwrap(), [ownership.clone()]);
        assert!(db.pending_layout_closes().unwrap().is_empty());
        assert!(db.pending_daemon_closes().unwrap().is_empty());

        fault.execute_batch("DROP TRIGGER reject_close_insert").unwrap();
        let _offline_daemon = bind_unresponsive_daemon_fixture(&root);
        assert_eq!(close().await.unwrap(), active);
        assert!(layout.find_workspace(&inactive).is_none());
        assert!(with_existing_session_runtime(sessions, &sibling.0, |_| ()).is_none());
        assert!(db.daemon_shell_ownership().unwrap().is_empty());
        assert_eq!(db.pending_daemon_closes().unwrap(), [ownership]);
    }

    #[cfg(unix)]
    #[test]
    fn restored_inactive_workspace_replays_its_exact_daemon_close() {
        use crate::database::daemon_closes::PendingDaemonClose;
        use crate::database::DatabaseStore;

        const TEST: &str = "terminal::tests::restored_inactive_workspace_replays_its_exact_daemon_close";
        const CLOSING_PROCESS: &str = "CODEMUX_TEST_INACTIVE_CLOSE_PROCESS";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        let root = crate::test_isolation::isolated_root().unwrap();
        let db_path = root.join(INACTIVE_CLOSE_DB);
        if std::env::var_os(CLOSING_PROCESS).is_some() {
            tauri::async_runtime::block_on(async {
                let restored = state::load_persisted_state().unwrap();
                let active = restored.active_workspace_id.0.clone();
                let inactive = restored.workspaces.iter()
                    .find(|workspace| workspace.workspace_id.0 != active)
                    .unwrap().workspace_id.0.clone();
                let layout = AppStateStore::default();
                layout.replace_snapshot(restored);
                let app = tauri::test::mock_app();
                app.manage(PtyState::default());
                app.manage(DatabaseStore::test_file(&db_path));
                app.manage(layout);

                assert!(app.state::<PtyState>().sessions.lock().unwrap().is_empty());
                let fallback = tokio::time::timeout(Duration::from_secs(10),
                    crate::commands::workspace::close_workspace(
                        app.handle().clone(), app.state(), app.state(), inactive.clone(), Some(true),
                    ),
                ).await.unwrap().unwrap();
                assert_eq!(fallback, active);
                let layout = app.state::<AppStateStore>();
                assert!(layout.find_workspace(&inactive).is_none());
                state::flush_persisted_state(&layout).unwrap();
            });
            return;
        }

        let close = {
            let layout = AppStateStore::default();
            let active = layout.snapshot().active_workspace_id.0;
            let folder = root.join("inactive");
            std::fs::create_dir(&folder).unwrap();
            let inactive = layout.create_workspace_with_layout(folder, state::WorkspacePresetLayout::Single);
            assert!(layout.activate_workspace(&active));
            let plan = layout.pty_hydration_plan_for_workspace(&inactive.0).unwrap();
            let close = PendingDaemonClose {
                route: DaemonWorkspaceRoute {
                    workspace_id: inactive.0,
                    host_id: None,
                    ssh_target: None,
                },
                session_id: plan.sessions[0].session_id.clone(),
                shell_id: Uuid::from_u128(1),
            };
            DatabaseStore::test_file(&db_path).remember_daemon_shell(&close).unwrap();
            state::flush_persisted_state(&layout).unwrap();
            close
        };

        let listener = bind_unresponsive_daemon_fixture(&root);
        run_close_fixture_process(TEST, CLOSING_PROCESS);
        drop(listener);

        {
            let db = DatabaseStore::test_file(&db_path);
            assert!(db.daemon_shell_ownership().unwrap().is_empty());
            assert_eq!(db.pending_daemon_closes().unwrap(), [close]);
        }
        tauri::async_runtime::block_on(assert_exact_close_replays(INACTIVE_CLOSE_DB, Some(Uuid::from_u128(2))));
    }

    #[cfg(unix)]
    static HYDRATION_CLOSE_WAIT: std::sync::OnceLock<(String, tokio::sync::Notify)> =
        std::sync::OnceLock::new();

    #[cfg(unix)]
    pub(super) fn notify_hydration_waiting_for_close(session_id: &str) {
        if let Some((_, notify)) = HYDRATION_CLOSE_WAIT.get().filter(|(id, _)| id == session_id) {
            notify.notify_one();
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restored_workspace_hydration_resumes_after_close_journal_fails() {
        const TEST: &str = "terminal::tests::restored_workspace_hydration_resumes_after_close_journal_fails";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_hydration_resumes_after_close_journal_fails(HydrationAfterRollback::Reattach).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restored_workspace_local_fallback_resumes_after_close_journal_fails() {
        const TEST: &str = "terminal::tests::restored_workspace_local_fallback_resumes_after_close_journal_fails";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_hydration_resumes_after_close_journal_fails(HydrationAfterRollback::LocalFallback).await;
    }

    #[cfg(unix)]
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum HydrationAfterRollback {
        Reattach,
        LocalFallback,
    }

    #[cfg(unix)]
    async fn assert_hydration_resumes_after_close_journal_fails(case: HydrationAfterRollback) {
        use crate::database::DatabaseStore;
        use crate::pty_daemon::manifest::{socket_dir, write_manifest, DaemonManifest};
        use crate::pty_daemon::protocol::{ClientRequest, DaemonSessionInfo, ServerResponse, PROTOCOL_VERSION};
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::net::UnixListener;

        static WRITER_BUSY: std::sync::OnceLock<tokio::sync::Notify> = std::sync::OnceLock::new();
        let busy = WRITER_BUSY.get_or_init(tokio::sync::Notify::new);
        let root = crate::test_isolation::isolated_root().unwrap();
        let saved = AppStateStore::default();
        let original_active = saved.active_workspace_id();
        let folder = root.join("restored");
        std::fs::create_dir(&folder).unwrap();
        let workspace_id = saved.create_workspace_with_layout(folder, state::WorkspacePresetLayout::Single).0;
        let plan = saved.pty_hydration_plan_for_workspace(&workspace_id).unwrap();
        let session_id = plan.sessions[0].session_id.clone();
        assert!(saved.activate_workspace(&original_active));
        state::flush_persisted_state(&saved).unwrap();
        let restored = AppStateStore::default();
        restored.replace_snapshot(state::load_persisted_state().unwrap());

        let shell_id = Uuid::new_v4();
        let ownership = (case == HydrationAfterRollback::Reattach).then(|| PendingDaemonClose {
            route: DaemonWorkspaceRoute {
                workspace_id: workspace_id.clone(),
                host_id: None,
                ssh_target: None,
            },
            session_id: session_id.clone(),
            shell_id,
        });
        let db_path = root.join("hydration-close.sqlite");
        let db = DatabaseStore::test_file(&db_path);
        if let Some(ownership) = &ownership {
            db.remember_daemon_shell(ownership).unwrap();
        }
        db.test_busy_handler(|attempt| {
            if attempt == 0 {
                WRITER_BUSY.get().unwrap().notify_one();
            }
            std::thread::sleep(Duration::from_millis(10));
            attempt < 500
        });
        let writer = rusqlite::Connection::open(&db_path).unwrap();
        writer.execute_batch(
            "CREATE TRIGGER reject_layout_close BEFORE INSERT ON pending_layout_closes
             BEGIN SELECT RAISE(ABORT, 'fixture rejected layout close'); END;",
        ).unwrap();

        let app = tauri::test::mock_app();
        app.manage(restored);
        app.manage(PtyState::default());
        app.manage(db);
        let sessions = &app.state::<PtyState>().inner().sessions;
        let (_, waiting_for_close) = HYDRATION_CLOSE_WAIT.get_or_init(|| {
            (session_id.clone(), tokio::sync::Notify::new())
        });

        let socket_path = root.join("hydration-close.sock");
        let listener = UnixListener::bind(&socket_path).unwrap();
        let daemon_pid = std::process::id();
        let daemon_version = env!("CARGO_PKG_VERSION").to_owned();
        write_manifest(&DaemonManifest {
            pid: daemon_pid,
            socket_path,
            daemon_version: daemon_version.clone(),
            protocol_version: PROTOCOL_VERSION,
            started_at: 0,
        }).unwrap();

        tokio::time::timeout(Duration::from_secs(15), async {
            crate::commands::workspace::activate_workspace(
                app.handle().clone(), app.state(), workspace_id.clone(),
            ).unwrap();
            attach_pty_output(
                app.state(), app.state(), Channel::new(|_| Ok(())), Some(session_id.clone()), None,
            ).unwrap();
            // Complete selection persistence before taking the SQLite writer,
            // so only the close transaction can trip the busy probe.
            crate::active_workspace_persistence::flush_latest(app.handle()).unwrap();

            let (socket, _) = listener.accept().await.unwrap();
            let (read, mut write) = socket.into_split();
            let mut lines = BufReader::new(read).lines();
            let hello = lines.next_line().await.unwrap().unwrap();
            let ClientRequest::Hello { request_id: hello_id } = serde_json::from_str(&hello).unwrap() else {
                panic!("expected the daemon handshake: {hello}");
            };
            let list_id = if case == HydrationAfterRollback::Reattach {
                send_daemon_fixture_response(&mut write, ServerResponse::Hello {
                    request_id: hello_id,
                    protocol_version: PROTOCOL_VERSION,
                    daemon_pid,
                    daemon_version,
                    host_claude_plugin: false,
                    guarded_shells: true,
                    prepared_spawn: true,
                }).await;
                let list = lines.next_line().await.unwrap().unwrap();
                let ClientRequest::List { request_id } = serde_json::from_str(&list).unwrap() else {
                    panic!("expected the restored workspace's daemon inventory request: {list}");
                };
                Some(request_id)
            } else {
                None
            };

            writer.execute_batch("BEGIN IMMEDIATE").unwrap();
            let close = {
                let app = app.handle().clone();
                let workspace_id = workspace_id.clone();
                tokio::spawn(async move {
                    crate::commands::workspace::close_workspace(
                        app.clone(), app.state(), app.state(), workspace_id, Some(true),
                    ).await
                })
            };
            busy.notified().await;
            assert!(with_existing_session_runtime(sessions, &session_id, |runtime| {
                runtime.close_fence.is_some() && matches!(runtime.last_status.state, TerminalLifecycleState::Starting)
            }).unwrap());

            let moved_socket_dir = if let Some(request_id) = list_id {
                send_daemon_fixture_response(&mut write, ServerResponse::Listed {
                    request_id,
                    sessions: vec![DaemonSessionInfo {
                        session_id: session_id.clone(),
                        shell_id: Some(shell_id),
                        workspace_id: workspace_id.clone(),
                        pid: 4242,
                        argv: vec!["sh".into()],
                        cwd: "/".into(),
                        rows: 24,
                        cols: 80,
                        created_at: 0,
                    }],
                }).await;
                None
            } else {
                let socket_dir = socket_dir().unwrap();
                assert!(socket_dir.starts_with(&root));
                let parked = socket_dir.with_file_name("unavailable-daemon");
                std::fs::rename(&socket_dir, &parked).unwrap();
                std::fs::write(&socket_dir, b"block daemon startup").unwrap();
                send_daemon_fixture_response(&mut write, ServerResponse::Error {
                    request_id: hello_id,
                    message: "fixture daemon unavailable".into(),
                }).await;
                Some((socket_dir, parked))
            };
            waiting_for_close.notified().await;
            assert!(!close.is_finished(), "hydration must reach the fence before rollback");
            if let Some((socket_dir, parked)) = moved_socket_dir {
                std::fs::remove_file(&socket_dir).unwrap();
                std::fs::rename(parked, socket_dir).unwrap();
            }
            writer.execute_batch("ROLLBACK").unwrap();
            let error = close.await.unwrap().unwrap_err();
            assert!(error.contains("fixture rejected layout close"), "{error}");

            if case == HydrationAfterRollback::Reattach {
                let attach = lines.next_line().await.unwrap().unwrap();
                let ClientRequest::AttachOwned { request_id, session_id: attached, shell_id: attached_shell } =
                    serde_json::from_str(&attach).unwrap()
                else {
                    panic!("expected the original hydration to attach after rollback: {attach}");
                };
                assert_eq!(attached, session_id);
                assert_eq!(attached_shell, shell_id);
                send_daemon_fixture_response(&mut write, ServerResponse::Attached {
                    request_id,
                    session_id: attached,
                }).await;
            }

            while !matches!(
                get_terminal_status(app.state(), app.state(), Some(session_id.clone())).unwrap().status.state,
                TerminalLifecycleState::Ready,
            ) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if case == HydrationAfterRollback::LocalFallback {
                let local = with_existing_session_runtime(sessions, &session_id, |runtime| {
                    !runtime.persistent && runtime.master.is_some() && runtime.child_pid.is_some()
                });
                terminate_pty_session(app.handle(), sessions, &session_id);
                assert_eq!(local, Some(true), "activation should start an in-process shell");
            }
            assert_eq!(app.state::<AppStateStore>().active_workspace_id(), workspace_id);
            let db = app.state::<DatabaseStore>();
            assert_eq!(db.daemon_shell_ownership().unwrap().as_slice(), ownership.as_slice());
            assert!(db.pending_layout_closes().unwrap().is_empty());
            assert!(db.pending_daemon_closes().unwrap().is_empty());
        }).await.expect("the original activation should reach Ready after the close journal rejects its insert");
    }

    #[cfg(unix)]
    fn bind_unresponsive_daemon_fixture(root: &std::path::Path) -> std::os::unix::net::UnixListener {
        use crate::pty_daemon::manifest::{write_manifest, DaemonManifest};

        let socket_path = root.join("offline-daemon.sock");
        let listener = std::os::unix::net::UnixListener::bind(&socket_path).unwrap();
        write_manifest(&DaemonManifest {
            pid: std::process::id(),
            socket_path,
            daemon_version: env!("CARGO_PKG_VERSION").into(),
            protocol_version: crate::pty_daemon::PROTOCOL_VERSION,
            started_at: 0,
        }).unwrap();
        listener
    }

    #[cfg(unix)]
    #[test]
    fn installed_replacement_close_replays_after_daemon_disconnect_and_relaunch() {
        const TEST: &str = "terminal::tests::installed_replacement_close_replays_after_daemon_disconnect_and_relaunch";
        const CLOSING_PROCESS: &str = "CODEMUX_TEST_INSTALLED_CLOSE_PROCESS";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        if std::env::var_os(CLOSING_PROCESS).is_some() {
            assert_daemon_reconnect(ReconnectCase::InstalledCloseAfterDisconnect);
            return;
        }

        run_close_fixture_process(TEST, CLOSING_PROCESS);
        tauri::async_runtime::block_on(assert_exact_close_replays(INSTALLED_CLOSE_DB, None));
    }

    #[cfg(unix)]
    fn run_close_fixture_process(test: &str, phase_env: &str) {
        let closing = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--nocapture"])
            .env(phase_env, "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&closing.stdout);
        assert!(
            closing.status.success() && stdout.contains("1 passed"),
            "closing app: {stdout}\n{}",
            String::from_utf8_lossy(&closing.stderr)
        );
    }

    #[cfg(unix)]
    async fn assert_exact_close_replays(db_file: &str, replacement: Option<Uuid>) {
        use crate::database::DatabaseStore;
        use crate::pty_daemon::manifest::{write_manifest, DaemonManifest};
        use crate::pty_daemon::protocol::{ClientRequest, ServerResponse, PROTOCOL_VERSION};
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::net::UnixListener;

        tokio::time::timeout(Duration::from_secs(10), async {
            let root = crate::test_isolation::isolated_root().unwrap();
            let db = DatabaseStore::test_file(&root.join(db_file));
            let jobs = db.pending_daemon_closes().unwrap();
            assert_eq!(jobs.len(), 1, "the installed shell's close must survive relaunch");
            let job = jobs[0].clone();
            let state = AppStateStore::default();
            state.replace_snapshot(crate::state::load_persisted_state().unwrap());
            assert!(state.pty_hydration_plan_for_session(&job.session_id).is_none());
            let app = tauri::test::mock_app();
            app.manage(PtyState::default());
            app.manage(state);
            app.manage(db);

            let socket_path = root.join("recovered-daemon.sock");
            let listener = UnixListener::bind(&socket_path).unwrap();
            let daemon_pid = std::process::id();
            let version = env!("CARGO_PKG_VERSION").to_string();
            write_manifest(&DaemonManifest {
                pid: daemon_pid,
                socket_path,
                daemon_version: version.clone(),
                protocol_version: PROTOCOL_VERSION,
                started_at: 0,
            }).unwrap();
            let daemon = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let (read, mut write) = socket.into_split();
                let mut lines = BufReader::new(read).lines();
                let hello = lines.next_line().await.unwrap().unwrap();
                let ClientRequest::Hello { request_id } = serde_json::from_str(&hello).unwrap() else {
                    panic!("expected the recovered daemon handshake: {hello}");
                };
                send_daemon_fixture_response(&mut write, ServerResponse::Hello {
                    request_id,
                    protocol_version: PROTOCOL_VERSION,
                    daemon_pid,
                    daemon_version: version,
                    host_claude_plugin: false,
                    guarded_shells: true,
                    prepared_spawn: true,
                }).await;
                let close = lines.next_line().await.unwrap().unwrap();
                let ClientRequest::CloseOwned { request_id, session_id, shell_id } =
                    serde_json::from_str(&close).unwrap()
                else {
                    panic!("expected a guarded close without a new shell lookup: {close}");
                };
                assert_eq!(session_id, job.session_id);
                assert_eq!(shell_id, job.shell_id);
                let mut installed = Some(replacement.unwrap_or(job.shell_id));
                if installed == Some(shell_id) {
                    installed = None;
                }
                assert_eq!(installed, replacement);
                send_daemon_fixture_response(&mut write, ServerResponse::Closed {
                    request_id,
                    attachment_id: None,
                }).await;
            });
            daemon_backed::resume_pending_daemon_closes(app.handle(), jobs);
            daemon.await.unwrap();
            while !app.state::<DatabaseStore>().pending_daemon_closes().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("the exact daemon close should replay after relaunch");
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_retains_the_first_spawn_identity_when_retry_conflicts() {
        const TEST: &str = "terminal::tests::restart_guard_retains_the_first_spawn_identity_when_retry_conflicts";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::CloseAfterSpawnRetry);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_closes_the_original_shell_after_the_first_close_disconnects() {
        const TEST: &str = "terminal::tests::restart_guard_closes_the_original_shell_after_the_first_close_disconnects";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::CloseOnOldConnection);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_closes_the_original_shell_after_recovery_list_disconnects() {
        const TEST: &str = "terminal::tests::restart_guard_closes_the_original_shell_after_recovery_list_disconnects";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::CloseOnListDisconnect);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_closes_the_spawned_shell_after_recovery_attach_disconnects() {
        const TEST: &str = "terminal::tests::restart_guard_closes_the_spawned_shell_after_recovery_attach_disconnects";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::CloseAfterAttachDisconnect);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_sends_no_legacy_attach_when_the_pane_closes() {
        const TEST: &str = "terminal::tests::restart_guard_sends_no_legacy_attach_when_the_pane_closes";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::LegacyClose);
    }

    #[cfg(unix)]
    #[test]
    fn restart_guard_surfaces_the_upgrade_required_for_a_legacy_daemon() {
        const TEST: &str = "terminal::tests::restart_guard_surfaces_the_upgrade_required_for_a_legacy_daemon";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        assert_daemon_reconnect(ReconnectCase::LegacyOpen);
    }

    #[cfg(unix)]
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum ReconnectCase {
        Resume,
        CloseOnAttach,
        CloseOnSpawn,
        SuccessfulRestartCloseOnSpawn,
        InstalledCloseAfterDisconnect,
        CloseAfterSpawnRetry,
        CloseOnOldConnection,
        CloseOnListDisconnect,
        CloseAfterAttachDisconnect,
        LegacyClose,
        LegacyOpen,
    }

    #[cfg(unix)]
    async fn send_daemon_fixture_response(
        write: &mut tokio::net::unix::OwnedWriteHalf,
        response: crate::pty_daemon::protocol::ServerResponse,
    ) {
        use crate::pty_daemon::protocol::Frame;
        use tokio::io::AsyncWriteExt;
        let mut frame = serde_json::to_vec(&Frame::Response(response)).unwrap();
        frame.push(b'\n');
        write.write_all(&frame).await.unwrap();
    }

    #[cfg(unix)]
    fn assert_daemon_reconnect(case: ReconnectCase) {
        let root = crate::test_isolation::isolated_root().unwrap();

        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(10), async {
                    use crate::pty_daemon::manifest::{write_manifest, DaemonManifest};
                    use crate::pty_daemon::protocol::{
                        ClientRequest, DaemonSessionInfo, Frame, ServerEvent, ServerResponse,
                        PROTOCOL_VERSION,
                    };
                    use base64::Engine as _;
                    use crate::pty_daemon::PtyDaemonClient;
                    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
                    use tokio::net::{UnixListener, UnixStream};

                    let installed_outage = case == ReconnectCase::InstalledCloseAfterDisconnect;
                    let acknowledged_old_close = installed_outage || case == ReconnectCase::SuccessfulRestartCloseOnSpawn;
                    let app = tauri::test::mock_app();
                    app.manage(PtyState::default());
                    app.manage(AppStateStore::default());
                    let db_file = if installed_outage { INSTALLED_CLOSE_DB } else { "reconnect.sqlite" };
                    app.manage(crate::database::DatabaseStore::test_file(&root.join(db_file)));
                    let layout_state = app.state::<AppStateStore>();
                    let id = layout_state.active_terminal_session_id().unwrap().0;
                    let workspace_id = layout_state.snapshot().active_workspace_id.0;
                    let closes = !matches!(case, ReconnectCase::Resume | ReconnectCase::LegacyOpen);
                    let legacy = matches!(case, ReconnectCase::LegacyClose | ReconnectCase::LegacyOpen);
                    if closes {
                        let plan = layout_state.pty_hydration_plan_for_session(&id).unwrap();
                        let pane_id = plan.sessions[0].pane_id.as_deref().unwrap();
                        layout_state.split_pane(pane_id, state::SplitDirection::Horizontal).unwrap();
                    }

                    let daemon_pid = std::process::id();
                    let version = env!("CARGO_PKG_VERSION").to_string();
                    let survivor_shell_id = Uuid::new_v4();
                    let close_app = app.handle().clone();
                    let close_pane = move |session_id: String| {
                        close_terminal_session_sync(
                            close_app.clone(), close_app.state(), close_app.state(), session_id, None,
                        ).unwrap();
                    };
                    let (old_stream, old_peer) = UnixStream::pair().unwrap();
                    let old = PtyDaemonClient::from_test_stream(old_stream, Duration::from_secs(1));
                    let (finish_old, old_finished) = tokio::sync::oneshot::channel();
                    let old_daemon = if acknowledged_old_close || case == ReconnectCase::CloseOnOldConnection {
                        let close_pane = close_pane.clone();
                        let version = version.clone();
                        let old_id = id.clone();
                        let task = tokio::spawn(async move {
                            let (read, mut write) = old_peer.into_split();
                            let mut lines = BufReader::new(read).lines();
                            let hello = lines.next_line().await.unwrap().unwrap();
                            let ClientRequest::Hello { request_id } = serde_json::from_str(&hello).unwrap() else {
                                panic!("expected the original daemon handshake");
                            };
                            let hello = ServerResponse::Hello {
                                request_id,
                                protocol_version: PROTOCOL_VERSION,
                                daemon_pid,
                                daemon_version: version,
                                host_claude_plugin: false,
                                guarded_shells: true,
                                prepared_spawn: true,
                            };
                            let mut frame = serde_json::to_vec(&Frame::Response(hello)).unwrap();
                            frame.push(b'\n');
                            write.write_all(&frame).await.unwrap();

                            let request = lines.next_line().await.unwrap().unwrap();
                            let ClientRequest::CloseOwned { request_id, session_id, shell_id } =
                                serde_json::from_str(&request).unwrap()
                            else {
                                panic!("expected CloseOwned on the original connection");
                            };
                            assert_eq!(session_id, old_id);
                            assert_eq!(shell_id, survivor_shell_id);
                            if acknowledged_old_close {
                                let closed = ServerResponse::Closed { request_id, attachment_id: None };
                                send_daemon_fixture_response(&mut write, closed).await;
                                let _ = old_finished.await;
                            } else {
                                close_pane(session_id);
                            }
                        });
                        old.hello().await.unwrap();
                        Some(task)
                    } else {
                        drop(old_peer);
                        while !old.is_closed() {
                            tokio::task::yield_now().await;
                        }
                        None
                    };
                    let pty_state = app.state::<PtyState>();
                    let old_token = try_reserve_session_spawn(&pty_state.sessions, &id).unwrap();
                    with_existing_session_runtime(&pty_state.sessions, &id, |runtime| {
                        runtime.is_spawning = false;
                        runtime.persistent = true;
                        runtime.writer = Some(Box::new(std::io::sink()));
                        runtime.daemon_client = Some(old);
                        runtime.daemon_shell_id = (!legacy).then_some(survivor_shell_id);
                        runtime.last_status.state = TerminalLifecycleState::Exited;
                    });

                    let mut viewers = Vec::new();
                    if case == ReconnectCase::Resume {
                        for _ in 0..2 {
                            let (output, receive) = tokio::sync::mpsc::unbounded_channel();
                            let channel = Channel::new(move |body| {
                                output.send(body.deserialize::<Vec<u8>>()?).unwrap();
                                Ok(())
                            });
                            let generation = attach_subscriber(&pty_state.sessions, &id, channel);
                            viewers.push((generation, receive));
                        }
                    }

                    let shell_pid = 4242;
                    let socket_path = root.join("daemon.sock");
                    let listener = UnixListener::bind(&socket_path).unwrap();
                    write_manifest(&DaemonManifest {
                        pid: daemon_pid,
                        socket_path,
                        daemon_version: version.clone(),
                        protocol_version: PROTOCOL_VERSION,
                        started_at: 0,
                    }).unwrap();

                    let surviving_id = id.clone();
                    let (finish, finished) = tokio::sync::oneshot::channel();
                    let (disconnect, disconnect_requested) = tokio::sync::oneshot::channel();
                    let (cleanup_ack, cleanup_observed) = tokio::sync::oneshot::channel();
                    let closes_on_new_connection = matches!(
                        case,
                        ReconnectCase::CloseOnListDisconnect | ReconnectCase::CloseAfterAttachDisconnect
                            | ReconnectCase::SuccessfulRestartCloseOnSpawn | ReconnectCase::CloseAfterSpawnRetry
                    );
                    let daemon_close_pane = close_pane.clone();
                    let daemon = tokio::spawn(async move {
                        let (socket, _) = listener.accept().await.unwrap();
                        let (read, mut write) = socket.into_split();
                        let mut lines = BufReader::new(read).lines();
                        let steps: &[&str] = match case {
                            ReconnectCase::Resume => &["hello", "list", "attach"],
                            ReconnectCase::CloseOnAttach => &["hello", "list", "attach", "close"],
                            ReconnectCase::CloseOnSpawn | ReconnectCase::SuccessfulRestartCloseOnSpawn => {
                                &["hello", "list", "prepare", "spawn", "close"]
                            }
                            ReconnectCase::InstalledCloseAfterDisconnect => {
                                &["hello", "list", "prepare", "spawn", "attach"]
                            }
                            ReconnectCase::CloseAfterSpawnRetry => &[
                                "hello", "list", "prepare", "spawn_disconnect", "reconnect",
                                "hello", "list", "prepare_conflict", "close",
                            ],
                            ReconnectCase::CloseOnOldConnection => &["hello", "close"],
                            ReconnectCase::CloseOnListDisconnect => {
                                &["hello", "list_disconnect", "reconnect", "hello", "close"]
                            }
                            ReconnectCase::CloseAfterAttachDisconnect => {
                                &["hello", "list", "prepare", "spawn", "attach_disconnect", "reconnect", "hello", "close"]
                            }
                            ReconnectCase::LegacyClose | ReconnectCase::LegacyOpen => &["hello", "list"],
                        };
                        let mut owned_shell_id = survivor_shell_id;
                        let mut attachment_id = None;
                        for &step in steps {
                            if step == "reconnect" {
                                drop(lines);
                                drop(write);
                                let (socket, _) = listener.accept().await.unwrap();
                                let (read, next_write) = socket.into_split();
                                lines = BufReader::new(read).lines();
                                write = next_write;
                                attachment_id = None;
                                continue;
                            }
                            let line = lines.next_line().await.unwrap().unwrap();
                            let request: ClientRequest = serde_json::from_str(&line).unwrap();
                            let response = match (step, request) {
                                ("hello", ClientRequest::Hello { request_id }) => ServerResponse::Hello {
                                    request_id,
                                    protocol_version: PROTOCOL_VERSION,
                                    daemon_pid,
                                    daemon_version: version.clone(),
                                    host_claude_plugin: false,
                                    guarded_shells: !legacy,
                                    prepared_spawn: !legacy,
                                },
                                ("list", ClientRequest::List { request_id }) => {
                                    if case == ReconnectCase::LegacyClose {
                                        daemon_close_pane(surviving_id.clone());
                                    }
                                    let sessions = (!installed_outage && !matches!(case,
                                        ReconnectCase::CloseOnSpawn | ReconnectCase::CloseAfterAttachDisconnect
                                            | ReconnectCase::SuccessfulRestartCloseOnSpawn
                                            | ReconnectCase::CloseAfterSpawnRetry
                                    )).then(|| DaemonSessionInfo {
                                        session_id: surviving_id.clone(),
                                        shell_id: (!legacy).then_some(survivor_shell_id),
                                        workspace_id: workspace_id.clone(),
                                        pid: shell_pid,
                                        argv: vec!["sh".into()],
                                        cwd: "/".into(),
                                        rows: 24,
                                        cols: 80,
                                        created_at: 0,
                                    }).into_iter().collect();
                                    ServerResponse::Listed { request_id, sessions }
                                },
                                ("list_disconnect", ClientRequest::List { .. }) => {
                                    daemon_close_pane(surviving_id.clone());
                                    continue;
                                }
                                ("attach", ClientRequest::AttachOwned { request_id, session_id, shell_id }) => {
                                    assert_eq!(session_id, surviving_id);
                                    assert_eq!(shell_id, owned_shell_id);
                                    attachment_id = Some(request_id);
                                    if case == ReconnectCase::CloseOnAttach {
                                        daemon_close_pane(session_id.clone());
                                    }
                                    ServerResponse::Attached { request_id, session_id }
                                }
                                ("attach_disconnect", ClientRequest::AttachOwned { session_id, shell_id, .. }) => {
                                    assert_eq!(session_id, surviving_id);
                                    assert_eq!(shell_id, owned_shell_id);
                                    continue;
                                }
                                ("prepare", ClientRequest::PrepareOwnedSpawn { request_id, session_id, shell_id }) => {
                                    assert_eq!(session_id, surviving_id);
                                    assert_ne!(shell_id, survivor_shell_id);
                                    owned_shell_id = shell_id;
                                    ServerResponse::SpawnPrepared { request_id }
                                }
                                ("prepare_conflict", ClientRequest::PrepareOwnedSpawn { request_id, session_id, shell_id }) => {
                                    assert_eq!(session_id, surviving_id);
                                    assert_ne!(shell_id, owned_shell_id);
                                    ServerResponse::Error {
                                        request_id,
                                        message: format!("session {session_id} already exists in daemon"),
                                    }
                                }
                                ("spawn", ClientRequest::SpawnOwned { request_id, session_id, shell_id, .. }) => {
                                    assert_eq!(session_id, surviving_id);
                                    assert_eq!(shell_id, owned_shell_id);
                                    if matches!(case, ReconnectCase::CloseOnSpawn | ReconnectCase::SuccessfulRestartCloseOnSpawn) {
                                        daemon_close_pane(session_id.clone());
                                    }
                                    ServerResponse::Spawned { request_id, session_id, pid: shell_pid }
                                }
                                ("spawn_disconnect", ClientRequest::SpawnOwned { session_id, shell_id, .. }) => {
                                    assert_eq!(session_id, surviving_id);
                                    assert_eq!(shell_id, owned_shell_id);
                                    continue;
                                }
                                ("close", ClientRequest::CloseOwned { request_id, session_id, shell_id }) => {
                                    assert_eq!(session_id, surviving_id);
                                    assert_eq!(shell_id, owned_shell_id);
                                    ServerResponse::Closed { request_id, attachment_id }
                                }
                                (step, request) => panic!("expected {step}, received {request:?}"),
                            };
                            send_daemon_fixture_response(&mut write, response).await;
                        }
                        if installed_outage {
                            disconnect_requested.await.unwrap();
                            drop(lines);
                            drop(write);
                            finished.await.unwrap();
                            drop(listener);
                            return;
                        }
                        if closes_on_new_connection {
                            cleanup_ack.send(()).unwrap();
                        }
                        if case == ReconnectCase::Resume {
                            let update = Frame::Event(ServerEvent::Output {
                                session_id: surviving_id,
                                attachment_id,
                                data_b64: base64::engine::general_purpose::STANDARD.encode(b"recovered output"),
                            });
                            let mut frame = serde_json::to_vec(&update).unwrap();
                            frame.push(b'\n');
                            write.write_all(&frame).await.unwrap();
                        }
                        tokio::select! {
                            biased;
                            request = lines.next_line() => panic!("unexpected daemon request: {request:?}"),
                            _ = finished => {}
                        }
                    });

                    let restarted = restart_terminal_session(
                        app.handle().clone(),
                        app.state::<PtyState>(),
                        id.clone(),
                        Some(old_token.to_string()),
                    ).await.unwrap();
                    assert_eq!(restarted, acknowledged_old_close);
                    if installed_outage {
                        let (shell_id, client) = loop {
                            let ready = with_existing_session_runtime(&pty_state.sessions, &id, |runtime| {
                                matches!(runtime.last_status.state, TerminalLifecycleState::Ready).then(|| {
                                    assert!(runtime.persistent);
                                    assert!(runtime.daemon_reconciliation.is_none());
                                    (runtime.daemon_shell_id.unwrap(), runtime.daemon_client.clone().unwrap())
                                })
                            }).flatten();
                            if let Some(ready) = ready {
                                break ready;
                            }
                            tokio::task::yield_now().await;
                        };
                        assert_ne!(shell_id, survivor_shell_id);
                        disconnect.send(()).unwrap();
                        while !client.is_closed() {
                            tokio::task::yield_now().await;
                        }
                        close_pane(id.clone());
                        let db = app.state::<crate::database::DatabaseStore>();
                        let jobs = db.pending_daemon_closes().unwrap();
                        assert_eq!(jobs.len(), 1, "closing the installed shell must record its UUID");
                        assert_eq!(jobs[0].session_id, id);
                        assert_eq!(jobs[0].shell_id, shell_id);
                        assert_eq!(jobs[0].route, DaemonWorkspaceRoute {
                            workspace_id: layout_state.snapshot().active_workspace_id.0,
                            host_id: None,
                            ssh_target: None,
                        });
                        state::flush_persisted_state(&layout_state).unwrap();
                    }
                    if case == ReconnectCase::CloseAfterSpawnRetry {
                        let retry_token = with_existing_session_runtime(&pty_state.sessions, &id, |runtime| {
                            assert!(matches!(runtime.last_status.state, TerminalLifecycleState::Failed));
                            runtime.restart_token.to_string()
                        }).expect("the lost spawn reply should leave a retryable runtime");
                        let restarted = restart_terminal_session(
                            app.handle().clone(),
                            app.state::<PtyState>(),
                            id.clone(),
                            Some(retry_token),
                        ).await.unwrap();
                        assert!(!restarted, "a conflicting preparation cannot replace the shell");
                    }
                    if matches!(case, ReconnectCase::CloseAfterAttachDisconnect | ReconnectCase::CloseAfterSpawnRetry) {
                        with_existing_session_runtime(&pty_state.sessions, &id, |runtime| {
                            assert!(matches!(runtime.last_status.state, TerminalLifecycleState::Failed));
                        }).expect("the attempted recovery should report failure before the pane closes");
                        close_pane(id.clone());
                    }
                    if closes_on_new_connection {
                        cleanup_observed.await.unwrap();
                    }
                    let runtime_exists = with_existing_session_runtime(&pty_state.sessions, &id, |runtime| {
                        if case == ReconnectCase::LegacyOpen {
                            assert!(matches!(runtime.last_status.state, TerminalLifecycleState::Failed));
                            assert_eq!(runtime.last_status.message.as_deref(), Some("update the terminal daemon on its host before retrying this shell"));
                            assert!(runtime.daemon_client.is_none());
                            return;
                        }
                        assert_eq!(runtime.child_pid, Some(shell_pid));
                        assert!(matches!(runtime.last_status.state, TerminalLifecycleState::Ready));
                        assert_ne!(runtime.restart_token, old_token);
                        assert!(!runtime.daemon_client.as_ref().unwrap().is_closed());
                        assert_eq!(runtime.daemon_shell_id, Some(survivor_shell_id));
                        assert_eq!(runtime.output_subscribers.iter().map(|viewer| viewer.generation).collect::<Vec<_>>(),
                            viewers.iter().map(|(generation, _)| *generation).collect::<Vec<_>>());
                    }).is_some();
                    assert_eq!(runtime_exists, !closes);
                    if let Some(old_daemon) = old_daemon {
                        if acknowledged_old_close {
                            finish_old.send(()).unwrap();
                        }
                        old_daemon.await.unwrap();
                    }
                    for (_, mut receive) in viewers {
                        assert_eq!(receive.recv().await.unwrap(), b"\x18\x1bcrecovered output");
                    }
                    finish.send(()).unwrap();
                    daemon.await.unwrap();
                }).await.expect("daemon reconnection should finish within the test deadline");
            });
    }

    #[test]
    fn try_reserve_session_spawn_succeeds_again_after_runtime_removed() {
        let sessions = make_spawn_sessions();
        assert!(try_reserve_session_spawn(&sessions, "retry-id").is_some());
        remove_session_runtime(&sessions, "retry-id");
        assert!(
            try_reserve_session_spawn(&sessions, "retry-id").is_some(),
            "post-cleanup retry must succeed"
        );
    }

    #[test]
    fn daemon_spawn_reservation_drop_clears_placeholder_for_retry() {
        let sessions = make_spawn_sessions();
        {
            let _reservation = SessionSpawnReservation::try_new(&sessions, "timeout-id", None)
                .expect("first daemon spawn owns the reservation");
            assert!(is_session_spawn_active(&sessions, "timeout-id"));
        }
        assert!(
            !is_session_spawn_active(&sessions, "timeout-id"),
            "the failed attempt must not leave is_spawning reserved"
        );
        assert!(
            SessionSpawnReservation::try_new(&sessions, "timeout-id", None).is_ok(),
            "an idempotent retry must be able to reserve immediately"
        );
    }

    #[test]
    fn daemon_timeout_retains_late_subscriber_for_fallback_output() {
        let sessions = make_spawn_sessions();
        let reservation = SessionSpawnReservation::try_new(&sessions, "late-attach", None)
            .expect("daemon spawn owns the reservation");

        let received: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let received_by_channel = received.clone();
        let channel: Channel<Vec<u8>> = Channel::new(move |body| {
            received_by_channel
                .lock()
                .unwrap()
                .push(body.deserialize::<Vec<u8>>().expect("decode channel body"));
            Ok(())
        });
        attach_subscriber(&sessions, "late-attach", channel);

        drop(reservation);
        assert!(!is_session_spawn_active(&sessions, "late-attach"));
        assert_eq!(
            with_existing_session_runtime(&sessions, "late-attach", |runtime| {
                runtime.output_subscribers.len()
            }),
            Some(1),
        );

        assert!(try_reserve_session_spawn(&sessions, "late-attach").is_some());
        queue_or_send_output(&sessions, "late-attach", b"fallback-ready".to_vec());
        assert_eq!(*received.lock().unwrap(), vec![b"fallback-ready".to_vec()]);
    }

    #[test]
    fn daemon_reservation_drop_retains_status_emitted_during_rpc() {
        let sessions = make_spawn_sessions();
        let reservation = SessionSpawnReservation::try_new(&sessions, "visible-status", None)
            .expect("daemon spawn owns the reservation");
        with_existing_session_runtime(&sessions, "visible-status", |runtime| {
            runtime.last_status = TerminalStatusPayload {
                session_id: "visible-status".into(),
                state: TerminalLifecycleState::Failed,
                message: Some("daemon RPC timed out".into()),
                exit_code: None,
            };
        });

        drop(reservation);
        assert!(matches!(
            with_existing_session_runtime(&sessions, "visible-status", |runtime| {
                runtime.last_status.state.clone()
            }),
            Some(TerminalLifecycleState::Failed)
        ));
        assert!(
            SessionSpawnReservation::try_new(&sessions, "visible-status", None).is_ok(),
            "retaining visible status must not retain is_spawning"
        );
    }

    #[test]
    fn status_only_failed_runtime_remains_visible_and_retryable() {
        let sessions = make_spawn_sessions();
        with_session_runtime(
            &sessions,
            "failed-id",
            || SessionRuntime::new("failed-id"),
            |runtime| {
                runtime.last_status = TerminalStatusPayload {
                    session_id: "failed-id".into(),
                    state: TerminalLifecycleState::Failed,
                    message: Some("daemon list timed out".into()),
                    exit_code: None,
                };
                runtime.is_spawning = false;
            },
        );
        let state = with_existing_session_runtime(&sessions, "failed-id", |runtime| {
            runtime.last_status.state.clone()
        });
        assert!(matches!(state, Some(TerminalLifecycleState::Failed)));
        {
            let _retry = SessionSpawnReservation::try_new(&sessions, "failed-id", None)
                .expect("a visible failure must not block an explicit retry");
        }
        assert!(matches!(
            with_existing_session_runtime(&sessions, "failed-id", |runtime| {
                runtime.last_status.state.clone()
            }),
            Some(TerminalLifecycleState::Failed)
        ));
    }

    #[test]
    fn try_reserve_session_spawn_blocks_when_writer_already_set() {
        let sessions = make_spawn_sessions();
        with_session_runtime(
            &sessions,
            "running-id",
            || SessionRuntime::new("running-id"),
            |rt| {
                struct NoopWriter;
                impl std::io::Write for NoopWriter {
                    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                        Ok(buf.len())
                    }
                    fn flush(&mut self) -> std::io::Result<()> {
                        Ok(())
                    }
                }
                rt.writer = Some(Box::new(NoopWriter));
                rt.is_spawning = false;
            },
        );
        assert!(
            try_reserve_session_spawn(&sessions, "running-id").is_none(),
            "reservation against a fully-running session must lose"
        );
    }

    #[test]
    fn try_reserve_session_spawn_only_one_winner_under_thread_race() {
        let sessions = make_spawn_sessions();
        let session_id = "thread-race".to_string();
        let mut handles = Vec::new();
        let winners = Arc::new(Mutex::new(0u32));
        for _ in 0..16 {
            let s = sessions.clone();
            let id = session_id.clone();
            let w = winners.clone();
            handles.push(std::thread::spawn(move || {
                if try_reserve_session_spawn(&s, &id).is_some() {
                    *w.lock().unwrap() += 1;
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let winner_count = *winners.lock().unwrap();
        assert_eq!(
            winner_count, 1,
            "exactly one of 16 racing threads must win the reservation; got {winner_count}"
        );
    }

    #[test]
    fn is_session_spawn_active_reflects_lifecycle_states() {
        let sessions = make_spawn_sessions();
        assert!(!is_session_spawn_active(&sessions, "lifecycle"));
        assert!(try_reserve_session_spawn(&sessions, "lifecycle").is_some());
        assert!(is_session_spawn_active(&sessions, "lifecycle"));
        with_session_runtime(
            &sessions,
            "lifecycle",
            || SessionRuntime::new("lifecycle"),
            |rt| {
                rt.is_spawning = false;
            },
        );
        assert!(
            !is_session_spawn_active(&sessions, "lifecycle"),
            "after clearing is_spawning with writer/master still None, the session is not active"
        );
    }

    #[test]
    fn collect_workspace_session_ids_returns_only_target_workspace() {
        let ws_a = test_workspace_with_pane("ws-a", "a", "/a", None, None, None, "sess-a");
        let ws_b = test_workspace_with_pane("ws-b", "b", "/b", None, None, None, "sess-b");
        let snapshot = test_snapshot("ws-a", vec![ws_a, ws_b]);

        let a_ids = collect_workspace_session_ids(&snapshot, "ws-a");
        let b_ids = collect_workspace_session_ids(&snapshot, "ws-b");

        assert_eq!(a_ids, vec!["sess-a".to_string()]);
        assert_eq!(b_ids, vec!["sess-b".to_string()]);
        assert!(collect_workspace_session_ids(&snapshot, "ws-does-not-exist").is_empty());
    }

    #[test]
    fn collect_workspace_session_ids_walks_split_panes() {
        use crate::state::*;
        let mut ws = test_workspace("ws-tree", "t", "/t", None, None, None);
        ws.surfaces = vec![SurfaceSnapshot {
            surface_id: SurfaceId("surf".into()),
            title: "Terminal".into(),
            root: PaneNodeSnapshot::Split {
                pane_id: PaneId("split-root".into()),
                direction: SplitDirection::Horizontal,
                child_sizes: vec![0.5, 0.5],
                children: vec![
                    PaneNodeSnapshot::Terminal {
                        pane_id: PaneId("p1".into()),
                        session_id: SessionId("s1".into()),
                        title: "left".into(),
                    },
                    PaneNodeSnapshot::Terminal {
                        pane_id: PaneId("p2".into()),
                        session_id: SessionId("s2".into()),
                        title: "right".into(),
                    },
                ],
            },
            active_pane_id: PaneId("p1".into()),
        }];
        let snapshot = test_snapshot("ws-tree", vec![ws]);

        let ids = collect_workspace_session_ids(&snapshot, "ws-tree");
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&"s1".to_string()));
        assert!(ids.contains(&"s2".to_string()));
    }

    #[cfg(unix)]
    mod process_kill {
        use super::*;
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use serial_test::serial;
        use std::time::Instant;

        /// Liveness probe for a pid we do **not** own (no `Child` handle).
        /// Uses `libc::kill(pid, 0)` — sends no signal, only checks whether
        /// the pid is reachable. Returns `false` (== not alive) both when
        /// the process has fully exited AND been reaped, and when we have
        /// no permission to signal it (which should not happen in tests).
        ///
        /// Caveat: a zombie (exited but not yet reaped by its parent) still
        /// reports "alive" via this probe because the process-table entry
        /// exists. For children we own, use `try_wait_child` instead.
        fn is_alive(pid: i32) -> bool {
            // Safety: kill with signal 0 does not deliver anything; it only
            // checks whether the caller could signal the target.
            let ret = unsafe { libc::kill(pid, 0) };
            if ret == 0 {
                return true;
            }
            let err = std::io::Error::last_os_error().raw_os_error();
            err != Some(libc::ESRCH)
        }

        fn wait_until_gone(pid: i32, timeout: Duration) -> bool {
            let start = Instant::now();
            while start.elapsed() < timeout {
                if !is_alive(pid) {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            !is_alive(pid)
        }

        /// Wait for a `Child` that we own (via portable-pty) to be reaped.
        /// This is the correct probe for children we spawned ourselves —
        /// `libc::kill(pid, 0)` would return success on the zombie because
        /// its process-table entry still exists until we call `wait()`.
        /// `try_wait` reaps the zombie as soon as it sees one, giving us a
        /// definitive "this process has exited" signal.
        fn wait_child_gone(
            child: &mut Box<dyn portable_pty::Child + Send + Sync>,
            timeout: Duration,
        ) -> bool {
            let start = Instant::now();
            while start.elapsed() < timeout {
                match child.try_wait() {
                    Ok(Some(_)) => return true,
                    Ok(None) => {}
                    Err(_) => return true,
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            matches!(child.try_wait(), Ok(Some(_)) | Err(_))
        }

        fn spawn_on_pty(cmd: CommandBuilder) -> (Box<dyn portable_pty::Child + Send + Sync>, u32) {
            let pty = native_pty_system()
                .openpty(PtySize {
                    rows: 24,
                    cols: 80,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .expect("openpty");
            let child = pty.slave.spawn_command(cmd).expect("spawn");
            drop(pty.slave);
            let pid = child.process_id().expect("child pid");
            // Leak the master so the PTY fds stay open for the lifetime of
            // the test. Otherwise closing the master can deliver SIGHUP to
            // the child before we run our kill logic.
            std::mem::forget(pty.master);
            (child, pid)
        }

        #[test]
        #[serial]
        #[cfg(target_os = "linux")]
        fn read_foreground_job_reports_the_job_that_owns_the_terminal() {
            let (mut idle, idle_pid) = spawn_on_pty(CommandBuilder::new("cat"));
            std::thread::sleep(Duration::from_millis(100));
            assert_eq!(read_foreground_job(idle_pid), None);
            kill_session_tree(idle_pid);
            wait_child_gone(&mut idle, Duration::from_secs(2));

            let mut cmd = CommandBuilder::new("sh");
            cmd.arg("-c");
            cmd.arg("set -m; sleep 3600");
            let (mut shell, shell_pid) = spawn_on_pty(cmd);
            let start = Instant::now();
            let mut job = None;
            while job.is_none() && start.elapsed() < Duration::from_secs(5) {
                std::thread::sleep(Duration::from_millis(20));
                job = read_foreground_job(shell_pid);
            }

            let stat = std::fs::read_to_string(format!("/proc/{shell_pid}/stat")).ok();
            if let Some((_, tpgid)) = stat.as_deref().and_then(parse_stat_pgrp_tpgid) {
                if tpgid > 1 {
                    kill_session_tree(tpgid as u32);
                }
            }
            kill_session_tree(shell_pid);
            wait_child_gone(&mut shell, Duration::from_secs(2));

            assert_eq!(job.as_deref(), Some("sleep"));
        }

        /// The critical test: killpg must reach the *grandchild* of the PTY
        /// shell. This is the exact property we rely on — portable-pty's
        /// `setsid()` means the shell is a process-group leader, and any
        /// children it spawns inherit that PGID unless they detach themselves.
        /// A plain `sh` doing `sleep 3600 &` is the canonical case.
        #[test]
        #[serial]
        fn test_kill_session_tree_kills_grandchild() {
            let pty = native_pty_system()
                .openpty(PtySize {
                    rows: 24,
                    cols: 80,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .expect("openpty");
            let mut cmd = CommandBuilder::new("sh");
            cmd.arg("-c");
            cmd.arg("sleep 3600 & echo GRANDCHILD_PID=$! && wait");
            let mut child = pty.slave.spawn_command(cmd).expect("spawn");
            drop(pty.slave);
            let shell_pid = child.process_id().expect("shell pid");
            let mut reader = pty.master.try_clone_reader().expect("reader");

            let mut buf = [0u8; 1024];
            let mut accumulated = Vec::new();
            let start = Instant::now();
            let grandchild_pid: u32 = loop {
                if start.elapsed() > Duration::from_secs(5) {
                    panic!(
                        "timed out waiting for GRANDCHILD_PID in: {:?}",
                        String::from_utf8_lossy(&accumulated)
                    );
                }
                match reader.read(&mut buf) {
                    Ok(0) => panic!("PTY closed before GRANDCHILD_PID arrived"),
                    Ok(n) => {
                        accumulated.extend_from_slice(&buf[..n]);
                        if let Ok(text) = std::str::from_utf8(&accumulated) {
                            if let Some(line) = text.lines().find(|l| l.contains("GRANDCHILD_PID="))
                            {
                                let pid_str = line
                                    .split("GRANDCHILD_PID=")
                                    .nth(1)
                                    .unwrap()
                                    .trim()
                                    .trim_end_matches(|c: char| !c.is_ascii_digit());
                                break pid_str.parse().expect("parse pid");
                            }
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => panic!("read error: {e}"),
                }
            };

            assert!(is_alive(shell_pid as i32), "shell should be alive");
            assert!(
                is_alive(grandchild_pid as i32),
                "grandchild should be alive"
            );

            kill_session_tree(shell_pid);

            assert!(
                wait_child_gone(&mut child, Duration::from_secs(2)),
                "shell pid {shell_pid} should be exited + reaped \
                 after kill_session_tree"
            );
            // Grandchild is orphaned by the shell's death → init (pid 1)
            // adopts and reaps it. `libc::kill(pid, 0)` is the correct
            // probe here because we are not its parent. Init reaps
            // quickly but give it up to 3s to absorb CI jitter.
            assert!(
                wait_until_gone(grandchild_pid as i32, Duration::from_secs(3)),
                "grandchild pid {grandchild_pid} (the `sleep 3600 &`) should be \
                 gone after kill_session_tree — this is the whole point of killpg"
            );
            // Leak the master so closing it cannot deliver SIGHUP to any
            // still-exiting process.
            std::mem::forget(pty.master);
        }

        /// Calling kill_session_tree on a PID that has already been reaped
        /// (ESRCH path) must not panic or print spurious errors.
        #[test]
        #[serial]
        fn test_kill_session_tree_esrch_is_ok() {
            let cmd = CommandBuilder::new("true");
            let (mut child, pid) = spawn_on_pty(cmd);
            let _ = child.wait();
            std::thread::sleep(Duration::from_millis(50));
            assert!(!is_alive(pid as i32), "true should be gone after wait");

            kill_session_tree(pid);
        }

        #[test]
        #[serial]
        fn test_session_runtime_drop_kills_live_child() {
            let mut cmd = CommandBuilder::new("sleep");
            cmd.arg("3600");
            let (mut child, pid) = spawn_on_pty(cmd);
            assert!(is_alive(pid as i32));

            let mut runtime = SessionRuntime::new("drop-test");
            runtime.child_pid = Some(pid);
            drop(runtime);

            assert!(
                wait_child_gone(&mut child, Duration::from_secs(2)),
                "Drop impl should have killed and allowed reap of pid {pid}"
            );
        }

        #[test]
        #[serial]
        fn test_terminate_pty_session_double_call_is_noop() {
            let app = tauri::test::mock_app();
            let sessions = make_sessions();
            with_session_runtime(
                &sessions,
                "double",
                || SessionRuntime::new("double"),
                |runtime| {
                    runtime.child_pid = None;
                },
            );

            terminate_pty_session(app.handle(), &sessions, "double");
            terminate_pty_session(app.handle(), &sessions, "double");

            assert!(
                sessions.lock().unwrap().get("double").is_none(),
                "runtime should be gone after terminate_pty_session"
            );
        }

        /// Asserts the property we rely on for the whole fix: portable-pty
        /// puts every spawned child into its own session via `setsid()` in
        /// its Unix `pre_exec` hook, so the child's PGID equals its PID.
        /// If portable-pty ever regresses on this, `killpg(pid, ...)` would
        /// signal Codemux's own process group instead of the child — which
        /// this test would catch by asserting `getpgid(pid) == pid`.
        #[test]
        #[serial]
        fn test_portable_pty_child_pgid_equals_pid() {
            let mut cmd = CommandBuilder::new("sleep");
            cmd.arg("3600");
            let (mut child, pid) = spawn_on_pty(cmd);

            // SAFETY: `getpgid` is a simple POSIX call that reads the
            // process group id of the target pid. No memory concerns. A
            // return of -1 would indicate ESRCH/EPERM; we assert it's > 0.
            let pgid = unsafe { libc::getpgid(pid as i32) };
            assert!(pgid > 0, "getpgid({pid}) failed with {pgid}");
            assert_eq!(
                pgid as u32, pid,
                "portable-pty child PGID must equal its PID (setsid contract); \
                 got pgid={pgid} pid={pid}. If this fails, portable-pty regressed \
                 and `killpg` now targets Codemux's own process group."
            );

            kill_session_tree(pid);
            let _ = wait_child_gone(&mut child, Duration::from_secs(2));
        }

        #[test]
        #[serial]
        fn test_soak_ten_sessions_no_leaks() {
            let app = tauri::test::mock_app();
            const N: usize = 10;
            let sessions = make_sessions();
            let mut children: Vec<(Box<dyn portable_pty::Child + Send + Sync>, u32)> =
                Vec::with_capacity(N);

            for i in 0..N {
                let mut cmd = CommandBuilder::new("sleep");
                cmd.arg("3600");
                let (child, pid) = spawn_on_pty(cmd);
                let session_id = format!("soak-{i}");
                with_session_runtime(
                    &sessions,
                    &session_id,
                    || SessionRuntime::new(&session_id),
                    |runtime| {
                        runtime.child_pid = Some(pid);
                    },
                );
                children.push((child, pid));
            }

            for (_, pid) in &children {
                assert!(is_alive(*pid as i32), "soak child {pid} should be alive");
            }

            for i in 0..N {
                terminate_pty_session(app.handle(), &sessions, &format!("soak-{i}"));
            }

            {
                let guard = sessions.lock().unwrap();
                for i in 0..N {
                    assert!(
                        guard.get(&format!("soak-{i}")).is_none(),
                        "runtime soak-{i} should have been removed"
                    );
                }
            }
            for (mut child, pid) in children {
                assert!(
                    wait_child_gone(&mut child, Duration::from_secs(2)),
                    "soak pid {pid} should be exited + reaped"
                );
            }
        }

        /// Documents a known v1 limitation: if a grandchild calls `setsid`
        /// itself, it escapes the shell's process group and `killpg(shell_pgid, ...)`
        /// does NOT reach it. This test pins that behavior so anyone reading
        /// the test file understands the failure mode; if this test ever
        /// fails (i.e. the grandchild IS killed), it means we gained a
        /// tree-walking fallback and this limitation is no longer accurate.
        ///
        /// Track the `/proc`-walking tree-kill fallback as the fix if this
        /// becomes a real problem — e.g. if Claude CLI, an MCP server, or
        /// rust-analyzer is observed to call `setsid` in practice.
        #[test]
        #[serial]
        fn test_killpg_does_not_reach_setsid_detached_grandchild() {
            let pty = native_pty_system()
                .openpty(PtySize {
                    rows: 24,
                    cols: 80,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .expect("openpty");
            let mut cmd = CommandBuilder::new("sh");
            cmd.arg("-c");
            // `setsid --fork` always double-forks and exec's the target in
            // a new session. The inner `sh -c` prints its own `$$` (the
            // real session leader) so we can probe it. We cannot use
            // `$!` here because setsid's internal fork makes `$!` point
            // at the short-lived wrapper, not the real session leader.
            cmd.arg(
                "setsid --fork sh -c 'echo DETACHED_PID=$$; sleep 3600' & \
                 echo SHELL_READY; wait",
            );
            let mut child = pty.slave.spawn_command(cmd).expect("spawn");
            drop(pty.slave);
            let shell_pid = child.process_id().expect("shell pid");
            let mut reader = pty.master.try_clone_reader().expect("reader");

            let mut buf = [0u8; 1024];
            let mut accumulated = Vec::new();
            let start = Instant::now();
            let detached_pid: u32 = loop {
                if start.elapsed() > Duration::from_secs(5) {
                    panic!(
                        "timed out waiting for DETACHED_PID in: {:?}",
                        String::from_utf8_lossy(&accumulated)
                    );
                }
                match reader.read(&mut buf) {
                    Ok(0) => panic!("PTY closed before DETACHED_PID arrived"),
                    Ok(n) => {
                        accumulated.extend_from_slice(&buf[..n]);
                        if let Ok(text) = std::str::from_utf8(&accumulated) {
                            if let Some(line) = text.lines().find(|l| l.contains("DETACHED_PID=")) {
                                let pid_str = line
                                    .split("DETACHED_PID=")
                                    .nth(1)
                                    .unwrap()
                                    .trim()
                                    .trim_end_matches(|c: char| !c.is_ascii_digit());
                                break pid_str.parse().expect("parse pid");
                            }
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => panic!("read error: {e}"),
                }
            };

            // Confirm the detached child is in its own PGID.
            // SAFETY: `getpgid` reads the pgid of a pid we just read from
            // the PTY; no aliasing concerns.
            let detached_pgid = unsafe { libc::getpgid(detached_pid as i32) };
            assert!(
                detached_pgid > 0 && detached_pgid as u32 == detached_pid,
                "detached child should be its own pgid leader (pgid={detached_pgid} pid={detached_pid})"
            );
            assert_ne!(
                detached_pgid as u32, shell_pid,
                "detached child must not share the shell's pgid — that's the point of setsid"
            );

            kill_session_tree(shell_pid);
            assert!(
                wait_child_gone(&mut child, Duration::from_secs(2)),
                "shell pid {shell_pid} should still be killed by killpg"
            );

            std::thread::sleep(Duration::from_millis(100));
            assert!(
                is_alive(detached_pid as i32),
                "KNOWN LIMITATION: setsid-detached grandchild pid {detached_pid} \
                 should still be alive after killpg(shell_pgid). If this assertion \
                 fails, we gained a tree-kill fallback — update this test to reflect \
                 the new behavior."
            );

            // Clean up the detached child manually so the test leaves no
            // zombies behind. We're not its parent (init is, since the
            // shell died), so we use plain kill.
            // SAFETY: plain POSIX kill; detached_pid is a pid we own
            // transitively and are now cleaning up after the test.
            unsafe { libc::kill(detached_pid as i32, libc::SIGKILL) };
            let _ = wait_until_gone(detached_pid as i32, Duration::from_secs(2));

            std::mem::forget(pty.master);
        }

        // -- guard-path tests (pid <= 1) ---------------------------------
        //
        // These tests verify that `kill_session_tree` refuses dangerous
        // PIDs without invoking `killpg`. The only way to *prove* killpg
        // wasn't called is to show that a known innocent process still
        // exists after the call — if `kill_session_tree(0)` reached
        // `killpg(0, SIGKILL)` it would signal our own process group and
        // everything we spawned (the witness sleep, plus the test runner
        // itself) would die.

        #[test]
        #[serial]
        fn test_kill_session_tree_rejects_pid_zero_and_one() {
            let mut cmd = CommandBuilder::new("sleep");
            cmd.arg("3600");
            let (mut witness, witness_pid) = spawn_on_pty(cmd);
            assert!(is_alive(witness_pid as i32));

            for pid in [0, 1] {
                kill_session_tree(pid);
                assert!(
                    is_alive(witness_pid as i32),
                    "witness pid {witness_pid} should still be alive — \
                     kill_session_tree({pid}) must not reach killpg()"
                );
            }

            kill_session_tree(witness_pid);
            let _ = wait_child_gone(&mut witness, Duration::from_secs(2));
        }

    }

    #[test]
    fn tail_pty_output_cases() {
        let ten_lines = (1..=10).map(|i| format!("line-{i}")).collect::<Vec<_>>().join("\n");
        let cases: [(&[u8], usize, &str, usize, usize, bool); 6] = [
            (b"", 200, "", 1, 1, false),
            (b"alpha\nbeta\ngamma", 200, "alpha\nbeta\ngamma", 3, 3, false),
            (b"first\r\nsecond\r\nthird", 200, "first\nsecond\nthird", 3, 3, false),
            (ten_lines.as_bytes(), 3, "line-8\nline-9\nline-10", 10, 3, true),
            (b"alpha\nbeta\ngamma", 0, "gamma", 3, 1, true),
            (b"alpha\n\xFF\xFE\xFD\nbeta", 200, "alpha\n\u{FFFD}\u{FFFD}\u{FFFD}\nbeta", 3, 3, false),
        ];
        for (raw, cap, data, total, returned, truncated) in cases {
            assert_eq!(
                tail_pty_output(raw, cap),
                (data.to_string(), total, returned, truncated),
                "{:?} cap={cap}",
                String::from_utf8_lossy(raw)
            );
        }
    }

    // ── read_terminal_output integration ───────────────────────────────
    //
    // Exercises the full PtyState lookup → chunk-collect → tail path,
    // bypassing the Tauri State wrapper since `read_terminal_output`
    // takes plain `&PtyState`/`&AppStateStore` refs. Guards the
    // `read_terminal` socket command against regressions in the
    // session-resolution and pending-output-aggregation logic.

    #[test]
    fn read_terminal_output_missing_session_errors() {
        let pty = PtyState::default();
        let app = crate::state::AppStateStore::default();
        let err = read_terminal_output(&pty, &app, None, Some("does-not-exist".to_string()))
            .expect_err("missing session must error");
        assert!(err.contains("does-not-exist"));
    }

    #[test]
    fn read_terminal_output_no_active_session_errors() {
        let pty = PtyState::default();
        let app = crate::state::AppStateStore::default();
        app.clear_workspaces();
        let err =
            read_terminal_output(&pty, &app, None, None).expect_err("no active session must error");
        assert!(
            err.to_lowercase().contains("no active"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn read_terminal_output_concatenates_chunks() {
        let pty = PtyState::default();
        let app = crate::state::AppStateStore::default();

        with_session_runtime(
            &pty.sessions,
            "sess-read",
            || SessionRuntime::new("sess-read"),
            |runtime| {
                runtime.pending_output.push_back(b"hello\n".to_vec());
                runtime.pending_output.push_back(b"world".to_vec());
            },
        );

        let out =
            read_terminal_output(&pty, &app, Some(10), Some("sess-read".to_string())).unwrap();
        assert_eq!(out.session_id, "sess-read");
        assert_eq!(out.data, "hello\nworld");
        assert_eq!(out.total_lines, 2);
        assert_eq!(out.lines_returned, 2);
        assert!(!out.truncated);
    }

    #[test]
    fn read_terminal_output_default_when_lines_none() {
        let pty = PtyState::default();
        let app = crate::state::AppStateStore::default();

        with_session_runtime(
            &pty.sessions,
            "sess-default",
            || SessionRuntime::new("sess-default"),
            |runtime| {
                let bulk = (1..=250)
                    .map(|i| format!("ln-{i}\n"))
                    .collect::<Vec<_>>()
                    .join("");
                runtime.pending_output.push_back(bulk.into_bytes());
            },
        );

        let out = read_terminal_output(&pty, &app, None, Some("sess-default".to_string())).unwrap();
        assert_eq!(
            out.lines_returned, READ_TERMINAL_DEFAULT_LINES,
            "default line count must be {READ_TERMINAL_DEFAULT_LINES}"
        );
        assert!(
            out.truncated,
            "older lines beyond the default must be dropped"
        );
        assert_eq!(out.total_lines, 251);
    }

    #[test]
    fn read_terminal_output_clamps_to_max() {
        let pty = PtyState::default();
        let app = crate::state::AppStateStore::default();

        with_session_runtime(
            &pty.sessions,
            "sess-clamp",
            || SessionRuntime::new("sess-clamp"),
            |runtime| {
                let bulk = (1..=6000)
                    .map(|i| format!("ln-{i}\n"))
                    .collect::<Vec<_>>()
                    .join("");
                runtime.pending_output.push_back(bulk.into_bytes());
            },
        );

        let out = read_terminal_output(&pty, &app, Some(1_000_000), Some("sess-clamp".to_string()))
            .unwrap();
        assert_eq!(
            out.lines_returned, READ_TERMINAL_MAX_LINES,
            "must clamp to READ_TERMINAL_MAX_LINES ({READ_TERMINAL_MAX_LINES})"
        );
        assert!(out.truncated);
    }

}
