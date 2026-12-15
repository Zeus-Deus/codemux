#![cfg(unix)]

use crate::ssh::exec::validate_ssh_target;
use crate::ssh::tunnel::{
    build_tunnel_argv, has_private_socket_parent, prepare_local_socket, supervised_ssh_command,
    wait_for_socket, TunnelOptions,
};
use crate::ssh::tunnel_paths::{discover_remote_socket, LocalSocket, DISCOVERY_TIMEOUT};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{watch, Mutex};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TunnelStatus {
    Pending,
    Connected { ssh_pid: u32 },
    Reconnecting { attempt: u32, delay_ms: u64 },
    CircuitOpen { recent_failures: u32 },
}

const BACKOFF_FLOOR_MS: u64 = 1_000;
const BACKOFF_CEIL_MS: u64 = 30_000;
const MAX_FAILURES: u32 = 5;
const CIRCUIT_WINDOW: Duration = Duration::from_secs(300);
const CIRCUIT_RETRY_INTERVAL: Duration = Duration::from_secs(60);
const SPAWN_TIMEOUT: Duration = Duration::from_secs(15);
pub(super) const FIRST_CONNECT_WAIT: Duration =
    DISCOVERY_TIMEOUT.saturating_add(SPAWN_TIMEOUT).saturating_add(Duration::from_secs(4));
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);
const STDERR_BYTE_LIMIT: u64 = 16 * 1024;

pub struct TunnelSupervisor {
    inner: Arc<SupervisorInner>,
    task: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

struct SupervisorInner {
    ssh_target: String,
    local_socket: PathBuf,
    _socket_directory: Option<LocalSocket>,
    status_tx: watch::Sender<TunnelStatus>,
    shutdown_tx: watch::Sender<bool>,
    current_child: Mutex<Option<tokio::process::Child>>,
}

impl TunnelSupervisor {
    pub fn spawn(
        ssh_target: String,
        workspace_id: &str,
        remote_binary: String,
    ) -> Result<Arc<Self>, String> {
        let socket = LocalSocket::allocate()?;
        let local_socket = socket.path.clone();
        let (status_tx, _status_rx) = watch::channel(TunnelStatus::Pending);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let inner = Arc::new(SupervisorInner {
            ssh_target,
            local_socket: local_socket.clone(),
            _socket_directory: Some(socket),
            status_tx,
            shutdown_tx,
            current_child: Mutex::new(None),
        });
        let task_inner = inner.clone();
        let task = tokio::spawn(run_supervisor(
            task_inner,
            RemoteSocket::Workspace(workspace_id.to_owned()),
            local_socket,
            remote_binary,
            shutdown_rx,
            PathBuf::from("ssh"),
        ));
        Ok(Arc::new(Self {
            inner,
            task: std::sync::Mutex::new(Some(task)),
        }))
    }

    pub(crate) fn ssh_target(&self) -> &str {
        &self.inner.ssh_target
    }

    pub fn local_socket(&self) -> &Path {
        &self.inner.local_socket
    }

    pub fn subscribe(&self) -> watch::Receiver<TunnelStatus> {
        self.inner.status_tx.subscribe()
    }

