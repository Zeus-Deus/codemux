//! The `codemux pty-daemon` subprocess.
//!
//! Run as: `codemux pty-daemon --socket /path/to/sock`.
//!
//! Lifetime: started detached by the Tauri app on first need, outlives the
//! app (intentionally — this is the whole point of step 1). Adopted by the
//! next Tauri startup via `manifest::read_manifest` + `Hello` handshake.
//!
//! Concurrency model:
//! - One tokio task per inbound client connection (the Tauri app opens one
//!   per session it cares about, plus a control connection for List/Spawn).
//! - One blocking std::thread per spawned PTY for the read loop, draining
//!   the master fd into the daemon's per-session output buffer; the buffer
//!   fans out to whichever client connection is currently attached.
//!
//! Cross-platform note: today only Unix (tokio `UnixListener`). Windows
//! named-pipe support is the obvious follow-up; the protocol and supervisor
//! are already cfg-agnostic.

use crate::pty_daemon::manifest::{remove_manifest, write_manifest, DaemonManifest};
use crate::pty_daemon::protocol::{
    ClientRequest, DaemonSessionInfo, Frame, ServerEvent, ServerResponse, GUARDED_SHELLS_SUPPORTED,
    PREPARED_SPAWN_SUPPORTED, PROTOCOL_VERSION,
};
use base64::Engine;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, Mutex};
use uuid::Uuid;

/// Path of the per-socket liveness pidfile, set once in `run()`. A
/// `<socket>.pid` sidecar lets an SSH-tunnel reconnect (and the host-side
/// "is a daemon already serving this socket?" probe) decide whether to
/// reuse a still-running detached daemon or spawn a fresh one — without
/// depending on the single shared `pty-daemon-manifest.json` (which a
/// per-workspace remote daemon would clobber). The daemon owns the file:
/// it writes it on bind and removes it on clean exit (idle-reap /
/// Shutdown).
///
/// Unix-only: the daemon's `run` loop is `#[cfg(unix)]` (Unix-socket
/// based), so these helpers have no consumer on Windows.
#[cfg(unix)]
static PID_FILE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// The Claude Code plugin this daemon's shells get, set only by a remote
/// host's `codemux-remote pty-daemon`: the desktop prepares its own plugin
/// and sends it in each local spawn's env, and never sends a desktop path to
/// a host (see `claude_plugin`).
static HOST_CLAUDE_PLUGIN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Gives every shell this daemon starts the host's own Claude Code plugin.
pub fn set_host_claude_plugin(dir: PathBuf) {
    let _ = HOST_CLAUDE_PLUGIN.set(dir);
}

/// `<socket>.pid` — the pidfile path for a given daemon socket. Pure so the
/// host-side reconnect shell and tests agree on the location.
#[cfg(unix)]
pub fn pid_file_for(socket_path: &std::path::Path) -> PathBuf {
    let mut raw = socket_path.as_os_str().to_os_string();
    raw.push(".pid");
    PathBuf::from(raw)
}

/// Write `<socket>.pid` containing this daemon's pid and remember it for
/// removal on exit. Best-effort: a failure just means a reconnect can't
/// confirm liveness and will spawn a fresh daemon (correct, if wasteful).
#[cfg(unix)]
fn write_pid_file(socket_path: &std::path::Path) {
    let path = pid_file_for(socket_path);
    if let Err(error) = std::fs::write(&path, std::process::id().to_string()) {
        eprintln!("[codemux::pty_daemon] WARNING: could not write pidfile {path:?}: {error}");
    }
    let _ = PID_FILE.set(path);
}

/// Remove the pidfile written by `write_pid_file`. Idempotent; no-op if the
/// daemon never wrote one.
#[cfg(unix)]
fn remove_pid_file() {
    if let Some(path) = PID_FILE.get() {
        let _ = std::fs::remove_file(path);
    }
}

/// Capacity of the per-session output broadcast channel. Tuned for
/// short-lived disconnects: roughly 30 seconds of typical TUI redraw output
/// at 64KB chunks. A consumer that lags past this has lost bytes, so the
/// daemon resyncs it: `RESYNC_PREFIX` followed by a fresh replay snapshot.
const OUTPUT_CHANNEL_CAPACITY: usize = 512;

/// Sent ahead of the snapshot when a lagged client is resynced. CAN aborts
/// any escape sequence the dropped bytes cut short, and RIS resets the
/// terminal so the snapshot redraws onto a clean screen instead of on top of
/// whatever the partial stream left behind. RIS also clears terminal modes
/// (alt screen, mouse, bracketed paste), so a full-screen app may need to
/// redraw if the replay buffer no longer holds the sequences that set them.
pub(crate) const RESYNC_PREFIX: &[u8] = b"\x18\x1bc";

/// Maximum size of the "cold-start replay" buffer per session. Captures
/// recent output so a freshly-attached client sees something on-screen
/// instead of an empty terminal. 256KB is enough for ~one screenful of an
/// alt-screen TUI; for shell scrollback we rely on the existing
/// `scrollback.rs` system.
const REPLAY_BUFFER_BYTES: usize = 256 * 1024;

/// Flow-control backstop: the maximum time the read loop will honour a
/// `flow_paused` flag before force-resuming. A healthy client clears the
/// flag within milliseconds (as soon as its xterm write queue drains), so
/// this only ever fires when the client crashed, wedged, or lost the resume
/// frame. Force-resuming bounds the worst case to "a stuck pane self-heals
/// in ~this long" instead of "the child is blocked on write forever".
const FLOW_MAX_PARK: Duration = Duration::from_secs(10);

/// Poll interval for the read loop's pause gate. Small enough that a resume
/// is observed promptly, large enough that a parked thread costs ~nothing.
const FLOW_PARK_POLL: Duration = Duration::from_millis(10);

/// Frames pushed through a session's broadcast channel. The reader thread
/// emits `Output` for every PTY chunk; the waiter thread emits `Exited`
/// exactly once when the child finally exits. Connection handlers map each
/// variant to the matching `ServerEvent`.
#[derive(Clone, Debug)]
enum SessionFrame {
    Output(Vec<u8>),
    Exited(i32),
}

struct DaemonSession {
    session_id: String,
    shell_id: Uuid,
    workspace_id: String,
    pid: u32,
    argv: Vec<String>,
    cwd: String,
    rows: u16,
    cols: u16,
    created_at: i64,
    /// PTY master, behind a Mutex so the resize path (request handler) and
    /// the writer path (also request handler) don't race. The reader runs
    /// on a dedicated std::thread holding its own `try_clone_reader`.
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    /// Writer half, also mutex-guarded for the same reason.
    writer: Arc<Mutex<Box<dyn std::io::Write + Send>>>,
    /// Broadcast channel for output AND exit frames. Each attached client
    /// owns one receiver; the read thread and waiter thread are the only
    /// senders.
    frame_tx: broadcast::Sender<SessionFrame>,
    /// Cold-start replay window. Evicting old bytes leaves the rest in place.
    replay: Arc<Mutex<VecDeque<u8>>>,
    /// Final exit code once the waiter thread has reaped the child. Used
    /// by late attachers who connect after the child exited: they see this
    /// value in the `Listed` response instead of getting silence.
    exit_code: Arc<Mutex<Option<i32>>>,
    /// Terminal output flow control. When `true`, the per-session read
    /// thread stops draining the master fd, so the child blocks on write
    /// once the kernel PTY buffer fills. Set/cleared by `SetFlowPaused`;
    /// force-cleared on `Attach` and `Close` and by the read loop's
    /// `FLOW_MAX_PARK` backstop. Shared (Arc) with the read thread.
    flow_paused: Arc<AtomicBool>,
}

/// One connection's view of a session's output.
struct Subscription {
    // Retain the snapshot even after the waiter removes an exited session.
    session: Arc<DaemonSession>,
    request_id: Option<u64>,
    tagged: bool,
    rx: broadcast::Receiver<SessionFrame>,
    /// Frames owed to this connection alone, delivered before anything on
    /// `rx`: the replay snapshot, plus `Exited` for an already-ended session.
    backlog: VecDeque<SessionFrame>,
    /// First live frame (or lag signal) that woke the connection.
    ready: Option<Result<SessionFrame, broadcast::error::TryRecvError>>,
}

#[cfg(unix)]
impl Subscription {
    fn try_next(&mut self) -> Result<SessionFrame, broadcast::error::TryRecvError> {
        self.backlog
            .pop_front()
            .map(Ok)
            .or_else(|| self.ready.take())
            .unwrap_or_else(|| self.rx.try_recv())
    }

