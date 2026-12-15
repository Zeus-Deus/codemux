//! Adoption + spawn-detached for the PTY daemon.
//!
//! Boot flow on Tauri startup:
//!
//! 1. Read manifest. If present, dial the socket and send `Hello`. If the
//!    handshake succeeds and the protocol version matches, **adopt** —
//!    reuse the daemon. PTYs from the previous run are still alive.
//! 2. Otherwise, run the PTY server in the bundled headless executable
//!    or fall back to `codemux pty-daemon`. Spawn it **detached**
//!    (Unix: `setsid`; Windows: `DETACHED_PROCESS`) and connect when that
//!    daemon is listening.
//!
//! Exception to step 2: if the manifest's pid is alive and its socket accepts
//! our dial but `Hello` times out (or the peer hangs up mid-handshake), we do
//! **not** spawn. A replacement would unlink that daemon's socket and rewrite
//! the manifest, stranding every shell it still owns; the caller gets a
//! retry-only `Timeout`/`Closed` instead.
//!
//! The supervisor caches the connected `PtyDaemonClient` behind a small async
//! mutex so all subsequent Tauri calls share one live socket and an EOF can
//! evict that socket for reconnection.

use crate::pty_daemon::client::{PtyDaemonClient, PtyDaemonError};
use crate::pty_daemon::manifest::{read_manifest, socket_dir};
use crate::pty_daemon::protocol::PROTOCOL_VERSION;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;

static CLIENT: AsyncMutex<Option<Arc<PtyDaemonClient>>> = AsyncMutex::const_new(None);

const CRASH_BUDGET: usize = 3;
const CRASH_WINDOW: Duration = Duration::from_secs(60);

static CIRCUIT_OPEN: AtomicBool = AtomicBool::new(false);
static FAILURE_TIMESTAMPS: Mutex<Vec<Instant>> = Mutex::new(Vec::new());
static TOTAL_FAILURES: AtomicU64 = AtomicU64::new(0);

pub fn circuit_is_open() -> bool {
    CIRCUIT_OPEN.load(Ordering::Relaxed)
}

#[allow(dead_code)]
pub fn total_failures() -> u64 {
    TOTAL_FAILURES.load(Ordering::Relaxed)
}

fn record_failure() -> bool {
    TOTAL_FAILURES.fetch_add(1, Ordering::Relaxed);
    let now = Instant::now();
    let mut guard = FAILURE_TIMESTAMPS.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|t| now.duration_since(*t) <= CRASH_WINDOW);
    guard.push(now);
    if guard.len() >= CRASH_BUDGET && !CIRCUIT_OPEN.swap(true, Ordering::SeqCst) {
        eprintln!(
            "[codemux::pty_daemon::supervisor] crash circuit OPEN: {} ensure_daemon \
             failures within {:?}; further PTY spawns will use the in-process path \
             until the app restarts",
            guard.len(),
            CRASH_WINDOW
        );
        return true;
    }
    false
}

/// Reset the circuit breaker. Tests use this; production code does not.
/// Public (not `#[cfg(test)]`) so the integration test in
/// `tests/pty_daemon_circuit_breaker.rs` can call it — `#[cfg(test)]`
/// only enables items for the crate's own `cargo test` build, not for
/// out-of-tree integration test binaries.
#[doc(hidden)]
pub fn reset_circuit() {
    CIRCUIT_OPEN.store(false, Ordering::SeqCst);
    FAILURE_TIMESTAMPS.lock().unwrap().clear();
    TOTAL_FAILURES.store(0, Ordering::Relaxed);
}

pub async fn ensure_daemon() -> Result<Arc<PtyDaemonClient>, PtyDaemonError> {
    if circuit_is_open() {
        return Err(PtyDaemonError::Daemon(
            "circuit breaker open: too many recent failures, using in-process fallback".into(),
        ));
    }

    let mut slot = CLIENT.lock().await;
    if let Some(client) = live_cached_client(&mut slot) {
        return Ok(client);
    }

    let result = connect_or_spawn_daemon().await;
    if let Ok(client) = &result {
        *slot = Some(client.clone());
    }
    drop(slot);
    match result {
        Ok(client) => Ok(client),
        Err(failure) => {
            if failure.counts_toward_circuit {
                record_failure();
            }
            Err(failure.error)
        }
    }
}

struct ConnectFailure {
    error: PtyDaemonError,
    counts_toward_circuit: bool,
}

impl From<PtyDaemonError> for ConnectFailure {
    fn from(error: PtyDaemonError) -> Self {
        Self {
            error,
            counts_toward_circuit: true,
        }
    }
}