    pub async fn shutdown(&self) {
        let _ = self.inner.shutdown_tx.send(true);
        if let Some(mut child) = self.inner.current_child.lock().await.take() {
            let _ = child.kill().await;
        }
        let task = self.task.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(task) = task {
            let _ = task.await;
        }
        if has_private_socket_parent(&self.inner.local_socket) {
            let _ = std::fs::remove_file(&self.inner.local_socket);
        }
    }
}

enum RemoteSocket {
    Workspace(String),
    #[cfg(test)]
    Fixture(String),
}

impl RemoteSocket {
    async fn discover(&self, ssh_target: &str) -> Result<String, String> {
        match self {
            Self::Workspace(workspace_id) => discover_remote_socket(ssh_target, workspace_id).await,
            #[cfg(test)]
            Self::Fixture(path) => Ok(path.clone()),
        }
    }
}

async fn run_supervisor(
    inner: Arc<SupervisorInner>,
    remote: RemoteSocket,
    local_socket: PathBuf,
    remote_binary: String,
    mut shutdown_rx: watch::Receiver<bool>,
    ssh_program: PathBuf,
) {
    let ssh_target = &inner.ssh_target;
    eprintln!(
        "[tunnel-supervisor] start: ssh_target={ssh_target} \
         local_socket={local_socket:?} \
         remote_binary={remote_binary}"
    );
    let mut retry = RetryState::default();
    loop {
        if *shutdown_rx.borrow() {
            return;
        }
        // IMPORTANT: use send_replace, not send. `send` no-ops the
        // update when receiver_count() == 0 — which is the common
        // case here because the supervisor publishes status before
        // any consumer has subscribed (the consumer subscribes
        // lazily from client_for_workspace). With plain `send`, a
        // Connected status published before the consumer subscribes
        // is silently dropped, so the consumer sees Pending forever.
        // While the circuit is open, keep showing CircuitOpen through
        // each slow retry so the UI doesn't flicker.
        if !retry.circuit_open {
            let _ = inner.status_tx.send_replace(TunnelStatus::Pending);
        }

        let spawn_res = tokio::select! {
            result = async {
                validate_ssh_target(ssh_target)?;
                prepare_local_socket(&local_socket)?;
                let remote_socket = remote.discover(ssh_target).await?;
                let argv = build_tunnel_argv(&TunnelOptions {
                    ssh_target,
                    remote_socket: &remote_socket,
                    local_socket: &local_socket,
                    remote_binary: &remote_binary,
                });
                remove_stale_socket(&local_socket);
                let mut cmd = supervised_ssh_command(&ssh_program, &argv).await?;
                cmd.stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .kill_on_drop(true);
                cmd.spawn().map_err(|error| error.to_string())
            } => result,
            _ = shutdown_rx.wait_for(|stop| *stop) => return,
        };
        let mut child = match spawn_res {
            Ok(c) => {
                crate::trace_cloud_push!(
                    "[tunnel-supervisor] ssh spawned ok, pid={:?}",
                    c.id()
                );
                c
            }
            Err(error) => {
                eprintln!("[tunnel-supervisor] spawn failed: {error}");
                let (status, delay) = retry.on_failure();
                let _ = inner.status_tx.send_replace(status);
                if !sleep_or_shutdown(delay, &mut shutdown_rx).await {
                    return;
                }
                continue;
            }
        };

        let socket_ready = tokio::select! {
            ready = wait_for_socket(&local_socket, &mut child, SPAWN_TIMEOUT) => Some(ready),
            _ = shutdown_rx.wait_for(|stop| *stop) => None,
        };
        let Some(socket_ready) = socket_ready else {
            let _ = child.kill().await;
            return;
        };
        match socket_ready {
            Ok(()) => {
                let ssh_pid = child.id().unwrap_or(0);
                *inner.current_child.lock().await = Some(child);
                let prev = inner
                    .status_tx
                    .send_replace(TunnelStatus::Connected { ssh_pid });
                eprintln!(
                    "[tunnel-supervisor] published Connected via send_replace \
                     (ssh_pid={ssh_pid}, receivers={}, prev={prev:?})",
                    inner.status_tx.receiver_count(),
                );
                retry.on_connected();

                let exited = watch_child_until_exit(&inner, &mut shutdown_rx).await;
                if !exited {
                    if let Some(mut child) = inner.current_child.lock().await.take() {
                        let _ = child.kill().await;
                    }
                    return;
                }
                eprintln!("[tunnel-supervisor] ssh exited; will reconnect");
            }
            Err(reason) => {
                // A live SSH won't close stderr. Kill and reap it before
                // collecting diagnostics so a startup timeout can retry.
                if let Err(error) = child.kill().await {
                    eprintln!("[tunnel-supervisor] failed to stop ssh: {error}");
                }
                let stderr_dump = match child.stderr.take() {
                    Some(stderr) => read_stderr_bounded(stderr).await,
                    None => String::new(),
                };
                eprintln!(
                    "[tunnel-supervisor] tunnel did not come up: {reason}\n\
                     [tunnel-supervisor] ssh stderr: {}",
                    stderr_dump.trim()
                );
            }
        }

        let (status, delay) = retry.on_failure();
        let _ = inner.status_tx.send_replace(status);
        if !sleep_or_shutdown(delay, &mut shutdown_rx).await {
            return;
        }
    }
}

fn remove_stale_socket(local_socket: &Path) {
    match std::fs::remove_file(local_socket) {
        Ok(()) => crate::trace_cloud_push!(
            "[tunnel-supervisor] removed stale local socket {:?}",
            local_socket
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            eprintln!("[tunnel-supervisor] failed to remove stale socket {local_socket:?}: {error}")
        }
    }
}

async fn read_stderr_bounded(stderr: impl AsyncRead + Unpin) -> String {
    let mut bytes = Vec::new();
    let _ = tokio::time::timeout(
        STDERR_DRAIN_TIMEOUT,
        stderr.take(STDERR_BYTE_LIMIT).read_to_end(&mut bytes),
    )
    .await;
    String::from_utf8_lossy(&bytes).into_owned()
}

async fn sleep_or_shutdown(
    dur: Duration,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(dur) => true,
        _ = shutdown_rx.changed() => {
            !*shutdown_rx.borrow()
        }
    }
}