    async fn wait_ready(&mut self) {
        use broadcast::error::{RecvError, TryRecvError};
        // recv is cancellation safe. Once ready, stash the result before
        // yielding so the existing replay/lag handling sees it exactly once.
        self.ready = Some(self.rx.recv().await.map_err(|error| match error {
            RecvError::Closed => TryRecvError::Closed,
            RecvError::Lagged(n) => TryRecvError::Lagged(n),
        }));
    }
}

#[cfg(unix)]
async fn wait_for_output(attached: &mut HashMap<String, Subscription>) {
    use futures_util::{stream::FuturesUnordered, StreamExt};
    // The app normally has a connection per shell. Avoid allocating on
    // that path. Other clients can subscribe to several shells at once.
    if attached.len() == 1 {
        attached.values_mut().next().unwrap().wait_ready().await;
    } else {
        let mut waits: FuturesUnordered<_> = attached
            .values_mut()
            .map(Subscription::wait_ready)
            .collect();
        waits.next().await;
    }
}

fn append_replay(replay: &mut VecDeque<u8>, chunk: &[u8]) {
    let chunk = &chunk[chunk.len().saturating_sub(REPLAY_BUFFER_BYTES)..];
    let excess = (replay.len() + chunk.len()).saturating_sub(REPLAY_BUFFER_BYTES);
    replay.drain(..excess);
    replay.extend(chunk);
}

/// Match a standalone xterm mode report (DECRPM) to the non-printing
/// query (DECRQM) that caused it. Replaying a query that already got its
/// answer can inject a second reply into the user's next shell command.
fn answered_mode_query(report: &[u8]) -> Option<Vec<u8>> {
    let params = report.strip_prefix(b"\x1b[")?.strip_suffix(b"$y")?;
    let [mode @ .., b';', b'0'..=b'4'] = params else {
        return None;
    };
    let digits = mode.strip_prefix(b"?").unwrap_or(mode);
    if !(1..=5).contains(&digits.len()) || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    Some([b"\x1b[".as_slice(), mode, b"$p"].concat())
}

/// Subscribe to live output and capture the replay snapshot as one step.
/// The read loop appends and publishes each chunk under the same replay
/// lock, so every chunk lands in exactly one of the snapshot or `rx`.
async fn subscribe(session: &Arc<DaemonSession>, prefix: &[u8]) -> Subscription {
    let replay = session.replay.lock().await;
    let exit_code = session.exit_code.lock().await;
    let rx = session.frame_tx.subscribe();
    let mut snapshot = Vec::with_capacity(prefix.len() + replay.len());
    snapshot.extend_from_slice(prefix);
    let (first, second) = replay.as_slices();
    snapshot.extend_from_slice(first);
    snapshot.extend_from_slice(second);
    let mut backlog = VecDeque::new();
    if !snapshot.is_empty() {
        backlog.push_back(SessionFrame::Output(snapshot));
    }
    // Late-attachers to an exited session: emit Exited immediately so they
    // don't sit waiting on a dead channel. Capture the code and subscribe
    // under the waiter's publication lock, so Exited is delivered once.
    if let Some(code) = *exit_code {
        backlog.push_back(SessionFrame::Exited(code));
    }
    drop(exit_code);
    drop(replay);
    Subscription {
        session: session.clone(),
        request_id: None,
        tagged: false,
        rx,
        backlog,
        ready: None,
    }
}

const SPAWN_PREPARATION_TTL: Duration = Duration::from_secs(30);

struct PreparedSpawn {
    shell_id: Uuid,
    expires_at: Instant,
}

#[derive(Default)]
struct DaemonState {
    sessions: HashMap<String, Arc<DaemonSession>>,
    prepared_spawns: HashMap<String, PreparedSpawn>,
    spawning: HashMap<String, Uuid>,
}

impl DaemonState {
    fn prune_spawn_preparations(&mut self, now: Instant) {
        self.prepared_spawns.retain(|_, permit| permit.expires_at > now);
    }

    fn is_idle(&mut self) -> bool {
        self.prune_spawn_preparations(Instant::now());
        self.sessions.is_empty() && self.prepared_spawns.is_empty() && self.spawning.is_empty()
    }

    fn has_shell_or_active_spawn(&self, session_id: &str) -> bool {
        self.sessions.contains_key(session_id) || self.spawning.contains_key(session_id)
    }
}

enum SpawnClaim {
    Immediate(Option<Uuid>),
    Prepared(Uuid),
}

type SharedState = Arc<Mutex<DaemonState>>;

/// Entry point for `codemux pty-daemon`. Binds the Unix socket, writes the
/// manifest, then accepts client connections until shutdown.
///
/// Windows path is not implemented yet — the binary's CLI dispatcher
/// returns a clear error and exits. The Tauri-side supervisor's
/// `circuit_is_open()` check + `daemon_path_viable()` on Windows already
/// make this unreachable on Windows in practice, but we keep the
/// cfg-gate so a careless user running `codemux pty-daemon` by hand on
/// Windows gets a readable failure instead of a link error.
#[cfg(not(unix))]
pub async fn run(_socket_path: PathBuf) -> Result<(), String> {
    Err("codemux pty-daemon is not yet implemented on Windows".into())
}

#[cfg(unix)]
pub async fn run(socket_path: PathBuf) -> Result<(), String> {
    use tokio::net::UnixListener;

    // Tear down any stale socket file from a previous crashed daemon. If the
    // file is still alive and bound by another process, the bind below will
    // fail with EADDRINUSE — that's the correct behavior (we don't double-
    // bind).
    if socket_path.exists() {
        let _ = std::fs::remove_file(&socket_path);
    }

    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("create socket parent {:?}: {e}", parent))?;
    }

    let listener = UnixListener::bind(&socket_path)
        .map_err(|e| format!("bind {:?}: {e}", socket_path))?;

    // Restrict socket to the current user. Tokio doesn't expose this on
    // bind, so we chmod after the fact.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("Restrict socket permissions on {socket_path:?}: {error}"))?;
    }

    let manifest = DaemonManifest {
        pid: std::process::id(),
        socket_path: socket_path.clone(),
        daemon_version: env!("CARGO_PKG_VERSION").to_string(),
        protocol_version: PROTOCOL_VERSION,
        started_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
    };
    if let Err(error) = write_manifest(&manifest) {
        eprintln!(
            "[codemux::pty_daemon] WARNING: could not write manifest: {error} (adoption from this run will fail)"
        );
    }

    // Per-socket liveness pidfile. The shared manifest above is a single
    // file that a second per-workspace remote daemon would clobber; the
    // pidfile is keyed to this socket so the SSH-tunnel reconnect probe can
    // tell whether THIS socket already has a live (detached) daemon to
    // reuse — the mechanism behind "close the app, the host agent keeps
    // running, reopen reattaches."
    write_pid_file(&socket_path);

    let state: SharedState = Arc::new(Mutex::new(DaemonState::default()));

    eprintln!(
        "[codemux::pty_daemon] listening on {:?} pid={} version={}",
        socket_path,
        std::process::id(),
        env!("CARGO_PKG_VERSION"),
    );

    // Idle reaper: a daemon with zero live sessions continuously for
    // `IDLE_REAP` removes its manifest and exits, so an abandoned daemon
    // doesn't linger forever and stale manifests don't confuse the next
    // adoption. HARD GUARD: it re-checks the session count under the same
    // lock immediately before exit, so it can NEVER reap with a live
    // session — and any spawn/attach naturally resets the idle clock by
    // making `sessions` non-empty on the next check.
    {
        let reaper_state = state.clone();
        let reaper_socket = socket_path.clone();
        tokio::spawn(async move {
            const CHECK_INTERVAL: std::time::Duration =
                std::time::Duration::from_secs(60);
            const IDLE_REAP: std::time::Duration =
                std::time::Duration::from_secs(3600);
            let mut idle_since: Option<tokio::time::Instant> =
                Some(tokio::time::Instant::now());
            loop {
                tokio::time::sleep(CHECK_INTERVAL).await;
                if !reaper_state.lock().await.is_idle() {
                    idle_since = None;
                    continue;
                }
                let since =
                    idle_since.get_or_insert_with(tokio::time::Instant::now);
                if since.elapsed() < IDLE_REAP {
                    continue;
                }
                // Re-check under the lock right before exit — never reap a
                // daemon that just gained a session between the poll and now.
                if !reaper_state.lock().await.is_idle() {
                    idle_since = None;
                    continue;
                }
                eprintln!(
                    "[codemux::pty_daemon] idle with no sessions for {IDLE_REAP:?} — \
                     removing manifest and exiting"
                );
                remove_manifest();
                remove_pid_file();
                let _ = std::fs::remove_file(&reaper_socket);
                std::process::exit(0);
            }
        });
    }

    loop {
        match listener.accept().await {
            Ok((stream, _addr)) => {
                if crate::control_identity::local_peer_credentials(&stream).is_err() {
                    continue;
                }
                let conn_state = state.clone();
                tokio::spawn(async move {
                    if let Err(error) = handle_connection(stream, conn_state).await {
                        eprintln!("[codemux::pty_daemon] connection ended: {error}");
                    }
                });
            }
            Err(error) => {
                eprintln!("[codemux::pty_daemon] accept failed: {error}");
                // Brief backoff; a tight loop on EMFILE would burn CPU.
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
        }
    }
}