enum AdoptOutcome {
    Adopted(Arc<PtyDaemonClient>),
    NoUsableDaemon,
    /// The pid is alive and its socket accepted our dial, but the handshake
    /// never completed. The daemon still owns every shell; a replacement
    /// would steal its socket + manifest and strand those shells forever.
    Unresponsive(PtyDaemonError),
}

enum HandshakeVerdict {
    Adopt {
        version: String,
    },
    Replace(String),
    Unresponsive(PtyDaemonError),
}

fn classify_adopt_handshake(
    result: Result<(u32, String, u32), PtyDaemonError>,
) -> HandshakeVerdict {
    match result {
        Ok((_pid, version, proto)) if proto == PROTOCOL_VERSION => {
            HandshakeVerdict::Adopt { version }
        }
        Ok((_pid, _version, proto)) => HandshakeVerdict::Replace(format!(
            "adopted daemon speaks protocol {proto}, expected {PROTOCOL_VERSION}; will not adopt"
        )),
        Err(error @ (PtyDaemonError::Timeout | PtyDaemonError::Closed)) => {
            HandshakeVerdict::Unresponsive(error)
        }
        Err(error) => HandshakeVerdict::Replace(format!("adopt handshake failed: {error}")),
    }
}

fn live_cached_client(slot: &mut Option<Arc<PtyDaemonClient>>) -> Option<Arc<PtyDaemonClient>> {
    if slot.as_ref().is_some_and(|client| client.is_closed()) {
        eprintln!("[codemux::pty_daemon::supervisor] cached client closed; reconnecting");
        slot.take();
    }
    slot.clone()
}

async fn connect_or_spawn_daemon() -> Result<Arc<PtyDaemonClient>, ConnectFailure> {
    match try_adopt().await {
        AdoptOutcome::Adopted(client) => return Ok(client),
        AdoptOutcome::NoUsableDaemon => {}
        AdoptOutcome::Unresponsive(error) => {
            eprintln!(
                "[codemux::pty_daemon::supervisor] live daemon unresponsive ({error}); \
                 not spawning a replacement, caller should retry"
            );
            return Err(ConnectFailure {
                error,
                counts_toward_circuit: false,
            });
        }
    }
    Ok(spawn_daemon_detached().await?)
}

async fn try_adopt() -> AdoptOutcome {
    let Some(manifest) = read_manifest() else {
        return AdoptOutcome::NoUsableDaemon;
    };
    // Cheap liveness check: kill(pid, 0). On Unix, returns 0 if the process
    // exists. If it's a different process with our recycled pid, the Hello
    // handshake will fail and we'll fall through to a fresh spawn.
    #[cfg(unix)]
    {
        let ret = unsafe { libc::kill(manifest.pid as i32, 0) };
        if ret != 0 {
            eprintln!(
                "[codemux::pty_daemon::supervisor] manifest pid {} not alive, ignoring",
                manifest.pid
            );
            return AdoptOutcome::NoUsableDaemon;
        }
    }
    let client = match PtyDaemonClient::connect(&manifest.socket_path).await {
        Ok(c) => c,
        Err(error) => {
            eprintln!("[codemux::pty_daemon::supervisor] adopt connect failed: {error}");
            return AdoptOutcome::NoUsableDaemon;
        }
    };
    match classify_adopt_handshake(client.hello().await) {
        HandshakeVerdict::Adopt { version } => {
            eprintln!(
                "[codemux::pty_daemon::supervisor] adopted daemon pid={} version={version}",
                manifest.pid
            );
            AdoptOutcome::Adopted(client)
        }
        HandshakeVerdict::Replace(reason) => {
            eprintln!("[codemux::pty_daemon::supervisor] {reason}");
            // TODO(phase-2): graceful shutdown + respawn on protocol
            // mismatch. For now we just ignore the old daemon and spawn a
            // fresh one, which means the old PTYs are orphaned. Acceptable
            // for the MVP because protocol bumps will be rare.
            AdoptOutcome::NoUsableDaemon
        }
        HandshakeVerdict::Unresponsive(error) => {
            eprintln!(
                "[codemux::pty_daemon::supervisor] adopt handshake failed on live pid {}: {error}",
                manifest.pid
            );
            AdoptOutcome::Unresponsive(error)
        }
    }
}