async fn watch_child_until_exit(
    inner: &Arc<SupervisorInner>,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> bool {
    loop {
        let exited = {
            let mut guard = inner.current_child.lock().await;
            match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(_status)) => true,
                    Ok(None) => false,
                    Err(_) => true,
                },
                None => true,
            }
        };
        if exited {
            let mut guard = inner.current_child.lock().await;
            *guard = None;
            return true;
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    return false;
                }
            }
        }
    }
}

#[derive(Default)]
struct RetryState {
    failures: Vec<Instant>,
    attempt: u32,
    circuit_open: bool,
}

impl RetryState {
    fn on_failure(&mut self) -> (TunnelStatus, Duration) {
        record_failure(&mut self.failures);
        self.circuit_open |= circuit_open(&self.failures);
        if self.circuit_open {
            let status = TunnelStatus::CircuitOpen {
                recent_failures: self.failures.len() as u32,
            };
            return (status, CIRCUIT_RETRY_INTERVAL);
        }
        self.attempt += 1;
        let delay = backoff_delay(self.attempt);
        let status = TunnelStatus::Reconnecting {
            attempt: self.attempt,
            delay_ms: delay.as_millis() as u64,
        };
        (status, delay)
    }

    fn on_connected(&mut self) {
        self.attempt = 0;
        if self.circuit_open {
            self.circuit_open = false;
            self.failures.clear();
        }
    }
}

fn backoff_delay(attempt: u32) -> Duration {
    let raw = BACKOFF_FLOOR_MS.saturating_mul(1u64 << attempt.min(5));
    Duration::from_millis(raw.min(BACKOFF_CEIL_MS))
}

fn record_failure(failures: &mut Vec<Instant>) {
    let now = Instant::now();
    failures.retain(|t| now.duration_since(*t) <= CIRCUIT_WINDOW);
    failures.push(now);
}