#[cfg(unix)]
async fn handle_connection(
    stream: tokio::net::UnixStream,
    state: SharedState,
) -> Result<(), String> {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    // Each client connection holds receivers for whatever sessions it's
    // attached to. When the receiver yields a frame, we forward to the
    // socket. Detach removes the entry.
    let mut attached: HashMap<String, Subscription> = HashMap::new();

    // A terminal can wake the connection halfway through a paste. Keep
    // the partial request across output drains until the newline arrives.
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let mut to_detach: Vec<String> = Vec::new();
        for (sid, sub) in attached.iter_mut() {
            loop {
                let frame = match sub.try_next() {
                    Ok(frame) => frame,
                    Err(broadcast::error::TryRecvError::Empty) => break,
                    Err(broadcast::error::TryRecvError::Lagged(skipped)) => {
                        // Frames were dropped, so the client's terminal is
                        // now missing bytes. Resync it from the replay
                        // buffer rather than carrying on corrupted.
                        eprintln!(
                            "[codemux::pty_daemon] client lagged {skipped} frames on \
                             session {sid}, resyncing from replay"
                        );
                        let mut replay = subscribe(&sub.session, RESYNC_PREFIX).await;
                        replay.request_id = sub.request_id;
                        replay.tagged = sub.tagged;
                        *sub = replay;
                        continue;
                    }
                    Err(broadcast::error::TryRecvError::Closed) => {
                        // Publication ended; detach.
                        to_detach.push(sid.clone());
                        break;
                    }
                };
                match frame {
                    SessionFrame::Output(data) => {
                        let frame = Frame::Event(ServerEvent::Output {
                            session_id: sid.clone(),
                            attachment_id: sub.request_id.filter(|_| sub.tagged),
                            data_b64: base64::engine::general_purpose::STANDARD.encode(&data),
                        });
                        write_frame(&mut write_half, &frame).await?;
                    }
                    SessionFrame::Exited(code) => {
                        let frame = Frame::Event(ServerEvent::Exited {
                            session_id: sid.clone(),
                            attachment_id: sub.request_id.filter(|_| sub.tagged),
                            exit_code: code,
                        });
                        write_frame(&mut write_half, &frame).await?;
                        // The session will be removed by the waiter
                        // thread; we just detach our local receiver.
                        to_detach.push(sid.clone());
                        break;
                    }
                }
            }
        }
        for sid in to_detach {
            attached.remove(&sid);
        }

        // Both reads are cancellation safe. Idle connections sleep until
        // real socket or PTY traffic, including an exit from a quiet shell.
        let chunk = tokio::select! {
            read = reader.fill_buf() => read.map_err(|error| format!("read: {error}"))?,
            _ = wait_for_output(&mut attached), if !attached.is_empty() => continue,
        };
        if chunk.is_empty() {
            return Ok(()); // EOF — client closed
        }
        let newline = chunk.iter().position(|&b| b == b'\n');
        let take = newline.map_or(chunk.len(), |i| i + 1);
        pending.extend_from_slice(&chunk[..take]);
        reader.consume(take);
        if newline.is_none() {
            continue; // partial line — keep accumulating across iterations
        }

        let line_bytes = std::mem::take(&mut pending);
        let line = match std::str::from_utf8(&line_bytes) {
            Ok(text) => text,
            Err(_) => {
                let frame = Frame::Response(ServerResponse::Error {
                    request_id: 0,
                    message: "invalid request: non-utf8 line".to_string(),
                });
                write_frame(&mut write_half, &frame).await?;
                continue;
            }
        };
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed.is_empty() {
            continue;
        }
        let req: ClientRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(error) => {
                eprintln!("[codemux::pty_daemon] invalid request: {error}: {trimmed}");
                let frame = Frame::Response(ServerResponse::Error {
                    request_id: 0,
                    message: format!("invalid request: {error}"),
                });
                write_frame(&mut write_half, &frame).await?;
                continue;
            }
        };

        let resp = handle_request(req, state.clone(), &mut attached).await;
        write_frame(&mut write_half, &Frame::Response(resp)).await?;
    }
}

#[cfg(unix)]
async fn write_frame(
    write_half: &mut tokio::net::unix::OwnedWriteHalf,
    frame: &Frame,
) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(frame).map_err(|e| format!("serialize: {e}"))?;
    bytes.push(b'\n');
    write_half
        .write_all(&bytes)
        .await
        .map_err(|e| format!("write: {e}"))
}