async fn spawn_daemon_detached() -> Result<Arc<PtyDaemonClient>, PtyDaemonError> {
    let socket_path = choose_socket_path()?;

    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    // A daemon can outlive every window. The packaged headless binary runs
    // the same server without keeping GTK and WebKit mapped in that process.
    let timeout = Duration::from_secs(5);
    #[cfg(unix)]
    if let Some(binary) = crate::bundled_sidecar::desktop_pty_binary() {
        let mut command = daemon_command(&binary, &socket_path);
        command
            .arg("--desktop-build")
            .arg(super::desktop_build_id());
        match tokio::process::Command::from(command).spawn() {
            Ok(mut child) => {
                let pid = child
                    .id()
                    .ok_or_else(|| PtyDaemonError::Daemon("missing PTY helper pid".into()))?;
                tokio::select! {
                    connected = connect_spawned(&socket_path, pid, timeout) => return connected,
                    status = child.wait() => {
                        eprintln!("[codemux::pty_daemon] headless helper exited: {}", status?);
                    }
                }
            }
            Err(error) => eprintln!("[codemux::pty_daemon] cannot launch headless helper: {error}"),
        }
    }

    let child = daemon_command(&std::env::current_exe()?, &socket_path).spawn()?;
    connect_spawned(&socket_path, child.id(), timeout).await
}