fn circuit_open(failures: &[Instant]) -> bool {
    failures.len() >= MAX_FAILURES as usize
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::process::Command;

    fn private_test_dir() -> tempfile::TempDir {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    #[tokio::test]
    async fn startup_timeout_reconnects_and_reaps_ssh() {
        use std::os::unix::fs::PermissionsExt;

        let dir = private_test_dir();
        let fake_ssh = dir.path().join("ssh");
        std::fs::write(
            &fake_ssh,
            "#!/bin/sh\n[ \"$1\" != -G ] || exit 0\necho $$ > \"$0.pid\"\nprintf 'connection stalled\\n' >&2\nexec /bin/sleep 300\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (status_tx, mut status_rx) = watch::channel(TunnelStatus::Pending);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let local_socket = dir.path().join("tunnel.sock");
        let inner = Arc::new(SupervisorInner {
            ssh_target: "unused-host".into(),
            _socket_directory: None,
            local_socket: local_socket.clone(),
            status_tx,
            shutdown_tx,
            current_child: Mutex::new(None),
        });
        let supervisor = TunnelSupervisor {
            inner: inner.clone(),
            task: std::sync::Mutex::new(None),
        };
        let mut task = tokio::spawn(run_supervisor(
            inner,
            RemoteSocket::Fixture("/unused/remote.sock".into()),
            local_socket,
            "/unused/codemux-remote".into(),
            shutdown_rx,
            fake_ssh,
        ));
        let result = tokio::time::timeout(SPAWN_TIMEOUT + Duration::from_secs(2), async {
            loop {
                if matches!(
                    *status_rx.borrow_and_update(),
                    TunnelStatus::Reconnecting { .. } | TunnelStatus::CircuitOpen { .. }
                ) {
                    break;
                }
                status_rx.changed().await.unwrap();
            }
        })
        .await;
        let pid: i32 = std::fs::read_to_string(dir.path().join("ssh.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let reaped = unsafe { libc::kill(pid, 0) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        supervisor.shutdown().await;
        if result.is_err() {
            task.abort();
            let _ = task.await;
        } else {
            tokio::time::timeout(Duration::from_secs(1), &mut task)
                .await
                .expect("supervisor must stop during reconnect backoff")
                .unwrap();
        }

        result.expect("startup timeout must leave Pending within a bounded deadline");
        assert!(
            reaped,
            "failed SSH must be killed and reaped before reconnecting"
        );
    }

    #[tokio::test]
    async fn shutdown_kills_ssh_that_is_still_connecting() {
        use std::os::unix::fs::PermissionsExt;

        let dir = private_test_dir();
        let fake_ssh = dir.path().join("ssh");
        std::fs::write(
            &fake_ssh,
            "#!/bin/sh\n[ \"$1\" != -G ] || exit 0\necho $$ > \"$0.pid\"\nexec /bin/sleep 300\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (status_tx, _status_rx) = watch::channel(TunnelStatus::Pending);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let local_socket = dir.path().join("tunnel.sock");
        let inner = Arc::new(SupervisorInner {
            ssh_target: "unused-host".into(),
            _socket_directory: None,
            local_socket: local_socket.clone(),
            status_tx,
            shutdown_tx,
            current_child: Mutex::new(None),
        });
        let task = tokio::spawn(run_supervisor(
            inner.clone(),
            RemoteSocket::Fixture("/unused/remote.sock".into()),
            local_socket,
            "/unused/codemux-remote".into(),
            shutdown_rx,
            fake_ssh,
        ));
        let supervisor = TunnelSupervisor {
            inner,
            task: std::sync::Mutex::new(Some(task)),
        };
        let pid_file = dir.path().join("ssh.pid");
        let pid: i32 = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(pid) = std::fs::read_to_string(&pid_file)
                    .ok()
                    .and_then(|s| s.trim().parse().ok())
                {
                    return pid;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("fake ssh must start");

        tokio::time::timeout(Duration::from_secs(2), supervisor.shutdown())
            .await
            .expect("shutdown must not wait for the connect timeout");
        let reaped = unsafe { libc::kill(pid, 0) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        assert!(reaped, "shutdown must kill and reap an ssh that is still connecting");
    }

    #[tokio::test]
    async fn stale_local_socket_is_not_reported_as_connected() {
        use std::os::unix::fs::PermissionsExt;

        let dir = private_test_dir();
        let fake_ssh = dir.path().join("ssh");
        std::fs::write(&fake_ssh, "#!/bin/sh\n[ \"$1\" != -G ] || exit 0\nexec /bin/sleep 300\n").unwrap();
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let local_socket = dir.path().join("tunnel.sock");
        std::fs::write(&local_socket, b"").unwrap();

        let (status_tx, mut status_rx) = watch::channel(TunnelStatus::Pending);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let inner = Arc::new(SupervisorInner {
            ssh_target: "unused-host".into(),
            _socket_directory: None,
            local_socket: local_socket.clone(),
            status_tx,
            shutdown_tx,
            current_child: Mutex::new(None),
        });
        let task = tokio::spawn(run_supervisor(
            inner,
            RemoteSocket::Fixture("/unused/remote.sock".into()),
            local_socket.clone(),
            "/unused/codemux-remote".into(),
            shutdown_rx,
            fake_ssh,
        ));
        let connected = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if matches!(*status_rx.borrow_and_update(), TunnelStatus::Connected { .. }) {
                    return;
                }
                status_rx.changed().await.unwrap();
            }
        })
        .await;
        task.abort();
        let _ = task.await;

        assert!(
            connected.is_err(),
            "a stale socket file must not make the tunnel report Connected"
        );
        assert!(!local_socket.exists(), "stale socket must be removed before spawning ssh");
    }

    #[tokio::test]
    async fn stderr_drain_preserves_partial_invalid_utf8_without_eof() {
        use tokio::io::AsyncWriteExt;

        let (mut writer, reader) = tokio::io::duplex(64);
        writer
            .write_all(b"permission denied: \xff end\n")
            .await
            .unwrap();
        let diagnostic = tokio::time::timeout(
            STDERR_DRAIN_TIMEOUT + Duration::from_secs(1),
            read_stderr_bounded(reader),
        )
        .await
        .expect("an open stderr pipe must not block diagnostics");
        assert_eq!(diagnostic, "permission denied: \u{fffd} end\n");
        drop(writer);
    }

    #[tokio::test]
    async fn stderr_drain_stops_at_byte_limit_without_eof() {
        let diagnostic = tokio::time::timeout(
            Duration::from_secs(1),
            read_stderr_bounded(tokio::io::repeat(b'x')),
        )
        .await
        .expect("continuous stderr must stop at the byte limit");
        assert_eq!(diagnostic, "x".repeat(STDERR_BYTE_LIMIT as usize));
    }

    #[tokio::test]
    async fn socket_wait_does_not_drain_stderr_after_ssh_exit() {
        let dir = tempfile::tempdir().unwrap();
        let mut holder = Command::new("/bin/sh")
            .args([
                "-c",
                "printf 'permission denied\\n' >&2; exec /bin/sleep 300",
            ])
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 7"])
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        child.stderr = holder.stderr.take();
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            wait_for_socket(&dir.path().join("missing.sock"), &mut child, SPAWN_TIMEOUT),
        )
        .await;
        let diagnostic = read_stderr_bounded(child.stderr.take().unwrap()).await;
        holder.kill().await.unwrap();
        child.wait().await.unwrap();

        let reason = result
            .expect("SSH exit must not wait for stderr EOF")
            .unwrap_err();
        assert!(reason.contains("ssh exited before tunnel came up"));
        assert!(reason.contains('7'));
        assert_eq!(diagnostic, "permission denied\n");
    }

    #[test]
    fn backoff_grows_exponentially_capped_at_ceiling() {
        assert_eq!(backoff_delay(0).as_millis(), 1_000);
        assert_eq!(backoff_delay(1).as_millis(), 2_000);
        assert_eq!(backoff_delay(2).as_millis(), 4_000);
        assert_eq!(backoff_delay(3).as_millis(), 8_000);
        assert_eq!(backoff_delay(4).as_millis(), 16_000);
        assert_eq!(backoff_delay(5).as_millis(), 30_000);
        assert_eq!(backoff_delay(10).as_millis(), 30_000);
        assert_eq!(backoff_delay(100).as_millis(), 30_000);
    }

    #[test]
    fn circuit_opens_after_max_failures_in_window() {
        let mut failures = Vec::new();
        for _ in 0..(MAX_FAILURES - 1) {
            record_failure(&mut failures);
        }
        assert!(!circuit_open(&failures));
        record_failure(&mut failures);
        assert!(circuit_open(&failures));
    }

    #[tokio::test]
    async fn send_replace_persists_without_active_receivers() {
        let (tx, rx) = watch::channel(TunnelStatus::Pending);
        drop(rx);
        let _ = tx.send_replace(TunnelStatus::Connected { ssh_pid: 42 });
        let mut new_rx = tx.subscribe();
        assert_eq!(
            *new_rx.borrow_and_update(),
            TunnelStatus::Connected { ssh_pid: 42 },
            "subscriber that joins AFTER send_replace must see the new value"
        );
    }

    #[test]
    fn open_circuit_keeps_retrying_slowly_until_connected() {
        let mut retry = RetryState::default();
        for attempt in 1..MAX_FAILURES {
            let (status, delay) = retry.on_failure();
            assert!(matches!(status, TunnelStatus::Reconnecting { attempt: a, .. } if a == attempt));
            assert_eq!(delay, backoff_delay(attempt));
        }
        let (status, delay) = retry.on_failure();
        assert_eq!(
            status,
            TunnelStatus::CircuitOpen {
                recent_failures: MAX_FAILURES
            }
        );
        assert_eq!(delay, CIRCUIT_RETRY_INTERVAL);

        retry.failures.clear();
        let (status, delay) = retry.on_failure();
        assert!(matches!(status, TunnelStatus::CircuitOpen { .. }));
        assert_eq!(delay, CIRCUIT_RETRY_INTERVAL);

        retry.on_connected();
        let (status, delay) = retry.on_failure();
        assert_eq!(
            status,
            TunnelStatus::Reconnecting {
                attempt: 1,
                delay_ms: backoff_delay(1).as_millis() as u64
            }
        );
        assert_eq!(delay, backoff_delay(1));
    }

    #[test]
    fn connected_without_open_circuit_keeps_failure_window() {
        let mut retry = RetryState::default();
        for _ in 0..(MAX_FAILURES - 1) {
            retry.on_failure();
            retry.on_connected();
        }
        let (status, _) = retry.on_failure();
        assert!(matches!(status, TunnelStatus::CircuitOpen { .. }));
    }

    #[test]
    fn old_failures_outside_window_dont_count() {
        let old = Instant::now()
            .checked_sub(CIRCUIT_WINDOW * 2)
            .unwrap_or_else(Instant::now);
        let mut failures = vec![old; (MAX_FAILURES + 5) as usize];
        record_failure(&mut failures);
        assert_eq!(failures.len(), 1);
        assert!(!circuit_open(&failures));
    }
}