async fn handle_request(
    req: ClientRequest,
    state: SharedState,
    attached: &mut HashMap<String, Subscription>,
) -> ServerResponse {
    match req {
        ClientRequest::Hello { request_id } => ServerResponse::Hello {
            request_id,
            protocol_version: PROTOCOL_VERSION,
            daemon_pid: std::process::id(),
            daemon_version: env!("CARGO_PKG_VERSION").to_string(),
            host_claude_plugin: HOST_CLAUDE_PLUGIN.get().is_some(),
            guarded_shells: GUARDED_SHELLS_SUPPORTED,
            prepared_spawn: PREPARED_SPAWN_SUPPORTED,
        },
        ClientRequest::PrepareOwnedSpawn { request_id, session_id, shell_id } => {
            let mut guard = state.lock().await;
            let now = Instant::now();
            guard.prune_spawn_preparations(now);
            if guard.has_shell_or_active_spawn(&session_id) {
                return ServerResponse::Error {
                    request_id,
                    message: format!("session {session_id} already exists in daemon"),
                };
            }
            guard.prepared_spawns.insert(session_id, PreparedSpawn {
                shell_id,
                expires_at: now + SPAWN_PREPARATION_TTL,
            });
            ServerResponse::SpawnPrepared { request_id }
        }
        ClientRequest::Spawn {
            request_id,
            session_id,
            workspace_id,
            shell_id,
            argv,
            cwd,
            env,
            rows,
            cols,
        } => {
            let result = spawn_pty(
                &state, session_id.clone(), SpawnClaim::Immediate(shell_id),
                workspace_id, argv, cwd, env, rows, cols,
            ).await;
            spawn_response(request_id, session_id, result)
        }
        ClientRequest::SpawnOwned {
            request_id,
            session_id,
            shell_id,
            workspace_id,
            argv,
            cwd,
            env,
            rows,
            cols,
        } => {
            let result = spawn_pty(
                &state, session_id.clone(), SpawnClaim::Prepared(shell_id),
                workspace_id, argv, cwd, env, rows, cols,
            ).await;
            spawn_response(request_id, session_id, result)
        }
        ClientRequest::Attach {
            request_id,
            session_id,
        } => attach_session(&state, attached, request_id, session_id, None).await,
        ClientRequest::AttachOwned {
            request_id,
            session_id,
            shell_id,
        } => attach_session(&state, attached, request_id, session_id, Some(shell_id)).await,
        ClientRequest::Detach {
            request_id,
            session_id,
        } => {
            attached.remove(&session_id);
            ServerResponse::Detached {
                request_id,
                session_id,
            }
        }
        ClientRequest::Write {
            request_id,
            session_id,
            data_b64,
        } => {
            let session = {
                let guard = state.lock().await;
                guard.sessions.get(&session_id).cloned()
            };
            let session = match session {
                Some(s) => s,
                None => {
                    return ServerResponse::Error {
                        request_id,
                        message: format!("unknown session {session_id}"),
                    };
                }
            };
            let bytes = match base64::engine::general_purpose::STANDARD.decode(&data_b64) {
                Ok(b) => b,
                Err(error) => {
                    return ServerResponse::Error {
                        request_id,
                        message: format!("invalid base64: {error}"),
                    };
                }
            };
            // Acquire in request order before entering the blocking pool.
            // The owned guard keeps later input serialized even if this
            // request is cancelled while the synchronous PTY write runs.
            let mut writer = Arc::clone(&session.writer).lock_owned().await;
            match tokio::task::spawn_blocking(move || {
                writer
                    .write_all(&bytes)
                    .map_err(|error| format!("pty write: {error}"))?;
                writer.flush().map_err(|error| format!("pty flush: {error}"))?;
                // Only change history after successful delivery. Leave live
                // bytes alone and keep any later, unanswered mode requests.
                if let Some(query) = answered_mode_query(&bytes) {
                    let mut replay = session.replay.blocking_lock();
                    let history = replay.make_contiguous();
                    if let Some(at) = history.windows(query.len()).position(|w| w == query) {
                        replay.drain(at..at + query.len());
                    }
                }
                Ok(())
            })
            .await
            {
                Ok(Ok(())) => ServerResponse::Written { request_id },
                Ok(Err(message)) => ServerResponse::Error {
                    request_id,
                    message,
                },
                Err(error) => ServerResponse::Error {
                    request_id,
                    message: format!("pty write task: {error}"),
                },
            }
        }
        ClientRequest::Resize {
            request_id,
            session_id,
            rows,
            cols,
        } => {
            let session = {
                let guard = state.lock().await;
                guard.sessions.get(&session_id).cloned()
            };
            let session = match session {
                Some(s) => s,
                None => {
                    return ServerResponse::Error {
                        request_id,
                        message: format!("unknown session {session_id}"),
                    };
                }
            };
            let master = session.master.lock().await;
            if let Err(error) = master.resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            }) {
                return ServerResponse::Error {
                    request_id,
                    message: format!("resize: {error}"),
                };
            }
            ServerResponse::Resized { request_id }
        }
        ClientRequest::Close {
            request_id,
            session_id,
        } => {
            let session = state.lock().await.sessions.remove(&session_id);
            if let Some(session) = session {
                terminate_session(&session);
            }
            ServerResponse::Closed { request_id, attachment_id: None }
        }
        ClientRequest::CloseOwned {
            request_id,
            session_id,
            shell_id,
        } => {
            let (session, attachment_id) = {
                let mut guard = state.lock().await;
                let session = if guard.sessions.get(&session_id)
                    .is_some_and(|session| session.shell_id == shell_id)
                {
                    guard.sessions.remove(&session_id)
                } else {
                    None
                };
                if guard.spawning.get(&session_id) == Some(&shell_id) {
                    guard.spawning.remove(&session_id);
                }
                if guard.prepared_spawns.get(&session_id)
                    .is_some_and(|permit| permit.shell_id == shell_id)
                {
                    guard.prepared_spawns.remove(&session_id);
                }
                let attachment_id = if attached.get(&session_id)
                    .is_some_and(|subscription| subscription.session.shell_id == shell_id)
                {
                    attached.remove(&session_id).and_then(|subscription| subscription.request_id)
                } else {
                    None
                };
                (session, attachment_id)
            };
            if let Some(session) = session {
                terminate_session(&session);
            }
            ServerResponse::Closed { request_id, attachment_id }
        }
        ClientRequest::List { request_id } => {
            let guard = state.lock().await;
            let sessions: Vec<DaemonSessionInfo> = guard
                .sessions
                .values()
                .map(|s| DaemonSessionInfo {
                    session_id: s.session_id.clone(),
                    shell_id: Some(s.shell_id),
                    workspace_id: s.workspace_id.clone(),
                    pid: s.pid,
                    argv: s.argv.clone(),
                    cwd: s.cwd.clone(),
                    rows: s.rows,
                    cols: s.cols,
                    created_at: s.created_at,
                })
                .collect();
            ServerResponse::Listed {
                request_id,
                sessions,
            }
        }
        ClientRequest::Shutdown { request_id } => {
            // Best-effort: kill everything, drop the manifest, exit.
            let mut guard = state.lock().await;
            for (_, session) in guard.sessions.drain() {
                kill_session_pid(session.pid);
            }
            drop(guard);
            remove_manifest();
            remove_pid_file();
            // Spawn the exit after replying so the client gets the
            // ShuttingDown frame.
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                std::process::exit(0);
            });
            ServerResponse::ShuttingDown { request_id }
        }
        ClientRequest::SetFlowPaused {
            request_id,
            session_id,
            paused,
        } => {
            let session = {
                let guard = state.lock().await;
                guard.sessions.get(&session_id).cloned()
            };
            match session {
                Some(session) => {
                    session.flow_paused.store(paused, Ordering::Relaxed);
                    ServerResponse::FlowPaused { request_id }
                }
                None => ServerResponse::Error {
                    request_id,
                    message: format!("unknown session {session_id}"),
                },
            }
        }
    }
}

async fn attach_session(
    state: &SharedState,
    attached: &mut HashMap<String, Subscription>,
    request_id: u64,
    session_id: String,
    shell_id: Option<Uuid>,
) -> ServerResponse {
    let session = state.lock().await.sessions.get(&session_id).cloned();
    let Some(session) = session.filter(|session| shell_id.is_none_or(|id| id == session.shell_id)) else {
        return ServerResponse::Error {
            request_id,
            message: format!("unknown session {session_id}"),
        };
    };
    if shell_id.is_some()
        && attached.get(&session_id).is_some_and(|subscription| {
            subscription.request_id.is_some_and(|latest| latest > request_id)
        })
    {
        return ServerResponse::Error {
            request_id,
            message: format!("a newer attachment owns session {session_id}"),
        };
    }
    // Attaching resumes a shell left flow-paused by a disconnected client.
    session.flow_paused.store(false, Ordering::Relaxed);
    let mut subscription = subscribe(&session, b"").await;
    subscription.request_id = Some(request_id);
    subscription.tagged = shell_id.is_some();
    attached.insert(session_id.clone(), subscription);
    ServerResponse::Attached { request_id, session_id }
}

fn terminate_session(session: &DaemonSession) {
    // Resume the reader so it can observe EOF after the process is gone.
    session.flow_paused.store(false, Ordering::Relaxed);
    kill_session_pid(session.pid);
}

fn spawn_response(
    request_id: u64,
    session_id: String,
    result: Result<u32, String>,
) -> ServerResponse {
    match result {
        Ok(pid) => ServerResponse::Spawned { request_id, session_id, pid },
        Err(message) => ServerResponse::Error { request_id, message },
    }
}

async fn spawn_pty(
    state: &SharedState,
    session_id: String,
    claim: SpawnClaim,
    workspace_id: String,
    argv: Vec<String>,
    cwd: String,
    env: Vec<(String, String)>,
    rows: u16,
    cols: u16,
) -> Result<u32, String> {
    if argv.is_empty() {
        return Err("argv is empty".into());
    }

    let shell_id = {
        let mut guard = state.lock().await;
        if guard.has_shell_or_active_spawn(&session_id) {
            return Err(format!("session {session_id} already exists in daemon"));
        }
        let shell_id = match claim {
            SpawnClaim::Immediate(shell_id) => shell_id.unwrap_or_else(Uuid::new_v4),
            SpawnClaim::Prepared(shell_id) => {
                let available = guard.prepared_spawns.get(&session_id).is_some_and(|permit| {
                    permit.shell_id == shell_id && permit.expires_at > Instant::now()
                });
                if !available {
                    return Err(format!("no active spawn preparation for session {session_id}"));
                }
                shell_id
            }
        };
        // Claim the slot and consume its permit atomically. A normal Spawn
        // also supersedes an unused preparation for the same session.
        guard.prepared_spawns.remove(&session_id);
        guard.spawning.insert(session_id.clone(), shell_id);
        shell_id
    };

    let result = spawn_reserved_pty(
        state, session_id.clone(), shell_id, workspace_id, argv, cwd, env, rows, cols,
    ).await;
    if result.is_err() {
        let mut guard = state.lock().await;
        if guard.spawning.get(&session_id) == Some(&shell_id) {
            guard.spawning.remove(&session_id);
        }
    }
    result
}