fn daemon_command(
    program: &std::path::Path,
    socket_path: &std::path::Path,
) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    cmd.arg("pty-daemon")
        .arg("--socket")
        .arg(socket_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());

    // The WebKitGTK renderer transport vars configure the app's own webview;
    // the daemon has no webview and every PTY child it spawns would inherit
    // them. Strip here so the whole daemon subtree starts clean.
    for key in crate::webview_tuning::RENDERER_ENV_VARS {
        cmd.env_remove(key);
    }
    for key in crate::control_identity::AGENT_IDENTITY_ENV_VARS {
        cmd.env_remove(key);
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // setsid → new process group + session → fully detached from the
        // Tauri app's controlling terminal. When the app exits, the kernel
        // does NOT send SIGHUP to the daemon (it's in its own session).
        unsafe {
            cmd.pre_exec(|| {
                // SAFETY: setsid is async-signal-safe.
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS = 0x00000008, CREATE_NEW_PROCESS_GROUP = 0x00000200
        cmd.creation_flags(0x00000008 | 0x00000200);
    }

    cmd
}

fn choose_socket_path() -> Result<PathBuf, PtyDaemonError> {
    let dir = socket_dir().ok_or_else(|| {
        PtyDaemonError::Daemon("could not determine socket dir (HOME unset?)".to_string())
    })?;
    // Mirror superset's short-name strategy. macOS sun_path is 104 bytes;
    // we use a short fixed name under the per-build data dir so we stay
    // well under that limit.
    Ok(dir.join("ptyd.sock"))
}

async fn connect_spawned(
    path: &std::path::Path,
    pid: u32,
    timeout: Duration,
) -> Result<Arc<PtyDaemonClient>, PtyDaemonError> {
    use std::io::ErrorKind;
    let deadline = Instant::now() + timeout;
    let mut backoff = Duration::from_millis(5);
    loop {
        match PtyDaemonClient::connect(path).await {
            Ok(client) => {
                let (peer, _, proto) = client.hello().await?;
                if peer == pid {
                    if proto != PROTOCOL_VERSION {
                        return Err(PtyDaemonError::Daemon(format!(
                            "freshly spawned daemon speaks protocol {proto}, expected {PROTOCOL_VERSION}"
                        )));
                    }
                    return Ok(client);
                }
            }
            Err(PtyDaemonError::Io(e))
                if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {}
            Err(error) => return Err(error),
        }
        if Instant::now() >= deadline {
            return Err(PtyDaemonError::Daemon(format!(
                "daemon {pid} did not start listening on {path:?} within {timeout:?}"
            )));
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UnixStream;

    #[tokio::test]
    async fn stale_socket_and_old_listener_do_not_cause_a_second_spawn() {
        use crate::pty_daemon::protocol::{ClientRequest, Frame, ServerResponse};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixListener;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ptyd.sock");
        drop(UnixListener::bind(&path).unwrap());
        let simulate_start = async {
            tokio::time::sleep(Duration::from_millis(80)).await;
            std::fs::remove_file(&path).unwrap();
            let listener = UnixListener::bind(&path).unwrap();
            for daemon_pid in [41, 42] {
                let (stream, _) = listener.accept().await.unwrap();
                let (read, mut write) = stream.into_split();
                let mut line = String::new();
                BufReader::new(read).read_line(&mut line).await.unwrap();
                let ClientRequest::Hello { request_id } = serde_json::from_str(&line).unwrap()
                else {
                    panic!("expected handshake");
                };
                let reply = Frame::Response(ServerResponse::Hello {
                    request_id,
                    protocol_version: PROTOCOL_VERSION,
                    daemon_pid,
                    daemon_version: "test".into(),
                    host_claude_plugin: false,
                    guarded_shells: false,
                    prepared_spawn: false,
                });
                let mut bytes = serde_json::to_vec(&reply).unwrap();
                bytes.push(b'\n');
                write.write_all(&bytes).await.unwrap();
            }
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            let (client, ()) = tokio::join!(
                connect_spawned(&path, 42, Duration::from_secs(2)),
                simulate_start
            );
            client.unwrap();
        })
        .await
        .expect("client must wait for the spawned daemon's hello");
    }

    #[test]
    fn adopt_handshake_classification() {
        match classify_adopt_handshake(Ok((42, "1.2.3".into(), PROTOCOL_VERSION))) {
            HandshakeVerdict::Adopt { version } => assert_eq!(version, "1.2.3"),
            _ => panic!("matching protocol must adopt"),
        }
        match classify_adopt_handshake(Ok((42, "1.2.3".into(), PROTOCOL_VERSION + 1))) {
            HandshakeVerdict::Replace(reason) => assert!(reason.contains("will not adopt")),
            _ => panic!("protocol mismatch must remain a replace decision"),
        }
        assert!(matches!(
            classify_adopt_handshake(Err(PtyDaemonError::Timeout)),
            HandshakeVerdict::Unresponsive(PtyDaemonError::Timeout)
        ));
        assert!(matches!(
            classify_adopt_handshake(Err(PtyDaemonError::Closed)),
            HandshakeVerdict::Unresponsive(PtyDaemonError::Closed)
        ));
        assert!(matches!(
            classify_adopt_handshake(Err(PtyDaemonError::Daemon("nope".into()))),
            HandshakeVerdict::Replace(_)
        ));
        assert!(matches!(
            classify_adopt_handshake(Err(PtyDaemonError::Io(std::io::Error::other("boom")))),
            HandshakeVerdict::Replace(_)
        ));
    }

    #[test]
    fn spawn_and_connect_errors_count_toward_circuit() {
        let spawn_failure: ConnectFailure = PtyDaemonError::Daemon("spawn failed".into()).into();
        assert!(spawn_failure.counts_toward_circuit);
        let io_failure: ConnectFailure =
            PtyDaemonError::Io(std::io::Error::other("refused")).into();
        assert!(io_failure.counts_toward_circuit);
    }

    #[tokio::test]
    async fn stalled_hello_over_socket_is_unresponsive_and_leaves_client_open() {
        let (client_stream, _silent_daemon) = UnixStream::pair().unwrap();
        let client = PtyDaemonClient::from_test_stream(client_stream, Duration::from_millis(50));
        match classify_adopt_handshake(client.hello().await) {
            HandshakeVerdict::Unresponsive(PtyDaemonError::Timeout) => {}
            HandshakeVerdict::Unresponsive(other) => panic!("expected Timeout, got {other}"),
            HandshakeVerdict::Adopt { .. } => panic!("silent peer must not be adopted"),
            HandshakeVerdict::Replace(reason) => {
                panic!("silent peer must not be replaced: {reason}")
            }
        }
        assert!(
            !client.is_closed(),
            "a timed-out hello must not evict the connection"
        );
    }

    #[tokio::test]
    async fn disconnected_cache_entry_is_evicted_and_replacement_is_reused() {
        let (client_stream, daemon_stream) = UnixStream::pair().unwrap();
        let disconnected = PtyDaemonClient::from_test_stream(client_stream, Duration::from_secs(1));
        let mut slot = Some(disconnected.clone());
        assert!(Arc::ptr_eq(
            &live_cached_client(&mut slot).expect("initial live client"),
            &disconnected,
        ));

        drop(daemon_stream);
        tokio::time::timeout(Duration::from_secs(1), async {
            while !disconnected.is_closed() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("client should observe disconnect");
        assert!(live_cached_client(&mut slot).is_none());
        assert!(slot.is_none(), "closed cache entry must be evicted");

        let (replacement_stream, _replacement_daemon) = UnixStream::pair().unwrap();
        let replacement =
            PtyDaemonClient::from_test_stream(replacement_stream, Duration::from_secs(1));
        slot = Some(replacement.clone());
        let cached = live_cached_client(&mut slot).expect("replacement client");
        assert!(Arc::ptr_eq(&cached, &replacement));
        assert!(!Arc::ptr_eq(&cached, &disconnected));
    }
}