async fn spawn_reserved_pty(
    state: &SharedState,
    session_id: String,
    shell_id: Uuid,
    workspace_id: String,
    argv: Vec<String>,
    cwd: String,
    env: Vec<(String, String)>,
    rows: u16,
    cols: u16,
) -> Result<u32, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty: {e}"))?;

    let mut cmd = CommandBuilder::new(&argv[0]);
    for arg in argv.iter().skip(1) {
        cmd.arg(arg);
    }
    // Tilde expansion: `cmd.cwd` calls `chdir` (libc), which does NOT
    // expand `~/` — that's a shell-only thing. Tunneled spawns from
    // remote workspaces pass `~/.codemux/worktrees/...` as cwd because
    // the laptop side doesn't know the remote's HOME. If we passed the
    // literal `~` to chdir, the child would fail to enter its cwd and
    // (on some shells) exit immediately, killing the session before a
    // single byte of prompt rendered. Expand here on the daemon side
    // where we know the local HOME.
    let resolved_cwd = crate::project::expand_tilde(&cwd);
    let cwd_exists = std::path::Path::new(&resolved_cwd).exists();
    crate::trace_cloud_push!(
        "[daemon::spawn] session={session_id} input_cwd={cwd:?} \
         resolved_cwd={resolved_cwd:?} exists={cwd_exists} \
         HOME={:?}",
        std::env::var("HOME").ok()
    );
    cmd.cwd(&resolved_cwd);

    // Undo AppRun's loader/toolkit rewrites before the caller's env is layered
    // on. Both the headless helper and the desktop fallback may need AppDir
    // libraries, so only sanitize the leaf child. No-op outside an AppImage.
    //
    // Ordering: this runs BEFORE the loop below so an explicit PATH from the
    // app process (already sanitized, plus the CLI shim dir) takes precedence
    // over the PATH this derives from the daemon's own environment.
    crate::execution::sanitize_appimage_env_pty(&mut cmd);

    for (k, v) in &env {
        cmd.env(k, v);
    }
    if let Some(dir) = HOST_CLAUDE_PLUGIN.get() {
        use crate::claude_plugin::{plugin_dirs_value, PLUGIN_DIRS_ENV};
        let requested = env.iter().find(|(key, _)| key == PLUGIN_DIRS_ENV).map(|(_, value)| std::ffi::OsString::from(value));
        let inherited = requested.or_else(|| std::env::var_os(PLUGIN_DIRS_ENV));
        cmd.env(PLUGIN_DIRS_ENV, plugin_dirs_value(dir, inherited.as_deref()));
    }

    // Belt-and-braces with the supervisor's own strip: a daemon adopted from
    // an older app process may still carry the WebKitGTK renderer transport
    // vars, which are an app-process concern and must never reach a shell or
    // any GTK/WebKit app launched from one.
    for key in crate::webview_tuning::RENDERER_ENV_VARS {
        cmd.env_remove(key);
    }
    // Likewise an agent identity: a user's terminal is always the owner.
    crate::terminal::strip_agent_identity_env(&mut cmd);

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("spawn: {e}"))?;
    let pid = match child.process_id() {
        Some(pid) => pid,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("spawned child has no pid".to_string());
        }
    };
    // Keep the Child handle so we can reap it and report an honest exit
    // code via the Exited event. The child moves into the waiter thread
    // spawned below.

    // Drop the slave handle in the parent so EOF propagates correctly once
    // the child exits (same invariant as the in-process spawn path).
    drop(pair.slave);

    let reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("clone reader: {error}"));
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(writer) => writer,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("take writer: {error}"));
        }
    };

    let (tx, _rx) = broadcast::channel::<SessionFrame>(OUTPUT_CHANNEL_CAPACITY);
    let replay = Arc::new(Mutex::new(VecDeque::with_capacity(REPLAY_BUFFER_BYTES)));
    let exit_code = Arc::new(Mutex::new(None));
    let flow_paused = Arc::new(AtomicBool::new(false));

    let session = Arc::new(DaemonSession {
        session_id: session_id.clone(),
        shell_id,
        workspace_id,
        pid,
        argv,
        cwd,
        rows,
        cols,
        created_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
        master: Arc::new(Mutex::new(pair.master)),
        writer: Arc::new(Mutex::new(writer)),
        frame_tx: tx.clone(),
        replay: replay.clone(),
        exit_code: exit_code.clone(),
        flow_paused: flow_paused.clone(),
    });

    {
        let mut guard = state.lock().await;
        if guard.spawning.get(&session_id) != Some(&shell_id) {
            drop(guard);
            terminate_session(&session);
            let _ = child.wait();
            return Err(format!("spawn cancelled for session {session_id}"));
        }
        guard.spawning.remove(&session_id);
        guard.sessions.insert(session_id.clone(), session.clone());
    }

    // Read loop on a blocking thread — portable-pty's reader is sync.
    let read_session_id = session_id.clone();
    let read_tx = tx.clone();
    let read_replay = replay;
    let read_flow_paused = flow_paused;
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut buf = [0u8; 8192];
        // Tracks how long we've been continuously parked, for the
        // `FLOW_MAX_PARK` backstop.
        let mut paused_since: Option<Instant> = None;
        loop {
            // Flow-control gate. While the attached client signals it's
            // behind (its xterm parser can't keep up), we stop draining the
            // master fd. The kernel PTY buffer then fills and the child's
            // next `write()` blocks — backpressure straight to the producer,
            // instead of us overflowing the broadcast channel and dropping
            // frames (which corrupts the rendered terminal until a redraw).
            //
            // We poll the flag rather than block on a condvar: it guarantees
            // we re-check even if a wake is somehow missed, and it lets the
            // `FLOW_MAX_PARK` backstop fire so a wedged/crashed client can
            // never block the child forever. Exit detection is unaffected —
            // the waiter thread reaps the child and emits `Exited`
            // independently of this loop.
            while read_flow_paused.load(Ordering::Relaxed) {
                let since = *paused_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= FLOW_MAX_PARK {
                    eprintln!(
                        "[codemux::pty_daemon] session {read_session_id} flow-paused for \
                         >{}s — force-resuming (client wedged or resume frame lost)",
                        FLOW_MAX_PARK.as_secs()
                    );
                    read_flow_paused.store(false, Ordering::Relaxed);
                    break;
                }
                std::thread::sleep(FLOW_PARK_POLL);
            }
            paused_since = None;

            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let chunk = buf[..n].to_vec();
                    // Append to replay buffer; trim oldest bytes if over
                    // capacity. We use blocking_lock here because we're on
                    // a std::thread (not a tokio worker). Publish while
                    // still holding the lock so `subscribe` sees each chunk
                    // in exactly one of its snapshot or the live stream.
                    let mut rb = read_replay.blocking_lock();
                    append_replay(&mut rb, &chunk);
                    let _ = read_tx.send(SessionFrame::Output(chunk));
                }
                Err(error) => {
                    eprintln!(
                        "[codemux::pty_daemon] read error on session {read_session_id}: {error}"
                    );
                    break;
                }
            }
        }
        // EOF on the master — child has exited or the slave was closed.
        // We DO NOT touch the session map here; the waiter thread owns
        // teardown so the exit_code lands before the session disappears.
    });

    // Waiter thread: owns the Child, blocks on wait(), publishes the real
    // exit code, then evicts the session from the daemon's state. We pin
    // the rt handle so we can hop back into the tokio world to drop the
    // session under the same `Mutex` everyone else uses.
    let wait_session_id = session_id.clone();
    let wait_session = Arc::downgrade(&session);
    let wait_state = state.clone();
    let wait_tx = tx;
    let wait_exit_code = exit_code;
    let rt_handle = tokio::runtime::Handle::current();
    std::thread::spawn(move || {
        let mut child = child;
        let code: i32 = match child.wait() {
            Ok(status) => {
                // ExitStatus on Unix encodes signal+code; portable-pty's
                // ExitStatus exposes only the numeric code. Anything other
                // than a clean exit reports as a non-zero code already.
                status.exit_code() as i32
            }
            Err(error) => {
                eprintln!(
                    "[codemux::pty_daemon] wait() failed on session {wait_session_id}: {error}"
                );
                -1
            }
        };
        // Remove only this incarnation before telling a client it can restart.
        // Close may have already removed it and a same-id spawn may own the slot.
        rt_handle.block_on(async {
            let mut guard = wait_state.lock().await;
            if guard.sessions.get(&wait_session_id).is_some_and(|session| {
                std::ptr::eq(Arc::as_ptr(session), wait_session.as_ptr())
            }) {
                guard.sessions.remove(&wait_session_id);
            }
            drop(guard);
            // Record the code for subscriptions that already obtained the session.
            let mut exit_code = wait_exit_code.lock().await;
            *exit_code = Some(code);
            let _ = wait_tx.send(SessionFrame::Exited(code));
        });
    });

    Ok(pid)
}

#[cfg(unix)]
fn kill_session_pid(pid: u32) {
    // Same single-SIGKILL killpg policy as the in-process path uses, for
    // the same PID-reuse-race reasons (see terminal::kill_session_tree).
    let pid_i32 = pid as i32;
    if pid_i32 <= 1 {
        return;
    }
    let ret = unsafe { libc::killpg(pid_i32, libc::SIGKILL) };
    if ret != 0 {
        // Try kill() as a fallback — the child may not be a process-group
        // leader if portable-pty didn't setsid on this platform.
        let _ = unsafe { libc::kill(pid_i32, libc::SIGKILL) };
    }
}

#[cfg(not(unix))]
fn kill_session_pid(_pid: u32) {
    // Windows path TBD — TerminateProcess + JobObject. Tracked in
    // the windows-support follow-up; for the MVP we only run on Unix.
}

#[cfg(all(test, unix))]
mod tests {
    use super::pid_file_for;
    use std::path::Path;

    async fn output_test_session(
        capacity: usize,
    ) -> (super::SharedState, std::sync::Arc<super::DaemonSession>) {
        use super::*;

        // No child or daemon process: only an unused PTY and private socket pairs.
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let (frame_tx, _) = broadcast::channel(capacity);
        let session = Arc::new(DaemonSession {
            session_id: "output-test".into(),
            shell_id: Uuid::new_v4(),
            workspace_id: "test".into(),
            pid: 0,
            argv: vec![],
            cwd: String::new(),
            rows: 24,
            cols: 80,
            created_at: 0,
            writer: Arc::new(Mutex::new(Box::new(std::io::sink()))),
            master: Arc::new(Mutex::new(pair.master)),
            frame_tx,
            replay: Arc::new(Mutex::new(VecDeque::with_capacity(REPLAY_BUFFER_BYTES))),
            exit_code: Arc::new(Mutex::new(None)),
            flow_paused: Arc::new(AtomicBool::new(false)),
        });
        let state = Arc::new(Mutex::new(DaemonState::default()));
        state
            .lock()
            .await
            .sessions
            .insert(session.session_id.clone(), session.clone());
        (state, session)
    }

    fn output_test_client(
        state: super::SharedState,
    ) -> (
        std::sync::Arc<crate::pty_daemon::PtyDaemonClient>,
        tokio::task::JoinHandle<Result<(), String>>,
    ) {
        let (client, server) = tokio::net::UnixStream::pair().unwrap();
        let task = tokio::spawn(super::handle_connection(server, state));
        (
            crate::pty_daemon::PtyDaemonClient::from_test_stream(
                client,
                std::time::Duration::from_secs(1),
            ),
            task,
        )
    }

    async fn publish_test_output(session: &super::DaemonSession, bytes: &[u8]) {
        let mut replay = session.replay.lock().await;
        super::append_replay(&mut replay, bytes);
        let _ = session
            .frame_tx
            .send(super::SessionFrame::Output(bytes.to_vec()));
    }

    #[tokio::test]
    async fn guarded_close_cancels_delayed_spawn_without_touching_replacement() {
        use super::*;

        let state = Arc::new(Mutex::new(DaemonState::default()));
        let (spawner, spawn_task) = output_test_client(state.clone());
        let (closer, close_task) = output_test_client(state.clone());
        spawner.hello().await.unwrap();
        closer.hello().await.unwrap();
        assert!(spawner.supports_prepared_spawn());

        let id = "delayed-spawn";
        let cancelled = Uuid::new_v4();
        spawner.prepare_owned_spawn(id.into(), cancelled).await.unwrap();
        closer.close_owned(id.into(), cancelled).await.unwrap();

        // An unused permit can expire or be superseded without affecting
        // another shell's identity.
        let expired = Uuid::new_v4();
        spawner.prepare_owned_spawn(id.into(), expired).await.unwrap();
        state.lock().await.prepared_spawns.get_mut(id).unwrap().expires_at = Instant::now();
        let spawn = |shell_id| {
            spawner.spawn_prepared(
                id.into(), shell_id, "workspace".into(),
                vec!["/bin/sleep".into(), "15".into()],
                "/".into(), vec![], 24, 80,
            )
        };
        assert!(spawn(expired).await.unwrap_err().to_string().contains("no active spawn preparation"));

        let superseded = Uuid::new_v4();
        spawner.prepare_owned_spawn(id.into(), superseded).await.unwrap();
        let replacement = Uuid::new_v4();
        spawner.prepare_owned_spawn(id.into(), replacement).await.unwrap();
        closer.close_owned(id.into(), cancelled).await.unwrap();
        for stale in [cancelled, superseded] {
            assert!(spawn(stale).await.unwrap_err().to_string().contains("no active spawn preparation"));
        }
        assert!(closer.list().await.unwrap().is_empty());

        let pid = spawn(replacement).await.unwrap();
        let sessions = closer.list().await.unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].shell_id, Some(replacement));
        assert_eq!(sessions[0].pid, pid);

        closer.close_owned(id.into(), replacement).await.unwrap();
        assert!(closer.list().await.unwrap().is_empty());
        spawn_task.abort();
        close_task.abort();
    }

    #[tokio::test]
    async fn guarded_close_keeps_same_id_replacement_and_its_subscription() {
        use super::*;
        let (state, old_shell) = output_test_session(8).await;
        let (_, replacement) = output_test_session(8).await;
        let id = old_shell.session_id.clone();
        let (client, task) = output_test_client(state.clone());
        client.hello().await.unwrap();
        assert!(client.supports_guarded_shells());
        let mut old_output = client.attach_owned(id.clone(), old_shell.shell_id).await.unwrap();

        state.lock().await.sessions.insert(id.clone(), replacement.clone());
        client.close_owned(id.clone(), old_shell.shell_id).await.unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), old_output.recv()).await.unwrap(),
            None,
            "guarded close retires this connection's old subscription"
        );
        assert_eq!(client.list().await.unwrap()[0].shell_id, Some(replacement.shell_id));

        let mut new_output = client.attach_owned(id.clone(), replacement.shell_id).await.unwrap();
        assert!(client.attach_owned(id.clone(), old_shell.shell_id).await.is_err());
        client.close_owned(id.clone(), old_shell.shell_id).await.unwrap();
        publish_test_output(&replacement, b"replacement is alive").await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), new_output.recv()).await.unwrap().unwrap(),
            b"replacement is alive"
        );
        client.close_owned(id, replacement.shell_id).await.unwrap();
        assert_eq!(tokio::time::timeout(Duration::from_secs(1), new_output.recv()).await.unwrap(), None);
        assert!(client.list().await.unwrap().is_empty());
        task.abort();
    }

    #[tokio::test]
    async fn replay_retains_the_newest_bytes_in_order_after_wrapping() {
        use super::*;

        let (_state, session) = output_test_session(2).await;
        let mut first = vec![b'a'; REPLAY_BUFFER_BYTES - 2];
        first[..2].copy_from_slice(b"xy");
        publish_test_output(&session, &first).await;
        publish_test_output(&session, b"bcde").await;

        let mut subscription = subscribe(&session, RESYNC_PREFIX).await;
        let Some(SessionFrame::Output(snapshot)) = subscription.backlog.pop_front() else {
            panic!("expected snapshot");
        };
        let mut expected = RESYNC_PREFIX.to_vec();
        expected.extend_from_slice(&first[2..]);
        expected.extend_from_slice(b"bcde");
        assert_eq!(snapshot, expected);
        assert!(subscription.backlog.is_empty());
    }

    #[tokio::test]
    async fn either_attached_shell_wakes_the_connection_without_losing_the_other() {
        use super::*;
        use tokio::sync::broadcast::error::TryRecvError;

        let (_, one) = output_test_session(4).await;
        let (_, two) = output_test_session(4).await;
        let mut attached = HashMap::from([
            ("one".into(), subscribe(&one, &[]).await),
            ("two".into(), subscribe(&two, &[]).await),
        ]);
        for (id, session) in [("two", &two), ("one", &one)] {
            let wake = async {
                tokio::task::yield_now().await;
                publish_test_output(session, id.as_bytes()).await;
            };
            let wait = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                wait_for_output(&mut attached),
            );
            let (result, ()) = tokio::join!(wait, wake);
            result.unwrap();
            let frame = attached.get_mut(id).unwrap().try_next().unwrap();
            assert!(matches!(frame, SessionFrame::Output(bytes) if bytes == id.as_bytes()));
            for sub in attached.values_mut() {
                assert!(matches!(sub.try_next(), Err(TryRecvError::Empty)));
            }
        }
    }

    #[tokio::test]
    async fn reattach_does_not_repeat_an_answered_terminal_mode_query() {
        let (state, session) = output_test_session(8).await;
        let (client, task) = output_test_client(state.clone());
        let id = session.session_id.clone();
        let mut live = client.attach(id.clone()).await.unwrap();

        // A live DECRQM must still reach xterm, even split across PTY reads.
        for bytes in [b"before\x1b[?20".as_slice(), b"04$pafter"] {
            publish_test_output(&session, bytes).await;
            assert_eq!(live.recv().await.unwrap(), bytes);
        }
        client.write(id.clone(), b"\x1b[?2004;2$y").await.unwrap();
        // A later unanswered query and a real mode change must both survive.
        let tail = b"\x1b[?2004h\x1b[?2004$p";
        publish_test_output(&session, tail).await;
        assert_eq!(live.recv().await.unwrap(), tail);
        client.write(id.clone(), b"text\x1b[?2004;1$y").await.unwrap();
        client.write(id.clone(), b"\x1b[?25;1$y").await.unwrap();

        let (other, other_task) = output_test_client(state);
        let mut replay = other.attach(id).await.unwrap();
        assert_eq!(
            replay.recv().await.unwrap(),
            b"beforeafter\x1b[?2004h\x1b[?2004$p"
        );
        task.abort();
        other_task.abort();
    }

    #[tokio::test]
    async fn attaching_replays_only_to_the_new_subscriber() {
        let (state, session) = output_test_session(8).await;
        publish_test_output(&session, b"history").await;
        let (first, first_task) = output_test_client(state.clone());
        let mut first_output = first.attach(session.session_id.clone()).await.unwrap();
        assert_eq!(first_output.recv().await.unwrap(), b"history");

        let (second, second_task) = output_test_client(state);
        let mut second_output = second.attach(session.session_id.clone()).await.unwrap();
        assert_eq!(second_output.recv().await.unwrap(), b"history");
        // The second Hello response follows the drain after the first, so
        // any leaked replay has reached the client before we inspect it.
        first.hello().await.unwrap();
        first.hello().await.unwrap();
        assert!(
            first_output.try_recv().is_err(),
            "a second attach replayed history to the first viewer"
        );

        publish_test_output(&session, b"live").await;
        assert_eq!(first_output.recv().await.unwrap(), b"live");
        assert_eq!(second_output.recv().await.unwrap(), b"live");
        first_task.abort();
        second_task.abort();
    }

    #[tokio::test]
    async fn attaching_has_no_gap_or_duplicate_between_snapshot_and_live_output() {
        use super::*;

        let (state, session) = output_test_session(8).await;
        publish_test_output(&session, b"history").await;
        let mut replay = session.replay.lock().await;
        let (started, ready) = tokio::sync::oneshot::channel();
        let session_id = session.session_id.clone();
        let attach = tokio::spawn(async move {
            let mut attached = HashMap::new();
            started.send(()).unwrap();
            let response = handle_request(
                ClientRequest::Attach {
                    request_id: 1,
                    session_id,
                },
                state,
                &mut attached,
            )
            .await;
            assert!(matches!(response, ServerResponse::Attached { .. }));
            attached
        });
        // Attach parks on the replay lock while the producer publishes the
        // next chunk. That chunk must appear in the snapshot exactly once.
        ready.await.unwrap();
        append_replay(&mut replay, b"during");
        let _ = session
            .frame_tx
            .send(SessionFrame::Output(b"during".to_vec()));
        drop(replay);
        let mut attached = attach.await.unwrap();
        let subscription = attached.get_mut(&session.session_id).unwrap();
        let Some(SessionFrame::Output(snapshot)) = subscription.backlog.pop_front() else {
            panic!("expected snapshot");
        };
        assert_eq!(snapshot, b"historyduring");
        assert!(subscription.backlog.is_empty());
        publish_test_output(&session, b"after").await;
        let SessionFrame::Output(live) = subscription.rx.try_recv().unwrap() else {
            panic!("expected live output");
        };
        assert_eq!(live, b"after");
        assert!(matches!(
            subscription.rx.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test]
    async fn lagged_output_resets_and_replays_instead_of_skipping_bytes() {
        let (state, session) = output_test_session(2).await;
        let (client, task) = output_test_client(state);
        let mut output = client.attach(session.session_id.clone()).await.unwrap();
        let mut healthy = super::subscribe(&session, b"").await;
        // The current-thread runtime cannot drain the connection during this
        // burst, so overflowing its two-frame broadcast is deterministic.
        for bytes in [b"one".as_slice(), b"two", b"three", b"four"] {
            publish_test_output(&session, bytes).await;
            let super::SessionFrame::Output(live) = healthy.rx.try_recv().unwrap() else {
                panic!("expected live output");
            };
            assert_eq!(live, bytes);
        }
        let replay = tokio::time::timeout(std::time::Duration::from_secs(1), output.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(replay, b"\x18\x1bconetwothreefour", "lag must cancel any partial escape sequence, reset the terminal, and replay a fresh snapshot");
        client.hello().await.unwrap();
        assert!(
            output.try_recv().is_err(),
            "snapshot bytes were also delivered as live output"
        );
        assert!(
            healthy.rx.try_recv().is_err(),
            "recovery replay reached a healthy viewer"
        );
        publish_test_output(&session, b"next").await;
        assert_eq!(output.recv().await.unwrap(), b"next");
        task.abort();
    }

    #[tokio::test]
    async fn lagged_output_recovers_after_the_exited_session_is_removed() {
        use super::*;

        let (state, session) = output_test_session(2).await;
        let (client, task) = output_test_client(state.clone());
        let output = client.attach(session.session_id.clone()).await.unwrap();
        // An owned attachment must retain its tag across resync for both
        // the replay snapshot and the exit that retires the receiver.
        let (owner, owner_task) = output_test_client(state.clone());
        owner.hello().await.unwrap();
        let owned_output = owner
            .attach_owned(session.session_id.clone(), session.shell_id)
            .await
            .unwrap();
        for bytes in [b"one".as_slice(), b"two", b"three"] {
            publish_test_output(&session, bytes).await;
        }
        {
            let mut exit_code = session.exit_code.lock().await;
            *exit_code = Some(7);
            let _ = session.frame_tx.send(SessionFrame::Exited(7));
        }
        state.lock().await.sessions.remove(&session.session_id);
        for mut receiver in [output, owned_output] {
            let replay = tokio::time::timeout(Duration::from_secs(1), receiver.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(replay, b"\x18\x1bconetwothree");
            assert!(tokio::time::timeout(Duration::from_secs(1), receiver.recv())
                .await
                .unwrap()
                .is_none());
        }
        task.abort();
        owner_task.abort();
    }

    #[tokio::test]
    async fn attaching_during_exit_delivers_the_exit_once() {
        use super::*;

        let (_state, session) = output_test_session(2).await;
        let mut exit_code = session.exit_code.lock().await;
        let (started, ready) = tokio::sync::oneshot::channel();
        let attaching = session.clone();
        let attach = tokio::spawn(async move {
            started.send(()).unwrap();
            subscribe(&attaching, b"").await
        });
        ready.await.unwrap();
        *exit_code = Some(7);
        let _ = session.frame_tx.send(SessionFrame::Exited(7));
        drop(exit_code);
        let mut subscription = attach.await.unwrap();
        assert!(matches!(
            subscription.backlog.pop_front(),
            Some(SessionFrame::Exited(7))
        ));
        assert!(subscription.backlog.is_empty());
        assert!(matches!(
            subscription.rx.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test]
    async fn late_attach_to_exited_session_replays_only_to_that_client() {
        use super::*;

        let (state, session) = output_test_session(8).await;
        publish_test_output(&session, b"history").await;
        let mut existing = HashMap::new();
        handle_request(
            ClientRequest::Attach {
                request_id: 1,
                session_id: session.session_id.clone(),
            },
            state.clone(),
            &mut existing,
        )
        .await;
        let existing = existing.get_mut(&session.session_id).unwrap();
        existing.backlog.clear();

        *session.exit_code.lock().await = Some(17);
        let mut late = HashMap::new();
        let response = handle_request(
            ClientRequest::Attach {
                request_id: 2,
                session_id: session.session_id.clone(),
            },
            state,
            &mut late,
        )
        .await;
        assert!(matches!(response, ServerResponse::Attached { .. }));
        let late = late.get_mut(&session.session_id).unwrap();
        assert!(matches!(
            late.backlog.pop_front(),
            Some(SessionFrame::Output(data)) if data == b"history"
        ));
        assert!(matches!(late.backlog.pop_front(), Some(SessionFrame::Exited(17))));
        // The late attach must not re-send scrollback or the exit to a viewer
        // that is already attached.
        assert!(matches!(
            existing.rx.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn daemon_write_does_not_block_other_sessions() {
        use super::*;

        struct BlockingWriter {
            entered: Option<tokio::sync::oneshot::Sender<()>>,
            release: std::sync::mpsc::Receiver<()>,
            block_flush: bool,
        }

        impl BlockingWriter {
            fn block(&mut self) -> std::io::Result<()> {
                if let Some(entered) = self.entered.take() {
                    let _ = entered.send(());
                    self.release
                        .recv_timeout(Duration::from_secs(5))
                        .map_err(std::io::Error::other)?;
                }
                Ok(())
            }
        }

        impl std::io::Write for BlockingWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                if !self.block_flush {
                    self.block()?;
                }
                Ok(bytes.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                if self.block_flush {
                    self.block()?;
                }
                Ok(())
            }
        }

        // Exercise both synchronous operations on the remote daemon's
        // current-thread runtime.
        for block_flush in [false, true] {
            let (state, session_a) = output_test_session(2).await;
            let (_, session_b) = output_test_session(2).await;
            state
                .lock()
                .await
                .sessions
                .insert("session-b".into(), session_b);
            let (entered, started) = tokio::sync::oneshot::channel();
            let (release, wait_for_release) = std::sync::mpsc::channel();
            *session_a.writer.lock().await = Box::new(BlockingWriter {
                entered: Some(entered),
                release: wait_for_release,
                block_flush,
            });

            // An OS thread releases A even when a regression freezes the
            // entire runtime; a Tokio timeout alone cannot bound this test.
            let (progress, completed) = std::sync::mpsc::channel();
            let watchdog = std::thread::spawn(move || {
                let independent = completed.recv_timeout(Duration::from_secs(3)).is_ok();
                let _ = release.send(());
                independent
            });
            let writing_state = state.clone();
            let writing = tokio::spawn(async move {
                handle_request(
                    ClientRequest::Write {
                        request_id: 1,
                        session_id: session_a.session_id.clone(),
                        data_b64: base64::engine::general_purpose::STANDARD.encode(b"blocked"),
                    },
                    writing_state,
                    &mut HashMap::new(),
                )
                .await
            });
            let started = tokio::time::timeout(Duration::from_secs(5), started).await;
            let response = handle_request(
                ClientRequest::Write {
                    request_id: 2,
                    session_id: "session-b".into(),
                    data_b64: base64::engine::general_purpose::STANDARD.encode(b"independent"),
                },
                state.clone(),
                &mut HashMap::new(),
            )
            .await;
            // Close must not wait for the writer either. PID zero is the
            // fixture's sentinel; this never signals a real process.
            let closed = handle_request(
                ClientRequest::Close {
                    request_id: 3,
                    session_id: "output-test".into(),
                },
                state,
                &mut HashMap::new(),
            )
            .await;
            let _ = progress.send(());
            let blocked_response = tokio::time::timeout(Duration::from_secs(5), writing).await;
            let independent = watchdog.join().unwrap();
            started.unwrap().unwrap();
            assert!(matches!(closed, ServerResponse::Closed { request_id: 3, .. }));
            assert!(matches!(
                response,
                ServerResponse::Written { request_id: 2 }
            ));
            assert!(matches!(
                blocked_response.unwrap().unwrap(),
                ServerResponse::Written { request_id: 1 }
            ));
            assert!(
                independent,
                "session B stalled behind session A (flush={block_flush})"
            );
        }
    }

    #[tokio::test]
    async fn daemon_write_keeps_input_order_after_cancellation() {
        use super::*;

        struct RecordingWriter {
            entered: Option<tokio::sync::oneshot::Sender<()>>,
            release: std::sync::mpsc::Receiver<()>,
            recorded: Arc<std::sync::Mutex<Vec<u8>>>,
        }

        impl std::io::Write for RecordingWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                if let Some(entered) = self.entered.take() {
                    let _ = entered.send(());
                    self.release
                        .recv_timeout(Duration::from_secs(5))
                        .map_err(std::io::Error::other)?;
                }
                self.recorded.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                self.recorded.lock().unwrap().push(b'|');
                Ok(())
            }
        }

        let (state, session) = output_test_session(2).await;
        let (entered, started) = tokio::sync::oneshot::channel();
        let (release, wait_for_release) = std::sync::mpsc::channel();
        let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
        *session.writer.lock().await = Box::new(RecordingWriter {
            entered: Some(entered),
            release: wait_for_release,
            recorded: recorded.clone(),
        });
        let writing_state = state.clone();
        let session_id = session.session_id.clone();
        let writing = tokio::spawn(async move {
            handle_request(
                ClientRequest::Write {
                    request_id: 1,
                    session_id,
                    data_b64: base64::engine::general_purpose::STANDARD.encode(b"first"),
                },
                writing_state,
                &mut HashMap::new(),
            )
            .await
        });
        let started = tokio::time::timeout(Duration::from_secs(5), started).await;
        writing.abort();
        let cancelled = writing.await;
        let retained_lock = session.writer.try_lock().is_err();
        let next = tokio::spawn(async move {
            handle_request(
                ClientRequest::Write {
                    request_id: 2,
                    session_id: session.session_id.clone(),
                    data_b64: base64::engine::general_purpose::STANDARD.encode(b"second"),
                },
                state,
                &mut HashMap::new(),
            )
            .await
        });
        tokio::task::yield_now().await;
        let _ = release.send(());
        let response = tokio::time::timeout(Duration::from_secs(5), next).await;

        started.unwrap().unwrap();
        assert!(matches!(cancelled, Err(error) if error.is_cancelled()));
        assert!(retained_lock, "cancellation released the in-flight writer");
        assert!(matches!(
            response.unwrap().unwrap(),
            ServerResponse::Written { request_id: 2 }
        ));
        assert_eq!(*recorded.lock().unwrap(), b"first|second|");
    }

    #[tokio::test]
    async fn daemon_write_reports_flush_failure() {
        use super::*;

        struct FailingFlush;
        impl std::io::Write for FailingFlush {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                Ok(bytes.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                Err(std::io::Error::other("flush failed"))
            }
        }
        let (state, session) = output_test_session(2).await;
        *session.writer.lock().await = Box::new(FailingFlush);
        let response = handle_request(
            ClientRequest::Write {
                request_id: 1,
                session_id: session.session_id.clone(),
                data_b64: base64::engine::general_purpose::STANDARD.encode(b"input"),
            },
            state,
            &mut HashMap::new(),
        )
        .await;
        assert!(
            matches!(response, ServerResponse::Error { request_id: 1, message } if message.contains("flush failed"))
        );
    }

    #[test]
    fn pid_file_is_socket_path_plus_pid_suffix() {
        // The host-side SSH reconnect probe and the daemon must agree on
        // the pidfile location: it's exactly `<socket>.pid`. A drift here
        // would silently break daemon reuse (reattach after app close).
        assert_eq!(
            pid_file_for(Path::new("/tmp/codemux-ptyd-abc.sock"))
                .to_str()
                .unwrap(),
            "/tmp/codemux-ptyd-abc.sock.pid"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn request_split_across_output_is_not_lost() {
        use super::handle_connection;
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let (state, session) = output_test_session(4).await;
        let (client, server) = tokio::net::UnixStream::pair().unwrap();
        let handle = tokio::spawn(handle_connection(server, state));

        let (client_read, mut client_write) = client.into_split();

        let mut reader = BufReader::new(client_read);
        let mut response = String::new();
        client_write
            .write_all(b"{\"type\":\"attach\",\"request_id\":6,\"session_id\":\"output-test\"}\n")
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert!(response.contains("attached"), "{response}");
        response.clear();
        // Force a PTY wakeup between two parts of one request.
        client_write
            .write_all(b"{\"type\":\"hello\",\"requ")
            .await
            .unwrap();
        client_write.flush().await.unwrap();
        tokio::task::yield_now().await;
        publish_test_output(&session, b"wake").await;
        tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert!(
            response.contains("output") && response.contains("d2FrZQ=="),
            "{response}"
        );
        response.clear();
        client_write.write_all(b"est_id\":7}\n").await.unwrap();
        client_write.flush().await.unwrap();

        tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut response))
            .await
            .expect("server did not respond in time")
            .expect("read response");

        assert!(
            response.contains("protocol_version") && response.contains("hello"),
            "expected a Hello response, got: {response}"
        );
        assert!(
            !response.contains("invalid request"),
            "request was corrupted by the output wakeup: {response}"
        );

        handle.abort();
    }
}
