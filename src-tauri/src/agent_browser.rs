use serde::{Deserialize, Serialize};
use std::collections::HashMap;
#[cfg(not(windows))]
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use hmac::{Hmac, Mac};
use rand::RngCore;
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, watch, Mutex};

/// Stealth Chromium flags that reduce bot detection fingerprinting.
/// Passed via the AGENT_BROWSER_ARGS env var (comma-separated).
const STEALTH_CHROMIUM_ARGS: &str = "\
--disable-blink-features=AutomationControlled,\
--disable-features=AutomationControlled,\
--disable-infobars,\
--no-first-run,\
--no-default-browser-check,\
--disable-background-timer-throttling,\
--disable-backgrounding-occluded-windows,\
--disable-renderer-backgrounding,\
--disable-component-update,\
--disable-hang-monitor,\
--disable-prompt-on-repost,\
--metrics-recording-only,\
--password-store=basic";

/// Detect installed Chrome/Chromium version and return a realistic user-agent string.
fn stealth_user_agent() -> &'static str {
    // The browser version is stable for the lifetime of this process. Probing
    // it for every DOM action adds a subprocess round-trip to every command.
    static USER_AGENT: OnceLock<String> = OnceLock::new();
    USER_AGENT.get_or_init(detect_stealth_user_agent)
}

fn detect_stealth_user_agent() -> String {
    let candidates = ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"];
    for bin in candidates {
        let mut cmd = std::process::Command::new(bin);
        cmd.arg("--version");
        if let Ok(output) = output_capture_with_timeout(cmd, PROC_CONTROL_TIMEOUT) {
            if output.status.success() {
                let version_str = String::from_utf8_lossy(&output.stdout);
                // Parse version like "Chromium 131.0.6778.204" or "Google Chrome 131.0.6778.204"
                if let Some(ver) = version_str.split_whitespace().last() {
                    return format!(
                        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{} Safari/537.36",
                        ver.trim()
                    );
                }
            }
        }
    }
    // Fallback to a reasonable default
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36".to_string()
}

fn base64_encode(data: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::new();
    
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = chunk.get(1).copied().unwrap_or(0) as usize;
        let b2 = chunk.get(2).copied().unwrap_or(0) as usize;
        
        result.push(CHARS[b0 >> 2] as char);
        result.push(CHARS[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
        
        if chunk.len() > 1 {
            result.push(CHARS[((b1 & 0x0f) << 2) | (b2 >> 6)] as char);
        } else {
            result.push('=');
        }
        
        if chunk.len() > 2 {
            result.push(CHARS[b2 & 0x3f] as char);
        } else {
            result.push('=');
        }
    }
    
    result
}

// ── External-process timeouts ───────────────────────────────────────────
//
// Every agent-browser CLI / process-control invocation in this module runs
// through `output_capture_with_timeout` or `launch_status_with_timeout` so a
// wedged child can never block the calling task — or the async executor —
// forever. Before this guard a hung `agent-browser` invocation hung
// `cargo test` on the Windows CI image until the 30-minute job timeout
// (issue #96); the production `close()` / `start_stream()` / automation
// paths had the same unbounded-wait failure mode. The async callers also
// run the blocking work through `tokio::task::spawn_blocking` so a slow CLI
// can't stall the runtime's worker threads.

/// Quick process-control commands (kill, probe, `which`, `--version`). These
/// return in well under a second in the normal case; the ceiling only exists
/// so a stuck syscall can't wedge startup/shutdown.
const PROC_CONTROL_TIMEOUT: Duration = Duration::from_secs(5);

/// Graceful daemon shutdown via `agent-browser close`. The issue calls for
/// ~10s here: long enough for a healthy daemon to flush Chromium state,
/// short enough that a wedged one is reaped quickly.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(10);
const MANAGED_CHROME_CLEANUP_PENDING_CODE: &str = "managed_chrome_cleanup_pending";
const MANAGED_CHROME_CLEANUP_PENDING_ERROR: &str =
    "Managed Chrome cleanup is still in progress; retry the command";
const PREVIOUS_BROWSER_CLOSE_UNCONFIRMED_ERROR: &str =
    "Previous browser daemon close could not be confirmed; retry the command";
const BROWSER_CLOSE_UNCONFIRMED_ERROR: &str =
    "Browser daemon close could not be confirmed; retry the command";

/// Daemon launch / page-load actions (`open`, `wait`). These legitimately
/// wait on a real page load, so they get a much larger ceiling than the
/// snappy DOM actions.
const OPEN_TIMEOUT: Duration = Duration::from_secs(60);

/// Interactive DOM actions (click, fill, screenshot, snapshot, eval, …).
/// Bounded well above their normal sub-second latency.
const ACTION_TIMEOUT: Duration = Duration::from_secs(30);
const PATCHED_BROWSER_VERSION: &str = "0.44.0+codemux.27";
/// Patched builds whose daemon owns a managed Chrome cleanup lease and may
/// still be reaping Chrome after its control socket is gone. `.1` carried
/// only listener authentication; the lease arrived with the CDP pipe patch in
/// `.2`. Only `PATCHED_BROWSER_VERSION` may be reused; every version here is
/// protected from a force-stop during shutdown.
const MANAGED_CLEANUP_BROWSER_VERSIONS: &[&str] = &[
    "0.44.0+codemux.2",
    "0.44.0+codemux.3",
    "0.44.0+codemux.4",
    "0.44.0+codemux.5",
    "0.44.0+codemux.6",
    "0.44.0+codemux.7",
    "0.44.0+codemux.8",
    "0.44.0+codemux.9",
    "0.44.0+codemux.10",
    "0.44.0+codemux.11",
    "0.44.0+codemux.12",
    "0.44.0+codemux.13",
    "0.44.0+codemux.14",
    "0.44.0+codemux.15",
    "0.44.0+codemux.16",
    "0.44.0+codemux.17",
    "0.44.0+codemux.18",
    "0.44.0+codemux.19",
    "0.44.0+codemux.20",
    "0.44.0+codemux.21",
    "0.44.0+codemux.22",
    "0.44.0+codemux.23",
    "0.44.0+codemux.24",
    "0.44.0+codemux.25",
    "0.44.0+codemux.26",
    PATCHED_BROWSER_VERSION,
];

// The MCP browser relay has a 105-second budget. Leave room for its initial
// CLI call and response transport while a screenshot waits for host approval.
const SCREENSHOT_TOTAL_TIMEOUT: Duration = Duration::from_secs(95);
const SCREENSHOT_FILE_TIMEOUT: Duration = Duration::from_secs(5);
const SCREENSHOT_MAX_BYTES: u64 = 64 * 1024 * 1024;

fn screenshot_replay_budget() -> Duration {
    ACTION_TIMEOUT + SCREENSHOT_FILE_TIMEOUT + Duration::from_secs(2)
}

/// Per-action timeout for the agent-browser CLI. `open`/`wait` and an approved
/// `confirm` can block on a real page load, so they get [`OPEN_TIMEOUT`];
/// everything else is a fast, already-connected daemon round-trip.
fn action_timeout(action: &str) -> Duration {
    match action {
        "open_url" | "open" | "wait" | "confirm" => OPEN_TIMEOUT,
        _ => ACTION_TIMEOUT,
    }
}

/// Drain a child's stdout/stderr pipe on a background thread so a process
/// that fills the OS pipe buffer can't deadlock our wait. Returns the bytes
/// read once the write end closes (the child exits or is killed).
fn drain_stream<R: std::io::Read + Send + 'static>(mut reader: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        buf
    })
}

/// Forcibly terminate a child that blew its deadline, then reap it.
///
/// On Unix the timed-out child is started in its own process group (via
/// `process_group(0)` in [`spawn_wait_collect`]), so we signal the entire
/// group: this kills `sh -c '<bin> … && <bin> wait …'` *and* the
/// agent-browser process it spawned, not just the `sh` wrapper that would
/// otherwise leave the real CLI orphaned and still wedged. A direct
/// `child.kill()` follows as a backstop (and is the whole story on Windows,
/// where the child is the agent-browser executable itself, not a shell).
fn kill_timed_out_child(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        if pid > 0 {
            // Negative pid → deliver SIGKILL to the whole process group.
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
}

/// Block until `child` exits or `timeout` elapses. On timeout the child (and,
/// on Unix, its process group) is killed and reaped, and an `io::Error` of
/// kind `TimedOut` is returned so callers can treat a wedged CLI exactly like
/// a spawn failure. Polls with `try_wait` rather than taking a new crate
/// dependency; the 20ms cadence is irrelevant next to multi-second CLI
/// latencies.
fn wait_with_timeout(
    child: &mut std::process::Child,
    timeout: Duration,
) -> std::io::Result<std::process::ExitStatus> {
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if start.elapsed() >= timeout {
            kill_timed_out_child(child);
            // Reap the (now-killed) child so it doesn't linger as a zombie.
            let _ = child.wait();
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("process exceeded {timeout:?} timeout and was killed"),
            ));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Core timeout runner: spawns an already-stdio-configured command, drains
/// whichever of stdout/stderr the caller piped (so a full pipe can't
/// deadlock the wait), and enforces `timeout` via [`wait_with_timeout`].
///
/// On the timeout path the reader threads are deliberately NOT joined: if a
/// detached daemon inherited a pipe the read would never see EOF. They end on
/// their own once the write end finally closes (immediately for the
/// group-killed common case). Joining only on the success path is safe
/// because the child has fully exited there.
fn spawn_wait_collect(
    command: std::process::Command,
    timeout: Duration,
) -> std::io::Result<std::process::Output> {
    spawn_wait_collect_with_child(command, timeout, |_| Ok(()))
}

fn spawn_wait_collect_with_child(
    mut command: std::process::Command,
    timeout: Duration,
    on_spawn: impl FnOnce(&std::process::Child) -> std::io::Result<()>,
) -> std::io::Result<std::process::Output> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group so a timeout can SIGKILL the whole `sh -c …`
        // subtree, not just the shell wrapper.
        command.process_group(0);
    }
    let mut child = command.spawn()?;
    if let Err(error) = on_spawn(&child) {
        kill_timed_out_child(&mut child);
        let _ = child.wait();
        return Err(error);
    }
    let out_reader = child.stdout.take().map(drain_stream);
    let err_reader = child.stderr.take().map(drain_stream);

    let status = wait_with_timeout(&mut child, timeout)?;

    let stdout = out_reader
        .map(|h| h.join().unwrap_or_default())
        .unwrap_or_default();
    let stderr = err_reader
        .map(|h| h.join().unwrap_or_default())
        .unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

/// `Command::output()` with a hard timeout. Captures stdout+stderr and kills
/// the child on overrun. Drop-in replacement for the unbounded `.output()`
/// calls that previously hung the browser teardown / automation paths.
fn output_capture_with_timeout(
    mut command: std::process::Command,
    timeout: Duration,
) -> std::io::Result<std::process::Output> {
    command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    spawn_wait_collect(command, timeout)
}

/// Timeout-bounded spawn for daemon-launch commands (`agent-browser open …`).
/// Unlike [`output_capture_with_timeout`] this writes stdout to an anonymous
/// file and leaves stderr as the caller configured it. The launcher forks a
/// long-lived daemon that may inherit stdout; a pipe could wait forever for
/// EOF. Reading the file after the launcher exits also preserves pending
/// confirmation replies without waiting for the daemon to close its handle.
#[cfg(not(windows))]
fn launch_status_with_timeout(
    mut command: std::process::Command,
    timeout: Duration,
) -> std::io::Result<std::process::Output> {
    use std::io::{Read, Seek};

    let mut stdout_file = tempfile::tempfile()?;
    command.stdout(stdout_file.try_clone()?);
    // stderr intentionally left untouched so a caller-set log file / inherited
    // handle is preserved; it is a file or inherited fd, never a pipe we own.
    let mut output = spawn_wait_collect(command, timeout)?;
    stdout_file.rewind()?;
    stdout_file.take(64 * 1024).read_to_end(&mut output.stdout)?;
    Ok(output)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserAutomationResult {
    pub request_id: String,
    pub browser_id: String,
    pub data: serde_json::Value,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BrowserPendingConfirmation {
    pub id: Option<String>,
    pub description: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BrowserConfirmationDetails {
    id: Option<String>,
    description: String,
}

#[derive(Clone)]
struct PendingBrowserConfirmation {
    details: BrowserPendingConfirmation,
    upstream_id: Option<String>,
    daemon: Option<BrowserPidRecord>,
    closes_browser: bool,
    expires_at: Instant,
    decision_in_flight: bool,
    screenshot_caller_ended: bool,
    screenshot_dispatch_deadline: Option<Instant>,
}

struct PendingScreenshotCapture {
    request_id: String,
    prompt_id: String,
    daemon: BrowserPidRecord,
    deadline: Instant,
    replay_budget: Duration,
    reply: oneshot::Sender<Result<String, String>>,
}

#[derive(Debug)]
struct ScreenshotWait {
    request_id: String,
    deadline: Instant,
    reply: oneshot::Receiver<Result<String, String>>,
}

#[derive(Debug)]
enum ScreenshotResult {
    Ready(String),
    Pending(ScreenshotWait),
}

enum CommandResult {
    Ready(BrowserAutomationResult),
    Pending(BrowserAutomationResult, ScreenshotWait),
}

impl PendingBrowserConfirmation {
    fn new(details: BrowserConfirmationDetails, daemon: Option<BrowserPidRecord>) -> Self {
        let ttl = Duration::from_secs(60);
        let upstream_id = details.id;
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u64::MAX as u128) as u64;
        Self {
            details: BrowserPendingConfirmation {
                // The daemon reuses its command ID when a replay asks for
                // another approval. Each visible prompt needs a fresh ID so
                // a delayed click cannot decide a later step.
                id: upstream_id.as_ref().map(|_| format!("p_{}", uuid::Uuid::new_v4().simple())),
                description: details.description,
                expires_at_ms: now_ms.saturating_add(ttl.as_millis() as u64),
            },
            upstream_id,
            daemon,
            closes_browser: false,
            expires_at: Instant::now() + ttl,
            decision_in_flight: false,
            screenshot_caller_ended: false,
            screenshot_dispatch_deadline: None,
        }
    }

    fn begin_decision(&mut self, id: &str) -> Result<(Self, String), String> {
        if self.details.id.as_deref() != Some(id) {
            return Err("Browser confirmation ID no longer matches this session".into());
        }
        if self.decision_in_flight {
            return Err("Browser confirmation decision is already in progress".into());
        }
        let upstream_id = self.upstream_id.clone()
            .ok_or("Browser confirmation has no daemon ID")?;
        self.decision_in_flight = true;
        Ok((self.clone(), upstream_id))
    }
}

fn public_screenshot_expiry_at(pending: &mut PendingBrowserConfirmation, latest: Instant) {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64;
    let remaining_ms = latest.saturating_duration_since(Instant::now()).as_millis()
        .min(u64::MAX as u128) as u64;
    pending.details.expires_at_ms = pending.details.expires_at_ms
        .min(now_ms.saturating_add(remaining_ms));
}

fn screenshot_prompt_has_replay_budget(
    pending: &PendingBrowserConfirmation, deadline: Instant, replay_budget: Duration,
) -> bool {
    // The original caller may run out of time before the daemon's pending
    // confirmation expires. Its budget must never shorten the host guard.
    pending.expires_at.min(deadline).saturating_duration_since(Instant::now()) >= replay_budget
}

fn screenshot_approval_dispatch_expired(pending: &PendingBrowserConfirmation, approve: bool) -> bool {
    approve && pending.screenshot_dispatch_deadline.is_some_and(|latest| Instant::now() >= latest)
}

/// Default stream port for the browser screencast WebSocket.
pub const DEFAULT_STREAM_PORT: u16 = 9223;
/// Maximum stream port (inclusive). Ports 9223–9299 are reserved.
const MAX_STREAM_PORT: u16 = 9299;

/// Stop only browser daemons launched by this app process. A matching process
/// name or listening port does not establish ownership.
pub fn kill_stream_daemons() {
    for dir in browser_runtime_dirs() {
        kill_owned_browser_daemons_in(&dir);
    }
    // A detached Unix daemon may be alive before it publishes a PID file.
    // Its inherited owner token still lets us verify and stop it on exit.
    #[cfg(unix)]
    kill_untracked_browser_daemons(None);
}

#[cfg(unix)]
fn kill_untracked_browser_daemons(session_filter: Option<&str>) {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    let owner = format!("CODEMUX_BROWSER_OWNER={}", browser_owner_token());
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    for process in system.processes().values() {
        let Some(session) = process
            .environ()
            .iter()
            .find_map(|entry| entry.to_string_lossy().strip_prefix("CODEMUX_BROWSER_SESSION=").map(str::to_owned))
        else {
            continue;
        };
        if session_filter.is_some_and(|expected| expected != session.as_str())
            || validate_session_name(&session).is_err()
            || !process.environ().iter().any(|entry| entry.to_string_lossy() == owner)
        {
            continue;
        }
        let pid = process.pid().as_u32();
        let Some(start_time) = process_start_time(pid) else { continue };
        let record = BrowserPidRecord {
            pid,
            start_time,
            token: browser_owner_token().to_owned(),
            owner_pid: 0,
            owner_start_time: 0,
            native_start: true,
        };
        if browser_process_matches(&record, &session) {
            kill_verified_browser_pid(&record, &session);
        }
    }
}

fn kill_owned_browser_daemons_in(dir: &std::path::Path) {
    let bin = resolve_binary();
    for path in browser_pid_record_paths_in(dir) {
        let Some(session) = session_from_pid_path(&path) else { continue };
        let Some(record) = read_browser_pid_record(&path) else { continue };
        if record.token != browser_owner_token() || !browser_process_matches(&record, session) {
            continue;
        }
        if let Ok(bin) = &bin {
            stop_owned_browser_daemon(session, &record, bin);
        } else {
            kill_verified_browser_pid(&record, session);
        }
        // The process can exit before its daemon files are retired. Keep the
        // native-start record so the next launch can still prove PID reuse.
    }
}

/// Root for Codemux's per-session browser records and logs. New agent-browser
/// daemons keep their PID, socket, and port files in a private `d/` child.
/// Unix uses a private directory under XDG_RUNTIME_DIR when a session's
/// home-based socket path would be too long.
/// Windows uses a
/// new private directory because older releases created `~/.codemux/run`
/// with an inherited ACL.
///
/// The directory is created lazily on first use. Returns `None` when neither
/// a usable runtime root nor a home directory is available.
pub fn run_dir() -> Option<PathBuf> {
    browser_run_root_for_session("default")
}

fn run_dir_for_session(session: &str) -> Option<PathBuf> {
    let root = browser_run_root_for_session(session)?;
    browser_daemon_dir_in(&root, session)
}

fn browser_run_root_for_session(session: &str) -> Option<PathBuf> {
    validate_session_name(session).ok()?;
    #[cfg(unix)]
    {
        let runtime_root = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
        let home = dirs::home_dir();
        return browser_run_root_for_roots(home.as_deref(), runtime_root.as_deref(), session);
    }
    #[cfg(not(unix))]
    {
        let dir = browser_run_dir_for(&dirs::home_dir()?);
        prepare_run_dir(&dir)?;
        Some(dir)
    }
}

#[cfg(unix)]
fn browser_run_root_for_roots(
    home: Option<&std::path::Path>,
    runtime_root: Option<&std::path::Path>,
    session: &str,
) -> Option<PathBuf> {
    // A live old daemon may use a root whose socket fits only without /d.
    // Check both former locations before choosing a root for new launches.
    let home_dir = home.map(browser_run_dir_for);
    let short_dir = runtime_root.and_then(private_runtime_run_dir);
    for dir in [home_dir.as_deref(), short_dir.as_deref()].into_iter().flatten() {
        if browser_socket_path_fits(dir, session) && prepare_run_dir(dir).is_some()
            && (verified_legacy_browser_pid_in(dir, session)
                || probe_legacy_browser_control_endpoint(session, dir, &dir.join(BROWSER_DAEMON_DIR))
                    != BrowserControlEndpointProbe::Absent)
        {
            return Some(dir.to_path_buf());
        }
    }
    run_dir_for_roots(home, runtime_root, session)
}

#[cfg(windows)]
fn browser_run_dir_for(home: &std::path::Path) -> PathBuf {
    home.join(".codemux-browser-run")
}

#[cfg(not(windows))]
fn browser_run_dir_for(home: &std::path::Path) -> PathBuf {
    home.join(".codemux").join("run")
}

#[cfg(unix)]
fn private_runtime_run_dir(runtime_root: &std::path::Path) -> Option<PathBuf> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    if !runtime_root.is_absolute() {
        return None;
    }
    let meta = std::fs::symlink_metadata(runtime_root).ok()?;
    if !meta.is_dir()
        || meta.file_type().is_symlink()
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.permissions().mode() & 0o077 != 0
    {
        return None;
    }
    // Keep the path shorter than agent-browser's former default subdirectory
    // so a 103-byte control socket still fits at the boundary.
    Some(runtime_root.join("cmx-browser"))
}

#[cfg(unix)]
fn run_dir_for_roots(home: Option<&std::path::Path>, runtime_root: Option<&std::path::Path>, session: &str) -> Option<PathBuf> {
    let home_dir = home.map(browser_run_dir_for);
    if let Some(home_dir) = &home_dir {
        if browser_socket_path_fits(&home_dir.join(BROWSER_DAEMON_DIR), session)
            && prepare_run_dir(home_dir).is_some() {
            return Some(home_dir.clone());
        }
    }
    if let Some(short_dir) = runtime_root.and_then(private_runtime_run_dir) {
        if browser_socket_path_fits(&short_dir.join(BROWSER_DAEMON_DIR), session)
            && prepare_run_dir(&short_dir).is_some() {
            return Some(short_dir);
        }
    }
    let home_dir = home_dir?;
    prepare_run_dir(&home_dir)?;
    Some(home_dir)
}

fn browser_runtime_dirs() -> Vec<PathBuf> {
    #[cfg(unix)]
    {
        let mut dirs = Vec::new();
        if let Some(home) = dirs::home_dir() {
            let home_dir = browser_run_dir_for(&home);
            if prepare_run_dir(&home_dir).is_some() {
                dirs.push(home_dir);
            }
        }
        if let Some(short_dir) = std::env::var_os("XDG_RUNTIME_DIR")
            .as_deref()
            .map(std::path::Path::new)
            .and_then(private_runtime_run_dir)
        {
            if prepare_run_dir(&short_dir).is_some() && !dirs.contains(&short_dir) {
                dirs.push(short_dir);
            }
        }
        dirs
    }
    #[cfg(not(unix))]
    {
        browser_run_root_for_session("default").into_iter().collect()
    }
}

#[cfg(unix)]
fn browser_socket_path_fits(dir: &std::path::Path, session: &str) -> bool {
    use std::os::unix::ffi::OsStrExt;
    dir.join(format!("{session}.sock")).as_os_str().as_bytes().len() <= 103
}

fn prepare_run_dir(dir: &std::path::Path) -> Option<()> {
    prepare_browser_directory(dir.parent()?, false)?;
    prepare_browser_directory(dir, true)
}

const BROWSER_DAEMON_DIR: &str = "d";

fn verified_legacy_browser_pid_in(root: &std::path::Path, session: &str) -> bool {
    let path = root.join(format!("{session}.pid"));
    let Some(pid) = read_daemon_pid_file(&path) else { return false };
    unambiguous_browser_pid_record_in(root, session, |record| {
        record.pid == pid && browser_process_uses_control_dir(record, session, root)
    }).is_some()
}

fn browser_process_uses_control_dir(record: &BrowserPidRecord, session: &str, dir: &std::path::Path) -> bool {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    if !browser_process_matches(record, session) {
        return false;
    }
    let pid = Pid::from_u32(record.pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing().with_environ(UpdateKind::Always),
    );
    let expected = format!("AGENT_BROWSER_SOCKET_DIR={}", dir.display());
    system.process(pid).is_some_and(|process| {
        process.environ().iter().any(|entry| entry.to_string_lossy() == expected)
            && process_start_time(record.pid) == Some(record.start_time)
    })
}

#[cfg(not(windows))]
fn probe_legacy_browser_control_endpoint(session: &str, root: &std::path::Path, _current: &std::path::Path) -> BrowserControlEndpointProbe {
    probe_browser_control_endpoint(session, root)
}

#[cfg(windows)]
fn probe_legacy_browser_control_endpoint(session: &str, root: &std::path::Path, current: &std::path::Path) -> BrowserControlEndpointProbe {
    let root_pid = read_daemon_pid_file(&root.join(format!("{session}.pid")));
    let current_pid = read_daemon_pid_file(&current.join(format!("{session}.pid")));
    let current_verified = current_pid.is_some_and(|pid| {
        owned_browser_pid(session, pid).is_some_and(|record| {
            browser_process_uses_control_dir(&record, session, current)
                && browser_control_listener_owned_by_pid(session, current, pid)
        })
    });
    if current_verified && !verified_legacy_browser_pid_in(root, session) {
        return BrowserControlEndpointProbe::Absent;
    }
    let port_path = root.join(format!("{session}.port"));
    let port_snapshot = match std::fs::symlink_metadata(&port_path) {
        Ok(_) => match windows_browser_port_snapshot(&port_path) {
            Some(snapshot) => Some(snapshot),
            None => return BrowserControlEndpointProbe::Inconclusive,
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return BrowserControlEndpointProbe::Inconclusive,
    };
    let root_port_present = port_snapshot.is_some();
    let port = port_snapshot.as_ref().map_or_else(
        || browser_control_fallback_port(session), |snapshot| snapshot.port,
    );
    if !root_port_present && root_pid.is_none() {
        return BrowserControlEndpointProbe::Absent;
    }
    let Some(listener_pid) = windows_loopback_listener_pid(port) else {
        return BrowserControlEndpointProbe::Inconclusive;
    };
    let result = classify_legacy_browser_listener(listener_pid, root_pid, current_pid, current_verified);
    if result != BrowserControlEndpointProbe::Absent
        && stale_legacy_browser_listener_is_unrelated(root, session, root_pid, listener_pid)
        && if let Some(pid) = root_pid {
            read_daemon_pid_file(&root.join(format!("{session}.pid"))) == Some(pid)
        } else {
            matches!(std::fs::symlink_metadata(root.join(format!("{session}.pid"))),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        }
        && port_snapshot.as_ref().map_or(true, |snapshot| {
            windows_browser_port_matches(&port_path, Some(snapshot))
        })
        && windows_loopback_listener_pid(port) == Some(listener_pid) {
        if root_pid.is_none() {
            // The historical port is no longer attributable to this session.
            // Retire the captured file before another launch can encounter it.
            if cleanup_orphaned_browser_lock_files_in(root, session)
                && matches!(std::fs::symlink_metadata(&port_path),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound)
                && matches!(std::fs::symlink_metadata(root.join(format!("{session}.pid"))),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound)
            {
                BrowserControlEndpointProbe::Absent
            } else {
                result
            }
        } else {
            BrowserControlEndpointProbe::Absent
        }
    } else {
        result
    }
}

#[cfg(windows)]
fn stale_legacy_browser_listener_is_unrelated(
    root: &std::path::Path,
    session: &str,
    root_pid: Option<u32>,
    listener: Option<u32>,
) -> bool {
    let pid_path = root.join(format!("{session}.pid"));
    let Some(pid) = root_pid else {
        if !matches!(std::fs::symlink_metadata(&pid_path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
            return false;
        }
        let Some(record_path) = legacy_session_pid_path_in(root, session) else { return false };
        let Some(old) = read_browser_pid_record(&record_path) else { return false };
        // A newer d/ record can coexist with this historical root record.
        // It need not belong to this app, but must not plausibly describe a
        // live root daemon before the orphaned root port is retired.
        return departed_browser_listener_is_unrelated(&old, session, Some(listener))
            && current_browser_record_cannot_own_legacy_root(root, session)
            && read_browser_pid_record(&record_path).as_ref() == Some(&old);
    };
    if process_exit_confirmed(pid) {
        return stale_browser_listener_is_unrelated(
            pid, session, Some(listener), browser_listener_is_other_session,
        );
    }
    let records: Vec<_> = browser_pid_record_candidates_in(root, session)
        .into_iter().filter(|(_, old)| old.pid == pid).collect();
    !records.is_empty()
        && records.iter().any(|(_, old)| {
            old.token == browser_owner_token() || previous_app_has_exited(old)
        })
        && records.iter().all(|(path, old)| {
            old.native_start
                && reused_browser_listener_is_unrelated(old, session, Some(listener))
                && read_browser_pid_record(path).as_ref() == Some(old)
        })
}

#[cfg(windows)]
fn current_browser_record_cannot_own_legacy_root(root: &std::path::Path, session: &str) -> bool {
    let Some(path) = session_pid_path_in(root, session) else { return false };
    match std::fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
        Ok(_) => {
            let Some(record) = read_browser_pid_record(&path) else { return false };
            let unrelated = process_exit_confirmed(record.pid)
                || browser_process_uses_control_dir(&record, session, &root.join(BROWSER_DAEMON_DIR))
                || (process_start_time(record.pid).is_some_and(|start| start != record.start_time)
                    && browser_listener_is_other_session(record.pid, session) == Some(true));
            unrelated && read_browser_pid_record(&path).as_ref() == Some(&record)
        }
    }
}

#[cfg(windows)]
fn classify_legacy_browser_listener(
    listener_pid: Option<u32>,
    root_pid: Option<u32>,
    current_pid: Option<u32>,
    current_verified: bool,
) -> BrowserControlEndpointProbe {
    match listener_pid {
        None => BrowserControlEndpointProbe::Absent,
        Some(pid) if current_verified && current_pid == Some(pid) => BrowserControlEndpointProbe::Absent,
        Some(pid) if root_pid == Some(pid) => BrowserControlEndpointProbe::Reachable,
        Some(_) => BrowserControlEndpointProbe::Inconclusive,
    }
}

#[cfg(not(windows))]
fn probe_current_browser_control_endpoint(
    session: &str,
    current: &std::path::Path,
    _verified_legacy_pid: u32,
) -> BrowserControlEndpointProbe {
    probe_browser_control_endpoint(session, current)
}

#[cfg(windows)]
fn probe_current_browser_control_endpoint(
    session: &str,
    current: &std::path::Path,
    verified_legacy_pid: u32,
) -> BrowserControlEndpointProbe {
    let port_path = current.join(format!("{session}.port"));
    let port = match std::fs::symlink_metadata(&port_path) {
        Ok(meta) => {
            use std::os::windows::fs::MetadataExt;
            if !meta.is_file() || meta.file_attributes() & 0x400 != 0
                || clack_private_fs::require_private_file(&port_path).is_err() {
                return BrowserControlEndpointProbe::Inconclusive;
            }
            match std::fs::read_to_string(&port_path).ok()
                .and_then(|value| value.trim().parse::<u16>().ok()) {
                Some(port) if port != 0 => port,
                _ => return BrowserControlEndpointProbe::Inconclusive,
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // The hash port is shared by every control directory for this
            // session. Without either d/ file it cannot identify a d/ daemon.
            match std::fs::symlink_metadata(current.join(format!("{session}.pid"))) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return BrowserControlEndpointProbe::Absent;
                }
                Err(_) => return BrowserControlEndpointProbe::Inconclusive,
                Ok(_) => browser_control_fallback_port(session),
            }
        }
        Err(_) => return BrowserControlEndpointProbe::Inconclusive,
    };
    classify_current_browser_listener(windows_loopback_listener_pid(port), verified_legacy_pid)
}

#[cfg(windows)]
fn classify_current_browser_listener(
    listener: Option<Option<u32>>,
    verified_legacy_pid: u32,
) -> BrowserControlEndpointProbe {
    match listener {
        Some(None) => BrowserControlEndpointProbe::Absent,
        Some(Some(pid)) if pid == verified_legacy_pid => BrowserControlEndpointProbe::Absent,
        Some(Some(_)) | None => BrowserControlEndpointProbe::Inconclusive,
    }
}

fn select_verified_legacy_browser_dir(
    root: &std::path::Path,
    current: &std::path::Path,
    session: &str,
    current_pid_path: &std::path::Path,
    current_present: bool,
    legacy_pid: u32,
) -> Option<PathBuf> {
    let current_conflict = current_present && !read_daemon_pid_file(current_pid_path)
        .is_some_and(process_exit_confirmed);
    (!current_conflict
        && probe_current_browser_control_endpoint(session, current, legacy_pid)
            == BrowserControlEndpointProbe::Absent)
        .then_some(root.to_path_buf())
}

/// Select the new daemon namespace unless a live daemon is verified in the
/// legacy root. A numeric legacy record for another prefixed session can have
/// the same root filename; an absent root endpoint lets the new daemon use
/// its separate directory without touching that file.
fn browser_daemon_dir_in(root: &std::path::Path, session: &str) -> Option<PathBuf> {
    validate_session_name(session).ok()?;
    let current = root.join(BROWSER_DAEMON_DIR);
    prepare_browser_directory(&current, true)?;
    #[cfg(unix)]
    let current_fits = browser_socket_path_fits(&current, session);
    #[cfg(not(unix))]
    let current_fits = true;
    let current_pid = current.join(format!("{session}.pid"));
    let legacy_pid = root.join(format!("{session}.pid"));
    let present = |path: &std::path::Path| match std::fs::symlink_metadata(path) {
        Ok(_) => Some(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
    };
    let current_present = present(&current_pid)?;
    let legacy_present = present(&legacy_pid)?;

    if legacy_present {
        if read_browser_pid_record(&legacy_pid).is_some() {
            // The old path is a structured Codemux record for a different
            // session, never the daemon's numeric PID file.
            return (current_fits && probe_legacy_browser_control_endpoint(session, root, &current) == BrowserControlEndpointProbe::Absent)
                .then_some(current);
        }
        if read_daemon_pid_file(&legacy_pid).is_none() {
            return None;
        }
        if verified_legacy_browser_pid_in(root, session) {
            let legacy_pid = read_daemon_pid_file(&legacy_pid)?;
            return select_verified_legacy_browser_dir(
                root, &current, session, &current_pid, current_present, legacy_pid,
            );
        }
        return (current_fits && probe_legacy_browser_control_endpoint(session, root, &current) == BrowserControlEndpointProbe::Absent)
            .then_some(current);
    }
    (current_fits && probe_legacy_browser_control_endpoint(session, root, &current) == BrowserControlEndpointProbe::Absent)
        .then_some(current)
}

fn browser_record_root_from_daemon_dir(dir: &std::path::Path) -> &std::path::Path {
    if dir.file_name() == Some(std::ffi::OsStr::new(BROWSER_DAEMON_DIR)) {
        dir.parent().unwrap_or(dir)
    } else {
        dir
    }
}

fn prepare_browser_directory(dir: &std::path::Path, private: bool) -> Option<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    #[cfg(windows)]
    let create_result = if private { clack_private_fs::create_dir(dir) } else { builder.create(dir) };
    #[cfg(not(windows))]
    let create_result = builder.create(dir);
    match create_result {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return None,
    }
    let meta = std::fs::symlink_metadata(dir).ok()?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if meta.uid() != unsafe { libc::geteuid() } {
            return None;
        }
        if !private && meta.permissions().mode() & 0o022 != 0 {
            return None;
        }
        if private && meta.permissions().mode() & 0o777 != 0o700 {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).ok()?;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions are reparse points, even when FileType::is_symlink()
        // does not recognize them as symbolic links.
        if meta.file_attributes() & 0x400 != 0 {
            return None;
        }
        if private {
            clack_private_fs::require_private_directory(dir).ok()?;
        }
    }
    #[cfg(not(unix))]
    let _ = private;
    Some(())
}

fn open_session_log(path: &std::path::Path) -> Option<std::fs::File> {
    #[cfg(windows)]
    {
        // Existing logs may predate private-file creation. Only append when
        // their ACL still grants access solely to this account.
        return match clack_private_fs::create_new_file(path) {
            Ok(file) => Some(file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                clack_private_fs::require_private_file(path).ok()?;
                std::fs::OpenOptions::new().append(true).open(path).ok()
            }
            Err(_) => None,
        };
    }

    #[cfg(not(windows))]
    {
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600)).ok()?;
    }
    Some(file)
    }
}

const BROWSER_RECORD_DIR: &str = "codemux-records";

fn browser_record_dir_in(dir: &std::path::Path) -> Option<PathBuf> {
    let records = dir.join(BROWSER_RECORD_DIR);
    prepare_browser_directory(&records, true)?;
    Some(records)
}

fn legacy_session_pid_path_in(dir: &std::path::Path, session: &str) -> Option<PathBuf> {
    validate_session_name(session).ok()?;
    Some(dir.join(format!("agent-browser-{session}.pid")))
}

fn session_pid_path_in(dir: &std::path::Path, session: &str) -> Option<PathBuf> {
    validate_session_name(session).ok()?;
    Some(browser_record_dir_in(dir)?.join(format!("agent-browser-{session}.pid")))
}

#[cfg(test)]
fn session_pid_record_in(dir: &std::path::Path, session: &str) -> Option<(PathBuf, BrowserPidRecord)> {
    browser_pid_record_candidates_in(dir, session).into_iter().next()
}

fn browser_pid_record_candidates_in(
    dir: &std::path::Path,
    session: &str,
) -> Vec<(PathBuf, BrowserPidRecord)> {
    [session_pid_path_in(dir, session), legacy_session_pid_path_in(dir, session)]
        .into_iter().flatten()
        .filter_map(|path| read_browser_pid_record(&path).map(|record| (path, record)))
        .collect()
}

fn unambiguous_browser_pid_record_in(
    dir: &std::path::Path,
    session: &str,
    matches: impl Fn(&BrowserPidRecord) -> bool,
) -> Option<(PathBuf, BrowserPidRecord)> {
    let mut selected: Option<(PathBuf, BrowserPidRecord)> = None;
    for (path, record) in browser_pid_record_candidates_in(dir, session) {
        if !matches(&record) { continue; }
        if selected.as_ref().is_some_and(|(_, prior)| prior != &record) {
            return None;
        }
        if selected.is_none() {
            selected = Some((path, record));
        }
    }
    selected
}

fn browser_pid_record_for_control_dir_in(
    dir: &std::path::Path,
    session: &str,
) -> Option<(PathBuf, BrowserPidRecord)> {
    let root = browser_record_root_from_daemon_dir(dir);
    if root == dir {
        let legacy = legacy_session_pid_path_in(root, session)?;
        match std::fs::symlink_metadata(&legacy) {
            Ok(_) => return read_browser_pid_record(&legacy).map(|record| (legacy, record)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    let current = session_pid_path_in(root, session)?;
    read_browser_pid_record(&current).map(|record| (current, record))
}

fn browser_pid_record_paths_in(dir: &std::path::Path) -> Vec<PathBuf> {
    // Legacy root records remain readable, but are never removed here: the
    // same root name may be another session's daemon PID by the time cleanup
    // runs. Only the separate current namespace is safe to retire.
    let mut paths = Vec::new();
    for record_dir in [browser_record_dir_in(dir), Some(dir.to_path_buf())].into_iter().flatten() {
        if let Ok(entries) = std::fs::read_dir(record_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if session_from_pid_path(&path).is_some() && read_browser_pid_record(&path).is_some() {
                    paths.push(path);
                }
            }
        }
    }
    paths
}

/// Path to the per-session PID file written by codemux when it spawns
/// the agent-browser daemon. Used by `close()` for targeted PID-based
/// teardown and by `new_with_adoption()` for safe restart adoption.
pub fn session_pid_path(session_name: &str) -> Option<PathBuf> {
    session_pid_path_in(&browser_run_root_for_session(session_name)?, session_name)
}

/// Path to the per-session stderr log file. Captured during daemon
/// spawn so the next investigation has a paper trail.
fn session_log_path(session_name: &str) -> Option<PathBuf> {
    validate_session_name(session_name).ok()?;
    Some(browser_run_root_for_session(session_name)?.join(format!("agent-browser-{session_name}.log")))
}

/// Read the agent-browser daemon's own PID file in our private run directory.
/// We set AGENT_BROWSER_SOCKET_DIR on every CLI invocation so the control
/// socket and PID file cannot silently move to XDG_RUNTIME_DIR or HOME.
fn agent_browser_daemon_pid_path(session_name: &str) -> Option<PathBuf> {
    validate_session_name(session_name).ok()?;
    Some(run_dir_for_session(session_name)?.join(format!("{session_name}.pid")))
}

fn read_agent_browser_daemon_pid(session_name: &str) -> Option<u32> {
    let path = agent_browser_daemon_pid_path(session_name)?;
    read_daemon_pid_file(&path)
}

fn read_daemon_pid_file(path: &std::path::Path) -> Option<u32> {
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    let content = std::fs::read_to_string(path).ok()?;
    content.trim().parse::<u32>().ok()
}

fn cleanup_stale_browser_lock_files_in(dir: &std::path::Path, session: &str, pid: u32) {
    if validate_session_name(session).is_err() || !process_exit_confirmed(pid) {
        return;
    }
    let pid_path = dir.join(format!("{session}.pid"));
    #[cfg(windows)]
    let port_path = dir.join(format!("{session}.port"));
    #[cfg(windows)]
    let Some(captured_port) = optional_windows_browser_port(&port_path) else { return };
    #[cfg(windows)]
    let mut remaining_port = captured_port.as_ref();
    for ext in ["port", "engine", "stream", "version", "config", "lock", "pid"] {
        // The daemon may have restarted under this session name. Recheck
        // before touching each entry and remove the PID file last.
        #[cfg(windows)]
        let endpoint_ready = if let Some(port) = captured_port.as_ref() {
            // Keep probing the daemon's recorded port after removing .port.
            // Falling back to the hash port here could attribute an unrelated
            // listener to the dead daemon and strand its PID marker.
            !stale_browser_listener_is_unrelated(
                pid, session, windows_loopback_listener_pid(port.port), browser_listener_is_other_session,
            )
                || !windows_browser_port_matches(&port_path, remaining_port)
        } else {
            // The daemon may have removed .port before exiting. A listener on
            // the hash port is harmless only when the OS identifies a
            // different process that is not this browser session. Failed
            // lookups remain ambiguous.
            !windows_browser_port_matches(&port_path, None)
                || !stale_browser_listener_is_unrelated(
                    pid, session, windows_loopback_listener_pid(browser_control_fallback_port(session)),
                    browser_listener_is_other_session,
                )
        };
        #[cfg(not(windows))]
        let endpoint_ready = browser_control_endpoint_ready_in_namespace(session, dir);
        if !process_exit_confirmed(pid) || endpoint_ready
            || read_daemon_pid_file(&pid_path) != Some(pid) {
            break;
        }
        let removed = std::fs::remove_file(dir.join(format!("{session}.{ext}")));
        #[cfg(windows)]
        if removed.as_ref().is_err_and(|error| error.kind() != std::io::ErrorKind::NotFound) {
            break;
        }
        #[cfg(not(windows))]
        let _ = removed;
        #[cfg(windows)]
        if ext == "port" { remaining_port = None; }
    }
}

#[cfg(windows)]
fn stale_browser_listener_is_unrelated(
    stale_pid: u32,
    session: &str,
    listener: Option<Option<u32>>,
    inspect_owner: impl Fn(u32, &str) -> Option<bool>,
) -> bool {
    match listener {
        Some(None) => true,
        Some(Some(owner)) if owner != stale_pid => inspect_owner(owner, session) == Some(true),
        Some(Some(_)) | None => false,
    }
}

#[cfg(windows)]
fn reused_browser_listener_is_unrelated(
    old: &BrowserPidRecord,
    session: &str,
    listener: Option<Option<u32>>,
) -> bool {
    if !old.native_start {
        return false;
    }
    let Some(start) = process_start_time(old.pid) else { return false };
    if start == old.start_time
        || browser_listener_is_other_session(old.pid, session) != Some(true)
        || process_start_time(old.pid) != Some(start)
    {
        return false;
    }
    match listener {
        Some(None) => true,
        Some(Some(pid)) if pid == old.pid => true,
        Some(Some(pid)) => browser_listener_is_other_session(pid, session) == Some(true),
        None => false,
    }
}

#[cfg(windows)]
fn departed_browser_control_endpoint_absent(
    session: &str,
    dir: &std::path::Path,
    old: &BrowserPidRecord,
) -> bool {
    let pid_path = dir.join(format!("{session}.pid"));
    match std::fs::symlink_metadata(&pid_path) {
        Ok(_) if read_daemon_pid_file(&pid_path) == Some(old.pid) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        _ => return false,
    }
    let port_path = dir.join(format!("{session}.port"));
    let Some(port) = optional_windows_browser_port(&port_path) else { return false };
    let control_port = port.as_ref().map_or_else(
        || browser_control_fallback_port(session), |port| port.port,
    );
    departed_browser_listener_is_unrelated(old, session, windows_loopback_listener_pid(control_port))
        && windows_browser_port_matches(&port_path, port.as_ref())
}

#[cfg(windows)]
fn departed_pinned_browser_control_endpoint_absent(
    session: &str,
    dir: &std::path::Path,
    old: &BrowserPidRecord,
) -> bool {
    if !departed_retained_confirmation_record(old) {
        return false;
    }
    let root = browser_record_root_from_daemon_dir(dir);
    let Some(path) = session_pid_path_in(root, session) else { return false };
    if read_browser_pid_record(&path).as_ref() != Some(old) {
        return false;
    }
    let Some(legacy) = legacy_session_pid_path_in(root, session) else { return false };
    let legacy_matches = match std::fs::symlink_metadata(&legacy) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Ok(_) => read_browser_pid_record(&legacy).as_ref() == Some(old),
        Err(_) => false,
    };
    legacy_matches && departed_browser_control_endpoint_absent(session, dir, old)
}

#[cfg(windows)]
fn departed_browser_listener_is_unrelated(
    old: &BrowserPidRecord,
    session: &str,
    listener: Option<Option<u32>>,
) -> bool {
    if !old.native_start
        || !(old.token == browser_owner_token() || previous_app_has_exited(old))
    {
        return false;
    }
    if process_exit_confirmed(old.pid) {
        stale_browser_listener_is_unrelated(
            old.pid, session, listener, browser_listener_is_other_session,
        )
    } else {
        reused_browser_listener_is_unrelated(old, session, listener)
    }
}

fn departed_tracked_browser_endpoint_absent(
    session: &str,
    dir: &std::path::Path,
    pid: u32,
    start_time: Option<u64>,
) -> bool {
    if probe_browser_control_endpoint(session, dir) == BrowserControlEndpointProbe::Absent {
        return true;
    }
    #[cfg(windows)]
    {
        unambiguous_browser_pid_record_in(browser_record_root_from_daemon_dir(dir), session, |old| {
            old.pid == pid && Some(old.start_time) == start_time
                && departed_browser_control_endpoint_absent(session, dir, old)
        }).is_some()
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, start_time);
        false
    }
}

/// A reused PID or a listener on another session's port can outlive this
/// session's metadata. Inspect the OS process rather than trusting a port or
/// PID filename: a browser must have one valid session and owner marker, and
/// its native creation time must remain stable through identity verification.
#[cfg(any(unix, windows))]
fn browser_listener_is_other_session(pid: u32, session: &str) -> Option<bool> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    let start_before = process_start_time(pid).filter(|start| *start > 0)?;
    let process_id = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[process_id]), true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    let process = system.process(process_id)?;
    let executable = process.exe()?.file_name()?.to_string_lossy().to_ascii_lowercase();
    let unrelated = if executable.starts_with("agent-browser") {
        let single_env = |key: &str| {
            let mut values = process.environ().iter().filter_map(|entry| {
                let entry = entry.to_string_lossy();
                let (name, value) = entry.split_once('=')?;
                name.eq_ignore_ascii_case(key).then(|| value.to_owned())
            });
            let value = values.next()?;
            values.next().is_none().then_some(value)
        };
        let other_session = single_env("CODEMUX_BROWSER_SESSION")?;
        let owner_token = single_env("CODEMUX_BROWSER_OWNER")?;
        let control_dir = single_env("AGENT_BROWSER_SOCKET_DIR")?;
        if validate_session_name(&other_session).is_err()
            || owner_token.len() != 32 || !owner_token.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !std::path::Path::new(&control_dir).is_absolute()
            || browser_process_start(pid, &other_session, &owner_token) != Some(start_before)
        {
            return None;
        }
        other_session != session
    } else {
        true
    };
    (process_start_time(pid) == Some(start_before)).then_some(unrelated)
}

fn browser_control_endpoint_ready_in_namespace(session: &str, dir: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        if dir.file_name() == Some(std::ffi::OsStr::new(BROWSER_DAEMON_DIR)) {
            return probe_current_browser_control_endpoint(session, dir, 0)
                != BrowserControlEndpointProbe::Absent;
        }
        return probe_legacy_browser_control_endpoint(session, dir, &dir.join(BROWSER_DAEMON_DIR))
            != BrowserControlEndpointProbe::Absent;
    }
    #[cfg(not(windows))]
    browser_control_endpoint_ready(session, dir)
}

/// Retire files for a daemon whose numeric PID belongs to a different
/// process now. Keep the files when the new process could be a browser daemon
/// starting up, or when the control endpoint is still reachable.
fn cleanup_reused_browser_lock_files_in(dir: &std::path::Path, session: &str, old: &BrowserPidRecord) -> bool {
    if validate_session_name(session).is_err() {
        return false;
    }
    let pid_path = dir.join(format!("{session}.pid"));
    let root = browser_record_root_from_daemon_dir(dir);
    let Some((record_path, record)) = browser_pid_record_for_control_dir_in(dir, session)
    else { return false };
    if &record != old { return false; }
    let legacy_record = record_path.parent() == Some(root);
    #[cfg(windows)]
    let port_path = dir.join(format!("{session}.port"));
    #[cfg(windows)]
    let Some(captured_port) = optional_windows_browser_port(&port_path) else { return false };
    #[cfg(windows)]
    let control_port = captured_port.as_ref().map_or_else(
        || browser_control_fallback_port(session), |port| port.port,
    );
    #[cfg(windows)]
    let remaining_port = std::cell::Cell::new(captured_port.as_ref());
    let stale = || {
        #[cfg(windows)]
        let endpoint_absent = windows_browser_port_matches(&port_path, remaining_port.get())
            && reused_browser_listener_is_unrelated(
                old, session, windows_loopback_listener_pid(control_port),
            );
        #[cfg(not(windows))]
        let endpoint_absent = !browser_control_endpoint_ready_in_namespace(session, dir);
        (old.token == browser_owner_token() || previous_app_has_exited(old))
            && process_start_time(old.pid).is_some_and(|start| start != old.start_time)
            && {
                #[cfg(windows)]
                let unrelated = browser_listener_is_other_session(old.pid, session) == Some(true);
                #[cfg(not(windows))]
                let unrelated = browser_listener_is_other_session(old.pid, session) == Some(true);
                unrelated
            }
            && endpoint_absent
            && read_daemon_pid_file(&pid_path) == Some(old.pid)
            && read_browser_pid_record(&record_path).as_ref() == Some(old)
    };
    for ext in ["port", "engine", "stream", "pid"] {
        if !stale() {
            return false;
        }
        let path = dir.join(format!("{session}.{ext}"));
        if let Err(error) = std::fs::remove_file(path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return false;
            }
        }
        #[cfg(windows)]
        if ext == "port" { remaining_port.set(None); }
    }
    #[cfg(windows)]
    let endpoint_absent = reused_browser_listener_is_unrelated(
        old, session, windows_loopback_listener_pid(control_port),
    );
    #[cfg(not(windows))]
    let endpoint_absent = !browser_control_endpoint_ready_in_namespace(session, dir);
    #[cfg(windows)]
    let files_absent = windows_browser_port_matches(&port_path, None)
        && matches!(std::fs::symlink_metadata(&pid_path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound);
    #[cfg(not(windows))]
    let files_absent = true;
    if !endpoint_absent || !files_absent || read_browser_pid_record(&record_path).as_ref() != Some(old) {
        return false;
    }
    legacy_record || std::fs::remove_file(record_path).is_ok()
}

#[cfg(windows)]
fn cleanup_orphaned_browser_lock_files_in(dir: &std::path::Path, session: &str) -> bool {
    let root = browser_record_root_from_daemon_dir(dir);
    let Some((record_path, old)) = browser_pid_record_for_control_dir_in(dir, session) else { return false };
    let pid_path = dir.join(format!("{session}.pid"));
    let port_path = dir.join(format!("{session}.port"));
    let engine_path = dir.join(format!("{session}.engine"));
    let stream_path = dir.join(format!("{session}.stream"));
    let Some(port_file) = pin_windows_browser_file(&port_path) else { return false };
    let Some(port_snapshot) = windows_browser_port_snapshot(&port_path) else { return false };
    if port_file.id != port_snapshot.id { return false; }
    let Some(mut engine) = optional_pinned_windows_browser_file(&engine_path) else { return false };
    let Some(mut stream) = optional_pinned_windows_browser_file(&stream_path) else { return false };
    let engine_id = std::cell::Cell::new(engine.as_ref().map(|file| file.id));
    let stream_id = std::cell::Cell::new(stream.as_ref().map(|file| file.id));
    let port_remaining = std::cell::Cell::new(Some(&port_snapshot));
    let safe = || {
        matches!(std::fs::symlink_metadata(&pid_path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound)
            && (dir != root || current_browser_record_cannot_own_legacy_root(root, session))
            && read_browser_pid_record(&record_path).as_ref() == Some(&old)
            && windows_browser_port_matches(&port_path, port_remaining.get())
            && optional_windows_browser_file_matches(&engine_path, engine_id.get())
            && optional_windows_browser_file_matches(&stream_path, stream_id.get())
            && departed_browser_listener_is_unrelated(
                &old, session, windows_loopback_listener_pid(port_snapshot.port),
            )
    };
    if !safe() { return false; }
    if let Some(file) = engine.take() {
        if !delete_pinned_windows_browser_file(&engine_path, file) { return false; }
        engine_id.set(None);
    }
    if !safe() { return false; }
    if let Some(file) = stream.take() {
        if !delete_pinned_windows_browser_file(&stream_path, file) { return false; }
        stream_id.set(None);
    }
    if !safe() { return false; }
    if !delete_pinned_windows_browser_file(&port_path, port_file) { return false; }
    port_remaining.set(None);
    safe()
}

#[cfg(windows)]
fn cleanup_owned_browser_lock_files_in(dir: &std::path::Path, session: &str, pid: u32) {
    if validate_session_name(session).is_err() {
        return;
    }
    for _ in 0..10 {
        if !pid_alive(pid) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    cleanup_stale_browser_lock_files_in(dir, session, pid);
}

#[cfg(windows)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct WindowsBrowserFileId(u64, u128);

#[cfg(windows)]
struct PinnedWindowsBrowserFile {
    file: std::fs::File,
    id: WindowsBrowserFileId,
}

/// Keep the verified legacy file open without write sharing while the old
/// daemon exits and its metadata is retired. Another launch can rename it,
/// but cannot rewrite its contents in place; deletion targets this handle.
#[cfg(windows)]
fn pin_windows_browser_file(path: &std::path::Path) -> Option<PinnedWindowsBrowserFile> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_SHARE_DELETE,
        FILE_SHARE_READ,
    };

    let file = std::fs::OpenOptions::new()
        .access_mode(FILE_GENERIC_READ | DELETE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.file_attributes() & 0x400 != 0 { return None; }
    let (volume, id) = crate::windows_file_id::file_id(&file).ok()?;
    let id = WindowsBrowserFileId(volume, id);
    (windows_browser_file_id(path) == Some(id)).then_some(PinnedWindowsBrowserFile { file, id })
}

#[cfg(windows)]
fn optional_pinned_windows_browser_file(path: &std::path::Path) -> Option<Option<PinnedWindowsBrowserFile>> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(None),
        Ok(_) => pin_windows_browser_file(path).map(Some),
        Err(_) => None,
    }
}

#[cfg(windows)]
fn delete_pinned_windows_browser_file(path: &std::path::Path, pinned: PinnedWindowsBrowserFile) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };

    if windows_browser_file_id(path) != Some(pinned.id) { return false; }
    let info = FILE_DISPOSITION_INFO { DeleteFile: 1 };
    // SAFETY: the live file handle was opened with DELETE access, and info
    // has the size and layout required by FileDispositionInfo.
    unsafe {
        SetFileInformationByHandle(
            pinned.file.as_raw_handle(), FileDispositionInfo,
            std::ptr::addr_of!(info).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        ) != 0
    }
}

#[cfg(windows)]
fn open_windows_browser_regular_file(path: &std::path::Path) -> Option<std::fs::File> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

    let file = std::fs::File::options().read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(path).ok()?;
    let meta = file.metadata().ok()?;
    (meta.is_file() && meta.file_attributes() & 0x400 == 0).then_some(file)
}

#[cfg(windows)]
fn windows_browser_file_id(path: &std::path::Path) -> Option<WindowsBrowserFileId> {
    let file = open_windows_browser_regular_file(path)?;
    let (volume, id) = crate::windows_file_id::file_id(&file).ok()?;
    Some(WindowsBrowserFileId(volume, id))
}

#[cfg(windows)]
#[derive(Clone)]
struct WindowsBrowserPortSnapshot {
    id: WindowsBrowserFileId,
    contents: Vec<u8>,
    port: u16,
}

#[cfg(windows)]
fn windows_browser_port_snapshot(path: &std::path::Path) -> Option<WindowsBrowserPortSnapshot> {
    use std::io::Read;

    let mut file = open_windows_browser_regular_file(path)?;
    let (volume, id) = crate::windows_file_id::file_id(&file).ok()?;
    let mut contents = Vec::new();
    (&mut file).take(16).read_to_end(&mut contents).ok()?;
    if contents.len() == 16 {
        return None;
    }
    let port = std::str::from_utf8(&contents).ok()?.trim().parse::<u16>().ok()?;
    (port != 0 && windows_browser_file_id(path) == Some(WindowsBrowserFileId(volume, id)))
        .then_some(WindowsBrowserPortSnapshot {
            id: WindowsBrowserFileId(volume, id), contents, port,
        })
}

#[cfg(windows)]
fn optional_windows_browser_port(path: &std::path::Path) -> Option<Option<WindowsBrowserPortSnapshot>> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(None),
        Ok(_) => windows_browser_port_snapshot(path).map(Some),
        Err(_) => None,
    }
}

#[cfg(windows)]
struct CapturedLegacyWindowsBrowserFiles {
    dir: PathBuf,
    pid: PinnedWindowsBrowserFile,
    port: Option<(PinnedWindowsBrowserFile, WindowsBrowserPortSnapshot)>,
    captured_port: Option<u16>,
    engine: Option<PinnedWindowsBrowserFile>,
    stream: Option<PinnedWindowsBrowserFile>,
}

/// Legacy daemon-written files may inherit an ACL broader than Codemux's
/// current private-file policy. Capture their identities while the verified
/// daemon is alive; their ACL and contents do not establish ownership.
#[cfg(windows)]
fn capture_legacy_windows_browser_files(
    dir: &std::path::Path,
    session: &str,
    record: &BrowserPidRecord,
) -> Option<CapturedLegacyWindowsBrowserFiles> {
    if dir.file_name() == Some(std::ffi::OsStr::new(BROWSER_DAEMON_DIR))
        || validate_session_name(session).is_err() {
        return None;
    }
    let pid_path = dir.join(format!("{session}.pid"));
    if read_daemon_pid_file(&pid_path) != Some(record.pid) {
        return None;
    }
    let pid = pin_windows_browser_file(&pid_path)?;
    let port_path = dir.join(format!("{session}.port"));
    let port = match optional_pinned_windows_browser_file(&port_path)? {
        Some(file) => {
            let snapshot = windows_browser_port_snapshot(&port_path)?;
            if snapshot.id != file.id { return None; }
            Some((file, snapshot))
        }
        None => None,
    };
    let captured_port = port.as_ref().map(|(_, snapshot)| snapshot.port);
    let engine = optional_pinned_windows_browser_file(&dir.join(format!("{session}.engine")))?;
    let stream = optional_pinned_windows_browser_file(&dir.join(format!("{session}.stream")))?;
    (read_daemon_pid_file(&pid_path) == Some(record.pid)
        && windows_browser_file_id(&pid_path) == Some(pid.id))
        .then_some(CapturedLegacyWindowsBrowserFiles {
            dir: dir.to_path_buf(), pid, port, captured_port, engine, stream,
        })
}

#[cfg(windows)]
fn optional_windows_browser_file_matches(path: &std::path::Path, expected: Option<WindowsBrowserFileId>) -> bool {
    match expected {
        Some(id) => windows_browser_file_id(path) == Some(id),
        None => matches!(std::fs::symlink_metadata(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound),
    }
}

#[cfg(windows)]
fn windows_browser_port_matches(path: &std::path::Path, expected: Option<&WindowsBrowserPortSnapshot>) -> bool {
    match expected {
        Some(old) => windows_browser_port_snapshot(path).is_some_and(|current| {
            current.id == old.id && current.contents == old.contents
        }),
        None => matches!(std::fs::symlink_metadata(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound),
    }
}

#[cfg(windows)]
fn captured_legacy_browser_endpoint_absent(
    session: &str,
    pid: u32,
    dir: &std::path::Path,
    captured_port: Option<u16>,
) -> bool {
    let port = captured_port.unwrap_or_else(|| browser_control_fallback_port(session));
    let current = dir.join(BROWSER_DAEMON_DIR);
    let current_pid = read_daemon_pid_file(&current.join(format!("{session}.pid")));
    let current_verified = current_pid.is_some_and(|current_pid| {
        owned_browser_pid(session, current_pid).is_some_and(|record| {
            browser_process_uses_control_dir(&record, session, &current)
                && browser_control_listener_owned_by_pid(session, &current, current_pid)
        })
    });
    let Some(listener_pid) = windows_loopback_listener_pid(port) else { return false };
    let result = classify_legacy_browser_listener(listener_pid, Some(pid), current_pid, current_verified);
    result == BrowserControlEndpointProbe::Absent
        || (captured_port.is_none() && result == BrowserControlEndpointProbe::Inconclusive
            && listener_pid.is_some_and(|listener_pid| listener_pid != pid))
}

#[cfg(windows)]
fn cleanup_captured_legacy_windows_browser_files(
    session: &str,
    record: &BrowserPidRecord,
    files: CapturedLegacyWindowsBrowserFiles,
    old_exited: impl Fn() -> bool,
) -> bool {
    cleanup_captured_legacy_windows_browser_files_with_hook(session, record, files, old_exited, |_| {})
}

#[cfg(windows)]
fn cleanup_captured_legacy_windows_browser_files_with_hook(
    session: &str,
    record: &BrowserPidRecord,
    mut files: CapturedLegacyWindowsBrowserFiles,
    old_exited: impl Fn() -> bool,
    mut before_delete: impl FnMut(&str),
) -> bool {
    let dir = files.dir.clone();
    let captured_port = files.captured_port;
    let path = |ext: &str| dir.join(format!("{session}.{ext}"));
    let pid_path = path("pid");
    let port_path = path("port");
    let engine_path = path("engine");
    let stream_path = path("stream");
    let pid_id = files.pid.id;
    let mut port = files.port.as_ref().map(|(_, snapshot)| snapshot.clone());
    let mut engine = files.engine.as_ref().map(|file| file.id);
    let mut stream = files.stream.as_ref().map(|file| file.id);
    let still_old = |port: Option<&WindowsBrowserPortSnapshot>, engine, stream| {
        old_exited()
            && read_daemon_pid_file(&pid_path) == Some(record.pid)
            && windows_browser_file_id(&pid_path) == Some(pid_id)
            && windows_browser_port_matches(&port_path, port)
            && optional_windows_browser_file_matches(&engine_path, engine)
            && optional_windows_browser_file_matches(&stream_path, stream)
            && captured_legacy_browser_endpoint_absent(session, record.pid, &dir, captured_port)
    };
    if !still_old(port.as_ref(), engine, stream) { return false; }
    if let Some(file) = files.engine.take() {
        before_delete("engine");
        if !delete_pinned_windows_browser_file(&engine_path, file) { return false; }
        engine = None;
    }
    if !still_old(port.as_ref(), engine, stream) { return false; }
    if let Some(file) = files.stream.take() {
        before_delete("stream");
        if !delete_pinned_windows_browser_file(&stream_path, file) { return false; }
        stream = None;
    }
    if !still_old(port.as_ref(), engine, stream) { return false; }
    if let Some((file, _)) = files.port.take() {
        before_delete("port");
        if !delete_pinned_windows_browser_file(&port_path, file) { return false; }
        port = None;
    }
    if !still_old(port.as_ref(), engine, stream) { return false; }
    before_delete("pid");
    delete_pinned_windows_browser_file(&pid_path, files.pid)
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct BrowserPidRecord {
    pid: u32,
    start_time: u64,
    token: String,
    owner_pid: u32,
    owner_start_time: u64,
    /// `v2` records use the OS process-creation unit. Older seconds-based
    /// records cannot prove identity after a same-second PID recycle.
    native_start: bool,
}

fn browser_owner_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| uuid::Uuid::new_v4().simple().to_string())
}

/// The listener credential is separate from the persisted daemon ownership
/// marker. It is kept in the app process and its managed children.
fn browser_listener_token_bytes(session: &str) -> [u8; 32] {
    static MASTER: OnceLock<[u8; 32]> = OnceLock::new();
    let master = MASTER.get_or_init(|| {
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        bytes
    });
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(master).expect("HMAC accepts 32-byte keys");
    mac.update(session.as_bytes());
    mac.finalize().into_bytes().into()
}

fn hex_token(bytes: &[u8; 32]) -> String {
    use std::fmt::Write;
    let mut token = String::with_capacity(64);
    for byte in bytes {
        write!(&mut token, "{byte:02x}").expect("writing to a String cannot fail");
    }
    token
}

/// Names the only daemon a Unix CLI invocation may send command bytes to.
/// The patched CLI compares the kernel-reported peer PID of each connection,
/// and that PID's native start time, before writing; see
/// `scripts/patches/agent-browser-v0.44-codemux.patch`.
#[cfg(unix)]
const BROWSER_DAEMON_PEER_ENV: &str = "CODEMUX_BROWSER_DAEMON_PEER";

/// `<pid>:<native start>` for this app's verified live daemon. Otherwise
/// `spawn`: the CLI may then talk only to a daemon it starts itself, and it
/// refuses to start one while any daemon already answers on the socket.
#[cfg(unix)]
fn expected_browser_daemon_peer(session: &str) -> String {
    match read_agent_browser_daemon_pid(session).and_then(|pid| owned_browser_pid(session, pid)) {
        Some(record) if record.native_start && record.token == browser_owner_token() => {
            format!("{}:{}", record.pid, record.start_time)
        }
        _ => "spawn".into(),
    }
}

fn set_browser_owner_env(command: &mut std::process::Command, session: &str) -> Result<(), String> {
    let socket_dir = run_dir_for_session(session).ok_or("Cannot prepare private browser control directory")?;
    #[cfg(unix)]
    if !browser_socket_path_fits(&socket_dir, session) {
        return Err(format!(
            "Browser session {session} exceeds the 103-byte Unix control socket path limit"
        ));
    }
    #[cfg(unix)]
    command.env(BROWSER_DAEMON_PEER_ENV, expected_browser_daemon_peer(session));
    command
        .env("CODEMUX_BROWSER_OWNER", browser_owner_token())
        .env("CODEMUX_BROWSER_SECRET", hex_token(&browser_listener_token_bytes(session)))
        .env("CODEMUX_BROWSER_SESSION", session)
        .env("AGENT_BROWSER_SOCKET_DIR", socket_dir)
        .env_remove("AGENT_BROWSER_NAMESPACE");
    Ok(())
}

fn session_from_pid_path(path: &std::path::Path) -> Option<&str> {
    let name = path.file_name()?.to_str()?;
    let session = name.strip_prefix("agent-browser-")?.strip_suffix(".pid")?;
    validate_session_name(session).ok()?;
    Some(session)
}

fn read_browser_pid_record(path: &std::path::Path) -> Option<BrowserPidRecord> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if meta.uid() != unsafe { libc::geteuid() } || meta.permissions().mode() & 0o077 != 0 {
            return None;
        }
    }
    #[cfg(windows)]
    clack_private_fs::require_private_file(path).ok()?;
    let content = std::fs::read_to_string(path).ok()?;
    let mut fields = content.split_whitespace();
    let pid = fields.next()?.parse::<u32>().ok()?;
    let start_time = fields.next()?.parse::<u64>().ok()?;
    let token = fields.next()?;
    let (owner_pid, owner_start_time) = match (fields.next(), fields.next()) {
        (None, None) => (0, 0), // older records cannot prove the app owner exited
        (Some(pid), Some(start_time)) => (pid.parse::<u32>().ok()?, start_time.parse::<u64>().ok()?),
        _ => return None,
    };
    let native_start = match fields.next() {
        None => false,
        Some("v2") => true,
        _ => return None,
    };
    if pid == 0
        || start_time == 0
        || token.len() != 32
        || !token.bytes().all(|byte| byte.is_ascii_hexdigit())
        || (owner_pid == 0) != (owner_start_time == 0)
        || fields.next().is_some()
    {
        return None;
    }
    Some(BrowserPidRecord { pid, start_time, token: token.to_owned(), owner_pid, owner_start_time, native_start })
}

#[cfg(target_os = "linux")]
fn process_start_time(pid: u32) -> Option<u64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_, fields) = stat.rsplit_once(')')?;
    // Fields after comm begin at #3 (state); starttime is #22.
    fields.split_whitespace().nth(19)?.parse::<u64>().ok().filter(|ticks| *ticks > 0)
}

#[cfg(target_os = "macos")]
fn process_start_time(pid: u32) -> Option<u64> {
    let pid = i32::try_from(pid).ok()?;
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    let read = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size) };
    if read != size {
        return None;
    }
    let info = unsafe { info.assume_init() };
    info.pbi_start_tvsec.checked_mul(1_000_000)?
        .checked_add(info.pbi_start_tvusec)
        .filter(|micros| *micros > 0)
}

#[cfg(windows)]
fn process_start_time(pid: u32) -> Option<u64> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if raw.is_null() {
        return None;
    }
    let _handle = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(raw) };
    process_creation_ticks(raw)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn process_start_time(pid: u32) -> Option<u64> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

    let process_id = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[process_id]),
        true,
        ProcessRefreshKind::nothing(),
    );
    system.process(process_id).map(|process| process.start_time())
}

#[cfg(test)]
fn process_looks_like_agent_browser(pid: u32) -> Option<bool> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    let process_id = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[process_id]),
        true,
        ProcessRefreshKind::nothing().with_exe(UpdateKind::Always),
    );
    let name = system.process(process_id)?.exe()?.file_name()?.to_string_lossy().to_ascii_lowercase();
    Some(name.starts_with("agent-browser"))
}

fn current_app_process_identity() -> Option<(u32, u64)> {
    let pid = std::process::id();
    Some((pid, process_start_time(pid).filter(|start_time| *start_time > 0)?))
}

fn browser_process_start(pid: u32, session: &str, token: &str) -> Option<u64> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    let start_before = process_start_time(pid)?;
    let process_id = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[process_id]),
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    let process = system.process(process_id)?;
    let executable = process.exe()?.file_name()?.to_string_lossy().to_ascii_lowercase();
    if !executable.starts_with("agent-browser") {
        return None;
    }
    let expected_owner = format!("CODEMUX_BROWSER_OWNER={token}");
    let expected_session = format!("CODEMUX_BROWSER_SESSION={session}");
    let has_owner = process.environ().iter().any(|entry| entry.to_string_lossy() == expected_owner);
    let has_session = process.environ().iter().any(|entry| entry.to_string_lossy() == expected_session);
    let start_after = process_start_time(pid)?;
    (has_owner && has_session && start_before == start_after).then_some(start_before)
}

fn browser_process_matches(record: &BrowserPidRecord, session: &str) -> bool {
    record.native_start && browser_process_start(record.pid, session, &record.token) == Some(record.start_time)
}

#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
fn browser_record_matches_control_dir(record: &BrowserPidRecord, session: &str) -> bool {
    let Some(dir) = run_dir_for_session(session) else { return false };
    browser_pid_record_for_control_dir_in(&dir, session)
        .as_ref().map(|(_, current)| current) == Some(record)
        && read_daemon_pid_file(&dir.join(format!("{session}.pid"))) == Some(record.pid)
}

/// Accept exactly one well-formed listener secret from a verified daemon.
#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
fn browser_listener_token_from_environ(entries: &[std::ffi::OsString]) -> Option<String> {
    use std::os::unix::ffi::OsStrExt;

    let mut matches = entries.iter().filter_map(|entry| {
        entry.as_bytes().strip_prefix(b"CODEMUX_BROWSER_SECRET=")
    });
    let token = matches.next()?;
    if matches.next().is_some()
        || token.len() != 64
        || !token.iter().all(u8::is_ascii_hexdigit)
    {
        return None;
    }
    Some(std::str::from_utf8(token).ok()?.to_owned())
}

#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
#[derive(Debug, PartialEq, Eq)]
enum BrowserListenerAuth {
    Token(String),
    Legacy,
}

#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
fn browser_listener_auth_from_environ(entries: &[std::ffi::OsString]) -> Option<BrowserListenerAuth> {
    if let Some(token) = browser_listener_token_from_environ(entries) {
        return Some(BrowserListenerAuth::Token(token));
    }
    use std::os::unix::ffi::OsStrExt;
    // The caller already verified the owner and session entries. A missing
    // secret identifies the pre-auth build; a malformed one never does.
    (!entries.iter().any(|entry| entry.as_bytes().starts_with(b"CODEMUX_BROWSER_SECRET")))
        .then_some(BrowserListenerAuth::Legacy)
}

/// Classify a previous launch only while its private PID record and native
/// process identity agree. A daemon without a secret is legacy only when its
/// owner and session environment values are readable.
#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
fn verified_browser_listener_auth_from_process(record: &BrowserPidRecord, session: &str) -> Option<BrowserListenerAuth> {
    use std::os::unix::ffi::OsStrExt;
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    if !record.native_start || record.pid == 0 || record.start_time == 0
        || validate_session_name(session).is_err()
        || record.token.len() != 32
        || !record.token.bytes().all(|byte| byte.is_ascii_hexdigit())
        || !browser_record_matches_control_dir(record, session)
        || process_start_time(record.pid) != Some(record.start_time)
    {
        return None;
    }
    let process_id = Pid::from_u32(record.pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[process_id]),
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    let process = system.process(process_id)?;
    let executable = process.exe()?.file_name()?.to_string_lossy().to_ascii_lowercase();
    if !executable.starts_with("agent-browser") {
        return None;
    }
    let entries = process.environ();
    let owner = format!("CODEMUX_BROWSER_OWNER={}", record.token);
    let expected_session = format!("CODEMUX_BROWSER_SESSION={session}");
    if !entries.iter().any(|entry| entry.as_bytes() == owner.as_bytes())
        || !entries.iter().any(|entry| entry.as_bytes() == expected_session.as_bytes())
    {
        return None;
    }
    let auth = browser_listener_auth_from_environ(entries)?;
    (process_start_time(record.pid) == Some(record.start_time)).then_some(auth)
}

/// Read one listener secret from the pinned previous daemon. The private
/// record, control directory, and exited app owner must still identify it.
#[cfg(windows)]
fn verified_previous_windows_browser_listener_token(
    record: &BrowserPidRecord,
    session: &str,
    control_dir: &std::path::Path,
    handle: &std::os::windows::io::OwnedHandle,
) -> Option<String> {
    use std::os::windows::io::AsRawHandle;
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    let still_owned = || {
        record.native_start
            && record.token != browser_owner_token()
            && record.token.len() == 32
            && record.token.bytes().all(|byte| byte.is_ascii_hexdigit())
            && validate_session_name(session).is_ok()
            && previous_app_has_exited(record)
            && read_daemon_pid_file(&control_dir.join(format!("{session}.pid"))) == Some(record.pid)
            && browser_pid_record_for_control_dir_in(control_dir, session)
                .as_ref().map(|(_, current)| current) == Some(record)
            && process_creation_ticks(handle.as_raw_handle()) == Some(record.start_time)
            && !verified_browser_handle_exited(handle)
    };
    if !still_owned() {
        return None;
    }

    let pid = Pid::from_u32(record.pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    let process = system.process(pid)?;
    let executable = process.exe()?.file_name()?.to_string_lossy().to_ascii_lowercase();
    if !executable.starts_with("agent-browser") {
        return None;
    }
    let entries = process.environ();
    let has_env = |expected: String| {
        entries.iter().any(|entry| entry.as_os_str() == std::ffi::OsStr::new(&expected))
    };
    if !has_env(format!("CODEMUX_BROWSER_OWNER={}", record.token))
        || !has_env(format!("CODEMUX_BROWSER_SESSION={session}"))
        || !has_env(format!("AGENT_BROWSER_SOCKET_DIR={}", control_dir.display()))
    {
        return None;
    }
    let token = windows_browser_listener_token_from_environ(entries)?;
    still_owned().then_some(token)
}

#[cfg(windows)]
fn windows_browser_listener_token_from_environ(entries: &[std::ffi::OsString]) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;

    let prefix: Vec<u16> = "CODEMUX_BROWSER_SECRET=".encode_utf16().collect();
    let mut matches = entries.iter().filter_map(|entry| {
        entry.encode_wide().collect::<Vec<_>>().strip_prefix(prefix.as_slice()).map(<[u16]>::to_vec)
    });
    let token = matches.next()?;
    if matches.next().is_some()
        || token.len() != 64
        || !token.iter().all(|unit| u8::try_from(*unit).is_ok_and(|byte| byte.is_ascii_hexdigit()))
    {
        return None;
    }
    String::from_utf16(&token).ok()
}

#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
fn browser_listener_auth_for_close(record: &BrowserPidRecord, session: &str) -> Option<BrowserListenerAuth> {
    if !browser_process_matches(record, session) {
        return None;
    }
    if record.token == browser_owner_token() {
        return Some(BrowserListenerAuth::Token(hex_token(&browser_listener_token_bytes(session))));
    }
    if !previous_app_has_exited(record) {
        return None;
    }
    verified_browser_listener_auth_from_process(record, session)
}

#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
fn browser_listener_token_for_close(record: &BrowserPidRecord, session: &str) -> Option<String> {
    match browser_listener_auth_for_close(record, session)? {
        BrowserListenerAuth::Token(token) => Some(token),
        BrowserListenerAuth::Legacy => None,
    }
}

fn owned_browser_pid(session: &str, pid: u32) -> Option<BrowserPidRecord> {
    if let Some(start_time) = browser_process_start(pid, session, browser_owner_token()) {
        let (owner_pid, owner_start_time) = current_app_process_identity()?;
        return Some(BrowserPidRecord {
            pid,
            start_time,
            token: browser_owner_token().to_owned(),
            owner_pid,
            owner_start_time,
            native_start: true,
        });
    }
    unambiguous_browser_pid_record_in(&browser_run_root_for_session(session)?, session, |record| {
        record.pid == pid && browser_process_matches(record, session)
    }).map(|(_, record)| record)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BrowserControlEndpointProbe {
    Reachable,
    Absent,
    Inconclusive,
}

/// A full backlog, timeout, or inspection error cannot prove the endpoint is
/// gone. Callers may retire ownership files only after an `Absent` result.
fn probe_browser_control_endpoint(session: &str, dir: &std::path::Path) -> BrowserControlEndpointProbe {
    #[cfg(unix)]
    {
        let path = dir.join(format!("{session}.sock"));
        match connect_unix_browser_control_until(&path, Instant::now() + Duration::from_millis(50)) {
            Ok(_) => BrowserControlEndpointProbe::Reachable,
            Err(error) if matches!(error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) => BrowserControlEndpointProbe::Absent,
            Err(_) => BrowserControlEndpointProbe::Inconclusive,
        }
    }
    #[cfg(windows)]
    {
        // v0.44 only connects to the published .port entry. A missing file
        // leaves no reachable control endpoint, even if the old session hash
        // happens to collide with an unrelated listener.
        let Some(port) = browser_control_port(session, dir) else {
            let port_file = dir.join(format!("{session}.port"));
            return match std::fs::symlink_metadata(port_file) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => BrowserControlEndpointProbe::Absent,
                _ => BrowserControlEndpointProbe::Inconclusive,
            };
        };
        match std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            Duration::from_millis(50),
        ) {
            Ok(_) => return BrowserControlEndpointProbe::Reachable,
            Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => {
                return BrowserControlEndpointProbe::Absent;
            }
            Err(_) => {}
        }
        match windows_loopback_listener_pid(port) {
            Some(None) => BrowserControlEndpointProbe::Absent,
            Some(Some(_)) | None => BrowserControlEndpointProbe::Inconclusive,
        }
    }
}

/// Existing cleanup callers need a conservative yes/no answer.
fn browser_control_endpoint_ready(session: &str, dir: &std::path::Path) -> bool {
    probe_browser_control_endpoint(session, dir) != BrowserControlEndpointProbe::Absent
}

/// When a confirmation had no pinned PID, only an empty control namespace
/// can prove a later launch cannot reconnect to that uncertain daemon. The
/// departed Windows owner record is retained for guarded close retries.
#[cfg(windows)]
fn departed_retained_confirmation_record(record: &BrowserPidRecord) -> bool {
    record.native_start && record.token == browser_owner_token()
        && current_app_process_identity().is_some_and(|owner|
            (record.owner_pid, record.owner_start_time) == owner)
        && (process_exit_confirmed(record.pid) || process_start_time(record.pid)
            .is_some_and(|start| start != record.start_time))
}

fn confirmation_recovery_namespace_clear(session: &str) -> bool {
    if validate_session_name(session).is_err() {
        return false;
    }
    // Do not use browser_runtime_dirs here: it skips a root when its
    // permissions cannot currently be verified, which is not proof that an
    // older daemon in that root has gone away.
    #[cfg(unix)]
    let roots = {
        let Some(home) = dirs::home_dir() else { return false };
        let home_root = browser_run_dir_for(&home);
        if prepare_run_dir(&home_root).is_none() { return false; }
        let mut roots = vec![home_root];
        if let Some(runtime_root) = std::env::var_os("XDG_RUNTIME_DIR") {
            let Some(short_root) = private_runtime_run_dir(std::path::Path::new(&runtime_root)) else {
                return false;
            };
            if prepare_run_dir(&short_root).is_none() { return false; }
            if !roots.contains(&short_root) { roots.push(short_root); }
        }
        roots
    };
    #[cfg(not(unix))]
    let roots = {
        let Some(root) = browser_run_root_for_session("default") else { return false };
        vec![root]
    };
    !roots.is_empty() && roots.iter().all(|root| {
        let current_record = session_pid_path_in(root, session);
        let legacy_record = legacy_session_pid_path_in(root, session);
        let absent = |path: &std::path::Path| matches!(
            std::fs::symlink_metadata(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        );
        let record_absent = current_record.as_ref().is_some_and(|path| {
            if absent(path) {
                true
            } else {
                // Windows deliberately retains the current owner's record
                // after close. It cannot keep an unpinned guard forever once
                // that exact process and the control namespace are gone.
                #[cfg(windows)]
                { read_browser_pid_record(path).as_ref().is_some_and(departed_retained_confirmation_record) }
                #[cfg(not(windows))]
                { false }
            }
        }) && legacy_record.as_ref().is_some_and(|path| absent(path));
        if !record_absent {
            return false;
        }
        let current = root.join(BROWSER_DAEMON_DIR);
        [root.as_path(), current.as_path()].iter().all(|dir| {
            #[cfg(unix)]
            if !browser_socket_path_fits(dir, session) {
                return true;
            }
            let absent = |ext: &str| matches!(
                std::fs::symlink_metadata(dir.join(format!("{session}.{ext}"))),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound
            );
            absent("pid") && absent("sock") && absent("port")
                && probe_browser_control_endpoint(session, dir) == BrowserControlEndpointProbe::Absent
        })
    })
}

/// A failed Linux close must retain its ownership record while any former
/// daemon namespace still has a PID marker or an unverified control endpoint.
#[cfg(target_os = "linux")]
fn linux_browser_close_namespaces_clear(session: &str) -> bool {
    linux_browser_close_namespaces_clear_in(session, &browser_runtime_dirs())
}

#[cfg(target_os = "linux")]
fn linux_browser_close_namespaces_clear_in(session: &str, roots: &[PathBuf]) -> bool {
    if validate_session_name(session).is_err() {
        return false;
    }
    !roots.is_empty() && roots.iter().all(|root| {
        let current = root.join(BROWSER_DAEMON_DIR);
        let owned_pid = session_pid_path_in(root, session)
            .and_then(|path| read_browser_pid_record(&path))
            .map(|record| record.pid);
        [root.as_path(), current.as_path()].iter().all(|dir| {
            // This session could never have published its Unix control
            // socket in a directory beyond the kernel path limit.
            if !browser_socket_path_fits(dir, session) {
                return true;
            }
            let pid_path = dir.join(format!("{session}.pid"));
            let pid_absent = match std::fs::symlink_metadata(&pid_path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
                // A prefixed session can share this legacy root filename
                // with another session's structured or numeric record.
                Ok(_) if *dir == root.as_path() && read_browser_pid_record(&pid_path).is_some() => true,
                Ok(_) if *dir == root.as_path() && read_daemon_pid_file(&pid_path)
                    .is_some_and(|pid| Some(pid) != owned_pid) => true,
                _ => false,
            };
            pid_absent && probe_browser_control_endpoint(session, dir) == BrowserControlEndpointProbe::Absent
        })
    })
}

#[cfg(windows)]
fn browser_control_port(session: &str, dir: &std::path::Path) -> Option<u16> {
    let path = dir.join(format!("{session}.port"));
    std::fs::read_to_string(path)
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
}

#[cfg(windows)]
fn browser_control_fallback_port(session: &str) -> u16 {
    // The daemon still binds the session hash port. Use it only as an
    // untrusted hint when classifying stale files and listeners; command
    // routing requires the recorded port above.
    let hash = session.chars().fold(0i32, |hash, ch| {
        hash.wrapping_shl(5).wrapping_sub(hash).wrapping_add(ch as i32)
    });
    49152 + (hash.unsigned_abs() % 16383) as u16
}

#[cfg(windows)]
fn browser_control_listener_owned_by_pid(session: &str, dir: &std::path::Path, pid: u32) -> bool {
    browser_control_port(session, dir).is_some_and(|port| listener_owned_by_pid(port, pid))
}

fn browser_daemon_version(session: &str, dir: &std::path::Path) -> Option<semver::Version> {
    let path = dir.join(format!("{session}.version"));
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    semver::Version::parse(std::fs::read_to_string(path).ok()?.trim()).ok()
}

fn browser_daemon_has_protected_stream(session: &str, dir: &std::path::Path) -> bool {
    browser_daemon_version(session, dir)
        .is_some_and(|version| version.to_string() == PATCHED_BROWSER_VERSION)
}

/// Exact match against the known patched builds, so an unpatched build that
/// shares a prefix is never mistaken for one with a cleanup lease.
fn browser_daemon_supports_managed_cleanup(session: &str, dir: &std::path::Path) -> bool {
    browser_daemon_version(session, dir).is_some_and(|version| {
        let version = version.to_string();
        MANAGED_CLEANUP_BROWSER_VERSIONS.contains(&version.as_str())
    })
}

fn verified_browser_daemon_identity_in(
    session: &str,
    record: &BrowserPidRecord,
    dir: &std::path::Path,
) -> bool {
    read_daemon_pid_file(&dir.join(format!("{session}.pid"))) == Some(record.pid)
        && browser_process_uses_control_dir(record, session, dir)
        && (record.token == browser_owner_token()
            || browser_pid_record_for_control_dir_in(dir, session)
                .as_ref().map(|(_, current)| current) == Some(record))
}

#[cfg(test)]
fn verified_browser_daemon_has_protected_stream(
    session: &str,
    record: &BrowserPidRecord,
    dir: &std::path::Path,
) -> bool {
    verified_browser_daemon_identity_in(session, record, dir)
        && browser_daemon_has_protected_stream(session, dir)
}

/// Shutdown must not force-stop this verified daemon while its control path
/// is unavailable: it may still own a Chrome cleanup lease.
fn verified_browser_daemon_supports_managed_cleanup(
    session: &str,
    record: &BrowserPidRecord,
    dir: &std::path::Path,
) -> bool {
    verified_browser_daemon_identity_in(session, record, dir)
        && browser_daemon_supports_managed_cleanup(session, dir)
}

fn require_owned_browser_session(session: &str) -> Result<(), String> {
    require_owned_browser_session_for_cleanup(session)?;
    #[cfg(unix)]
    if let Some(pid) = read_agent_browser_daemon_pid(session) {
        if failed_stream_attempt_is_live(session, pid) {
            return Err(format!("Browser session {session} belongs to a failed stream launch"));
        }
    }
    Ok(())
}

fn require_owned_browser_session_for_cleanup(session: &str) -> Result<(), String> {
    validate_session_name(session)?;
    let dir = run_dir_for_session(session).ok_or("Cannot prepare private browser control directory")?;
    require_owned_browser_session_in(session, &dir)
}

fn require_owned_browser_session_in(session: &str, dir: &std::path::Path) -> Result<(), String> {
    let path = dir.join(format!("{session}.pid"));
    match std::fs::symlink_metadata(&path) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if browser_control_endpoint_ready_in_namespace(session, dir) {
                #[cfg(windows)]
                if cleanup_orphaned_browser_lock_files_in(dir, session)
                    && !browser_control_endpoint_ready_in_namespace(session, dir)
                {
                    return Ok(());
                }
                return Err(format!("Browser session {session} has a live control endpoint without an owner PID"));
            }
            return Ok(());
        }
        Err(error) => return Err(format!("Cannot inspect browser session {session}: {error}")),
    }
    let pid = read_daemon_pid_file(&path)
        .ok_or_else(|| format!("Browser session {session} has an invalid daemon PID file"))?;
    if process_exit_confirmed(pid) {
        // Windows cleanup retains the recorded port, or proves that a
        // hash-port listener belongs to another process when .port is gone.
        // Probe through that guard before rejecting the stale PID.
        #[cfg(not(windows))]
        if browser_control_endpoint_ready_in_namespace(session, dir) {
            return Err(format!("Browser session {session} has a live control endpoint with a stale owner PID"));
        }
        cleanup_stale_browser_lock_files_in(dir, session, pid);
        if read_daemon_pid_file(&path) == Some(pid) {
            return Err(format!("Could not remove stale browser session {session}"));
        }
        return Ok(());
    }
    if owned_browser_pid(session, pid).is_none() {
        let old_record = browser_pid_record_for_control_dir_in(dir, session)
            .map(|(_, record)| record)
            .filter(|record| record.pid == pid);
        if let Some(old_record) = old_record {
            if cleanup_reused_browser_lock_files_in(dir, session, &old_record) {
                return Ok(());
            }
        }
        return Err(format!("Browser session {session} is already used by another process"));
    }
    #[cfg(windows)]
    if !browser_control_listener_owned_by_pid(session, dir, pid) {
        return Err(format!("Browser session {session} has a control port not owned by its daemon"));
    }
    Ok(())
}

#[cfg(windows)]
fn verified_browser_control_dir(session: &str, record: &BrowserPidRecord) -> Option<PathBuf> {
    let dir = run_dir_for_session(session)?;
    let pid_path = dir.join(format!("{session}.pid"));
    (read_daemon_pid_file(&pid_path) == Some(record.pid)
        && browser_process_uses_control_dir(record, session, &dir))
        .then_some(dir)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BrowserDaemonStopOutcome {
    Attempted,
    CleanupPending,
    #[cfg_attr(not(windows), allow(dead_code))]
    Unconfirmed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum VerifiedBrowserCloseOutcome {
    Closed,
    CleanupPending,
}

fn stop_owned_browser_daemon(session: &str, record: &BrowserPidRecord, bin: &str) -> BrowserDaemonStopOutcome {
    if !browser_process_matches(record, session) {
        return BrowserDaemonStopOutcome::Attempted;
    }
    #[cfg(target_os = "linux")]
    let pidfd = verified_browser_pidfd(record, session);
    #[cfg(target_os = "linux")]
    let dir = run_dir_for_session(session);
    #[cfg(target_os = "linux")]
    let mut files = None;
    #[cfg(target_os = "linux")]
    let mut verified_peer = false;
    #[cfg(target_os = "linux")]
    let pipe_capable = dir.as_deref().is_some_and(|dir| {
        verified_browser_daemon_supports_managed_cleanup(session, record, dir)
    });
    // Capture the verified directory while its daemon is still alive. After
    // exit, namespace selection can switch from the legacy root to d/.
    #[cfg(windows)]
    let control_dir = verified_browser_control_dir(session, record);
    #[cfg(windows)]
    let legacy_files = control_dir.as_deref()
        .and_then(|dir| capture_legacy_windows_browser_files(dir, session, record));
    #[cfg(windows)]
    let pipe_capable = control_dir.as_deref().is_some_and(|dir| {
        verified_browser_daemon_supports_managed_cleanup(session, record, dir)
    });
    // Windows and Linux retain identity-checked process handles. A missing or
    // replaced PID file must not prevent cleanup of that process.
    #[cfg(all(not(windows), not(target_os = "linux")))]
    if read_agent_browser_daemon_pid(session) != Some(record.pid) {
        return BrowserDaemonStopOutcome::Attempted;
    }
    // Windows retains a verified process handle. Linux and macOS close
    // through a verified connected peer; a CLI path lookup could reach a
    // replacement daemon after this PID check.
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    let _ = bin;
    #[cfg(target_os = "linux")]
    {
        let deadline = Instant::now() + CLOSE_TIMEOUT;
        let result = browser_listener_token_for_close(record, session)
            .ok_or_else(|| "Verified browser listener token is unavailable".to_string())
            .and_then(|token| {
                dir.as_ref()
                    .map(|dir| dir.join(format!("{session}.sock")))
                    .ok_or_else(|| "Browser control path is unavailable".to_string())
                    .and_then(|path| close_verified_unix_browser_peer(
                        &path, record.pid, deadline, BrowserCloseCredential::Token(&token),
                        || browser_process_matches(record, session)
                            && (record.token == browser_owner_token()
                                || browser_record_matches_control_dir(record, session)),
                        || {
                            verified_peer = true;
                            files = dir.as_ref().and_then(|dir| capture_closed_browser_files(dir, session, record));
                        },
                    ))
            });
        match result {
            Ok(VerifiedBrowserCloseOutcome::CleanupPending) => {
                // The sidecar still owns a detached Chrome reaper. Signalling
                // it now would release that lease before the child exits.
                return BrowserDaemonStopOutcome::CleanupPending;
            }
            Err(error) => {
                eprintln!("[codemux::browser] Could not gracefully close browser session {session}: {error}");
                if (pipe_capable || verified_peer) && browser_process_matches(record, session) {
                    return BrowserDaemonStopOutcome::Unconfirmed;
                }
            }
            Ok(VerifiedBrowserCloseOutcome::Closed) => {}
        }
    }
    #[cfg(all(not(windows), not(target_os = "linux"), not(target_os = "macos")))]
    {
        let mut cmd = std::process::Command::new(bin);
        if set_browser_owner_env(&mut cmd, session).is_ok() {
            cmd.args(["close", "--session", session])
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null());
            let _ = spawn_wait_collect(cmd, CLOSE_TIMEOUT);
        }
    }
    #[cfg(windows)]
    {
        if let Some(handle) = open_verified_browser_handle(record, session) {
            let previous_app = record.token != browser_owner_token();
            let mut verified_peer = false;
            let listener_token = if previous_app {
                control_dir.as_deref().and_then(|dir| {
                    verified_previous_windows_browser_listener_token(record, session, dir, &handle)
                })
            } else {
                Some(hex_token(&browser_listener_token_bytes(session)))
            };
            if previous_app && listener_token.is_none() {
                return BrowserDaemonStopOutcome::Unconfirmed;
            }
            if let Some(listener_token) = listener_token {
                match close_verified_windows_browser_peer(session, record, &listener_token, || {
                    verified_peer = true;
                }) {
                    Ok(VerifiedBrowserCloseOutcome::CleanupPending) => {
                        return BrowserDaemonStopOutcome::CleanupPending;
                    }
                    Err(error) => {
                        eprintln!("[codemux::browser] Could not gracefully close browser session {session}: {error}");
                        if previous_app || ((pipe_capable || verified_peer) && !verified_browser_handle_exited(&handle)) {
                            return BrowserDaemonStopOutcome::Unconfirmed;
                        }
                    }
                    Ok(VerifiedBrowserCloseOutcome::Closed) => {}
                }
            }
            kill_verified_browser_handle(&handle, record.pid);
            if let Some(files) = legacy_files {
                let _ = cleanup_captured_legacy_windows_browser_files(session, record, files, || {
                    verified_browser_handle_exited(&handle)
                });
            } else if let Some(dir) = control_dir.as_deref() {
                // An incomplete legacy capture cannot authorize path-based
                // deletion after the process has exited.
                if dir.file_name() == Some(std::ffi::OsStr::new(BROWSER_DAEMON_DIR)) {
                    cleanup_owned_browser_lock_files_in(dir, session, record.pid);
                }
            }
        } else if record.token != browser_owner_token() {
            return BrowserDaemonStopOutcome::Unconfirmed;
        }
    }
    #[cfg(target_os = "linux")]
    if browser_process_matches(record, session) {
        if let Some(pidfd) = pidfd.as_ref() {
            stop_verified_browser_pidfd(pidfd, record, session);
        } else {
            eprintln!("[codemux::browser] Cannot safely signal browser session {session}: pidfd or process identity unavailable");
        }
    }
    #[cfg(target_os = "linux")]
    if let (Some(dir), Some(files), Some(pidfd)) = (dir.as_deref(), files.as_ref(), pidfd.as_ref()) {
        finish_closed_linux_browser_files(dir, session, record, files, pidfd);
    }
    #[cfg(target_os = "macos")]
    if browser_process_matches(record, session) {
        return close_verified_browser_pid_until(record, session, Instant::now() + CLOSE_TIMEOUT);
    }
    #[cfg(all(not(windows), not(target_os = "linux"), not(target_os = "macos")))]
    if browser_process_matches(record, session) {
        kill_verified_browser_pid(record, session);
    }
    BrowserDaemonStopOutcome::Attempted
}

/// A full Unix listen backlog can block a normal connect indefinitely.
/// Resolve the control socket under the same deadline as the close request.
#[cfg(unix)]
fn connect_unix_browser_control_until(
    socket_path: &std::path::Path,
    deadline: Instant,
) -> std::io::Result<std::os::unix::net::UnixStream> {
    use std::os::fd::AsRawFd;

    if Instant::now() >= deadline {
        return Err(std::io::ErrorKind::TimedOut.into());
    }
    let socket = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
    socket.set_nonblocking(true)?;
    let address = socket2::SockAddr::unix(socket_path)?;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        match socket.connect(&address) {
            Ok(()) => break,
            Err(error) if error.raw_os_error() == Some(libc::EISCONN) => break,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock
                || error.kind() == std::io::ErrorKind::Interrupted
                || error.raw_os_error().is_some_and(|code| code == libc::EINPROGRESS || code == libc::EALREADY) => {}
            Err(error) => return Err(error),
        }
        let timeout_ms = remaining.as_millis().clamp(1, i32::MAX as u128) as i32;
        let mut ready = libc::pollfd {
            fd: socket.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        };
        let result = unsafe { libc::poll(&mut ready, 1, timeout_ms) };
        if result == 0 {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        if result < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        if let Some(error) = socket.take_error()? {
            return Err(error);
        }
        match socket.peer_addr() {
            Ok(_) => break,
            Err(error) if error.kind() == std::io::ErrorKind::NotConnected => {
                // Linux can report POLLOUT|POLLHUP for a full Unix backlog
                // without completing connect. Retry until the deadline.
                std::thread::sleep(remaining.min(Duration::from_millis(1)));
            }
            Err(error) => return Err(error),
        }
    }
    socket.peer_addr()?;
    socket.set_nonblocking(false)?;
    Ok(socket.into())
}

#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
enum BrowserCloseCredential<'a> {
    Token(&'a str),
    #[cfg(target_os = "macos")]
    VerifiedLegacy,
}

/// Send close on the connection whose kernel-reported peer is the verified
/// daemon. Resolving the socket again through the CLI could reach a process
/// that replaced the listener after the ownership check.
#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
fn close_verified_unix_browser_peer(
    socket_path: &std::path::Path,
    expected_pid: u32,
    deadline: Instant,
    credential: BrowserCloseCredential<'_>,
    still_owned: impl FnOnce() -> bool,
    on_verified_peer: impl FnOnce(),
) -> Result<VerifiedBrowserCloseOutcome, String> {
    use std::io::{Read, Write};

    let mut stream = connect_unix_browser_control_until(socket_path, deadline)
        .map_err(|_| "Browser control socket is unavailable".to_string())?;
    if unix_browser_control_peer_pid(&stream).ok() != Some(expected_pid) || !still_owned() {
        return Err("Browser control peer changed during shutdown".into());
    }
    on_verified_peer();
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("Browser close deadline elapsed".into());
    }
    stream.set_write_timeout(Some(remaining.min(PROC_CONTROL_TIMEOUT)))
        .map_err(|_| "Could not bound browser close request".to_string())?;
    let mut request = serde_json::json!({
        "id": uuid::Uuid::new_v4().simple().to_string(),
        "action": "close",
    });
    match credential {
        BrowserCloseCredential::Token(token) => {
            request["codemuxToken"] = serde_json::Value::String(token.to_owned());
        }
        #[cfg(target_os = "macos")]
        BrowserCloseCredential::VerifiedLegacy => {}
    }
    let mut request = request.to_string();
    request.push('\n');
    stream.write_all(request.as_bytes()).map_err(|_| "Browser close request failed".to_string())?;

    let mut response = Vec::new();
    let mut chunk = [0u8; 512];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("Browser close response timed out".into());
        }
        stream.set_read_timeout(Some(remaining))
            .map_err(|_| "Could not bound browser close response".to_string())?;
        let read = stream.read(&mut chunk).map_err(|_| "Browser close response timed out".to_string())?;
        if read == 0 {
            return Err("Browser close response ended early".into());
        }
        let end = chunk[..read].iter().position(|byte| *byte == b'\n');
        response.extend_from_slice(&chunk[..end.map_or(read, |index| index + 1)]);
        if response.len() > 8 * 1024 {
            return Err("Browser close response was too large".into());
        }
        if end.is_some() {
            break;
        }
    }
    browser_close_response_outcome(&response)
}

fn browser_close_response_outcome(response: &[u8]) -> Result<VerifiedBrowserCloseOutcome, String> {
    let result: serde_json::Value = serde_json::from_slice(response)
        .map_err(|_| "Browser close response was invalid".to_string())?;
    if result.get("success").and_then(serde_json::Value::as_bool) != Some(true) {
        if result.get("success").and_then(serde_json::Value::as_bool) == Some(false)
            && result.get("code").and_then(serde_json::Value::as_str) == Some(MANAGED_CHROME_CLEANUP_PENDING_CODE)
        {
            return Ok(VerifiedBrowserCloseOutcome::CleanupPending);
        }
        return Err("Browser daemon refused close".into());
    }
    Ok(VerifiedBrowserCloseOutcome::Closed)
}

#[cfg(windows)]
fn close_verified_windows_browser_peer(
    session: &str,
    record: &BrowserPidRecord,
    listener_token: &str,
    on_verified_peer: impl FnOnce(),
) -> Result<VerifiedBrowserCloseOutcome, String> {
    use std::io::{Read, Write};

    let deadline = Instant::now() + CLOSE_TIMEOUT;
    let (mut stream, _process) = connect_verified_browser_control(session, record)
        .map_err(|error| format!("Browser control connection is unavailable: {error}"))?;
    on_verified_peer();
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("Browser close deadline elapsed".into());
    }
    stream.set_write_timeout(Some(remaining.min(PROC_CONTROL_TIMEOUT)))
        .map_err(|_| "Could not bound browser close request".to_string())?;
    let mut request = serde_json::json!({
        "id": uuid::Uuid::new_v4().simple().to_string(),
        "action": "close",
        "codemuxToken": listener_token,
    }).to_string();
    request.push('\n');
    stream.write_all(request.as_bytes()).map_err(|_| "Browser close request failed".to_string())?;

    let mut response = Vec::new();
    let mut chunk = [0u8; 512];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("Browser close response timed out".into());
        }
        stream.set_read_timeout(Some(remaining))
            .map_err(|_| "Could not bound browser close response".to_string())?;
        let read = stream.read(&mut chunk).map_err(|_| "Browser close response timed out".to_string())?;
        if read == 0 {
            return Err("Browser close response ended early".into());
        }
        let end = chunk[..read].iter().position(|byte| *byte == b'\n');
        response.extend_from_slice(&chunk[..end.map_or(read, |index| index + 1)]);
        if response.len() > 8 * 1024 {
            return Err("Browser close response was too large".into());
        }
        if end.is_some() {
            break;
        }
    }
    browser_close_response_outcome(&response)
}

#[cfg(all(unix, any(test, target_os = "linux", target_os = "macos")))]
fn unix_browser_control_peer_pid(stream: &std::os::unix::net::UnixStream) -> std::io::Result<u32> {
    use std::os::fd::AsRawFd;

    #[cfg(target_os = "macos")]
    {
        let mut pid: libc::pid_t = 0;
        let mut size = std::mem::size_of_val(&pid) as libc::socklen_t;
        let result = unsafe {
            libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEEREPID,
                (&mut pid as *mut libc::pid_t).cast(), &mut size)
        };
        if result == 0 && size as usize == std::mem::size_of_val(&pid) && pid > 0 {
            return Ok(pid as u32);
        }
    }
    #[cfg(target_os = "linux")]
    {
        let mut cred = std::mem::MaybeUninit::<libc::ucred>::zeroed();
        let mut size = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let result = unsafe {
            libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED,
                cred.as_mut_ptr().cast(), &mut size)
        };
        if result == 0 && size as usize == std::mem::size_of::<libc::ucred>() {
            let cred = unsafe { cred.assume_init() };
            if cred.pid > 0 {
                return Ok(cred.pid as u32);
            }
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let _ = stream;
    Err(std::io::Error::other("Browser control peer PID is unavailable"))
}

#[cfg(windows)]
fn open_verified_browser_handle(record: &BrowserPidRecord, session: &str) -> Option<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_SYNCHRONIZE};
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;

    let raw = unsafe {
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, record.pid)
    };
    if raw.is_null() {
        return None;
    }
    let handle = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(raw) };
    if process_creation_ticks(raw)? != record.start_time
        || unsafe { WaitForSingleObject(raw, 0) } != WAIT_TIMEOUT
        || !browser_process_matches(record, session)
    {
        return None;
    }
    // Keeping this handle open prevents Windows from recycling the PID even
    // if the daemon exits before its descendants are torn down.
    Some(handle)
}

#[cfg(windows)]
fn process_creation_ticks(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<u64> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetProcessTimes;

    let mut created = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut exited = created;
    let mut kernel = created;
    let mut user = created;
    if unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    (ticks > 0).then_some(ticks)
}

#[cfg(windows)]
fn kill_verified_browser_handle(handle: &std::os::windows::io::OwnedHandle, pid: u32) {
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::{TerminateProcess, WaitForSingleObject};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // The retained process handle keeps `pid` reserved while taskkill walks
    // its Chromium children. Terminate the verified process through that same
    // handle even if taskkill fails or the daemon outlives its children.
    let mut cmd = std::process::Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW);
    let _ = output_capture_with_timeout(cmd, PROC_CONTROL_TIMEOUT);
    let raw = handle.as_raw_handle();
    unsafe {
        TerminateProcess(raw, 1);
        WaitForSingleObject(raw, 1_000);
    }
}

#[cfg(windows)]
fn verified_browser_handle_exited(handle: &std::os::windows::io::OwnedHandle) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) == WAIT_OBJECT_0 }
}

#[cfg(target_os = "linux")]
fn verified_browser_pidfd(record: &BrowserPidRecord, session: &str) -> Option<std::os::fd::OwnedFd> {
    use std::os::fd::FromRawFd;

    let pid = i32::try_from(record.pid).ok()?;
    // Open the process handle before checking identity. If the process
    // exits after that check, the handle still targets the original
    // process; a later occupant of the numeric PID cannot be signalled.
    let raw = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if raw < 0 {
        return None;
    }
    let pidfd = unsafe { std::os::fd::OwnedFd::from_raw_fd(raw as i32) };
    browser_process_matches(record, session).then_some(pidfd)
}

#[cfg(target_os = "linux")]
fn signal_browser_pidfd(pidfd: &std::os::fd::OwnedFd, signal: libc::c_int) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;

    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            pidfd.as_raw_fd(),
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if result < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
}

#[cfg(target_os = "linux")]
fn stop_verified_browser_pidfd(pidfd: &std::os::fd::OwnedFd, record: &BrowserPidRecord, session: &str) {
    let _ = signal_browser_pidfd(pidfd, libc::SIGTERM);
    std::thread::sleep(Duration::from_millis(200));
    if browser_process_matches(record, session) {
        let _ = signal_browser_pidfd(pidfd, libc::SIGKILL);
    }
    let started = Instant::now();
    while browser_process_matches(record, session) && started.elapsed() < Duration::from_secs(1) {
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(target_os = "linux")]
fn linux_browser_pidfd_exited(pidfd: &std::os::fd::OwnedFd) -> bool {
    use std::os::fd::AsRawFd;

    let mut descriptor = libc::pollfd { fd: pidfd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
    (unsafe { libc::poll(&mut descriptor, 1, 0) }) == 1 && descriptor.revents & libc::POLLIN != 0
}

#[cfg(target_os = "linux")]
fn finish_closed_linux_browser_files(
    dir: &std::path::Path,
    session: &str,
    record: &BrowserPidRecord,
    files: &ClosedBrowserFiles,
    pidfd: &std::os::fd::OwnedFd,
) {
    let deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < deadline
        && (!linux_browser_pidfd_exited(pidfd) || browser_control_endpoint_ready(session, dir)) {
        std::thread::sleep(Duration::from_millis(25));
    }
    let _ = cleanup_closed_browser_files(dir, session, record, files, || linux_browser_pidfd_exited(pidfd));
}

#[cfg(not(windows))]
fn kill_verified_browser_pid(record: &BrowserPidRecord, session: &str) -> BrowserDaemonStopOutcome {
    #[cfg(target_os = "linux")]
    {
        // The app-exit and failed-launch sweeps reach this path without a
        // tracked session. Ask the verified peer first: its pending reply
        // must protect a Chrome reaper from the pidfd fallback here too.
        return stop_owned_browser_daemon(session, record, "");
    }
    #[cfg(target_os = "macos")]
    {
        return close_verified_browser_pid_until(record, session, Instant::now() + CLOSE_TIMEOUT);
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        eprintln!("[codemux::browser] Cannot safely force-stop browser session {session} on this platform");
        let _ = record;
        BrowserDaemonStopOutcome::Attempted
    }
}

#[cfg(target_os = "macos")]
fn close_verified_browser_pid_until(record: &BrowserPidRecord, session: &str, deadline: Instant) -> BrowserDaemonStopOutcome {
    let dir = run_dir_for_session(session);
    let mut files = None;
    let mut verified_peer = false;
    let pipe_capable = dir.as_deref().is_some_and(|dir| {
        verified_browser_daemon_supports_managed_cleanup(session, record, dir)
    });
    let socket = dir.as_ref().map(|dir| dir.join(format!("{session}.sock")));
    let auth = browser_listener_auth_for_close(record, session)
        .ok_or_else(|| "Verified browser listener identity is unavailable".to_string());
    let result = auth.and_then(|auth| {
        let credential = match &auth {
            BrowserListenerAuth::Token(token) => BrowserCloseCredential::Token(token),
            BrowserListenerAuth::Legacy => BrowserCloseCredential::VerifiedLegacy,
        };
        socket.ok_or_else(|| "Browser control path is unavailable".to_string())
            .and_then(|path| close_verified_unix_browser_peer(
                &path, record.pid, deadline, credential,
                || browser_listener_auth_for_close(record, session).as_ref() == Some(&auth),
                || {
                    verified_peer = true;
                    files = dir.as_ref().and_then(|dir| capture_closed_browser_files(dir, session, record));
                },
            ))
    });
    match result {
        Ok(VerifiedBrowserCloseOutcome::CleanupPending) => return BrowserDaemonStopOutcome::CleanupPending,
        Err(error) => {
            eprintln!("[codemux::browser] Could not gracefully close browser session {session}: {error}");
            if (pipe_capable || verified_peer) && !macos_browser_process_exited(record) {
                return BrowserDaemonStopOutcome::Unconfirmed;
            }
            if let (Some(dir), Some(files)) = (dir.as_deref(), files.as_ref()) {
                let _ = cleanup_closed_browser_files(dir, session, record, files, || {
                    macos_browser_process_exited(record)
                });
            }
            return BrowserDaemonStopOutcome::Attempted;
        }
        Ok(VerifiedBrowserCloseOutcome::Closed) => {}
    }
    if let (Some(dir), Some(files)) = (dir.as_deref(), files.as_ref()) {
        finish_closed_browser_files(dir, session, record, files, deadline);
    }
    BrowserDaemonStopOutcome::Attempted
}

#[cfg(target_os = "macos")]
fn finish_closed_browser_files(
    dir: &std::path::Path,
    session: &str,
    record: &BrowserPidRecord,
    files: &ClosedBrowserFiles,
    deadline: Instant,
) {
    let grace = Instant::now() + Duration::from_secs(1);
    while !macos_browser_process_exited(record) && Instant::now() < grace && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
    let _ = cleanup_closed_browser_files(dir, session, record, files, || {
        macos_browser_process_exited(record)
    });
}

/// A successful close response precedes daemon exit. A recycled PID also
/// identifies a different process, while a zombie is already unable to serve
/// the old socket. A failed process query alone does not prove exit.
#[cfg(target_os = "macos")]
fn macos_browser_process_exited(record: &BrowserPidRecord) -> bool {
    let Ok(pid) = i32::try_from(record.pid) else { return false };
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    let read = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size) };
    if read == size {
        let info = unsafe { info.assume_init() };
        let start = info.pbi_start_tvsec.checked_mul(1_000_000)
            .and_then(|secs| secs.checked_add(info.pbi_start_tvusec));
        return start.is_some_and(|start| start != record.start_time)
            || (start == Some(record.start_time) && info.pbi_status == libc::SZOMB);
    }
    (unsafe { libc::kill(pid, 0) }) == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(unix)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct BrowserFileIdentity {
    device: u64,
    inode: u64,
    mode: u32,
}

#[cfg(unix)]
fn browser_file_identity(path: &std::path::Path) -> Option<BrowserFileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::symlink_metadata(path).ok()?;
    Some(BrowserFileIdentity { device: meta.dev(), inode: meta.ino(), mode: meta.mode() })
}

#[cfg(unix)]
struct ClosedBrowserFiles {
    pid: BrowserFileIdentity,
    record_path: PathBuf,
    record: Option<BrowserFileIdentity>,
    stream: Option<BrowserFileIdentity>,
    socket: Option<BrowserFileIdentity>,
}

/// Record the exact files belonging to the connected daemon before it exits.
/// A later process may publish new files under the same session name.
#[cfg(unix)]
fn capture_closed_browser_files(
    dir: &std::path::Path,
    session: &str,
    record: &BrowserPidRecord,
) -> Option<ClosedBrowserFiles> {
    use std::os::unix::fs::FileTypeExt;

    if validate_session_name(session).is_err() {
        return None;
    }
    let pid_path = dir.join(format!("{session}.pid"));
    let record_path = unambiguous_browser_pid_record_in(
        browser_record_root_from_daemon_dir(dir), session, |saved| saved == record,
    ).map(|(path, _)| path)
        .or_else(|| session_pid_path_in(browser_record_root_from_daemon_dir(dir), session))?;
    if read_daemon_pid_file(&pid_path) != Some(record.pid) {
        return None;
    }
    let pid = std::fs::symlink_metadata(&pid_path).ok()?;
    if !pid.file_type().is_file() {
        return None;
    }
    // Failed-open rollback can identify a late daemon from its process
    // marker before Codemux has written its own PID record. An existing
    // record must still match this exact daemon; a newly published record
    // must not be mistaken for the one observed before close.
    let owned = match std::fs::symlink_metadata(&record_path) {
        Ok(meta) if meta.file_type().is_file()
            && read_browser_pid_record(&record_path).as_ref() == Some(record) => {
                Some(browser_file_identity(&record_path)?)
            }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        _ => return None,
    };
    let stream_path = dir.join(format!("{session}.stream"));
    let socket_path = dir.join(format!("{session}.sock"));
    let stream = std::fs::symlink_metadata(&stream_path).ok()
        .filter(|meta| meta.file_type().is_file())
        .and_then(|_| browser_file_identity(&stream_path));
    let socket = std::fs::symlink_metadata(&socket_path).ok()
        .filter(|meta| meta.file_type().is_socket())
        .and_then(|_| browser_file_identity(&socket_path));
    Some(ClosedBrowserFiles {
        pid: browser_file_identity(&pid_path)?,
        record_path,
        record: owned,
        stream,
        socket,
    })
}

#[cfg(unix)]
fn optional_browser_file_matches(path: &std::path::Path, expected: Option<BrowserFileIdentity>) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Ok(_) => browser_file_identity(path) == expected,
        Err(_) => false,
    }
}

#[cfg(unix)]
fn captured_browser_record_matches(
    path: &std::path::Path,
    record: &BrowserPidRecord,
    expected: Option<BrowserFileIdentity>,
) -> bool {
    match expected {
        Some(identity) => {
            read_browser_pid_record(path).as_ref() == Some(record)
                && browser_file_identity(path) == Some(identity)
        }
        None => matches!(std::fs::symlink_metadata(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound),
    }
}

/// Retire the files only while the old daemon is confirmed exited, its
/// control endpoint is gone, and every remaining file is the one observed
/// before close. The Codemux record is removed last.
#[cfg(unix)]
fn cleanup_closed_browser_files(
    dir: &std::path::Path,
    session: &str,
    record: &BrowserPidRecord,
    files: &ClosedBrowserFiles,
    old_exited: impl Fn() -> bool,
) -> bool {
    if validate_session_name(session).is_err() {
        return false;
    }
    let legacy_record = files.record_path.parent() == Some(browser_record_root_from_daemon_dir(dir));
    let pid_path = dir.join(format!("{session}.pid"));
    let record_path = &files.record_path;
    let stream_path = dir.join(format!("{session}.stream"));
    let socket_path = dir.join(format!("{session}.sock"));
    let still_old = || {
        old_exited()
            && !browser_control_endpoint_ready(session, dir)
            && read_daemon_pid_file(&pid_path) == Some(record.pid)
            && browser_file_identity(&pid_path) == Some(files.pid)
            && captured_browser_record_matches(&record_path, record, files.record)
            && optional_browser_file_matches(&stream_path, files.stream)
            && optional_browser_file_matches(&socket_path, files.socket)
    };
    for (path, expected) in [
        (&stream_path, files.stream),
        (&socket_path, files.socket),
        (&pid_path, Some(files.pid)),
    ] {
        if !still_old() {
            return false;
        }
        if let Some(expected) = expected {
            if browser_file_identity(path) == Some(expected)
                && std::fs::remove_file(path).is_err_and(|error| error.kind() != std::io::ErrorKind::NotFound)
            {
                return false;
            }
        }
    }
    if !old_exited() || browser_control_endpoint_ready(session, dir)
        || [pid_path.as_path(), stream_path.as_path(), socket_path.as_path()]
            .iter().any(|path| !matches!(std::fs::symlink_metadata(path),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound))
        || !captured_browser_record_matches(&record_path, record, files.record)
    {
        return false;
    }
    legacy_record || files.record.is_none() || std::fs::remove_file(record_path).is_ok()
}

#[cfg(windows)]
fn kill_verified_browser_pid(record: &BrowserPidRecord, session: &str) -> BrowserDaemonStopOutcome {
    // Binary resolution may fail during pane close or app shutdown. Keep the
    // same authenticated pending check before using the verified handle.
    stop_owned_browser_daemon(session, record, "")
}

/// Write the tracked PID to our own private record directory. Callers launching
/// a daemon must handle a write failure
/// before sending the first command, or they could leave it untracked.
fn write_session_pid(session_name: &str, record: &BrowserPidRecord) -> std::io::Result<()> {
    let path = session_pid_path(session_name)
        .ok_or_else(|| std::io::Error::other("Cannot prepare private browser PID path"))?;
    write_browser_pid_record(&path, record)
}

fn write_browser_pid_record(path: &std::path::Path, record: &BrowserPidRecord) -> std::io::Result<()> {
    use std::io::Write;

    if record.owner_pid == 0 || record.owner_start_time == 0 || !record.native_start {
        return Err(std::io::Error::other("Browser owner process identity is missing"));
    }
    let content = format!(
        "{} {} {} {} {} v2\n",
        record.pid, record.start_time, record.token, record.owner_pid, record.owner_start_time
    );
    #[cfg(windows)]
    let result = (|| -> std::io::Result<()> {
        let mut file = match clack_private_fs::create_new_file(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                clack_private_fs::require_private_file(path)?;
                std::fs::OpenOptions::new().write(true).truncate(true).open(path)?
            }
            Err(error) => return Err(error),
        };
        file.write_all(content.as_bytes())?;
        file.sync_all()
    })();
    #[cfg(not(windows))]
    let result = (|| -> std::io::Result<()> {
        let parent = path.parent().ok_or_else(|| std::io::Error::other("PID path has no parent"))?;
        let mut staged = tempfile::NamedTempFile::new_in(parent)?;
        staged.write_all(content.as_bytes())?;
        staged.as_file().sync_all()?;
        staged.persist(path).map_err(|error| error.error)?;
        Ok(())
    })();
    if let Err(error) = &result {
        eprintln!(
            "[codemux::browser] failed to write PID file {}: {error}",
            path.display()
        );
    }
    result
}

fn track_current_browser_daemon(session: &str) -> Option<BrowserPidRecord> {
    let pid = read_agent_browser_daemon_pid(session)?;
    let record = owned_browser_pid(session, pid)?;
    if record.token == browser_owner_token() {
        let _ = write_session_pid(session, &record);
    }
    Some(record)
}

#[cfg(not(windows))]
fn failed_open_daemon_started_here(
    current: &BrowserPidRecord,
    before_open: Option<&BrowserPidRecord>,
) -> bool {
    current.token == browser_owner_token()
        && before_open.is_none_or(|previous| {
            previous.pid != current.pid || previous.start_time != current.start_time
        })
}

#[cfg(not(windows))]
fn rollback_failed_unix_open(session: &str, before_open: Option<&BrowserPidRecord>) {
    if let Some(record) = track_current_browser_daemon(session)
        .filter(|record| failed_open_daemon_started_here(record, before_open))
    {
        // Close or signal this exact process. A session-wide CLI `close`
        // could reach a replacement at the same control socket.
        kill_verified_browser_pid(&record, session);
    }
}

#[cfg(unix)]
fn failed_stream_attempts() -> &'static std::sync::Mutex<HashMap<String, HashSet<String>>> {
    static FAILED: OnceLock<std::sync::Mutex<HashMap<String, HashSet<String>>>> = OnceLock::new();
    FAILED.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

#[cfg(unix)]
fn mark_failed_stream_attempt(session: &str, attempt: &str) {
    let mut failed = failed_stream_attempts().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    failed.entry(session.to_owned()).or_default().insert(attempt.to_owned());
}

#[cfg(unix)]
fn clear_failed_stream_attempt(session: &str, attempt: &str) {
    let mut failed = failed_stream_attempts().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(attempts) = failed.get_mut(session) {
        attempts.remove(attempt);
        if attempts.is_empty() {
            failed.remove(session);
        }
    }
}

#[cfg(unix)]
fn failed_stream_attempt_is_live(session: &str, pid: u32) -> bool {
    let Some(attempt) = browser_process_open_attempt(pid) else { return false };
    failed_stream_attempts()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(session)
        .is_some_and(|attempts| attempts.contains(&attempt))
}

#[cfg(unix)]
fn browser_process_open_attempt(pid: u32) -> Option<String> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    let process_id = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[process_id]),
        true,
        ProcessRefreshKind::nothing().with_environ(UpdateKind::Always),
    );
    system.process(process_id)
        .and_then(|process| process.environ().iter().find_map(|entry| {
            entry.to_string_lossy().strip_prefix("CODEMUX_BROWSER_OPEN_ATTEMPT=").map(str::to_owned)
        }))
}

#[cfg(unix)]
fn browser_process_has_open_attempt(pid: u32, attempt: &str) -> bool {
    browser_process_open_attempt(pid).as_deref() == Some(attempt)
}

#[cfg(unix)]
fn browser_daemon_for_open_attempt(session: &str, attempt: &str) -> Option<BrowserPidRecord> {
    browser_daemons_for_open_attempts(session, &HashSet::from([attempt.to_owned()]))
        .into_iter()
        .next()
        .map(|(_, record)| record)
}

/// Every live process this app launched for `session` that still carries one
/// of `attempts`, whether it is a launcher or a daemon it started.
#[cfg(unix)]
fn processes_with_open_attempts(session: &str, attempts: &HashSet<String>) -> Vec<(String, u32)> {
    scan_processes_with_open_attempts(session, attempts).processes
}

#[cfg(unix)]
struct OpenAttemptScan {
    processes: Vec<(String, u32)>,
    /// A live process of this user whose environment could not be read may
    /// still carry an attempt, so absence from `processes` proves nothing.
    inconclusive: bool,
}

/// sysinfo reports an unreadable environment as an empty one. Our launchers
/// and daemons always have an environment, so an empty one from a live
/// browser process of this user is inconclusive unless the kernel shows that
/// it really is empty.
#[cfg(unix)]
fn process_environment_unreadable(pid: u32) -> bool {
    #[cfg(target_os = "linux")]
    {
        match std::fs::read(format!("/proc/{pid}/environ")) {
            Ok(_) => false,
            Err(_) => !process_exit_confirmed(pid),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        !process_exit_confirmed(pid)
    }
}

#[cfg(unix)]
fn scan_processes_with_open_attempts(session: &str, attempts: &HashSet<String>) -> OpenAttemptScan {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    if attempts.is_empty() {
        return OpenAttemptScan { processes: Vec::new(), inconclusive: false };
    }
    let owner = format!("CODEMUX_BROWSER_OWNER={}", browser_owner_token());
    let session_env = format!("CODEMUX_BROWSER_SESSION={session}");
    let uid = unsafe { libc::getuid() };
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_environ(UpdateKind::Always)
            .with_user(UpdateKind::Always),
    );
    let mut inconclusive = false;
    let processes = system.processes().values().filter_map(|process| {
        let env = process.environ();
        // The process name stays readable when its environment is not.
        if env.is_empty() && process.thread_kind().is_none()
            && process.user_id().is_some_and(|user| **user == uid)
            && process.name().to_string_lossy().starts_with("agent-browser")
            && process_environment_unreadable(process.pid().as_u32())
        {
            inconclusive = true;
            return None;
        }
        if ![&owner, &session_env]
            .iter()
            .all(|expected| env.iter().any(|entry| entry.to_string_lossy() == expected.as_str()))
        {
            return None;
        }
        let attempt = env.iter().find_map(|entry| {
            let value = entry.to_string_lossy();
            value.strip_prefix("CODEMUX_BROWSER_OPEN_ATTEMPT=")
                .filter(|attempt| attempts.contains(*attempt))
                .map(str::to_owned)
        })?;
        Some((attempt, process.pid().as_u32()))
    }).collect();
    OpenAttemptScan { processes, inconclusive }
}

#[cfg(unix)]
fn browser_daemons_for_open_attempts(
    session: &str,
    attempts: &HashSet<String>,
) -> Vec<(String, BrowserPidRecord)> {
    if attempts.is_empty() {
        return Vec::new();
    }
    let Some((owner_pid, owner_start_time)) = current_app_process_identity() else { return Vec::new() };
    processes_with_open_attempts(session, attempts).into_iter().filter_map(|(attempt, pid)| {
        let start_time = process_start_time(pid)?;
        let record = BrowserPidRecord {
            pid,
            start_time,
            token: browser_owner_token().to_owned(),
            owner_pid,
            owner_start_time,
            native_start: true,
        };
        browser_process_matches(&record, session).then_some((attempt, record))
    }).collect()
}

#[cfg(unix)]
fn rollback_failed_unix_stream_open(session: &str, before_open: Option<&BrowserPidRecord>, attempt: &str) {
    // If teardown cannot confirm exit, later commands must still refuse this
    // launch attempt. A fresh attempt has a different marker and remains usable.
    mark_failed_stream_attempt(session, attempt);
    #[cfg(not(target_os = "macos"))]
    rollback_failed_unix_open(session, before_open);
    #[cfg(target_os = "macos")]
    let _ = before_open;

    // The detached daemon can publish its PID after the launcher times out.
    // Finish rollback in the blocking launch worker before its session gate
    // opens. A queued command must not reuse this process while we may kill it.
    let started = Instant::now();
    let mut last_scan = Instant::now();
    let mut first_scan = true;
    while started.elapsed() < Duration::from_secs(5) {
        let from_pid = read_agent_browser_daemon_pid(session)
            .and_then(|pid| owned_browser_pid(session, pid))
            .filter(|record| record.token == browser_owner_token()
                && browser_process_has_open_attempt(record.pid, attempt));
        let from_process = if from_pid.is_none()
            && (first_scan || last_scan.elapsed() >= Duration::from_millis(250))
        {
            first_scan = false;
            last_scan = Instant::now();
            browser_daemon_for_open_attempt(session, attempt)
        } else {
            None
        };
        if let Some(record) = from_pid.or(from_process) {
            // The launch marker identifies this process without overwriting
            // a later attempt's PID record. On macOS, its control socket may
            // appear after the process, so keep trying a peer-bound close.
            #[cfg(target_os = "macos")]
            close_verified_browser_pid_until(&record, session, started + Duration::from_secs(5));
            #[cfg(not(target_os = "macos"))]
            kill_verified_browser_pid(&record, session);
            if !browser_process_matches(&record, session) {
                clear_failed_stream_attempt(session, attempt);
                return;
            }
            #[cfg(not(target_os = "macos"))]
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(unix)]
fn stop_failed_stream_daemons_on_close(session: &str) -> bool {
    let attempts: HashSet<String> = failed_stream_attempts()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(session)
        .cloned()
        .unwrap_or_default();
    for (_, record) in browser_daemons_for_open_attempts(session, &attempts) {
        kill_verified_browser_pid(&record, session);
    }
    // An attempt is settled only when a conclusive scan finds no live process
    // carrying it, launcher or detached daemon, including a launcher that
    // exited without starting a daemon. A failed process inspection keeps
    // every marker for a later close.
    // A browser process that is just starting or exiting can briefly have an
    // unreadable environment. Rescan a few times before keeping every marker.
    let mut scan = scan_processes_with_open_attempts(session, &attempts);
    for _ in 0..4 {
        if !scan.inconclusive {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
        scan = scan_processes_with_open_attempts(session, &attempts);
    }
    if !scan.inconclusive {
        let live: HashSet<String> = scan.processes.into_iter().map(|(attempt, _)| attempt).collect();
        for attempt in attempts.difference(&live) {
            clear_failed_stream_attempt(session, attempt);
        }
    }
    !attempts.is_empty()
}

#[cfg(not(windows))]
fn verify_unix_stream_after_open(
    session: &str,
    port: u16,
    before_open: Option<&BrowserPidRecord>,
    attempt: &str,
) -> Result<(bool, Option<BrowserPidRecord>), String> {
    let port_alive = probe_stream_port(port, 25, Duration::from_millis(200));
    let mut record = track_current_browser_daemon(session);
    if record.is_none() {
        std::thread::sleep(Duration::from_millis(100));
        record = track_current_browser_daemon(session);
    }
    let verified = match record {
        _ if !port_alive => Err(format!("Browser daemon did not open stream port {port}")),
        None => Err(format!("Could not verify ownership of browser session {session}")),
        Some(record) if !listener_owned_by_pid(port, record.pid) => {
            Err(format!("Browser stream port {port} is not owned by session {session}"))
        }
        Some(record) => Ok((true, Some(record))),
    };
    if verified.is_err() {
        rollback_failed_unix_stream_open(session, before_open, attempt);
    }
    verified
}

#[cfg(not(windows))]
fn output_capture_and_track_browser_daemon(
    command: std::process::Command,
    timeout: Duration,
    session: &str,
) -> std::io::Result<std::process::Output> {
    output_capture_and_track_browser_daemon_with_status(command, timeout, session)
        .map_err(|failure| failure.error)
}

#[cfg(not(windows))]
#[derive(Debug)]
struct UnixBrowserLaunchFailure {
    error: std::io::Error,
    may_have_launched: bool,
}

#[cfg(not(windows))]
fn output_capture_and_track_browser_daemon_with_status(
    mut command: std::process::Command,
    timeout: Duration,
    session: &str,
) -> Result<std::process::Output, UnixBrowserLaunchFailure> {
    command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut spawned = false;
    let outcome = spawn_wait_collect_with_child(command, timeout, |_| {
        spawned = true;
        Ok(())
    });
    // A first command may start the daemon before failing or timing out.
    // Persist its verified identity before the caller handles either result.
    // A failed Command::spawn could not have started the launcher.
    if spawned && track_current_browser_daemon(session).is_none() {
        track_late_browser_daemon(session);
    }
    outcome.map_err(|error| UnixBrowserLaunchFailure {
        error,
        may_have_launched: spawned,
    })
}

#[cfg(not(windows))]
fn browser_daemon_trackers() -> &'static std::sync::Mutex<HashMap<String, Instant>> {
    static TRACKERS: OnceLock<std::sync::Mutex<HashMap<String, Instant>>> = OnceLock::new();
    TRACKERS.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

#[cfg(not(windows))]
fn track_late_browser_daemon(session: &str) {
    let trackers = browser_daemon_trackers();
    let Ok(mut pending) = trackers.lock() else { return };
    let deadline = Instant::now() + Duration::from_secs(5);
    if let Some(existing) = pending.get_mut(session) {
        // A later action may start while an earlier screenshot's tracker is
        // still running. Give this action its own full publication window.
        *existing = deadline;
        return;
    }
    pending.insert(session.to_owned(), deadline);
    drop(pending);

    let session = session.to_owned();
    let session_for_tracker = session.clone();
    let result = std::thread::Builder::new()
        .name("browser-daemon-tracker".to_owned())
        .spawn(move || {
            loop {
                if track_current_browser_daemon(&session_for_tracker).is_some() {
                    break;
                }
                let Ok(mut pending) = trackers.lock() else { return };
                let Some(deadline) = pending.get(&session_for_tracker).copied() else { return };
                if Instant::now() >= deadline {
                    // Check and remove under one lock so a newer action
                    // cannot extend the deadline between those operations.
                    pending.remove(&session_for_tracker);
                    return;
                }
                drop(pending);
                std::thread::sleep(Duration::from_millis(50));
            }
            if let Ok(mut pending) = trackers.lock() {
                pending.remove(&session_for_tracker);
            }
        });
    if result.is_err() {
        // Without a tracker, the launch outcome is inconclusive. Keep the
        // marker so settlement times out and preserves provisional state.
        eprintln!("[codemux::browser] Could not start late daemon tracker for {session}");
    }
}

#[cfg(not(windows))]
async fn wait_for_late_browser_daemon_tracking(session: &str) -> bool {
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        let pending = browser_daemon_trackers()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(session);
        if !pending {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

fn previous_app_has_exited(record: &BrowserPidRecord) -> bool {
    if record.owner_pid == 0 || record.owner_start_time == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let Ok(pid) = i32::try_from(record.owner_pid) else { return false };
        if unsafe { libc::kill(pid, 0) } == -1 {
            return std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        }
        record.native_start && process_start_time(record.owner_pid)
            .is_some_and(|start_time| start_time != record.owner_start_time)
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE};

        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, record.owner_pid) };
        if raw.is_null() {
            return unsafe { GetLastError() } == ERROR_INVALID_PARAMETER;
        }
        let _handle = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(raw) };
        (record.native_start && process_creation_ticks(raw).is_some_and(|start_time| start_time != record.owner_start_time))
            || unsafe { WaitForSingleObject(raw, 0) } == WAIT_OBJECT_0
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

fn stop_previous_browser_daemon_before_stream(session: &str, bin: &str) -> Result<(), String> {
    require_owned_browser_session_for_cleanup(session)?;
    if let Some(pid) = read_agent_browser_daemon_pid(session) {
        if pid_alive(pid) {
            let record = owned_browser_pid(session, pid)
                .ok_or_else(|| format!("Browser session {session} is already used by another process"))?;
            if record.token != browser_owner_token() && !previous_app_has_exited(&record) {
                return Err(format!("Browser session {session} belongs to another running or unverified app instance"));
            }
            match stop_owned_browser_daemon(session, &record, bin) {
                BrowserDaemonStopOutcome::CleanupPending => return Err(MANAGED_CHROME_CLEANUP_PENDING_ERROR.into()),
                BrowserDaemonStopOutcome::Unconfirmed => return Err(PREVIOUS_BROWSER_CLOSE_UNCONFIRMED_ERROR.into()),
                BrowserDaemonStopOutcome::Attempted => {}
            }
            #[cfg(target_os = "macos")]
            let still_running = !macos_browser_process_exited(&record);
            #[cfg(not(target_os = "macos"))]
            let still_running = pid_alive(pid);
            if still_running {
                return Err(format!("Could not stop browser session {session}"));
            }
        }
    }
    Ok(())
}

/// An app restart has a new listener secret. Reusing its former daemon would
/// make browser commands fail authentication, even if its PID is verified.
fn stop_previous_app_browser_daemon(session: &str, bin: &str) -> Result<(), String> {
    require_owned_browser_session_for_cleanup(session)?;
    let Some(pid) = read_agent_browser_daemon_pid(session) else {
        return Ok(());
    };
    if !pid_alive(pid) {
        return Ok(());
    }
    let record = owned_browser_pid(session, pid)
        .ok_or_else(|| format!("Browser session {session} is already used by another process"))?;
    if record.token == browser_owner_token() {
        return Ok(());
    }
    if !previous_app_has_exited(&record) {
        return Err(format!("Browser session {session} belongs to another running app"));
    }
    match stop_owned_browser_daemon(session, &record, bin) {
        BrowserDaemonStopOutcome::CleanupPending => return Err(MANAGED_CHROME_CLEANUP_PENDING_ERROR.into()),
        BrowserDaemonStopOutcome::Unconfirmed => return Err(PREVIOUS_BROWSER_CLOSE_UNCONFIRMED_ERROR.into()),
        BrowserDaemonStopOutcome::Attempted => {}
    }
    #[cfg(target_os = "macos")]
    let still_running = !macos_browser_process_exited(&record);
    #[cfg(not(target_os = "macos"))]
    let still_running = pid_alive(pid);
    if still_running {
        return Err(format!("Could not stop previous browser session {session}"));
    }
    Ok(())
}

fn live_owned_browser_record(session: &str) -> Option<BrowserPidRecord> {
    let pid = read_agent_browser_daemon_pid(session)?;
    owned_browser_pid(session, pid)
}

#[cfg(not(windows))]
fn provisional_browser_record_departed(record: &BrowserPidRecord, session: &str) -> bool {
    process_exit_confirmed(record.pid)
        || (record.native_start
            && process_start_time(record.pid).is_some_and(|start| start != record.start_time)
            && browser_listener_is_other_session(record.pid, session) == Some(true))
}

#[cfg(not(windows))]
fn retire_exited_provisional_browser_files(session: &str) {
    if let Some(dir) = run_dir_for_session(session) {
        let pid_path = dir.join(format!("{session}.pid"));
        if let Some(pid) = read_daemon_pid_file(&pid_path) {
            let root = browser_record_root_from_daemon_dir(&dir);
            let records: Vec<_> = if root == dir {
                browser_pid_record_candidates_in(root, session)
            } else {
                browser_pid_record_for_control_dir_in(&dir, session).into_iter().collect()
            }.into_iter().filter(|(_, record)| record.pid == pid).collect();
            let departed = || {
                process_exit_confirmed(pid) || (!records.is_empty()
                    && records.iter().any(|(_, record)| {
                        record.token == browser_owner_token() || previous_app_has_exited(record)
                    })
                    && records.iter().all(|(path, record)| {
                        read_browser_pid_record(path).as_ref() == Some(record)
                            && provisional_browser_record_departed(record, session)
                    }))
            };
            // Only the stale PID marker pins provisional state. Leave port,
            // engine, and stream files to their owner: another app instance may
            // be publishing a new launch before its PID or listener appears.
            if departed()
                && probe_browser_control_endpoint(session, &dir) == BrowserControlEndpointProbe::Absent
                && read_daemon_pid_file(&pid_path) == Some(pid)
                && departed()
                && probe_browser_control_endpoint(session, &dir) == BrowserControlEndpointProbe::Absent {
                let _ = std::fs::remove_file(pid_path);
            }
        }
    }
    let Some(record_path) = session_pid_path(session) else { return };
    let Some(record) = read_browser_pid_record(&record_path) else { return };
    if !(record.token == browser_owner_token() || previous_app_has_exited(&record))
        || !provisional_browser_record_departed(&record, session) {
        return;
    }
    let Some(pid_path) = agent_browser_daemon_pid_path(session) else { return };
    let Some(dir) = run_dir_for_session(session) else { return };
    if matches!(std::fs::symlink_metadata(pid_path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        && probe_browser_control_endpoint(session, &dir) == BrowserControlEndpointProbe::Absent
        && read_browser_pid_record(&record_path).as_ref() == Some(&record)
        && provisional_browser_record_departed(&record, session) {
        let _ = std::fs::remove_file(record_path);
    }
}

fn shutdown_record_owned_by_this_app(session: &str, removed_pid: Option<u32>) -> Option<BrowserPidRecord> {
    let pid = removed_pid.or_else(|| read_agent_browser_daemon_pid(session))?;
    let record = owned_browser_pid(session, pid)?;
    (record.token == browser_owner_token()).then_some(record)
}

/// Remove our PID file once the daemon is gone. Best-effort.
fn clear_session_pid(session_name: &str) {
    // An old root record name can be another session's daemon PID file now.
    if let Some(path) = session_pid_path(session_name) {
        let _ = std::fs::remove_file(path);
    }
}

/// Process-tree helper for other managed Windows children. Browser daemons
/// use `kill_verified_browser_handle` so their PID stays reserved.
#[cfg(windows)]
pub(crate) fn kill_pid(pid: u32) {
    if pid == 0 {
        return;
    }
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = std::process::Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW);
    let _ = output_capture_with_timeout(cmd, PROC_CONTROL_TIMEOUT);
}

/// Probe whether a stream port is actually accepting connections.
/// Used as a health check after spawning a daemon — `running = true`
/// only gets set once we've seen the port respond, instead of trusting
/// a 1-second sleep.
///
/// Tries up to `max_attempts` connections with a short delay between
/// each. Returns true on the first successful TCP handshake. Connection
/// is immediately dropped — the real WebSocket connection happens later
/// from the BrowserPane.
fn probe_stream_port(port: u16, max_attempts: u32, delay: Duration) -> bool {
    for _ in 0..max_attempts {
        if std::net::TcpStream::connect_timeout(
            &([127, 0, 0, 1], port).into(),
            Duration::from_millis(500),
        )
        .is_ok()
        {
            return true;
        }
        std::thread::sleep(delay);
    }
    false
}

/// Require the IPv4 loopback stream listener to belong to the verified
/// daemon. A successful TCP probe alone could be an unrelated process that
/// claimed the port between allocation and browser startup.
fn listener_owned_by_pid(port: u16, pid: u32) -> bool {
    listener_ownership(port, pid) == Some(true)
}

/// `None` means the OS lookup failed; callers reusing a tracked browser must
/// not treat that as proof that another process took its listener.
fn listener_ownership(port: u16, pid: u32) -> Option<bool> {
    if pid == 0 {
        return Some(false);
    }
    #[cfg(target_os = "linux")]
    {
        let table = std::fs::read_to_string("/proc/net/tcp").ok()?;
        let address = format!("0100007F:{port:04X}");
        let inodes: std::collections::HashSet<&str> = table
            .lines()
            .filter_map(|line| {
                let fields: Vec<_> = line.split_whitespace().collect();
                (fields.len() > 9 && fields[1] == address && fields[3] == "0A")
                    .then_some(fields[9])
            })
            .collect();
        if inodes.is_empty() {
            return Some(false);
        }
        let fds = std::fs::read_dir(format!("/proc/{pid}/fd")).ok()?;
        let mut unreadable = false;
        for fd in fds {
            let Ok(fd) = fd else { unreadable = true; continue };
            let Ok(target) = std::fs::read_link(fd.path()) else { unreadable = true; continue };
            let target = target.to_string_lossy();
            if target.strip_prefix("socket:[")
                .and_then(|inode| inode.strip_suffix(']'))
                .is_some_and(|inode| inodes.contains(inode)) {
                return Some(true);
            }
        }
        if unreadable { None } else { Some(false) }
    }
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("lsof");
        command.args([
            "-nP", "-a", "-p", &pid.to_string(),
            &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-F", "n",
        ]);
        let output = output_capture_with_timeout(command, PROC_CONTROL_TIMEOUT).ok()?;
        if output.status.success() {
            Some(String::from_utf8_lossy(&output.stdout)
                .lines()
                .any(|line| line == format!("n127.0.0.1:{port}")))
        } else if output.status.code() == Some(1) && output.stderr.is_empty() {
            Some(false)
        } else {
            None
        }
    }
    #[cfg(windows)]
    {
        Some(windows_loopback_listener_pid(port)? == Some(pid))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = port;
        None
    }
}

/// Open the stream socket and verify the process on the server side of that
/// exact connection before either proxy sends an HTTP or WebSocket request.
pub(crate) async fn connect_verified_stream_peer(
    identity: BrowserStreamIdentity,
) -> std::io::Result<tokio::net::TcpStream> {
    let stream = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::TcpStream::connect(("127.0.0.1", identity.port)),
    )
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "Browser stream connection timed out"))??;
    let local = stream.local_addr()?;
    let peer = stream.peer_addr()?;
    let owned = tokio::task::spawn_blocking(move || {
        // On Unix the accepted socket may not appear in the daemon's file
        // descriptors until its accept loop runs. Bound the retry and fail
        // closed if the established peer never belongs to the daemon.
        for _ in 0..10 {
            if connected_stream_peer_owned_by_identity(local, peer, identity) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    })
    .await
    .map_err(std::io::Error::other)?;
    if !owned {
        return Err(std::io::Error::other("Browser stream connection belongs to another process"));
    }
    Ok(stream)
}

fn connected_stream_peer_owned_by_identity(
    local: std::net::SocketAddr,
    peer: std::net::SocketAddr,
    identity: BrowserStreamIdentity,
) -> bool {
    let (std::net::SocketAddr::V4(local), std::net::SocketAddr::V4(peer)) = (local, peer) else {
        return false;
    };
    if !local.ip().is_loopback()
        || !peer.ip().is_loopback()
        || peer.port() != identity.port
        || identity.pid == 0
        || process_start_time(identity.pid) != Some(identity.start_time)
    {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        let Ok(table) = std::fs::read_to_string("/proc/net/tcp") else { return false };
        let server = format!("0100007F:{:04X}", peer.port());
        let client = format!("0100007F:{:04X}", local.port());
        let inodes: std::collections::HashSet<&str> = table
            .lines()
            .filter_map(|line| {
                let fields: Vec<_> = line.split_whitespace().collect();
                (fields.len() > 9
                    && fields[1] == server
                    && fields[2] == client
                    && fields[3] == "01")
                    .then_some(fields[9])
            })
            .collect();
        if inodes.is_empty() {
            return false;
        }
        let Ok(fds) = std::fs::read_dir(format!("/proc/{}/fd", identity.pid)) else { return false };
        fds.flatten().any(|fd| {
            let Ok(target) = std::fs::read_link(fd.path()) else { return false };
            target.to_string_lossy()
                .strip_prefix("socket:[")
                .and_then(|inode| inode.strip_suffix(']'))
                .is_some_and(|inode| inodes.contains(inode))
        })
    }
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("lsof");
        command.args([
            "-nP", "-a", "-p", &identity.pid.to_string(),
            &format!("-iTCP:{}", peer.port()), "-sTCP:ESTABLISHED", "-F", "n",
        ]);
        let expected = format!("n127.0.0.1:{}->127.0.0.1:{}", peer.port(), local.port());
        output_capture_with_timeout(command, PROC_CONTROL_TIMEOUT)
            .ok()
            .filter(|output| output.status.success())
            .is_some_and(|output| String::from_utf8_lossy(&output.stdout).lines().any(|line| line == expected))
    }
    #[cfg(windows)]
    {
        connected_tcp_peer_pid_for_addrs(
            std::net::SocketAddr::V4(local),
            std::net::SocketAddr::V4(peer),
        ) == Some(identity.pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        false
    }
}

#[cfg(windows)]
fn windows_loopback_listener_pid(port: u16) -> Option<Option<u32>> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, MIB_TCP_STATE_LISTEN,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    let ipv4 = windows_listener_table(u32::from(AF_INET))?;
    let ipv6 = windows_listener_table(u32::from(AF_INET6))?;
    let mut owner = None;
    for index in 0..windows_listener_row_count::<MIB_TCPROW_OWNER_PID>(&ipv4)? {
        let row = unsafe {
            std::ptr::read_unaligned(ipv4.as_ptr().add(4 + index * std::mem::size_of::<MIB_TCPROW_OWNER_PID>())
                .cast::<MIB_TCPROW_OWNER_PID>())
        };
        if row.dwState != MIB_TCP_STATE_LISTEN as u32
            || u16::from_be(row.dwLocalPort as u16) != port
            || ![0, u32::from_ne_bytes([127, 0, 0, 1])].contains(&row.dwLocalAddr)
        {
            continue;
        }
        if owner.is_some_and(|existing| existing != row.dwOwningPid) {
            return None;
        }
        owner = Some(row.dwOwningPid);
    }
    for index in 0..windows_listener_row_count::<MIB_TCP6ROW_OWNER_PID>(&ipv6)? {
        let row = unsafe {
            std::ptr::read_unaligned(ipv6.as_ptr().add(4 + index * std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>())
                .cast::<MIB_TCP6ROW_OWNER_PID>())
        };
        let wildcard = row.ucLocalAddr.iter().all(|byte| *byte == 0);
        let mapped_v4 = row.ucLocalAddr[..10].iter().all(|byte| *byte == 0)
            && row.ucLocalAddr[10..12] == [0xff, 0xff]
            && (row.ucLocalAddr[12..16] == [127, 0, 0, 1]
                || row.ucLocalAddr[12..16] == [0, 0, 0, 0]);
        if row.dwState != MIB_TCP_STATE_LISTEN as u32
            || u16::from_be(row.dwLocalPort as u16) != port
            || !(wildcard || mapped_v4)
        {
            continue;
        }
        if owner.is_some_and(|existing| existing != row.dwOwningPid) {
            return None;
        }
        owner = Some(row.dwOwningPid);
    }
    Some(owner)
}

#[cfg(windows)]
fn windows_listener_table(family: u32) -> Option<Vec<u8>> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER};

    let mut size = 0u32;
    unsafe {
        GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0);
    }
    if size < std::mem::size_of::<u32>() as u32 {
        return None;
    }
    let mut table = vec![0u8; size as usize];
    let status = unsafe {
        GetExtendedTcpTable(table.as_mut_ptr().cast(), &mut size, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0)
    };
    if status != 0 || size as usize > table.len() || size < std::mem::size_of::<u32>() as u32 {
        return None;
    }
    table.truncate(size as usize);
    Some(table)
}

#[cfg(windows)]
fn windows_listener_row_count<Row>(table: &[u8]) -> Option<usize> {
    if table.len() < std::mem::size_of::<u32>() {
        return None;
    }
    let entries = unsafe { std::ptr::read_unaligned(table.as_ptr().cast::<u32>()) } as usize;
    let available = (table.len() - std::mem::size_of::<u32>()) / std::mem::size_of::<Row>();
    (entries <= available).then_some(entries)
}

async fn inspect_existing_stream_identity_with<F>(
    lookup: F,
) -> Result<(Option<BrowserPidRecord>, Option<bool>), String>
where
    F: FnOnce() -> (Option<BrowserPidRecord>, Option<bool>) + Send + 'static,
{
    tokio::task::spawn_blocking(lookup)
        .await
        .map_err(|error| format!("Could not inspect browser stream identity: {error}"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BrowserAttachment {
    Attached,
    Unattached,
    Inconclusive,
}

async fn browser_stream_reports_attached_client(identity: BrowserStreamIdentity) -> Option<bool> {
    use futures_util::StreamExt;

    let response = async {
        let stream = connect_verified_stream_peer(identity).await.ok()?;
        let (mut socket, _) = tokio_tungstenite::client_async(authenticated_stream_request(identity), stream).await.ok()?;
        let message = socket.next().await?.ok()?;
        let text = message.to_text().ok()?;
        let status: serde_json::Value = serde_json::from_str(text).ok()?;
        (status.get("type")?.as_str()? == "status")
            .then(|| status.get("connected")?.as_bool())?
    };
    tokio::time::timeout(Duration::from_millis(800), response)
        .await
        .ok()
        .flatten()
}

async fn browser_stream_attached_to_daemon(session: &str, port: u16, pid: u32, attempts: usize) -> BrowserAttachment {
    let owned = tokio::task::spawn_blocking(move || listener_owned_by_pid(port, pid))
        .await
        .unwrap_or(false);
    if !owned {
        return BrowserAttachment::Inconclusive;
    }
    let Some(start_time) = process_start_time(pid) else { return BrowserAttachment::Inconclusive };
    let identity = BrowserStreamIdentity {
        port, pid, start_time, generation: 0,
        listener_token: browser_listener_token_bytes(session),
    };
    let mut inconclusive = attempts == 0;
    for _ in 0..attempts {
        match browser_stream_reports_attached_client(identity).await {
            Some(true) => {
                let still_owned = tokio::task::spawn_blocking(move || listener_owned_by_pid(port, pid))
                    .await
                    .unwrap_or(false);
                return if still_owned {
                    BrowserAttachment::Attached
                } else {
                    BrowserAttachment::Inconclusive
                };
            }
            Some(false) => {}
            None => inconclusive = true,
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if inconclusive {
        BrowserAttachment::Inconclusive
    } else {
        BrowserAttachment::Unattached
    }
}

/// Check whether a PID is still alive without sending a real signal.
/// Used by safe-adoption to decide whether a stale PID file points at a
/// dead daemon (reap) or a still-running one (adopt).
fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        // `kill -0 PID` returns 0 (success) while the process is alive,
        // ESRCH otherwise. Cheap, no actual signal delivered.
        let mut cmd = std::process::Command::new("kill");
        cmd.args(["-0", &pid.to_string()]);
        output_capture_with_timeout(cmd, PROC_CONTROL_TIMEOUT)
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // tasklist exits 0 even when no match — we have to check stdout.
        let cmd = {
            let mut c = std::process::Command::new("tasklist");
            c.args(["/FI", &format!("PID eq {pid}"), "/NH"])
                .creation_flags(CREATE_NO_WINDOW);
            c
        };
        let Ok(output) = output_capture_with_timeout(cmd, PROC_CONTROL_TIMEOUT) else {
            return false;
        };
        let stdout = String::from_utf8_lossy(&output.stdout);
        // Real rows contain the PID; "INFO: No tasks..." rows do not.
        stdout.contains(&pid.to_string())
    }
}

/// Only a definite process exit permits releasing a tracked stream. A failed
/// ownership lookup alone can be transient while the browser remains alive.
#[cfg(unix)]
fn process_exit_confirmed(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return true;
    }
    (unsafe { libc::kill(pid as i32, 0) }) == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(windows)]
fn process_exit_confirmed(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return true;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return unsafe { GetLastError() } == ERROR_INVALID_PARAMETER;
    }
    let mut exit_code = 0;
    let checked = unsafe { GetExitCodeProcess(handle, &mut exit_code) } != 0;
    unsafe { CloseHandle(handle) };
    checked && exit_code != STILL_ACTIVE as u32
}

/// Per-session stream state. The session is keyed externally by the
/// session id (workspace_id, cli_session_name, or browser_id depending
/// on caller); inside we cache the things we actually need to reason
/// about lifecycle: the port, the daemon PID (when known), and a
/// freshness timestamp for the optional reaper.
struct StreamSession {
    /// Stream port allocated for this session.
    port: u16,
    /// Whether a daemon process is believed to be live. Commands may set
    /// this provisionally before the browser has attached.
    running: bool,
    /// A completed command or stream open indicates a browser may be ready.
    /// Stream URLs also require a connected status from this daemon.
    browser_ready: bool,
    /// The daemon has accepted an open request but is waiting for approval.
    /// A pane retry must not replace it while that request is pending.
    confirmation_pending: bool,
    pending_confirmation: Option<PendingBrowserConfirmation>,
    pending_screenshot: Option<PendingScreenshotCapture>,
    /// PID of the spawned agent-browser daemon, when known. None when
    /// the session was adopted from a stale PID file or when the
    /// agent-browser CLI didn't write its lock file in time.
    pid: Option<u32>,
    /// Start time of that exact daemon. A recycled numeric PID is not the
    /// same browser, even if a process still exists at that PID.
    pid_start_time: Option<u64>,
    /// Rotates after every successful daemon launch, even if the OS reuses
    /// the same PID and stream port immediately.
    stream_generation: u128,
    /// First pane preset navigation for this verified daemon lifetime.
    preset_navigation: Option<PresetNavigationAttempt>,
    /// A new value closes bridges that were authorized before this session
    /// became unavailable, including an approval parked by an agent.
    stream_revocation: watch::Sender<u64>,
    /// Last time we saw signs of life on this session (TCP probe success
    /// or first-frame timestamp passed in by the frontend). Used by the
    /// optional reaper background task.
    #[allow(dead_code)]
    last_seen_at: Option<Instant>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserPresetNavigationStatus {
    Completed,
    Pending,
    ApprovalPending,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PresetNavigationPhase {
    Running,
    Completed,
    /// The open completed, but a later daemon identity probe was inconclusive.
    CompletedUnverified,
    Pending,
    Failed,
    /// The open completed, but the command peer cannot be proven. A changed
    /// daemon or an inconclusive probe on an unbound CLI needs explicit retry.
    FailedAmbiguous,
}

#[derive(Clone)]
struct PresetNavigationAttempt {
    identity: BrowserStreamIdentity,
    phase: PresetNavigationPhase,
    prompt_id: Option<String>,
}

fn same_stream_process(left: BrowserStreamIdentity, right: BrowserStreamIdentity) -> bool {
    left.port == right.port && left.pid == right.pid && left.start_time == right.start_time
}

#[cfg(any(test, target_os = "windows"))]
fn require_preset_dispatch_record(
    expected: Option<BrowserStreamIdentity>, stream_port: u16, record: &BrowserPidRecord,
) -> std::io::Result<()> {
    if expected.is_some_and(|identity| identity.port != stream_port
        || identity.pid != record.pid || identity.start_time != record.start_time || !record.native_start) {
        return Err(std::io::Error::other("Browser daemon changed before preset action"));
    }
    Ok(())
}

fn pending_preset_matches(stream: &StreamSession, attempt: &PresetNavigationAttempt) -> bool {
    attempt.phase == PresetNavigationPhase::Pending
        && stream.port == attempt.identity.port
        && stream.confirmation_pending
        && stream.pending_confirmation.as_ref().is_some_and(|pending| {
            attempt.prompt_id.as_deref().is_some_and(|id| pending.details.id.as_deref() == Some(id))
                && pending.daemon.as_ref().is_none_or(|daemon| {
                    daemon.pid == attempt.identity.pid && daemon.start_time == attempt.identity.start_time
                })
        })
        && stream.pid.is_none_or(|pid| pid == attempt.identity.pid)
        && stream.pid_start_time.is_none_or(|start| start == attempt.identity.start_time)
}

/// `None` means the caller owns a new open attempt under the lifecycle gate.
fn begin_preset_navigation(
    stream: &mut StreamSession,
    identity: BrowserStreamIdentity,
    retry_failed: bool,
) -> Option<BrowserPresetNavigationStatus> {
    if let Some(attempt) = stream.preset_navigation.as_mut().filter(|attempt| {
        attempt.phase == PresetNavigationPhase::FailedAmbiguous
            || attempt.identity == identity
            || (attempt.phase != PresetNavigationPhase::Completed && same_stream_process(attempt.identity, identity))
    }) {
        match attempt.phase {
            PresetNavigationPhase::Completed => return Some(BrowserPresetNavigationStatus::Completed),
            PresetNavigationPhase::FailedAmbiguous => {
                if !retry_failed {
                    return Some(BrowserPresetNavigationStatus::Failed);
                }
            }
            PresetNavigationPhase::CompletedUnverified => {
                if attempt.identity == identity {
                    attempt.phase = PresetNavigationPhase::Completed;
                    return Some(BrowserPresetNavigationStatus::Completed);
                }
                // A verified replacement may perform its own first open.
            }
            PresetNavigationPhase::Pending | PresetNavigationPhase::Running | PresetNavigationPhase::Failed => {
                attempt.identity = identity;
                attempt.phase = PresetNavigationPhase::Failed;
                if !retry_failed {
                    return Some(BrowserPresetNavigationStatus::Failed);
                }
            }
        }
    }
    stream.preset_navigation = Some(PresetNavigationAttempt {
        identity,
        phase: PresetNavigationPhase::Running,
        prompt_id: None,
    });
    None
}

fn classify_completed_preset_verification(
    attempted: BrowserStreamIdentity,
    verified: Result<BrowserStreamIdentity, String>,
    command_peer_bound: bool,
) -> (PresetNavigationPhase, Result<BrowserPresetNavigationStatus, String>) {
    match verified {
        Ok(current) if current == attempted =>
            (PresetNavigationPhase::Completed, Ok(BrowserPresetNavigationStatus::Completed)),
        Ok(_) => (PresetNavigationPhase::FailedAmbiguous, Ok(BrowserPresetNavigationStatus::Failed)),
        Err(error) => {
            let phase = if command_peer_bound {
                PresetNavigationPhase::CompletedUnverified
            } else {
                PresetNavigationPhase::FailedAmbiguous
            };
            (phase, Err(format!("Browser preset navigation completed, but daemon identity could not be verified: {error}")))
        }
    }
}

fn classify_preset_noncompleted_outcome(
    matching_prompt_id: Option<String>,
    outcome: Option<BrowserActionOutcome>,
    command_peer_bound: bool,
) -> Option<(PresetNavigationPhase, BrowserPresetNavigationStatus, Option<String>)> {
    if let Some(prompt_id) = matching_prompt_id.filter(|_| {
        command_peer_bound || outcome == Some(BrowserActionOutcome::ConfirmationPending)
    }) {
        return Some((PresetNavigationPhase::Pending, BrowserPresetNavigationStatus::Pending, Some(prompt_id)));
    }
    if outcome == Some(BrowserActionOutcome::Completed) {
        return None;
    }
    // An unbound Unix CLI may have sent the open to a replacement daemon
    // before reporting Pending, Failed, or an error. While this session is
    // tracked, only explicit retry may issue another open after that ambiguity.
    let phase = if command_peer_bound { PresetNavigationPhase::Failed } else { PresetNavigationPhase::FailedAmbiguous };
    Some((phase, BrowserPresetNavigationStatus::Failed, None))
}

fn matching_preset_prompt_id(
    stream: &StreamSession, attempted: BrowserStreamIdentity, command_peer_bound: bool,
) -> Option<String> {
    let tracked = stream.pid.zip(stream.pid_start_time).map(|(pid, start_time)| BrowserStreamIdentity {
        port: stream.port, pid, start_time, generation: stream.stream_generation,
        listener_token: attempted.listener_token,
    });
    // Unix CLI dispatch is not peer-bound: a prompt without both observed
    // daemon identities cannot be attributed to the pre-dispatch process.
    let tracked_matches = tracked.map_or(command_peer_bound, |current| same_stream_process(current, attempted));
    (stream.confirmation_pending && stream.port == attempted.port && tracked_matches)
        .then(|| stream.pending_confirmation.as_ref().filter(|pending| {
            pending.daemon.as_ref().map_or(command_peer_bound, |daemon| {
                daemon.pid == attempted.pid && daemon.start_time == attempted.start_time
            })
        }).and_then(|pending| pending.details.id.clone()))
        .flatten()
}

fn settle_preset_navigation(
    stream: &mut StreamSession,
    attempted: BrowserStreamIdentity,
    tracked: Option<BrowserStreamIdentity>,
    phase: PresetNavigationPhase,
    prompt_id: Option<String>,
) -> bool {
    let Some(attempt) = stream.preset_navigation.as_mut()
        .filter(|attempt| attempt.identity == attempted && attempt.phase == PresetNavigationPhase::Running)
    else { return false };
    // Pending and failed commands may discover the same daemon's generation
    // later. A completed command keeps its exact identity until verification,
    // so a replacement cannot inherit the old open.
    if matches!(phase, PresetNavigationPhase::Pending | PresetNavigationPhase::Failed) {
        if let Some(current) = tracked.filter(|current| same_stream_process(*current, attempted)) {
            attempt.identity = current;
        }
    }
    attempt.phase = phase;
    attempt.prompt_id = prompt_id;
    true
}

fn preset_phase_for_confirmation(
    approve: bool,
    decision: &BrowserConfirmationResponse,
) -> PresetNavigationPhase {
    if !approve {
        return PresetNavigationPhase::Failed;
    }
    match decision {
        BrowserConfirmationResponse::Resolved | BrowserConfirmationResponse::ResolvedClosed
        | BrowserConfirmationResponse::ResolvedPath(_) => PresetNavigationPhase::Completed,
        BrowserConfirmationResponse::FollowUp(_) => PresetNavigationPhase::Pending,
        BrowserConfirmationResponse::ConsumedFailure(_) => PresetNavigationPhase::Failed,
    }
}

fn settle_preset_confirmation(
    stream: &mut StreamSession,
    prior_prompt_id: &str,
    record_pid: u32,
    record_start: u64,
    phase: PresetNavigationPhase,
) -> bool {
    let next_prompt_id = stream.pending_confirmation.as_ref().and_then(|next| next.details.id.clone());
    let Some(attempt) = stream.preset_navigation.as_mut().filter(|attempt| {
        attempt.phase == PresetNavigationPhase::Pending
            && attempt.prompt_id.as_deref() == Some(prior_prompt_id)
            && attempt.identity.port == stream.port
    }) else { return false };
    let same_daemon = attempt.identity.pid == record_pid && attempt.identity.start_time == record_start;
    attempt.identity = BrowserStreamIdentity {
        port: stream.port,
        pid: record_pid,
        start_time: record_start,
        generation: stream.stream_generation,
        listener_token: attempt.identity.listener_token,
    };
    attempt.phase = if same_daemon { phase } else { PresetNavigationPhase::Failed };
    attempt.prompt_id = if attempt.phase == PresetNavigationPhase::Pending { next_prompt_id } else { None };
    true
}

fn mark_uncertain_preset_confirmation(stream: &mut StreamSession, prompt_id: &str) {
    if let Some(attempt) = stream.preset_navigation.as_mut().filter(|attempt| {
        attempt.phase == PresetNavigationPhase::Pending
            && attempt.prompt_id.as_deref() == Some(prompt_id)
            && attempt.identity.port == stream.port
    }) {
        // The decision may already have run. Its old host token must not
        // decide a later prompt, and reconnect must never auto-open.
        attempt.phase = PresetNavigationPhase::FailedAmbiguous;
        attempt.prompt_id = None;
    }
}

impl StreamSession {
    fn revoke_active_bridges(&self) {
        self.stream_revocation.send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }

    fn fail_pending_screenshot(&mut self, reason: &str) {
        if let Some(capture) = self.pending_screenshot.take() {
            let _ = capture.reply.send(Err(reason.to_owned()));
        }
    }
}

#[cfg(test)]
fn stream_can_reuse_browser(stream: &StreamSession) -> bool {
    stream.running && stream.browser_ready
}

#[derive(Clone)]
pub struct AgentBrowserManager {
    /// Atomic counter for the next port to try allocating.
    next_port: Arc<AtomicU16>,
    /// Per-session state keyed by session identifier (workspace_id or cli_session_name).
    sessions: Arc<Mutex<HashMap<String, StreamSession>>>,
    /// An ambiguous preset open belongs to the logical session, even after
    /// its dead daemon's stream port is released for a replacement.
    ambiguous_presets: Arc<StdMutex<HashMap<String, PresetNavigationAttempt>>>,
    /// A confirmation reply can be lost after the daemon applies it. Keep
    /// the stream closed across port retirement until the outcome is known.
    confirmation_recovery_required: Arc<StdMutex<HashMap<String, BrowserConfirmationRecovery>>>,
    #[cfg(test)]
    test_stream_ports: Arc<Mutex<HashMap<u16, (BrowserStreamIdentity, watch::Sender<u64>)>>>,
    #[cfg(test)]
    test_daemon_records: Arc<StdMutex<HashMap<String, BrowserPidRecord>>>,
    #[cfg(test)]
    test_browser_binary: Arc<StdMutex<Option<String>>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct BrowserConfirmationRecovery {
    daemon: Option<BrowserPidRecord>,
    port: u16,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct BrowserStreamIdentity {
    pub port: u16,
    pub pid: u32,
    pub start_time: u64,
    pub generation: u128,
    pub listener_token: [u8; 32],
}

impl std::fmt::Debug for BrowserStreamIdentity {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("BrowserStreamIdentity")
            .field("port", &self.port)
            .field("pid", &self.pid)
            .field("start_time", &self.start_time)
            .field("generation", &self.generation)
            .finish_non_exhaustive()
    }
}

impl BrowserStreamIdentity {
    pub(crate) fn listener_token_header(self) -> String {
        hex_token(&self.listener_token)
    }
}

pub(crate) fn authenticated_stream_request(
    identity: BrowserStreamIdentity,
) -> tokio_tungstenite::tungstenite::http::Request<()> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let url = format!("ws://127.0.0.1:{}", identity.port);
    let mut request = url.into_client_request().expect("loopback WebSocket URL is valid");
    request.headers_mut().insert(
        "x-codemux-browser-token",
        identity.listener_token_header().parse().expect("hex token is a valid header"),
    );
    request
}

/// Resolve a stream launched by this app without relying on manager state.
/// The standalone browser benchmark uses the same CLI launch path but owns no
/// manager session; its socket connection still needs process verification.
#[allow(dead_code)]
pub(crate) fn verified_owned_stream_identity(session: &str, port: u16) -> Result<BrowserStreamIdentity, String> {
    validate_session_name(session)?;
    require_owned_browser_session(session)?;
    let dir = run_dir_for_session(session)
        .ok_or_else(|| format!("Cannot verify browser session {session} runtime directory"))?;
    if !browser_daemon_has_protected_stream(session, &dir) {
        return Err(format!("Browser session {session} uses an outdated stream daemon"));
    }
    let pid = read_agent_browser_daemon_pid(session)
        .ok_or_else(|| format!("Cannot verify browser session {session} PID"))?;
    let record = owned_browser_pid(session, pid)
        .filter(|record| record.token == browser_owner_token())
        .ok_or_else(|| format!("Cannot verify browser session {session} owner"))?;
    if !listener_owned_by_pid(port, pid) {
        return Err(format!("Browser session {session} does not own stream port {port}"));
    }
    Ok(BrowserStreamIdentity {
        port,
        pid,
        start_time: record.start_time,
        generation: 0,
        listener_token: browser_listener_token_bytes(session),
    })
}

fn refresh_stream_session_identity(
    stream: &mut StreamSession,
    record: &BrowserPidRecord,
    session: &str,
) -> BrowserStreamIdentity {
    let identity_changed = stream.pid != Some(record.pid)
        || stream.pid_start_time.is_some_and(|start| start != record.start_time);
    if identity_changed {
        stream.fail_pending_screenshot("Browser daemon changed before screenshot approval completed");
        stream.stream_generation = uuid::Uuid::new_v4().as_u128();
        stream.revoke_active_bridges();
    }
    stream.pid = Some(record.pid);
    stream.pid_start_time = Some(record.start_time);
    BrowserStreamIdentity {
        port: stream.port,
        pid: record.pid,
        start_time: record.start_time,
        generation: stream.stream_generation,
        listener_token: browser_listener_token_bytes(session),
    }
}

#[cfg(test)]
pub(crate) fn current_process_stream_identity(port: u16) -> BrowserStreamIdentity {
    test_process_stream_identity(port, std::process::id()).expect("test process start time")
}

#[cfg(test)]
pub(crate) fn test_process_stream_identity(port: u16, pid: u32) -> Option<BrowserStreamIdentity> {
    Some(BrowserStreamIdentity {
        port,
        pid,
        start_time: process_start_time(pid)?,
        generation: 1,
        listener_token: browser_listener_token_bytes("test"),
    })
}

fn session_name(browser_id: &str) -> &str {
    if browser_id.is_empty() { "default" } else { browser_id }
}

/// One lifecycle operation at a time for a daemon session, including its
/// first command and any rollback. The gate is shared by manager instances
/// so a second caller cannot use a daemon while its starter may stop it.
fn browser_lifecycle_gate(session: &str) -> Arc<Mutex<()>> {
    static GATES: OnceLock<std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let gates = GATES.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut gates = gates.lock().unwrap();
    gates.entry(session.to_owned()).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
}

/// Keep the session gate in a worker that survives cancellation of its
/// caller. A blocking CLI job cannot be cancelled once started, so releasing
/// the gate with the waiting caller would let a second operation race its
/// rollback and state reconciliation.
async fn run_detached_browser_lifecycle<T, F>(session: String, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: std::future::Future<Output = Result<T, String>> + Send + 'static,
{
    // Waiting for the gate remains cancellable. Once acquired, transfer the
    // guard to a worker so cancellation cannot interrupt running cleanup.
    let lifecycle = browser_lifecycle_gate(&session).lock_owned().await;
    tokio::spawn(async move {
        let _lifecycle = lifecycle;
        work.await
    })
    .await
    .map_err(|error| format!("Browser lifecycle task failed: {error}"))?
}

fn validate_session_name(name: &str) -> Result<(), String> {
    // Match the v0.44 CLI grammar and keep PID/socket paths to one segment.
    if name.is_empty()
        || name.len() > 64
        || !name.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
    {
        return Err("Invalid browser session name".into());
    }
    Ok(())
}

/// Quote a fixture path for the test-only shell scripts.
#[cfg(all(test, not(target_os = "windows")))]
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

#[cfg(not(target_os = "windows"))]
fn require_unix_browser_launcher(binary: &str) -> Result<(), String> {
    if !std::path::Path::new(binary).is_absolute() {
        return Err("Browser launcher must be the managed sidecar".into());
    }
    which::which(binary)
        .map(|_| ())
        .map_err(|_| "Browser launcher is unavailable".to_string())
}

#[cfg(not(windows))]
fn browser_action_command(
    binary: &str,
    argv: &[String],
    session: &str,
    stream_port: u16,
) -> Result<std::process::Command, String> {
    let mut command = std::process::Command::new(binary);
    set_browser_owner_env(&mut command, session)?;
    command.args(argv)
        .env("AGENT_BROWSER_STREAM_PORT", stream_port.to_string())
        .env("AGENT_BROWSER_ARGS", STEALTH_CHROMIUM_ARGS)
        .env("AGENT_BROWSER_USER_AGENT", stealth_user_agent());
    Ok(command)
}

#[cfg(not(target_os = "windows"))]
fn browser_open_command(bin: &str, session: &str, port: u16) -> Result<std::process::Command, String> {
    let mut cmd = std::process::Command::new(bin);
    set_browser_owner_env(&mut cmd, session)?;
    cmd.args(["open", "about:blank", "--json", "--session", session])
        .env("AGENT_BROWSER_STREAM_PORT", port.to_string())
        .env("AGENT_BROWSER_ARGS", STEALTH_CHROMIUM_ARGS)
        .env("AGENT_BROWSER_USER_AGENT", stealth_user_agent());
    Ok(cmd)
}

/// JavaScript that queries the DOM for all interactive elements.
/// Used as a fallback when the ARIA snapshot returns nothing useful.
pub const DOM_SNAPSHOT_SCRIPT: &str = r###"(() => {
  const sel = "a[href], button, input, select, textarea, [role='button'], [role='link'], [role='tab'], [role='checkbox'], [role='radio'], [role='combobox'], [role='menuitem'], [role='searchbox'], [tabindex]:not([tabindex='-1'])";
  const els = document.querySelectorAll(sel);
  const results = [];
  const seen = new Set();
  for (const el of els) {
    if (el.offsetParent === null && el.tagName !== "INPUT" && el.getAttribute("type") !== "hidden") continue;
    try { if (getComputedStyle(el).display === "none" || getComputedStyle(el).visibility === "hidden") continue; } catch(e) { continue; }
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || tag;
    const text = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.getAttribute("value") || el.getAttribute("title") || "").substring(0, 80).trim().replace(/\s+/g, " ");
    let selector = "";
    if (el.id) selector = "#" + el.id;
    else if (el.getAttribute("name")) selector = tag + "[name='" + el.getAttribute("name") + "']";
    else if (el.getAttribute("aria-label")) selector = tag + "[aria-label='" + el.getAttribute("aria-label") + "']";
    else if (tag === "a" && el.getAttribute("href")) {
      const href = el.getAttribute("href");
      if (href.length < 60) selector = "a[href='" + href + "']";
    }
    if (!selector) {
      let cur = el; const parts = [];
      while (cur && cur !== document.body && cur !== document.documentElement) {
        let seg = cur.tagName.toLowerCase();
        const parent = cur.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
          if (siblings.length > 1) seg += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
        }
        parts.unshift(seg);
        cur = parent;
        if (parts.length > 4) break;
      }
      selector = parts.join(" > ");
    }
    const key = role + "|" + text + "|" + selector;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = text ? "- [" + role + "] \"" + text + "\" \u2192 " + selector : "- [" + role + "] " + selector;
    results.push(entry);
  }
  return results.length > 0 ? results.join("\n") : "(no elements found)";
})()"###;

fn needs_dom_fallback(stdout: &str) -> bool {
    let trimmed = stdout.trim();
    trimmed.contains("(no interactive elements)")
        || trimmed == "- document"
        || trimmed.is_empty()
        || trimmed == "(empty)"
}

fn extract_eval_result(stdout: &str) -> String {
    // agent-browser eval returns JSON: {"success":true,"data":{"result":"...","origin":"..."}}
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(stdout) {
        if let Some(result) = json.pointer("/data/result").and_then(|v| v.as_str()) {
            return result.to_string();
        }
    }
    // Native binary may wrap eval string results in quotes — strip them
    let trimmed = stdout.trim();
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() > 1 {
        // Unescape the JSON string
        if let Ok(serde_json::Value::String(s)) = serde_json::from_str::<serde_json::Value>(trimmed) {
            return s;
        }
    }
    trimmed.to_string()
}

/// Resolve only Codemux's authenticated native sidecar. The packaged sibling
/// binary and the staged development binary must report the patched version;
/// PATH and package-runner installations are never used for managed sessions.
fn resolve_binary() -> Result<String, String> {
    static BINARY: OnceLock<String> = OnceLock::new();
    resolve_cached_browser_binary(&BINARY, resolve_binary_uncached)
}

fn resolve_cached_browser_binary(
    cache: &OnceLock<String>,
    resolve: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    if let Some(binary) = cache.get() {
        return Ok(binary.clone());
    }
    // An absent or outdated sidecar may be installed while the app is open.
    // Cache only paths that passed the native version check.
    let binary = resolve()?;
    Ok(cache.get_or_init(|| binary).clone())
}

fn resolve_binary_uncached() -> Result<String, String> {
    let exe = std::env::current_exe().ok();
    #[cfg(debug_assertions)]
    let dev_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent();
    #[cfg(not(debug_assertions))]
    let dev_root: Option<&std::path::Path> = None;
    let candidates = native_binary_candidates(exe.as_deref().and_then(std::path::Path::parent), dev_root, bundled_browser_binary_name());
    resolve_verified_candidate(&candidates)
}

fn bundled_browser_binary_name() -> &'static str {
    if cfg!(windows) { "agent-browser.exe" } else { "agent-browser" }
}

fn native_binary_candidates(
    exe_dir: Option<&std::path::Path>,
    dev_root: Option<&std::path::Path>,
    sidecar_name: &str,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = exe_dir {
        candidates.push(dir.join(sidecar_name));
    }
    if let Some(root) = dev_root {
        let target = {
            if cfg!(all(target_os = "linux", target_arch = "x86_64")) { "x86_64-unknown-linux-gnu" }
            else if cfg!(all(target_os = "linux", target_arch = "aarch64")) { "aarch64-unknown-linux-gnu" }
            else if cfg!(all(target_os = "macos", target_arch = "x86_64")) { "x86_64-apple-darwin" }
            else if cfg!(all(target_os = "macos", target_arch = "aarch64")) { "aarch64-apple-darwin" }
            else if cfg!(all(target_os = "windows", target_arch = "x86_64")) { "x86_64-pc-windows-msvc" }
            else { "unsupported" }
        };
        let suffix = if cfg!(windows) { ".exe" } else { "" };
        candidates.push(root.join(format!("src-tauri/binaries/agent-browser-{target}{suffix}")));
    }
    candidates
}

fn resolve_verified_candidate(candidates: &[PathBuf]) -> Result<String, String> {
    for candidate in candidates {
        let Ok(meta) = std::fs::symlink_metadata(candidate) else { continue };
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        if native_browser_version(candidate, PROC_CONTROL_TIMEOUT)
            .is_some_and(|version| version.to_string() == PATCHED_BROWSER_VERSION) {
            return Ok(candidate.to_string_lossy().into_owned());
        }
    }
    Err("Codemux's authenticated browser sidecar is unavailable; rebuild or reinstall it".into())
}

fn native_browser_version(path: &std::path::Path, timeout: Duration) -> Option<semver::Version> {
    let mut command = std::process::Command::new(path);
    command.arg("--version");
    let output = output_capture_with_timeout(command, timeout).ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .find_map(|word| semver::Version::parse(word.trim_start_matches('v')).ok())
}

#[cfg(target_os = "windows")]
fn native_browser_program(bin: &str) -> std::io::Result<String> {
    let program = bin.trim();
    if !program.to_ascii_lowercase().ends_with(".exe") {
        return Err(std::io::Error::other("A native agent-browser binary is required for verified Windows control"));
    }
    Ok(program.to_owned())
}

#[cfg(target_os = "windows")]
fn relay_cli_argv(argv: &[String], session: &str, alias: &str) -> std::io::Result<Vec<String>> {
    let mut cli_argv = argv.to_vec();
    let session_arg = cli_argv.iter().enumerate().rposition(|(index, arg)| {
        arg == "--session" && cli_argv.get(index + 1).is_some_and(|value| value == session)
    }).ok_or_else(|| std::io::Error::other("Browser CLI command has no session argument"))?;
    cli_argv[session_arg + 1] = alias.to_owned();
    Ok(cli_argv)
}

/// Locate a Chromium-based browser executable on Windows. agent-browser
/// auto-detects "system Chrome" but doesn't probe Brave / Edge / per-user
/// Chrome installs — and codemux on Windows can't ship its own Chromium
/// without a 150 MB download per machine. This helper makes the common
/// case (user has Brave/Chrome/Edge already installed) Just Work without
/// `agent-browser install` being a setup gotcha.
///
/// Order: Brave, Chrome (system + per-user), Edge. Edge always exists on
/// Windows 10+, so it's the safety net — if everything else is missing
/// the user still gets a working browser pane out of the box.
///
/// Override: respects `CODEMUX_BROWSER_EXECUTABLE` env var if set, so
/// power users can point at a custom build (Vivaldi, Chromium nightly,
/// portable installs, etc.) without editing settings.
#[cfg(target_os = "windows")]
fn find_chromium_browser_path() -> Option<String> {
    use std::path::PathBuf;

    if let Ok(custom) = std::env::var("CODEMUX_BROWSER_EXECUTABLE") {
        let path = PathBuf::from(&custom);
        if path.exists() {
            return Some(custom);
        }
    }

    let local_appdata = std::env::var("LOCALAPPDATA").ok();
    let program_files =
        std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
    let program_files_x86 = std::env::var("ProgramFiles(x86)")
        .unwrap_or_else(|_| "C:\\Program Files (x86)".into());

    let mut candidates: Vec<PathBuf> = Vec::new();

    // Brave (per-user first — that's where the .exe Installer puts it for
    // a single-user install; Brave's own default).
    if let Some(ref local) = local_appdata {
        candidates.push(
            format!("{local}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe").into(),
        );
    }
    candidates.push(
        format!("{program_files}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe").into(),
    );

    // Google Chrome.
    candidates.push(format!("{program_files}\\Google\\Chrome\\Application\\chrome.exe").into());
    candidates
        .push(format!("{program_files_x86}\\Google\\Chrome\\Application\\chrome.exe").into());
    if let Some(ref local) = local_appdata {
        candidates.push(format!("{local}\\Google\\Chrome\\Application\\chrome.exe").into());
    }

    // Microsoft Edge — preinstalled on every Windows 10+ install. Last
    // resort but guaranteed to exist if all else fails.
    candidates
        .push(format!("{program_files_x86}\\Microsoft\\Edge\\Application\\msedge.exe").into());
    candidates.push(format!("{program_files}\\Microsoft\\Edge\\Application\\msedge.exe").into());

    candidates
        .into_iter()
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned())
}

/// Build the `--executable-path <path>` arg pair to splice into an
/// agent-browser argv when launching a session, or an empty Vec if
/// auto-detection found nothing (in which case agent-browser will run
/// its own probe and emit the "Chrome not found" error to surface the
/// gap to the user). Windows-only because the override is only needed
/// where agent-browser's own probe misses common installs.
#[cfg(target_os = "windows")]
fn windows_executable_path_args() -> Vec<String> {
    match find_chromium_browser_path() {
        Some(path) => vec!["--executable-path".into(), path],
        None => Vec::new(),
    }
}

/// Resolve the JSON params passed to a `viewport` action into a concrete
/// `ViewportSpec`. Accepts (in priority order):
///
/// 1. `preset` — a named entry from `browser_viewport::PRESETS` or the
///    literal `"reset"`. Highest priority because it's what the CLI and
///    MCP tool send; explicit width/height/scale beneath are only used
///    as fallbacks for legacy callers (e.g. `BrowserPane.tsx`'s
///    `ResizeObserver` that auto-syncs the pane size on every resize).
/// 2. `width` + `height` (+ optional `scale` for DPR). This is the
///    pre-preset shape the frontend already emits, so it stays a
///    first-class input. Missing fields fall back to 1280×720×1.0.
///
/// An unknown preset name falls through to the (1280, 720, 1.0)
/// fallback because the calling layer (CLI / MCP) is expected to have
/// already validated the input via `browser_viewport::parse_spec`. The
/// fallback prevents a typo from breaking the live browser pane.
fn resolve_viewport_params(params: &serde_json::Value) -> crate::browser_viewport::ViewportSpec {
    // Preset path (CLI / MCP path).
    if let Some(name) = params.get("preset").and_then(|v| v.as_str()) {
        let dpr_override = params.get("scale").and_then(|v| v.as_f64());
        if let Ok(spec) = crate::browser_viewport::parse_spec(name, dpr_override) {
            return spec;
        }
        // Fall through to width/height path on unknown preset — see doc
        // comment for the rationale.
    }

    let width = params.get("width").and_then(|v| v.as_u64()).unwrap_or(1280) as u32;
    let height = params.get("height").and_then(|v| v.as_u64()).unwrap_or(720) as u32;
    let dpr = params.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0);
    crate::browser_viewport::ViewportSpec::new(width, height, dpr)
}

/// Format a device-pixel-ratio float for the `agent-browser set viewport
/// W H [scale]` CLI argument. Trims trailing zeros so `2.0` becomes
/// `"2"` (cleaner shell echo, smaller argv) but preserves precision when
/// users pass odd values like `1.5`.
fn format_dpr(dpr: f64) -> String {
    if (dpr - dpr.round()).abs() < f64::EPSILON {
        format!("{}", dpr as u64)
    } else {
        // Two decimal places is more than enough — DPR > 3.0 is
        // already exotic and nobody cares about the third decimal.
        format!("{dpr:.2}")
    }
}

/// Read an action operand that agent-browser takes as a bare argument. The
/// CLI scans its whole command line for options, so an operand may never look
/// like one. Selectors, element refs, and URLs never start with `-`.
fn browser_operand(
    params: &serde_json::Value,
    key: &str,
    default: &str,
) -> Result<String, String> {
    let value = params.get(key).and_then(|v| v.as_str()).unwrap_or(default);
    if value.starts_with('-') {
        return Err(format!("Browser {key} cannot start with '-'"));
    }
    Ok(value.to_string())
}

/// Build browser actions as arguments so session names, page content, and
/// executable paths never pass through a shell. Direct execution also lets
/// Unix distinguish an exec failure from a launcher that actually ran.
///
/// Free text (a value to fill, text to type, a script) is data, never an
/// option: it goes after the `--` marker where the command accepts one.
fn build_agent_browser_argv_groups(
    session: &str,
    action: &str,
    params: &serde_json::Value,
) -> Result<Vec<Vec<String>>, String> {
    validate_session_name(session)?;
    let s = session.to_string();
    let groups: Vec<Vec<String>> = match action {
        "close" => vec![vec!["close".into(), "--json".into(), "--session".into(), s]],
        "open_url" | "open" => {
            let url = browser_operand(params, "url", "about:blank")?;
            // `--executable-path` is a TOP-LEVEL agent-browser flag, so it
            // must precede the subcommand (`open`). Putting it after
            // `open` makes clap reject the argv as an unknown flag for
            // the `open` subcommand and the binary exits silently —
            // exactly the "no log activity, browser never loads" mode
            // the user hit.
            #[cfg(windows)]
            let mut open_argv: Vec<String> = windows_executable_path_args();
            #[cfg(not(windows))]
            let mut open_argv: Vec<String> = Vec::new();
            open_argv.extend(["open".into(), url, "--session".into(), s.clone()]);
            // agent-browser open already waits for load. A second wait
            // subscribes after that event and can stall until its timeout.
            vec![open_argv]
        }
        "screenshot" => vec![vec!["screenshot".into(), "--session".into(), s]],
        "snapshot" | "accessibility_snapshot" => vec![vec![
            "snapshot".into(),
            "-i".into(),
            "--session".into(),
            s,
        ]],
        "click" => {
            let selector = browser_operand(params, "selector", "body")?;
            vec![vec!["click".into(), selector, "--session".into(), s]]
        }
        "fill" => {
            let selector = browser_operand(params, "selector", "body")?;
            let value = params
                .get("value")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            vec![vec![
                "fill".into(),
                "--session".into(),
                s,
                selector,
                "--".into(),
                value,
            ]]
        }
        "type_text" => {
            let text = params
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            vec![vec![
                "type".into(),
                "--session".into(),
                s,
                "body".into(),
                "--".into(),
                text,
            ]]
        }
        "console_logs" | "console" => vec![vec!["console".into(), "--session".into(), s]],
        "evaluate" | "eval" => {
            let mut script = params
                .get("script")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            // `eval` has no `--` marker. Leading whitespace keeps a script
            // that starts with `-` from matching an option; it is the same
            // script to JavaScript.
            if script.starts_with('-') {
                script.insert(0, ' ');
            }
            vec![vec!["eval".into(), script, "--session".into(), s]]
        }
        "back" => vec![vec!["back".into(), "--session".into(), s]],
        "forward" => vec![vec!["forward".into(), "--session".into(), s]],
        "reload" => vec![vec!["reload".into(), "--session".into(), s]],
        "viewport" => {
            let spec = resolve_viewport_params(params);
            let mut argv = vec![
                "set".into(),
                "viewport".into(),
                spec.width.to_string(),
                spec.height.to_string(),
            ];
            // Only pass the scale argument when it differs from 1.0 so
            // legacy callers that didn't set DPR keep producing the same
            // exact `set viewport W H` argv. agent-browser treats a
            // missing 3rd arg as 1.0 anyway, so this is a pure
            // backwards-compat preservation.
            if (spec.dpr - 1.0).abs() > f64::EPSILON {
                argv.push(format_dpr(spec.dpr));
            }
            argv.push("--session".into());
            argv.push(s);
            vec![argv]
        }
        "get_styles" => {
            let selector = browser_operand(params, "selector", "body")?;
            vec![vec![
                "get".into(),
                "styles".into(),
                selector,
                "--json".into(),
                "--session".into(),
                s,
            ]]
        }
        "wait" => {
            let selector = browser_operand(params, "selector", "")?;
            let text = match params.get("text").and_then(|v| v.as_str()) {
                Some(_) => Some(browser_operand(params, "text", "")?),
                None => None,
            };
            if let Some(text) = text {
                vec![vec![
                    "wait".into(),
                    "--text".into(),
                    text,
                    "--session".into(),
                    s,
                ]]
            } else {
                vec![vec!["wait".into(), selector, "--session".into(), s]]
            }
        }
        "get_text" => {
            let selector = browser_operand(params, "selector", "body")?;
            vec![vec![
                "get".into(),
                "text".into(),
                selector,
                "--session".into(),
                s,
            ]]
        }
        "get_box" => {
            let selector = browser_operand(params, "selector", "body")?;
            vec![vec![
                "get".into(),
                "box".into(),
                selector,
                "--json".into(),
                "--session".into(),
                s,
            ]]
        }
        _ => return Err(format!("Unknown action: {}", action)),
    };
    Ok(groups)
}

#[cfg(target_os = "windows")]
static BROWSER_DAEMON_START_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(target_os = "windows")]
struct NativeBrowserLaunchFailure {
    error: std::io::Error,
    // True only while this call might still have a live daemon or publish a
    // daemon PID after returning; a reaped direct daemon has no such path.
    may_have_launched: bool,
}

#[cfg(target_os = "windows")]
#[derive(Debug)]
struct NativeBrowserCommandOutput {
    output: std::process::Output,
    may_have_launched: bool,
}

#[cfg(target_os = "windows")]
fn browser_daemon_exit_confirmed(
    record: &BrowserPidRecord,
    retained: Option<&std::os::windows::io::OwnedHandle>,
) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    if let Some(handle) = retained {
        return unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } == WAIT_OBJECT_0;
    }
    process_exit_confirmed(record.pid)
        || process_start_time(record.pid).is_some_and(|start| start != record.start_time)
}

#[cfg(target_os = "windows")]
impl NativeBrowserLaunchFailure {
    fn before_launch(error: std::io::Error) -> Self {
        Self { error, may_have_launched: false }
    }

    fn after_launch(error: std::io::Error) -> Self {
        Self { error, may_have_launched: true }
    }

    fn confirmed_stopped(error: std::io::Error) -> Self {
        Self { error, may_have_launched: false }
    }
}

#[cfg(target_os = "windows")]
fn ensure_owned_browser_daemon(bin: &str, session: &str, stream_port: u16, timeout: Duration) -> std::io::Result<(BrowserPidRecord, bool)> {
    ensure_owned_browser_daemon_with_status(bin, session, stream_port, timeout)
        .map_err(|failure| failure.error)
}

#[cfg(target_os = "windows")]
fn ensure_owned_browser_daemon_with_status(
    bin: &str,
    session: &str,
    stream_port: u16,
    timeout: Duration,
) -> Result<(BrowserPidRecord, bool), NativeBrowserLaunchFailure> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // Serialize the missing-PID check and direct spawn across callers. A
    // second daemon for the same session would race on both lock files. The
    // lock wait consumes the caller's startup budget just like readiness.
    let started = Instant::now();
    let _start_guard = loop {
        if started.elapsed() >= timeout {
            return Err(NativeBrowserLaunchFailure::before_launch(std::io::Error::new(
                std::io::ErrorKind::TimedOut, "Browser daemon startup timed out",
            )));
        }
        match BROWSER_DAEMON_START_LOCK.try_lock() {
            Ok(guard) => break guard,
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err(NativeBrowserLaunchFailure::before_launch(std::io::Error::other(
                    "Browser daemon start lock was poisoned",
                )));
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                std::thread::sleep(Duration::from_millis(10).min(timeout.saturating_sub(started.elapsed())));
            }
        }
    };
    require_owned_browser_session(session)
        .map_err(std::io::Error::other)
        .map_err(NativeBrowserLaunchFailure::before_launch)?;
    stop_previous_app_browser_daemon(session, bin)
        .map_err(std::io::Error::other)
        .map_err(NativeBrowserLaunchFailure::before_launch)?;
    let existing_pid = read_agent_browser_daemon_pid(session);
    let classify_pre_spawn = |error| NativeBrowserLaunchFailure {
        error,
        may_have_launched: existing_pid.is_some(),
    };
    let program = native_browser_program(bin).map_err(classify_pre_spawn)?;
    let expected_version = native_browser_version(
        std::path::Path::new(&program),
        timeout.saturating_sub(started.elapsed()).min(PROC_CONTROL_TIMEOUT),
    )
    .filter(|version| version.to_string() == PATCHED_BROWSER_VERSION)
    .ok_or_else(|| classify_pre_spawn(std::io::Error::other("Cannot verify browser CLI version")))?;
    if let Some(pid) = existing_pid {
        let record = owned_browser_pid(session, pid)
            .ok_or_else(|| NativeBrowserLaunchFailure::after_launch(
                std::io::Error::other("Browser daemon identity changed"),
            ))?;
        let dir = run_dir_for_session(session)
            .ok_or_else(|| NativeBrowserLaunchFailure::after_launch(
                std::io::Error::other("Cannot prepare private browser control directory"),
            ))?;
        if browser_daemon_version(session, &dir).as_ref() == Some(&expected_version) {
            return Ok((record, false));
        }
        // A v0.24 daemon still has an unprotected stream endpoint. Terminate
        // only its verified process before starting the secure native daemon.
        stop_owned_browser_daemon(session, &record, bin);
        if pid_alive(pid) {
            return Err(NativeBrowserLaunchFailure::after_launch(
                std::io::Error::other("Could not stop outdated browser daemon"),
            ));
        }
    }

    // Starting daemon mode directly lets the verified relay send the first
    // `open` command only after the daemon is ready and identified.
    let mut cmd = std::process::Command::new(program);
    set_browser_owner_env(&mut cmd, session)
        .map_err(std::io::Error::other)
        .map_err(classify_pre_spawn)?;
    cmd.env("AGENT_BROWSER_DAEMON", "1")
        .env("AGENT_BROWSER_SESSION", session)
        .env("AGENT_BROWSER_STREAM_PORT", stream_port.to_string())
        .env("AGENT_BROWSER_ARGS", STEALTH_CHROMIUM_ARGS)
        .env("AGENT_BROWSER_USER_AGENT", stealth_user_agent())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    if let Some(path) = find_chromium_browser_path() {
        cmd.env("AGENT_BROWSER_EXECUTABLE_PATH", path);
    }
    if let Some(log) = session_log_path(session).as_deref().and_then(open_session_log) {
        cmd.stderr(log);
    } else {
        cmd.stderr(std::process::Stdio::null());
    }
    let mut child = cmd.spawn().map_err(classify_pre_spawn)?;
    loop {
        if let Some(pid) = read_agent_browser_daemon_pid(session) {
            if pid == child.id() {
                if let Some(record) = owned_browser_pid(session, pid) {
                    if connect_verified_browser_control(session, &record).is_ok() {
                        return Ok((record, true));
                    }
                }
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                if let Some(dir) = run_dir_for_session(session) {
                    cleanup_stale_browser_lock_files_in(&dir, session, child.id());
                }
                // AGENT_BROWSER_DAEMON runs in this direct child. try_wait
                // reaped it, so no daemon can publish a PID after this call.
                return Err(NativeBrowserLaunchFailure::confirmed_stopped(std::io::Error::other(
                    format!("Browser daemon exited before control startup: {status}"),
                )));
            }
            Ok(None) => {}
            Err(error) => {
                let pid = child.id();
                let _ = child.kill();
                let reaped = child.wait().is_ok();
                if let Some(dir) = run_dir_for_session(session) {
                    cleanup_stale_browser_lock_files_in(&dir, session, pid);
                }
                return Err(if reaped {
                    NativeBrowserLaunchFailure::confirmed_stopped(error)
                } else {
                    NativeBrowserLaunchFailure::after_launch(error)
                });
            }
        }
        if started.elapsed() >= timeout {
            let pid = child.id();
            let _ = child.kill();
            let reaped = child.wait().is_ok();
            if let Some(dir) = run_dir_for_session(session) {
                cleanup_stale_browser_lock_files_in(&dir, session, pid);
            }
            let error = std::io::Error::new(
                std::io::ErrorKind::TimedOut, "Browser daemon control startup timed out",
            );
            return Err(if reaped {
                NativeBrowserLaunchFailure::confirmed_stopped(error)
            } else {
                NativeBrowserLaunchFailure::after_launch(error)
            });
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Run the CLI against a private relay. The CLI resolves its control port a
/// second time when it sends a command, so a listener check made before
/// spawning it cannot authorize the connection it actually uses.
#[cfg(target_os = "windows")]
fn run_agent_browser_native(
    bin: &str,
    argv: &[String],
    session: &str,
    stream_port: u16,
    discard_stderr: bool,
    timeout: Duration,
) -> std::io::Result<std::process::Output> {
    run_agent_browser_native_with_status(bin, argv, session, stream_port, discard_stderr, timeout)
        .map(|result| result.output)
        .map_err(|failure| failure.error)
}

#[cfg(target_os = "windows")]
fn run_agent_browser_native_with_status(
    bin: &str,
    argv: &[String],
    session: &str,
    stream_port: u16,
    discard_stderr: bool,
    timeout: Duration,
) -> Result<NativeBrowserCommandOutput, NativeBrowserLaunchFailure> {
    run_agent_browser_native_with_status_expected(
        bin, argv, session, stream_port, discard_stderr, timeout, None,
    )
}

#[cfg(target_os = "windows")]
fn run_agent_browser_native_with_status_expected(
    bin: &str,
    argv: &[String],
    session: &str,
    stream_port: u16,
    discard_stderr: bool,
    timeout: Duration,
    expected_identity: Option<BrowserStreamIdentity>,
) -> Result<NativeBrowserCommandOutput, NativeBrowserLaunchFailure> {
    let started = Instant::now();
    let (record, started_here) = ensure_owned_browser_daemon_with_status(bin, session, stream_port, timeout)?;
    // Retain the verified process handle across command teardown so an exit
    // check cannot accidentally observe a later occupant of the numeric PID.
    let retained = open_verified_browser_handle(&record, session);
    track_browser_daemon_before_command(session, bin, &record, started_here)
        .map_err(|error| NativeBrowserLaunchFailure {
            error,
            may_have_launched: !browser_daemon_exit_confirmed(&record, retained.as_ref()),
        })?;
    // The first preset open must not silently move to a daemon that replaced
    // the one verified by the manager before dispatch. The relay below pins
    // CLI bytes to this checked record even if it exits a moment later.
    require_preset_dispatch_record(expected_identity, stream_port, &record)
        .map_err(|error| NativeBrowserLaunchFailure {
            error,
            may_have_launched: !browser_daemon_exit_confirmed(&record, retained.as_ref()),
        })?;
    let remaining = timeout.saturating_sub(started.elapsed());
    let result = run_agent_browser_native_with_record(
        bin,
        argv,
        session,
        stream_port,
        discard_stderr,
        remaining,
        record.clone(),
        None,
    );
    finish_browser_command_with_status(result, session, bin, &record, started_here, retained.as_ref())
}

#[cfg(target_os = "windows")]
fn finish_browser_command_with_status(
    result: std::io::Result<std::process::Output>,
    session: &str,
    bin: &str,
    record: &BrowserPidRecord,
    started_here: bool,
    retained: Option<&std::os::windows::io::OwnedHandle>,
) -> Result<NativeBrowserCommandOutput, NativeBrowserLaunchFailure> {
    let result = finish_browser_command(result, session, bin, record, started_here);
    let may_have_launched = !browser_daemon_exit_confirmed(record, retained);
    result
        .map(|output| NativeBrowserCommandOutput { output, may_have_launched })
        .map_err(|error| NativeBrowserLaunchFailure { error, may_have_launched })
}

#[cfg(windows)]
fn track_browser_daemon_before_command(
    session: &str,
    bin: &str,
    record: &BrowserPidRecord,
    started_here: bool,
) -> std::io::Result<()> {
    if record.token == browser_owner_token() {
        if let Err(error) = write_session_pid(session, record) {
            if started_here {
                stop_owned_browser_daemon(session, record, bin);
            }
            return Err(error);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn finish_browser_command(
    result: std::io::Result<std::process::Output>,
    session: &str,
    bin: &str,
    record: &BrowserPidRecord,
    started_here: bool,
) -> std::io::Result<std::process::Output> {
    if started_here && result.as_ref().map_or(true, |output| !output.status.success()) {
        stop_owned_browser_daemon(session, record, bin);
    }
    result
}

#[cfg(target_os = "windows")]
fn run_agent_browser_native_with_record(
    bin: &str,
    argv: &[String],
    session: &str,
    stream_port: u16,
    discard_stderr: bool,
    remaining: Duration,
    record: BrowserPidRecord,
    screenshot_dispatch_deadline: Option<Instant>,
) -> std::io::Result<std::process::Output> {
    if remaining.is_zero() {
        return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "Browser command startup timed out"));
    }
    let mut relay = VerifiedBrowserRelay::new(bin, session, record, remaining, screenshot_dispatch_deadline)?;
    let result = run_agent_browser_native_raw(bin, argv, session, stream_port, discard_stderr, remaining,
        screenshot_dispatch_deadline, &mut relay);
    if relay.approval_send_state.load(Ordering::Acquire) == RELAY_APPROVAL_EXPIRED_BEFORE_SEND {
        return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, BrowserApprovalDispatchExpired));
    }
    result
}

#[cfg(target_os = "windows")]
#[derive(Debug)]
struct BrowserApprovalDispatchExpired;

#[cfg(target_os = "windows")]
impl std::fmt::Display for BrowserApprovalDispatchExpired {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Browser screenshot approval exceeded the request deadline before dispatch")
    }
}

#[cfg(target_os = "windows")]
impl std::error::Error for BrowserApprovalDispatchExpired {}

#[cfg(target_os = "windows")]
const RELAY_APPROVAL_NOT_SENT: u8 = 0;
#[cfg(target_os = "windows")]
const RELAY_APPROVAL_WRITE_ATTEMPTED: u8 = 1;
#[cfg(target_os = "windows")]
const RELAY_APPROVAL_EXPIRED_BEFORE_SEND: u8 = 2;

#[cfg(target_os = "windows")]
fn expire_relay_approval_before_send(state: &std::sync::atomic::AtomicU8) -> std::io::Error {
    match state.compare_exchange(RELAY_APPROVAL_NOT_SENT, RELAY_APPROVAL_EXPIRED_BEFORE_SEND,
        Ordering::AcqRel, Ordering::Acquire) {
        Ok(_) | Err(RELAY_APPROVAL_EXPIRED_BEFORE_SEND) =>
            std::io::Error::new(std::io::ErrorKind::TimedOut, BrowserApprovalDispatchExpired),
        Err(_) => std::io::Error::new(std::io::ErrorKind::TimedOut,
            "Browser approval deadline elapsed after an upstream write may have begun"),
    }
}

/// Spawn the native CLI using the relay's private control directory.
#[cfg(target_os = "windows")]
fn run_agent_browser_native_raw(
    bin: &str,
    argv: &[String],
    session: &str,
    stream_port: u16,
    discard_stderr: bool,
    timeout: Duration,
    screenshot_dispatch_deadline: Option<Instant>,
    relay: &mut VerifiedBrowserRelay,
) -> std::io::Result<std::process::Output> {
    let program = native_browser_program(bin)?;
    let mut cmd = std::process::Command::new(&program);
    let cli_argv = relay_cli_argv(argv, session, &relay.cli_session)?;
    for a in &cli_argv {
        cmd.arg(a);
    }
    set_browser_owner_env(&mut cmd, session).map_err(std::io::Error::other)?;
    cmd.env("AGENT_BROWSER_SOCKET_DIR", &relay.directory.path);
    cmd.env("AGENT_BROWSER_STREAM_PORT", stream_port.to_string())
        .env("AGENT_BROWSER_ARGS", STEALTH_CHROMIUM_ARGS)
        .env("AGENT_BROWSER_USER_AGENT", stealth_user_agent())
        .env_remove("AGENT_BROWSER_DAEMON")
        .env_remove("AGENT_BROWSER_DEBUG");
    cmd.stdout(std::process::Stdio::piped());
    if discard_stderr {
        cmd.stderr(std::process::Stdio::null());
    } else {
        cmd.stderr(std::process::Stdio::piped());
    }
    if screenshot_dispatch_deadline.is_some_and(|latest| Instant::now() >= latest) {
        return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, BrowserApprovalDispatchExpired));
    }
    // Hard timeout + kill so a wedged agent-browser.exe can't block the
    // calling task forever (issue #96).
    spawn_wait_collect_with_child(cmd, timeout, |child| relay.register_cli(child))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum BrowserOpenOutcome {
    Completed,
    ConfirmationPending(BrowserConfirmationDetails),
}

fn stream_open_outcome(output: &std::process::Output) -> Result<BrowserOpenOutcome, String> {
    if !output.status.success() {
        return Err(format!("Browser stream open failed with status {}", output.status));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    if let Some(details) = browser_confirmation_details(&stdout) {
        return Ok(BrowserOpenOutcome::ConfirmationPending(details));
    }
    if !browser_action_completed(true, &stdout) {
        return Err(format!("Browser stream open reported failure: {stdout}"));
    }
    Ok(BrowserOpenOutcome::Completed)
}

#[cfg(windows)]
fn require_successful_browser_stream_open(
    result: std::io::Result<std::process::Output>,
    log_file: Option<std::fs::File>,
) -> Result<BrowserOpenOutcome, String> {
    use std::io::Write;

    let output = result.map_err(|error| format!("Browser stream open failed: {error}"))?;
    if let Some(mut log) = log_file {
        let _ = log.write_all(&output.stderr);
    }
    stream_open_outcome(&output)
}

#[cfg(not(windows))]
fn require_successful_browser_stream_open_status(
    result: std::io::Result<std::process::Output>,
) -> Result<BrowserOpenOutcome, String> {
    let output = result.map_err(|error| format!("Browser stream open failed: {error}"))?;
    stream_open_outcome(&output)
}

#[cfg(windows)]
fn finish_browser_stream_open(
    result: std::io::Result<std::process::Output>,
    log_file: Option<std::fs::File>,
    session: &str,
    bin: &str,
    record: &BrowserPidRecord,
    started_here: bool,
) -> Result<BrowserOpenOutcome, String> {
    let result = require_successful_browser_stream_open(result, log_file);
    if result.is_err() && started_here {
        stop_owned_browser_daemon(session, record, bin);
    }
    result
}

#[cfg(windows)]
fn connect_verified_browser_control(
    session: &str,
    record: &BrowserPidRecord,
) -> std::io::Result<(std::net::TcpStream, std::os::windows::io::OwnedHandle)> {
    let process = open_verified_browser_handle(record, session)
        .ok_or_else(|| std::io::Error::other("Browser daemon identity changed"))?;
    let dir = run_dir_for_session(session).ok_or_else(|| std::io::Error::other("Cannot prepare private browser control directory"))?;
    let port = browser_control_port(session, &dir)
        .ok_or_else(|| std::io::Error::other("Browser control port is missing or invalid"))?;
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let stream = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(500))?;
    if !connected_control_peer_owned_by_pid(&stream, record.pid) {
        return Err(std::io::Error::other("Browser control connection belongs to another process"));
    }
    Ok((stream, process))
}

/// Query the server side of this established TCP connection. Checking its
/// listener before connect would authorize a different peer after a restart.
#[cfg(windows)]
fn connected_control_peer_owned_by_pid(stream: &std::net::TcpStream, pid: u32) -> bool {
    connected_tcp_peer_pid(stream) == Some(pid)
}

#[cfg(windows)]
fn connected_tcp_peer_pid(stream: &std::net::TcpStream) -> Option<u32> {
    connected_tcp_peer_pid_for_addrs(stream.local_addr().ok()?, stream.peer_addr().ok()?)
}

#[cfg(windows)]
fn connected_tcp_peer_pid_for_addrs(
    local: std::net::SocketAddr,
    peer: std::net::SocketAddr,
) -> Option<u32> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCP_STATE_ESTAB, TCP_TABLE_OWNER_PID_CONNECTIONS,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;

    let (std::net::SocketAddr::V4(peer), std::net::SocketAddr::V4(local)) =
        (peer, local)
    else {
        return None;
    };
    let row_matches = |row: MIB_TCPROW_OWNER_PID| {
        row.dwState == MIB_TCP_STATE_ESTAB as u32
            && row.dwLocalAddr == u32::from_ne_bytes(peer.ip().octets())
            && u16::from_be(row.dwLocalPort as u16) == peer.port()
            && row.dwRemoteAddr == u32::from_ne_bytes(local.ip().octets())
            && u16::from_be(row.dwRemotePort as u16) == local.port()
    };

    for _ in 0..3 {
        let mut size = 0u32;
        unsafe {
            GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, u32::from(AF_INET), TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
        }
        if size < std::mem::size_of::<u32>() as u32 {
            return None;
        }
        let mut table = vec![0u8; size as usize];
        let status = unsafe {
            GetExtendedTcpTable(table.as_mut_ptr().cast(), &mut size, 0, u32::from(AF_INET), TCP_TABLE_OWNER_PID_CONNECTIONS, 0)
        };
        if status == 0 && table.len() >= std::mem::size_of::<u32>() {
            let entries = unsafe { std::ptr::read_unaligned(table.as_ptr().cast::<u32>()) } as usize;
            let row_size = std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
            let available = (table.len() - std::mem::size_of::<u32>()) / row_size;
            for index in 0..entries.min(available) {
                let row = unsafe {
                    std::ptr::read_unaligned(table.as_ptr().add(4 + index * row_size).cast::<MIB_TCPROW_OWNER_PID>())
                };
                if row_matches(row) {
                    return Some(row.dwOwningPid);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    None
}

#[cfg(windows)]
struct RelayDirectory {
    path: PathBuf,
    port_file: PathBuf,
    version_file: PathBuf,
    config_file: PathBuf,
    lock_file: PathBuf,
}

#[cfg(windows)]
impl Drop for RelayDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.lock_file);
        let _ = std::fs::remove_file(&self.config_file);
        let _ = std::fs::remove_file(&self.version_file);
        let _ = std::fs::remove_file(&self.port_file);
        let _ = std::fs::remove_dir(&self.path);
    }
}

#[cfg(windows)]
fn write_private_relay_file(path: &std::path::Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;

    let mut file = clack_private_fs::create_new_file(path)?;
    file.write_all(contents)?;
    file.sync_all()?;
    drop(file);
    clack_private_fs::require_private_file(path)?;
    Ok(())
}

#[cfg(windows)]
struct VerifiedBrowserRelay {
    directory: RelayDirectory,
    cli_session: String,
    port: u16,
    _listener_guard: std::net::TcpListener,
    port_guard: Option<std::fs::File>,
    directory_guard: Option<clack_private_fs::PrivateDirectory>,
    expected_cli_pid: std::sync::Arc<std::sync::atomic::AtomicU32>,
    approval_send_state: std::sync::Arc<std::sync::atomic::AtomicU8>,
    _cli_process: Option<std::os::windows::io::OwnedHandle>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

#[cfg(windows)]
fn bind_exclusive_browser_relay_listener(port: u16) -> std::io::Result<std::net::TcpListener> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{setsockopt, SO_EXCLUSIVEADDRUSE, SOL_SOCKET};

    let socket = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::STREAM, Some(socket2::Protocol::TCP))?;
    let enabled = 1i32;
    let status = unsafe {
        setsockopt(
            socket.as_raw_socket() as usize,
            SOL_SOCKET,
            SO_EXCLUSIVEADDRUSE,
            (&enabled as *const i32).cast(),
            std::mem::size_of_val(&enabled) as i32,
        )
    };
    if status != 0 {
        return Err(std::io::Error::last_os_error());
    }
    socket.bind(&socket2::SockAddr::from(std::net::SocketAddr::from(([127, 0, 0, 1], port))))?;
    socket.listen(128)?;
    Ok(socket.into())
}

#[cfg(windows)]
impl VerifiedBrowserRelay {
    fn new(bin: &str, session: &str, record: BrowserPidRecord, timeout: Duration,
        screenshot_dispatch_deadline: Option<Instant>) -> std::io::Result<Self> {
        use std::io::{Read, Write};
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

        let program = native_browser_program(bin)?;
        let version = native_browser_version(std::path::Path::new(&program), timeout.min(PROC_CONTROL_TIMEOUT))
            .filter(|version| version.to_string() == PATCHED_BROWSER_VERSION)
            .ok_or_else(|| std::io::Error::other("Cannot verify browser CLI version for private control relay"))?;
        let base = run_dir_for_session(session).ok_or_else(|| std::io::Error::other("Cannot prepare private browser control directory"))?;
        let cli_session = format!("relay-{}", uuid::Uuid::new_v4().simple());
        let listener = bind_exclusive_browser_relay_listener(0)?;
        let path = base.join(format!("relay-{}", uuid::Uuid::new_v4().simple()));
        clack_private_fs::create_dir(&path)?;
        let directory = RelayDirectory {
            port_file: path.join(format!("{cli_session}.port")),
            version_file: path.join(format!("{cli_session}.version")),
            config_file: path.join(format!("{cli_session}.config")),
            lock_file: path.join(format!("{cli_session}.lock")),
            path,
        };
        let directory_guard = clack_private_fs::require_private_directory(&directory.path)?;
        // Keep the port bound until the CLI has exited even if the worker
        // thread fails. v0.44 uses only the published `.port` file.
        let listener_guard = listener.try_clone()?;
        let port = listener.local_addr()?.port();
        let mut file = clack_private_fs::create_new_file(&directory.port_file)?;
        write!(file, "{port}")?;
        file.sync_all()?;
        drop(file);
        clack_private_fs::require_private_file(&directory.port_file)?;
        // Deny write/delete sharing for the CLI's entire lifetime. A changed
        // valid `.port` file would otherwise redirect its next connection.
        let mut port_guard = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&directory.port_file)?;
        let mut contents = String::new();
        port_guard.read_to_string(&mut contents)?;
        if contents.trim().parse::<u16>() != Ok(port) {
            return Err(std::io::Error::other("Browser relay port file changed during setup"));
        }
        // The CLI checks these sidecars before reusing the relay endpoint.
        // Without them it would try to stop and replace the relay as a daemon.
        write_private_relay_file(&directory.version_file, version.to_string().as_bytes())?;
        write_private_relay_file(&directory.config_file, br#"{"debug":false}"#)?;
        listener.set_nonblocking(true)?;

        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let expected_cli_pid = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let approval_send_state = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(RELAY_APPROVAL_NOT_SENT));
        let worker_stop = stop.clone();
        let worker_cli_pid = expected_cli_pid.clone();
        let worker_send_state = approval_send_state.clone();
        let session = session.to_owned();
        let worker = std::thread::spawn(move || {
            while !worker_stop.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut client, _)) => {
                        let expected_pid = (0..20).find_map(|_| {
                            let pid = worker_cli_pid.load(Ordering::Acquire);
                            if pid != 0 { Some(pid) } else {
                                std::thread::sleep(Duration::from_millis(5));
                                None
                            }
                        });
                        let Some(expected_pid) = expected_pid else { continue };
                        if connected_tcp_peer_pid(&client) != Some(expected_pid) {
                            continue;
                        }
                        let session = session.clone();
                        let record = record.clone();
                        let send_state = worker_send_state.clone();
                        std::thread::spawn(move || {
                            if relay_browser_command(&mut client, &session, &record, expected_pid, timeout,
                                screenshot_dispatch_deadline, &send_state).is_err() {
                                let _ = client.set_write_timeout(Some(Duration::from_secs(1)));
                                let _ = client.write_all(b"{\"success\":false,\"error\":\"Browser control peer verification failed\"}\n");
                            }
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self { directory, cli_session, port, _listener_guard: listener_guard, port_guard: Some(port_guard), directory_guard: Some(directory_guard), expected_cli_pid, approval_send_state, _cli_process: None, stop, worker: Some(worker) })
    }

    fn register_cli(&mut self, child: &std::process::Child) -> std::io::Result<()> {
        use std::os::windows::io::{AsRawHandle, BorrowedHandle};

        // Duplicate the Child's process handle before its wait completes.
        // Keeping this handle in the relay prevents its PID from being reused
        // while the listener is accepting command connections.
        let borrowed = unsafe { BorrowedHandle::borrow_raw(child.as_raw_handle()) };
        let process = borrowed.try_clone_to_owned()?;
        if process_creation_ticks(process.as_raw_handle()).is_none() {
            return Err(std::io::Error::other("Cannot identify browser CLI process"));
        }
        self._cli_process = Some(process);
        self.expected_cli_pid.store(child.id(), Ordering::Release);
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for VerifiedBrowserRelay {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = std::net::TcpStream::connect(("127.0.0.1", self.port));
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        self.port_guard.take();
        self.directory_guard.take();
    }
}

#[cfg(windows)]
fn write_browser_control_with_deadline(
    stream: &mut std::net::TcpStream,
    mut bytes: &[u8],
    deadline: Instant,
) -> std::io::Result<()> {
    use std::io::Write;

    while !bytes.is_empty() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "Browser control write timed out"));
        }
        stream.set_write_timeout(Some(remaining.min(Duration::from_secs(5))))?;
        if Instant::now() >= deadline {
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "Browser control write timed out"));
        }
        let written = stream.write(bytes)?;
        if written == 0 {
            return Err(std::io::Error::from(std::io::ErrorKind::WriteZero));
        }
        bytes = &bytes[written..];
    }
    Ok(())
}

#[cfg(windows)]
fn relay_browser_command(
    client: &mut std::net::TcpStream,
    session: &str,
    record: &BrowserPidRecord,
    expected_cli_pid: u32,
    timeout: Duration,
    screenshot_dispatch_deadline: Option<Instant>,
    approval_send_state: &std::sync::atomic::AtomicU8,
) -> std::io::Result<()> {
    use std::io::{BufRead, BufReader, Read};
    const MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;
    const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

    if connected_tcp_peer_pid(client) != Some(expected_cli_pid) {
        return Err(std::io::Error::other("Browser CLI connection changed owner"));
    }
    let request_deadline = Instant::now() + Duration::from_secs(5);
    let mut request = Vec::new();
    loop {
        let remaining = request_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::Error::other("Browser command request timed out"));
        }
        client.set_read_timeout(Some(remaining))?;
        let mut chunk = [0u8; 4096];
        let read = client.read(&mut chunk)?;
        if read == 0 {
            if request.is_empty() {
                return Ok(()); // CLI readiness probe
            }
            return Err(std::io::Error::other("Incomplete browser command"));
        }
        let end = chunk[..read].iter().position(|byte| *byte == b'\n').map(|index| index + 1);
        let take = end.unwrap_or(read);
        if request.len() + take > MAX_REQUEST_BYTES {
            return Err(std::io::Error::other("Browser command exceeds request limit"));
        }
        request.extend_from_slice(&chunk[..take]);
        if end.is_some() {
            break;
        }
    }
    if screenshot_dispatch_deadline.is_some_and(|latest| Instant::now() >= latest) {
        return Err(expire_relay_approval_before_send(approval_send_state));
    }
    let (mut upstream, _process) = connect_verified_browser_control(session, record)?;
    let mut write_deadline = Instant::now() + Duration::from_secs(5);
    if let Some(latest) = screenshot_dispatch_deadline {
        if Instant::now() >= latest {
            return Err(expire_relay_approval_before_send(approval_send_state));
        }
        write_deadline = write_deadline.min(latest);
        match approval_send_state.compare_exchange(RELAY_APPROVAL_NOT_SENT, RELAY_APPROVAL_WRITE_ATTEMPTED,
            Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => {}
            Err(RELAY_APPROVAL_EXPIRED_BEFORE_SEND) => {
                return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, BrowserApprovalDispatchExpired));
            }
            Err(_) => return Err(std::io::Error::other("Browser approval already dispatched")),
        }
    }
    write_browser_control_with_deadline(&mut upstream, &request, write_deadline)?;
    let response_deadline = Instant::now() + timeout;
    let mut reader = BufReader::new(upstream);
    let mut response_bytes = 0usize;
    loop {
        let remaining = response_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::Error::other("Browser command response timed out"));
        }
        reader.get_ref().set_read_timeout(Some(remaining))?;
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Err(std::io::Error::other("Browser daemon closed without a complete response"));
        }
        let end = chunk.iter().position(|byte| *byte == b'\n').map(|index| index + 1);
        let take = end.unwrap_or(chunk.len());
        response_bytes = response_bytes.checked_add(take)
            .filter(|bytes| *bytes <= MAX_RESPONSE_BYTES)
            .ok_or_else(|| std::io::Error::other("Browser response exceeds size limit"))?;
        write_browser_control_with_deadline(client, &chunk[..take], response_deadline)?;
        reader.consume(take);
        if end.is_some() {
            return Ok(());
        }
    }
}

fn make_request_id() -> String {
    format!(
        "req-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    )
}

fn browser_action_has_usable_output(status_success: bool, stdout: &str) -> bool {
    status_success || stdout.contains("✓") || stdout.contains("{") || stdout.contains("- ")
}

fn safe_confirmation_id(value: &str) -> Option<String> {
    (!value.is_empty()
        && value.len() <= 128
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'))
        .then(|| value.to_owned())
}

fn browser_plain_confirmation(stdout: &str) -> Option<BrowserConfirmationDetails> {
    let mut lines = stdout.trim_end_matches(['\r', '\n']).lines();
    if lines.next() != Some("Confirmation required:") {
        return None;
    }
    let description = lines.next()?;
    let confirm_id = lines.next()?.strip_prefix("  Run: agent-browser confirm ")?;
    let deny_id = lines.next()?.strip_prefix("  Or:  agent-browser deny ")?;
    if !description.starts_with("  ") || description.trim().is_empty()
        || confirm_id != deny_id || lines.next().is_some() {
        return None;
    }
    Some(BrowserConfirmationDetails {
        id: safe_confirmation_id(confirm_id),
        description: description.trim().chars().take(512).collect(),
    })
}

fn browser_json_confirmation(value: &serde_json::Value) -> Option<BrowserConfirmationDetails> {
    value.get("success")?.as_bool()?;
    let data = [value.pointer("/data"), value.pointer("/data/result/data")]
        .into_iter()
        .flatten()
        .find(|data| data.get("confirmation_required").and_then(|value| value.as_bool()) == Some(true))?;
    let id = data.get("confirmation_id").or_else(|| data.get("confirmationId"))
        .and_then(|value| value.as_str()).and_then(safe_confirmation_id);
    let description = ["description", "message", "action"]
        .into_iter()
        .find_map(|key| data.get(key).and_then(|value| value.as_str()))
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("Browser action requires confirmation")
        .chars().take(512).collect();
    Some(BrowserConfirmationDetails { id, description })
}

fn browser_confirmation_details(stdout: &str) -> Option<BrowserConfirmationDetails> {
    if let Some(details) = browser_plain_confirmation(stdout) {
        return Some(details);
    }
    serde_json::from_str::<serde_json::Value>(stdout)
        .ok()
        .and_then(|value| browser_json_confirmation(&value))
}

fn browser_confirmation_required(stdout: &str) -> bool {
    browser_confirmation_details(stdout).is_some()
}

fn browser_result_confirmation_details(result: &BrowserAutomationResult) -> Option<BrowserConfirmationDetails> {
    for key in ["result", "raw", "tree"] {
        if let Some(details) = result.data.get(key).and_then(|value| value.as_str())
            .and_then(browser_confirmation_details) {
            return Some(details);
        }
    }
    browser_json_confirmation(&result.data)
}

#[derive(Debug, PartialEq, Eq)]
enum BrowserConfirmationResponse {
    Resolved,
    ResolvedClosed,
    ResolvedPath(String),
    FollowUp(BrowserConfirmationDetails),
    ConsumedFailure(String),
}

enum BrowserConfirmationFailure {
    BeforeSend(String),
    MaybeApplied(String, Option<BrowserPidRecord>),
}

impl BrowserConfirmationFailure {
    fn may_have_applied(&self) -> bool {
        matches!(self, Self::MaybeApplied(_, _))
    }

    fn verified_daemon(&self) -> Option<&BrowserPidRecord> {
        match self {
            Self::MaybeApplied(_, daemon) => daemon.as_ref(),
            Self::BeforeSend(_) => None,
        }
    }

    fn into_message(self) -> String {
        match self {
            Self::BeforeSend(message) | Self::MaybeApplied(message, _) => message,
        }
    }
}

fn browser_confirmation_response(
    response: &serde_json::Value,
    approve: bool,
) -> Option<BrowserConfirmationResponse> {
    if response.get("success").and_then(|value| value.as_bool()) != Some(true) {
        return None;
    }
    let data = response.get("data")?;
    if !approve {
        return (data.get("denied").and_then(|value| value.as_bool()) == Some(true))
            .then_some(BrowserConfirmationResponse::Resolved);
    }
    if data.get("confirmed").and_then(|value| value.as_bool()) != Some(true) {
        return None;
    }
    if data.pointer("/result/success").and_then(|value| value.as_bool()) == Some(false) {
        let error = data.pointer("/result/error")
            .or_else(|| data.pointer("/result/message"))
            .and_then(|value| value.as_str())
            .unwrap_or("The approved browser action failed")
            .chars().take(512).collect();
        return Some(BrowserConfirmationResponse::ConsumedFailure(error));
    }
    if data.pointer("/result/success").and_then(|value| value.as_bool()) != Some(true) {
        return None;
    }
    Some(match data.get("result").and_then(browser_json_confirmation) {
        Some(details) => BrowserConfirmationResponse::FollowUp(details),
        None if data.pointer("/result/data/closed").and_then(|value| value.as_bool()) == Some(true) => {
            BrowserConfirmationResponse::ResolvedClosed
        }
        None => match data.pointer("/result/data/path").and_then(|value| value.as_str()) {
            Some(path) => BrowserConfirmationResponse::ResolvedPath(path.to_owned()),
            None => BrowserConfirmationResponse::Resolved,
        },
    })
}

fn browser_confirmation_output(
    stdout: &[u8],
    status_success: bool,
    approve: bool,
) -> Result<BrowserConfirmationResponse, String> {
    let response: serde_json::Value = serde_json::from_slice(stdout)
        .map_err(|_| "Browser confirmation returned an invalid response".to_string())?;
    let decision = browser_confirmation_response(&response, approve);
    if !status_success && !matches!(&decision, Some(BrowserConfirmationResponse::ConsumedFailure(_))) {
        return Err("Browser confirmation expired or the action failed".into());
    }
    decision.ok_or_else(|| "Browser confirmation expired or the action failed".into())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn browser_confirmation_control_request(id: &str, approve: bool, listener_token: &str) -> Vec<u8> {
    let mut request = serde_json::json!({
        "id": uuid::Uuid::new_v4().simple().to_string(),
        "action": if approve { "confirm" } else { "deny" },
        "confirmationId": id,
        "codemuxToken": listener_token,
    }).to_string().into_bytes();
    request.push(b'\n');
    request
}

/// A confirmation must reach the daemon whose prompt the host displayed.
/// The sidecar CLI can start another daemon if the socket disappears, so send
/// on a connected peer whose kernel PID and owned record still match.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn send_verified_unix_browser_confirmation(
    socket_path: &std::path::Path,
    current: &BrowserPidRecord,
    id: &str,
    approve: bool,
    listener_token: &str,
    deadline: Instant,
    screenshot_dispatch_deadline: Option<Instant>,
    still_owned: impl FnOnce() -> bool,
) -> Result<BrowserConfirmationResponse, BrowserConfirmationFailure> {
    use std::io::{Read, Write};

    let before_send = |message: &str| BrowserConfirmationFailure::BeforeSend(message.into());
    let maybe_applied = |message: &str| {
        BrowserConfirmationFailure::MaybeApplied(message.into(), Some(current.clone()))
    };
    let mut stream = connect_unix_browser_control_until(socket_path, deadline)
        .map_err(|_| before_send("Browser confirmation socket is unavailable"))?;
    if unix_browser_control_peer_pid(&stream).ok() != Some(current.pid) || !still_owned() {
        return Err(before_send("Browser confirmation peer changed before dispatch"));
    }

    let request = browser_confirmation_control_request(id, approve, listener_token);
    let mut written = 0;
    while written < request.len() {
        if written == 0 && approve && screenshot_dispatch_deadline
            .is_some_and(|latest| Instant::now() >= latest) {
            return Err(before_send("Browser screenshot approval exceeded the request deadline before dispatch"));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(if written == 0 {
                before_send("Browser confirmation deadline elapsed before dispatch")
            } else {
                maybe_applied("Browser confirmation request timed out")
            });
        }
        if stream.set_write_timeout(Some(remaining.min(PROC_CONTROL_TIMEOUT))).is_err() {
            return Err(if written == 0 {
                before_send("Could not bound browser confirmation request")
            } else {
                maybe_applied("Could not bound browser confirmation request")
            });
        }
        match stream.write(&request[written..]) {
            Ok(0) => return Err(if written == 0 {
                before_send("Browser confirmation socket closed before dispatch")
            } else {
                maybe_applied("Browser confirmation request ended early")
            }),
            Ok(count) => written += count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(if written == 0 {
                before_send("Browser confirmation socket closed before dispatch")
            } else {
                maybe_applied("Browser confirmation request failed")
            }),
        }
    }

    let mut response = Vec::new();
    let mut chunk = [0u8; 512];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(maybe_applied("Browser confirmation response timed out"));
        }
        stream.set_read_timeout(Some(remaining))
            .map_err(|_| maybe_applied("Could not bound browser confirmation response"))?;
        let read = stream.read(&mut chunk)
            .map_err(|_| maybe_applied("Browser confirmation response timed out"))?;
        if read == 0 {
            return Err(maybe_applied("Browser confirmation response ended early"));
        }
        let end = chunk[..read].iter().position(|byte| *byte == b'\n');
        response.extend_from_slice(&chunk[..end.map_or(read, |index| index + 1)]);
        if response.len() > 64 * 1024 * 1024 {
            return Err(maybe_applied("Browser confirmation response was too large"));
        }
        if end.is_some() {
            break;
        }
    }
    browser_confirmation_output(&response, true, approve)
        .map_err(|error| BrowserConfirmationFailure::MaybeApplied(error, Some(current.clone())))
}

fn run_browser_confirmation_decision(
    session: &str,
    port: u16,
    pending: &PendingBrowserConfirmation,
    id: &str,
    approve: bool,
) -> Result<(BrowserPidRecord, BrowserConfirmationResponse), BrowserConfirmationFailure> {
    if screenshot_approval_dispatch_expired(pending, approve) {
        return Err(BrowserConfirmationFailure::BeforeSend(
            "Browser screenshot approval exceeded the request deadline before dispatch".into()));
    }
    require_owned_browser_session(session).map_err(BrowserConfirmationFailure::BeforeSend)?;
    let current = live_owned_browser_record(session)
        .ok_or_else(|| BrowserConfirmationFailure::BeforeSend(
            "Could not verify the pending browser daemon".to_string()))?;
    if current.token != browser_owner_token()
        || pending.daemon.as_ref().is_some_and(|daemon| daemon != &current) {
        return Err(BrowserConfirmationFailure::BeforeSend(
            "Browser daemon changed since confirmation was requested".into()));
    }
    let action = if approve { "confirm" } else { "deny" };
    // An approved replay can cold-launch and navigate, so it gets the open
    // budget. A screenshot replay keeps the budget its dispatch deadline uses.
    let timeout = if pending.screenshot_dispatch_deadline.is_some() {
        ACTION_TIMEOUT
    } else {
        action_timeout(action)
    };
    #[cfg(windows)]
    let output = {
        let bin = resolve_binary().map_err(BrowserConfirmationFailure::BeforeSend)?;
        let argv = vec![action.to_owned(), id.to_owned(), "--json".into(), "--session".into(), session.to_owned()];
        run_agent_browser_native_with_record(&bin, &argv, session, port, false, timeout,
            current.clone(), if approve { pending.screenshot_dispatch_deadline } else { None })
            .map_err(|error| {
                if error.get_ref().is_some_and(|source|
                    source.downcast_ref::<BrowserApprovalDispatchExpired>().is_some()) {
                    BrowserConfirmationFailure::BeforeSend(error.to_string())
                } else {
                    BrowserConfirmationFailure::MaybeApplied(
                        format!("Browser confirmation failed: {error}"), Some(current.clone()))
                }
            })?
    };
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let decision = {
        let _ = port;
        let listener_token = browser_listener_token_for_close(&current, session)
            .ok_or_else(|| BrowserConfirmationFailure::BeforeSend(
                "Could not verify browser confirmation token".into()))?;
        let dir = run_dir_for_session(session)
            .ok_or_else(|| BrowserConfirmationFailure::BeforeSend(
                "Browser confirmation socket path is unavailable".into()))?;
        let socket = dir.join(format!("{session}.sock"));
        send_verified_unix_browser_confirmation(
            &socket, &current, id, approve, &listener_token, Instant::now() + timeout,
            pending.screenshot_dispatch_deadline,
            || live_owned_browser_record(session).as_ref() == Some(&current),
        )?
    };
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let output = {
        let bin = resolve_binary().map_err(BrowserConfirmationFailure::BeforeSend)?;
        let mut command = std::process::Command::new(&bin);
        set_browser_owner_env(&mut command, session)
            .map_err(BrowserConfirmationFailure::BeforeSend)?;
        command.args([action, id, "--json", "--session", session])
            .env("AGENT_BROWSER_STREAM_PORT", port.to_string());
        if screenshot_approval_dispatch_expired(pending, approve) {
            return Err(BrowserConfirmationFailure::BeforeSend(
                "Browser screenshot approval exceeded the request deadline before dispatch".into()));
        }
        output_capture_with_timeout(command, timeout)
            .map_err(|error| BrowserConfirmationFailure::MaybeApplied(
                format!("Browser confirmation failed: {error}"), Some(current.clone())))?
    };
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let decision = browser_confirmation_output(&output.stdout, output.status.success(), approve)
        .map_err(|error| BrowserConfirmationFailure::MaybeApplied(error, Some(current.clone())))?;
    // A confirmed close deliberately shuts down the daemon before the reply
    // can be observed. The caller verifies departure before retiring state.
    if approve && pending.closes_browser && matches!(&decision, BrowserConfirmationResponse::ResolvedClosed) {
        return Ok((current, decision));
    }
    let after = live_owned_browser_record(session)
        .ok_or_else(|| BrowserConfirmationFailure::MaybeApplied(
            "Could not verify browser daemon after confirmation".to_string(), Some(current.clone())))?;
    if after != current {
        return Err(BrowserConfirmationFailure::MaybeApplied(
            "Browser daemon changed while confirmation was processed".into(), Some(current)));
    }
    Ok((after, decision))
}

fn confirmed_browser_close_departed(
    session: &str, dir: &std::path::Path, record: &BrowserPidRecord, deadline: Instant,
) -> bool {
    loop {
        #[cfg(target_os = "macos")]
        let process_gone = macos_browser_process_exited(record);
        #[cfg(not(target_os = "macos"))]
        let process_gone = process_exit_confirmed(record.pid)
            || process_start_time(record.pid).is_some_and(|start| start != record.start_time);
        if process_gone {
            let endpoint_absent = probe_browser_control_endpoint(session, dir)
                == BrowserControlEndpointProbe::Absent;
            #[cfg(windows)]
            let endpoint_absent = endpoint_absent || departed_pinned_browser_control_endpoint_absent(
                session, dir, record,
            );
            if endpoint_absent {
                return true;
            }
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BrowserActionOutcome {
    Completed,
    ConfirmationPending,
    Failed,
}

struct BrowserActionFailure {
    message: String,
    // A daemon may remain alive or publish its PID after this result.
    may_have_launched: bool,
}

impl BrowserActionFailure {
    fn before_launch(message: String) -> Self {
        Self { message, may_have_launched: false }
    }

    fn after_launch(message: String) -> Self {
        Self { message, may_have_launched: true }
    }
}

fn browser_action_outcome(status_success: bool, stdout: &str) -> BrowserActionOutcome {
    if browser_confirmation_required(stdout) {
        return BrowserActionOutcome::ConfirmationPending;
    }
    if !status_success {
        return BrowserActionOutcome::Failed;
    }
    let failed = serde_json::from_str::<serde_json::Value>(stdout)
        .ok()
        .is_some_and(|value| {
            value.get("success").and_then(|value| value.as_bool()) == Some(false)
        });
    if failed { BrowserActionOutcome::Failed } else { BrowserActionOutcome::Completed }
}

fn browser_close_completed_response(result: &BrowserAutomationResult) -> bool {
    result.data.get("success").and_then(serde_json::Value::as_bool) == Some(true)
        && result.data.pointer("/data/closed").and_then(serde_json::Value::as_bool) == Some(true)
}

fn browser_close_policy_denial(result: &BrowserAutomationResult) -> Option<&str> {
    let data = &result.data;
    let error = data.get("error")?.as_str()?;
    (data.get("success").and_then(serde_json::Value::as_bool) == Some(false)
        && browser_close_policy_denial_error(error))
        .then_some(error)
}

fn browser_close_policy_denial_error(error: &str) -> bool {
    error.starts_with("Action 'close' denied by policy: ")
}

fn browser_action_completed(status_success: bool, stdout: &str) -> bool {
    browser_action_outcome(status_success, stdout) == BrowserActionOutcome::Completed
}

fn screenshot_output_text(stdout: &str) -> String {
    // The CLI reports a saved path in plain text, sometimes with ANSI colors.
    let mut clean = String::new();
    let mut in_ansi = false;
    for c in stdout.chars() {
        if c == '\x1b' {
            in_ansi = true;
        } else if in_ansi && c == 'm' {
            in_ansi = false;
        } else if !in_ansi {
            clean.push(c);
        }
    }
    clean
}

fn screenshot_saved_path(stdout: &str) -> Option<String> {
    let start = stdout.find("Screenshot saved to ")?;
    let path = stdout[start + 19..].trim();
    (!path.is_empty()).then(|| path.to_owned())
}

fn read_confirmed_screenshot(path: &str) -> Result<String, String> {
    use std::io::Read;

    let path = std::path::Path::new(path);
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|_| "Approved screenshot file is unavailable".to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > SCREENSHOT_MAX_BYTES {
        return Err("Approved screenshot is not a regular file within the size limit".into());
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let mut file = options.open(path)
        .map_err(|_| "Approved screenshot file could not be opened".to_string())?;
    let opened = file.metadata()
        .map_err(|_| "Approved screenshot file could not be inspected".to_string())?;
    if !opened.is_file() || opened.len() > SCREENSHOT_MAX_BYTES {
        return Err("Approved screenshot is not a regular file within the size limit".into());
    }
    let mut bytes = Vec::new();
    file.by_ref().take(SCREENSHOT_MAX_BYTES + 1).read_to_end(&mut bytes)
        .map_err(|_| "Approved screenshot file could not be read".to_string())?;
    if bytes.len() as u64 > SCREENSHOT_MAX_BYTES {
        return Err("Approved screenshot exceeds the size limit".into());
    }
    Ok(format!("data:image/png;base64,{}", base64_encode(&bytes)))
}

async fn read_confirmed_screenshot_bounded(path: String) -> Result<String, String> {
    match tokio::time::timeout(
        SCREENSHOT_FILE_TIMEOUT,
        tokio::task::spawn_blocking(move || read_confirmed_screenshot(&path)),
    ).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("Approved screenshot read task failed".to_string()),
        Err(_) => Err("Approved screenshot file read timed out".to_string()),
    }
}

async fn screenshot_content_bounded(stdout: String) -> Result<String, String> {
    let clean = screenshot_output_text(&stdout);
    if let Some(path) = screenshot_saved_path(&clean) {
        read_confirmed_screenshot_bounded(path).await
    } else {
        Ok(clean)
    }
}

fn capture_screenshot_with_binary(session: &str, port: u16, bin: &str) -> Result<(String, bool), String> {
    require_owned_browser_session(session)?;
    stop_previous_app_browser_daemon(session, bin)?;

    #[cfg(target_os = "windows")]
    let output = run_agent_browser_native(
        bin,
        &["screenshot".into(), "--session".into(), session.to_owned()],
        session, port, false, ACTION_TIMEOUT,
    ).map_err(|e| format!("Failed to get screenshot: {e}"))?;
    #[cfg(not(target_os = "windows"))]
    let output = {
        let argv = ["screenshot".to_owned(), "--session".to_owned(), session.to_owned()];
        let cmd = browser_action_command(bin, &argv, session, port)?;
        output_capture_and_track_browser_daemon(cmd, ACTION_TIMEOUT, session)
            .map_err(|e| format!("Failed to get screenshot: {e}"))?
    };

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let status_success = output.status.success();
    if status_success {
        let _ = track_current_browser_daemon(session);
    }
    Ok((stdout, status_success))
}

fn execute_agent_browser_action_with_status(
    browser_id: &str,
    action: &str,
    params: serde_json::Value,
    stream_port: u16,
    expected_identity: Option<BrowserStreamIdentity>,
) -> Result<(BrowserAutomationResult, BrowserActionOutcome), BrowserActionFailure> {
    let bin = resolve_binary().map_err(BrowserActionFailure::before_launch)?;
    execute_agent_browser_action_with_binary(browser_id, action, params, stream_port, expected_identity, bin)
}

fn execute_agent_browser_action_with_binary(
    browser_id: &str,
    action: &str,
    params: serde_json::Value,
    stream_port: u16,
    expected_identity: Option<BrowserStreamIdentity>,
    bin: String,
) -> Result<(BrowserAutomationResult, BrowserActionOutcome), BrowserActionFailure> {
    let session = session_name(browser_id);
    validate_session_name(session).map_err(BrowserActionFailure::before_launch)?;
    require_owned_browser_session(session).map_err(BrowserActionFailure::before_launch)?;
    stop_previous_app_browser_daemon(session, &bin).map_err(BrowserActionFailure::before_launch)?;
    #[cfg(target_os = "macos")]
    let closing_files = (action == "close").then(|| {
        let dir = run_dir_for_session(session)?;
        let pid = read_agent_browser_daemon_pid(session)?;
        let record = owned_browser_pid(session, pid)?;
        let files = capture_closed_browser_files(&dir, session, &record)?;
        Some((dir, record, files))
    }).flatten();

    #[cfg(target_os = "windows")]
    let (stdout, stderr, status_success, may_have_launched) = {
        let groups = build_agent_browser_argv_groups(session, action, &params)
            .map_err(BrowserActionFailure::before_launch)?;
        let mut combined_stdout = String::new();
        let mut combined_stderr = String::new();
        let mut all_ok = true;
        let mut previous_command_may_have_launched = false;
        for argv in &groups {
            let command = run_agent_browser_native_with_status_expected(&bin, argv, session, stream_port, false,
                action_timeout(action), expected_identity)
                .map_err(|failure| BrowserActionFailure {
                    message: format!("Failed to run agent-browser: {}", failure.error),
                    may_have_launched: previous_command_may_have_launched || failure.may_have_launched,
                })?;
            previous_command_may_have_launched |= command.may_have_launched;
            let out = command.output;
            combined_stdout.push_str(&String::from_utf8_lossy(&out.stdout));
            combined_stderr.push_str(&String::from_utf8_lossy(&out.stderr));
            if !out.status.success() {
                all_ok = false;
                break; // matches `cmd1 && cmd2` short-circuit semantics
            }
        }
        (combined_stdout, combined_stderr, all_ok, previous_command_may_have_launched)
    };

    #[cfg(not(target_os = "windows"))]
    let (stdout, stderr, status_success, may_have_launched) = {
        let _ = expected_identity;
        let groups = build_agent_browser_argv_groups(session, action, &params)
            .map_err(BrowserActionFailure::before_launch)?;
        let mut combined_stdout = String::new();
        let mut combined_stderr = String::new();
        let mut all_ok = true;
        let mut launched = false;
        for argv in &groups {
            let command = browser_action_command(&bin, argv, session, stream_port)
                .map_err(|message| BrowserActionFailure { message, may_have_launched: launched })?;
            let output = output_capture_and_track_browser_daemon_with_status(
                command, action_timeout(action), session,
            ).map_err(|failure| BrowserActionFailure {
                message: format!("Failed to run agent-browser: {}", failure.error),
                may_have_launched: launched || failure.may_have_launched,
            })?;
            launched = true;
            combined_stdout.push_str(&String::from_utf8_lossy(&output.stdout));
            combined_stderr.push_str(&String::from_utf8_lossy(&output.stderr));
            if !output.status.success() {
                all_ok = false;
                break;
            }
        }
        (combined_stdout, combined_stderr, all_ok, launched)
    };

    if (!may_have_launched && action != "close")
        || !browser_action_has_usable_output(status_success, &stdout)
    {
        return Err(BrowserActionFailure {
            message: format!("agent-browser failed: {} {}", stdout, stderr),
            may_have_launched,
        });
    }
    if action == "close" {
        #[cfg(target_os = "macos")]
        if let Some((dir, record, files)) = closing_files.as_ref() {
            finish_closed_browser_files(dir, session, record, files, Instant::now() + CLOSE_TIMEOUT);
        }
        // The daemon may still be exiting after the CLI reports success.
        // Keep its native-start record until a later guarded cleanup can
        // inspect the daemon PID file and control endpoint.
        #[cfg(target_os = "linux")]
        retire_exited_provisional_browser_files(session);
    } else {
        let _ = track_current_browser_daemon(session);
    }

    // For snapshot: detect useless ARIA result and fall back to DOM-based query
    if (action == "snapshot" || action == "accessibility_snapshot") && needs_dom_fallback(&stdout) {
        eprintln!("[codemux::browser] ARIA snapshot empty, falling back to DOM query");
        let dom_params = serde_json::json!({ "script": DOM_SNAPSHOT_SCRIPT });

        #[cfg(target_os = "windows")]
        let dom_output_opt = {
            match build_agent_browser_argv_groups(session, "eval", &dom_params) {
                Ok(groups) if !groups.is_empty() => {
                    run_agent_browser_native(&bin, &groups[0], session, stream_port, false, ACTION_TIMEOUT).ok()
                }
                _ => None,
            }
        };
        #[cfg(not(target_os = "windows"))]
        let dom_output_opt = match build_agent_browser_argv_groups(session, "eval", &dom_params) {
            Ok(groups) if !groups.is_empty() => browser_action_command(&bin, &groups[0], session, stream_port)
                .ok()
                .and_then(|cmd| output_capture_with_timeout(cmd, ACTION_TIMEOUT).ok()),
            _ => None,
        };

        if let Some(dom_output) = dom_output_opt {
            let dom_stdout = String::from_utf8_lossy(&dom_output.stdout).to_string();
            if browser_action_outcome(dom_output.status.success(), &dom_stdout)
                == BrowserActionOutcome::ConfirmationPending
            {
                return Ok((BrowserAutomationResult {
                    request_id: make_request_id(),
                    browser_id: browser_id.to_string(),
                    data: serde_json::json!({ "raw": dom_stdout }),
                    message: None,
                }, BrowserActionOutcome::ConfirmationPending));
            }
            let dom_tree = extract_eval_result(&dom_stdout);
            if !dom_tree.is_empty() && dom_tree != "(no elements found)" {
                let combined = format!(
                    "{}\n\n--- Interactive Elements (DOM) ---\n{}",
                    stdout.trim(),
                    dom_tree
                );
                return Ok((BrowserAutomationResult {
                    request_id: make_request_id(),
                    browser_id: browser_id.to_string(),
                    data: serde_json::json!({ "tree": combined }),
                    message: None,
                }, browser_action_outcome(status_success, &stdout)));
            }
        }
    }

    let data: serde_json::Value = if stdout.contains("{") {
        serde_json::from_str(&stdout).unwrap_or(serde_json::json!({ "raw": stdout }))
    } else if action == "screenshot" {
        if stdout.trim().is_empty() {
            serde_json::json!({ "error": "No screenshot" })
        } else {
            serde_json::json!({ "raw": stdout })
        }
    } else if action == "snapshot" || action == "accessibility_snapshot" {
        serde_json::json!({ "tree": stdout })
    } else {
        // For eval results, the native binary may wrap string values in quotes — strip them
        let result_str = if (action == "evaluate" || action == "eval") && stdout.trim().starts_with('"') {
            extract_eval_result(&stdout)
        } else {
            stdout.clone()
        };
        serde_json::json!({ "result": result_str, "success": status_success })
    };

    Ok((BrowserAutomationResult {
        request_id: make_request_id(),
        browser_id: browser_id.to_string(),
        data,
        message: None,
    }, browser_action_outcome(status_success, &stdout)))
}

fn execute_agent_browser_action(browser_id: &str, action: &str, params: serde_json::Value, stream_port: u16) -> Result<BrowserAutomationResult, String> {
    execute_agent_browser_action_with_status(browser_id, action, params, stream_port, None)
        .map(|(result, _)| result)
        .map_err(|error| error.message)
}

pub fn run_cli_action(browser_id: &str, action: &str, params: serde_json::Value, stream_port: u16) -> Result<BrowserAutomationResult, String> {
    execute_agent_browser_action(browser_id, action, params, stream_port)
}

impl Default for AgentBrowserManager {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentBrowserManager {
    pub fn new() -> Self {
        Self {
            next_port: Arc::new(AtomicU16::new(DEFAULT_STREAM_PORT)),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            ambiguous_presets: Arc::new(StdMutex::new(HashMap::new())),
            confirmation_recovery_required: Arc::new(StdMutex::new(HashMap::new())),
            #[cfg(test)]
            test_stream_ports: Arc::new(Mutex::new(HashMap::new())),
            #[cfg(test)]
            test_daemon_records: Arc::new(StdMutex::new(HashMap::new())),
            #[cfg(test)]
            test_browser_binary: Arc::new(StdMutex::new(None)),
        }
    }

    fn browser_binary(&self) -> Result<String, String> {
        #[cfg(test)]
        if let Some(binary) = self.test_browser_binary.lock().unwrap().clone() {
            return Ok(binary);
        }
        resolve_binary()
    }

    fn screenshot_daemon_record(&self, session: &str) -> Option<BrowserPidRecord> {
        #[cfg(test)]
        if let Some(record) = self.test_daemon_records.lock().unwrap().get(session).cloned() {
            return Some(record);
        }
        track_current_browser_daemon(session)
    }

    async fn bind_late_screenshot_daemon(&self, browser_id: &str) -> Result<(), String> {
        let (prompt_id, expected) = {
            let sessions = self.sessions.lock().await;
            let entry = sessions.get(browser_id).ok_or("Browser session closed during screenshot approval")?;
            let pending = entry.pending_confirmation.as_ref()
                .ok_or("Browser screenshot approval was not retained")?;
            if pending.daemon.is_some() {
                return Ok(());
            }
            (pending.details.id.clone(), entry.pid.zip(entry.pid_start_time))
        };
        let session = session_name(browser_id).to_owned();
        let manager = self.clone();
        let record = tokio::task::spawn_blocking(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if let Some(record) = manager.screenshot_daemon_record(&session) {
                    return Some(record);
                }
                if Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }).await.map_err(|error| format!("Browser daemon tracking failed: {error}"))?
            .ok_or("Could not verify the screenshot daemon before approval")?;
        if record.token != browser_owner_token() || !record.native_start
            || expected.is_some_and(|identity| identity != (record.pid, record.start_time)) {
            return Err("Screenshot daemon changed before approval could be bound".into());
        }
        let mut sessions = self.sessions.lock().await;
        let entry = sessions.get_mut(browser_id).ok_or("Browser session closed during screenshot approval")?;
        let pending = entry.pending_confirmation.as_ref()
            .ok_or("Browser screenshot approval was not retained")?;
        if pending.details.id != prompt_id || pending.daemon.is_some() {
            return Err("Browser screenshot approval changed before daemon tracking completed".into());
        }
        if entry.pid.zip(entry.pid_start_time) != expected {
            return Err("Screenshot daemon identity changed before approval was bound".into());
        }
        refresh_stream_session_identity(entry, &record, session_name(browser_id));
        entry.pending_confirmation.as_mut().unwrap().daemon = Some(record);
        Ok(())
    }

    fn retire_stream_allocation(
        &self, sessions: &mut HashMap<String, StreamSession>, session_key: &str,
    ) {
        if sessions.get(session_key).is_some_and(|stream|
            stream.confirmation_pending || stream.pending_confirmation.is_some()
                || stream.pending_screenshot.is_some()) {
            return;
        }
        if let Some(stream) = sessions.remove(session_key) {
            if let Some(attempt) = stream.preset_navigation
                .filter(|attempt| attempt.phase == PresetNavigationPhase::FailedAmbiguous)
            {
                self.ambiguous_presets.lock().unwrap()
                    .insert(session_key.to_owned(), attempt);
            }
        }
    }

    fn confirmation_recovery_error(browser_id: &str) -> String {
        format!(
            "Browser confirmation outcome is uncertain for session {}; close the session before retrying",
            session_name(browser_id),
        )
    }

    fn require_confirmation_recovered(&self, browser_id: &str) -> Result<(), String> {
        if self.confirmation_recovery_required.lock().unwrap().contains_key(browser_id) {
            return Err(Self::confirmation_recovery_error(browser_id));
        }
        Ok(())
    }

    async fn confirmation_state_after_expiry(&self, browser_id: &str) -> (bool, bool) {
        let mut sessions = self.sessions.lock().await;
        if let Some(entry) = sessions.get_mut(browser_id) {
            self.expire_confirmation_if_needed(browser_id, entry);
        }
        // Keep this check under the session lock. Prompt polling may turn a
        // pending token into a recovery guard, but must not pass between two
        // separate command admission checks.
        let recovery = self.confirmation_recovery_required.lock().unwrap().contains_key(browser_id);
        let pending = sessions.get(browser_id).is_some_and(|entry|
            entry.confirmation_pending || entry.pending_confirmation.is_some()
                || entry.pending_screenshot.is_some());
        (recovery, pending)
    }

    async fn require_no_pending_confirmation(&self, browser_id: &str) -> Result<(), String> {
        let (recovery, pending) = self.confirmation_state_after_expiry(browser_id).await;
        if recovery {
            return Err(Self::confirmation_recovery_error(browser_id));
        }
        if pending {
            return Err(format!("Browser confirmation is pending for session {}", session_name(browser_id)));
        }
        Ok(())
    }

    /// Create a manager and inspect persisted daemon records. Legacy numeric
    /// PID files cannot establish ownership and never trigger process kills.
    pub fn new_with_cleanup() -> Self {
        Self::new_with_adoption()
    }

    /// Public name for the new behavior. `new_with_cleanup` remains an alias.
    pub fn new_with_adoption() -> Self {
        // Retain dead records until the corresponding daemon files are
        // inspected at first use; eager deletion loses PID-reuse evidence.
        Self::new()
    }

    /// Allocate a unique stream port for the given session key.
    /// Returns the existing port if already allocated, or assigns the next
    /// available port in the range [DEFAULT_STREAM_PORT, MAX_STREAM_PORT].
    ///
    /// The candidate port is filtered through three checks before being
    /// handed out:
    ///   1. **In-memory session map** — no other live session may own it.
    ///   2. **Bind-test** (`TcpListener::bind` on `127.0.0.1`) — skips
    ///      ports occupied by ghost daemons that we don't track. This used
    ///      to be Windows-only because `kill_session_tree` is a no-op
    ///      there, but the same ghost-port problem can hit Linux/macOS too
    ///      (orphaned processes reparented to PID 1 after a worktree shell
    ///      exits without closing the manager's session). Running it on
    ///      every OS makes allocation symmetric and removes a class of
    ///      "frontend connects to dead port" failures.
    ///   3. **Counter advance** — `next_port` is monotonic across the
    ///      9223–9299 range and wraps back to the start when it exhausts.
    ///      This is intentional: immediately reusing a freshly closed port
    ///      can race against the daemon's still-flushing socket on
    ///      TIME_WAIT, so we prefer giving the OS a moment by advancing.
    pub async fn allocate_port(&self, session_key: &str) -> Result<u16, String> {
        validate_session_name(session_name(session_key))?;
        let mut sessions = self.sessions.lock().await;
        if let Some(s) = sessions.get(session_key) {
            return Ok(s.port);
        }

        // Assign the next port from the counter, skipping ports owned by
        // other sessions or by ghost listeners we can't see.
        let range_size = MAX_STREAM_PORT - DEFAULT_STREAM_PORT + 1;
        for _ in 0..range_size {
            let port = self.next_port.fetch_add(1, Ordering::Relaxed);
            // Wrap around if we've gone past the range.
            if port > MAX_STREAM_PORT {
                self.next_port.store(DEFAULT_STREAM_PORT, Ordering::Relaxed);
                continue;
            }
            // Check no other session already owns this port.
            if sessions.values().any(|s| s.port == port) {
                continue;
            }

            // Symmetric bind test.
            // We bind `127.0.0.1:<port>` and immediately drop the listener;
            // if the bind fails some other process (often a dead-PID leak
            // from a previous codemux run, or a separate codemux instance,
            // or a tool the user is running) is on it. Skipping it is
            // cheaper and safer than returning the port and watching the
            // frontend's WebSocket fail to connect.
            if std::net::TcpListener::bind(("127.0.0.1", port)).is_err() {
                continue;
            }

            sessions.insert(
                session_key.to_string(),
                StreamSession {
                    port,
                    running: false,
                    browser_ready: false,
                    confirmation_pending: false,
                    pending_confirmation: None,
                    pending_screenshot: None,
                    pid: None,
                    pid_start_time: None,
                    stream_generation: 0,
                    preset_navigation: self.ambiguous_presets.lock().unwrap().remove(session_key),
                    stream_revocation: watch::channel(0).0,
                    last_seen_at: None,
                },
            );
            return Ok(port);
        }
        Err("All browser stream ports (9223-9299) are in use".to_string())
    }

    /// Return the port allocated for a session, if any.
    pub async fn get_port(&self, session_key: &str) -> Option<u16> {
        self.sessions.lock().await.get(session_key).map(|s| s.port)
    }

    async fn clear_failed_stream_allocation(&self, session_key: &str, port: u16) {
        let mut sessions = self.sessions.lock().await;
        if sessions.get(session_key).is_some_and(|s| s.port == port && !s.running) {
            self.retire_stream_allocation(&mut sessions, session_key);
        }
    }

    /// Authorize a stream bridge only for a live session tracked by this
    /// manager. The identity is rechecked for every bridged request so a
    /// closed browser cannot leave access to a later port occupant.
    pub(crate) async fn verified_stream_identity(&self, browser_id: &str) -> Result<BrowserStreamIdentity, String> {
        let session = session_name(browser_id).to_owned();
        validate_session_name(&session)?;
        // Status probes must run while a long open/wait command owns the
        // lifecycle gate. Check the published state again after verifying
        // the daemon instead of making the pane wait for that command.
        let (port, generation) = {
            let sessions = self.sessions.lock().await;
            let stream = sessions.get(browser_id)
                .ok_or_else(|| format!("Browser session {session} is not streaming"))?;
            self.require_confirmation_recovered(browser_id)?;
            if !stream.running || !stream.browser_ready || stream.confirmation_pending
                || stream.pending_confirmation.is_some() {
                return Err(format!("Browser session {session} is not streaming"));
            }
            (stream.port, stream.stream_generation)
        };
        #[cfg(test)]
        let test_identity = self.test_stream_ports.lock().await.get(&port).map(|(identity, _)| *identity);
        #[cfg(test)]
        if let Some(identity) = test_identity {
            let sessions = self.sessions.lock().await;
            if self.require_confirmation_recovered(browser_id).is_ok()
                && identity.generation == generation && sessions.get(browser_id).is_some_and(|stream| {
                stream.running && stream.browser_ready && !stream.confirmation_pending
                    && stream.pending_confirmation.is_none()
                    && stream.port == port && stream.stream_generation == generation
            }) {
                return Ok(identity);
            }
            return Err("Browser session changed during ownership check".into());
        }
        let record = tokio::task::spawn_blocking(move || {
            require_owned_browser_session(&session)?;
            let dir = run_dir_for_session(&session)
                .ok_or_else(|| format!("Cannot verify browser session {session} runtime directory"))?;
            if !browser_daemon_has_protected_stream(&session, &dir) {
                return Err(format!("Browser session {session} uses an outdated stream daemon"));
            }
            let pid = read_agent_browser_daemon_pid(&session)
                .ok_or_else(|| format!("Cannot verify browser session {session} PID"))?;
            let record = owned_browser_pid(&session, pid)
                .ok_or_else(|| format!("Cannot verify browser session {session} owner"))?;
            if !listener_owned_by_pid(port, pid) {
                return Err(format!("Browser session {session} does not own stream port {port}"));
            }
            Ok(record)
        })
        .await
        .map_err(|error| format!("Browser ownership check failed: {error}"))??;
        let mut sessions = self.sessions.lock().await;
        let stream = sessions.get_mut(browser_id)
            .ok_or_else(|| "Browser session closed during ownership check".to_string())?;
        self.require_confirmation_recovered(browser_id)?;
        if !stream.running || !stream.browser_ready || stream.confirmation_pending
            || stream.pending_confirmation.is_some()
            || stream.port != port || stream.stream_generation != generation {
            return Err("Browser session changed during ownership check".into());
        }
        Ok(refresh_stream_session_identity(stream, &record, session_name(browser_id)))
    }

    pub(crate) async fn verified_stream_identity_for_port(&self, port: u16) -> Option<BrowserStreamIdentity> {
        #[cfg(test)]
        if let Some(identity) = self.test_stream_ports.lock().await.get(&port).map(|(identity, _)| *identity) {
            let sessions = self.sessions.lock().await;
            if let Some((browser_id, stream)) = sessions.iter().find(|(_, stream)| stream.port == port) {
                return (self.require_confirmation_recovered(browser_id).is_ok()
                    && stream.running && stream.browser_ready && !stream.confirmation_pending
                    && stream.pending_confirmation.is_none() && stream.pid == Some(identity.pid)
                    && stream.pid_start_time == Some(identity.start_time)
                    && stream.stream_generation == identity.generation).then_some(identity);
            }
            if self.confirmation_recovery_required.lock().unwrap().values().any(|guard| guard.port == port) {
                return None;
            }
            return Some(identity);
        }
        let browser_id = {
            let sessions = self.sessions.lock().await;
            sessions.iter()
                .find(|(browser_id, session)| session.port == port && session.running && session.browser_ready
                    && self.require_confirmation_recovered(browser_id).is_ok())
                .map(|(browser_id, _)| browser_id.clone())
        };
        let browser_id = browser_id?;
        self.verified_stream_identity(&browser_id).await
            .ok()
            .filter(|identity| identity.port == port)
    }

    /// Subscribing and checking readiness use the same session lock. A
    /// confirmation parked during an upgrade either rejects the subscription
    /// or notifies the bridge that already holds it.
    pub(crate) async fn subscribe_active_stream(&self, identity: BrowserStreamIdentity) -> Option<watch::Receiver<u64>> {
        let sessions = self.sessions.lock().await;
        if let Some((browser_id, stream)) = sessions.iter().find(|(_, stream)| stream.port == identity.port) {
            return (self.require_confirmation_recovered(browser_id).is_ok()
                && stream.running && stream.browser_ready && !stream.confirmation_pending
                && stream.pending_confirmation.is_none() && stream.pid == Some(identity.pid)
                && stream.pid_start_time == Some(identity.start_time)
                && stream.stream_generation == identity.generation)
                .then(|| stream.stream_revocation.subscribe());
        }
        drop(sessions);
        #[cfg(test)]
        {
            if self.confirmation_recovery_required.lock().unwrap().values()
                .any(|guard| guard.port == identity.port) {
                return None;
            }
            return self.test_stream_ports.lock().await.get(&identity.port)
                .and_then(|(test_identity, sender)| (*test_identity == identity).then(|| sender.subscribe()));
        }
        #[cfg(not(test))]
        None
    }

    #[cfg(test)]
    pub(crate) async fn owns_stream_port(&self, port: u16) -> bool {
        self.verified_stream_identity_for_port(port).await.is_some()
    }

    #[cfg(test)]
    pub(crate) async fn allow_test_stream_port(&self, port: u16) {
        self.test_stream_ports.lock().await.insert(port, (current_process_stream_identity(port), watch::channel(0).0));
    }

    #[cfg(test)]
    pub(crate) async fn allow_test_stream_session(&self, browser_id: &str, port: u16) {
        let identity = current_process_stream_identity(port);
        self.allow_test_stream_port(port).await;
        self.sessions.lock().await.insert(browser_id.to_string(), StreamSession {
            port,
            running: true,
            browser_ready: true,
            confirmation_pending: false,
            pending_confirmation: None,
            pending_screenshot: None,
            pid: Some(identity.pid),
            pid_start_time: Some(identity.start_time),
            stream_generation: identity.generation,
            preset_navigation: None,
            stream_revocation: watch::channel(0).0,
            last_seen_at: None,
        });
    }

    #[cfg(test)]
    pub(crate) async fn park_test_stream_confirmation(&self, browser_id: &str) {
        self.note_stream_open_confirmation_pending(browser_id, true, None, None).await;
    }

    async fn clear_stale_running_stream_allocation(&self, session_key: &str, port: u16) {
        let mut sessions = self.sessions.lock().await;
        if sessions.get(session_key).is_some_and(|entry| entry.port == port) {
            self.retire_stream_allocation(&mut sessions, session_key);
        }
    }

    async fn clear_expired_confirmation(&self, browser_id: &str) {
        let mut sessions = self.sessions.lock().await;
        if let Some(entry) = sessions.get_mut(browser_id) {
            self.expire_confirmation_if_needed(browser_id, entry);
        }
    }

    fn guard_unresolved_confirmation(&self, browser_id: &str, entry: &mut StreamSession) {
        let daemon = entry.pending_confirmation.as_ref().and_then(|pending| pending.daemon.clone())
            .or_else(|| entry.pending_screenshot.as_ref().map(|capture| capture.daemon.clone()));
        self.confirmation_recovery_required.lock().unwrap()
            .entry(browser_id.to_owned()).or_insert_with(|| BrowserConfirmationRecovery {
                daemon, port: entry.port,
            });
        entry.revoke_active_bridges();
        entry.browser_ready = false;
    }

    fn guard_unresolved_screenshot(&self, browser_id: &str, entry: &mut StreamSession) {
        if let Some(pending) = entry.pending_confirmation.as_mut() {
            pending.screenshot_caller_ended = true;
        }
        self.guard_unresolved_confirmation(browser_id, entry);
    }

    fn expire_confirmation_if_needed(&self, browser_id: &str, entry: &mut StreamSession) {
        let expired = entry.pending_confirmation.as_ref().is_some_and(|pending|
            !pending.decision_in_flight && Instant::now() >= pending.expires_at);
        if !expired {
            return;
        }
        // The daemon does not expire its parked action with the host token.
        // Retire the visible prompt, but keep its verified peer blocked until
        // a verified resolution or close proves it cannot be replayed.
        self.guard_unresolved_confirmation(browser_id, entry);
        if let Some(id) = entry.pending_confirmation.as_ref().and_then(|pending| pending.details.id.clone()) {
            mark_uncertain_preset_confirmation(entry, &id);
        }
        entry.fail_pending_screenshot("Browser screenshot approval expired");
        entry.confirmation_pending = false;
        entry.pending_confirmation = None;
    }

    async fn register_pending_screenshot(
        &self, browser_id: &str, request_id: String, started_at: Instant,
        replay_budget: Duration,
    ) -> Result<ScreenshotWait, String> {
        let mut sessions = self.sessions.lock().await;
        let entry = sessions.get_mut(browser_id).ok_or("Browser session closed during screenshot capture")?;
        let pending = entry.pending_confirmation.as_mut()
            .filter(|_| entry.confirmation_pending)
            .ok_or("Browser screenshot approval was not retained")?;
        let deadline = started_at + SCREENSHOT_TOTAL_TIMEOUT;
        if !screenshot_prompt_has_replay_budget(pending, deadline, replay_budget) {
            public_screenshot_expiry_at(pending, Instant::now());
            self.guard_unresolved_screenshot(browser_id, entry);
            return Err("Browser screenshot approval exceeded the request deadline".into());
        }
        pending.screenshot_dispatch_deadline = Some(deadline - replay_budget);
        public_screenshot_expiry_at(pending, deadline - replay_budget);
        let prompt_id = pending.details.id.clone().ok_or("Browser screenshot approval has no host ID")?;
        let daemon = pending.daemon.clone().ok_or("Browser screenshot approval has no verified daemon")?;
        entry.fail_pending_screenshot("A newer screenshot request replaced this capture");
        let (reply, receiver) = oneshot::channel();
        entry.pending_screenshot = Some(PendingScreenshotCapture {
            request_id: request_id.clone(), prompt_id, daemon, deadline, replay_budget, reply,
        });
        Ok(ScreenshotWait { request_id, deadline, reply: receiver })
    }

    async fn await_pending_screenshot(
        &self, browser_id: &str, wait: ScreenshotWait, started_at: Instant,
    ) -> Result<String, String> {
        let deadline = wait.deadline.min(started_at + SCREENSHOT_TOTAL_TIMEOUT);
        let result = match tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), wait.reply).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("Browser screenshot approval was cancelled".into()),
            Err(_) => Err("Timed out waiting for browser screenshot approval".into()),
        };
        if result.is_err() {
            let mut sessions = self.sessions.lock().await;
            if let Some(entry) = sessions.get_mut(browser_id) {
                if entry.pending_screenshot.as_ref().is_some_and(|capture| capture.request_id == wait.request_id) {
                    self.guard_unresolved_screenshot(browser_id, entry);
                    entry.fail_pending_screenshot("Browser screenshot request ended before approval completed");
                    if let Some(pending) = entry.pending_confirmation.as_mut() {
                        public_screenshot_expiry_at(pending, Instant::now());
                    }
                }
            }
        }
        result
    }

    async fn prepare_screenshot_command_result(
        &self, browser_id: &str, result: BrowserAutomationResult, outcome: BrowserActionOutcome,
        started_at: Instant,
    ) -> Result<CommandResult, String> {
        if outcome == BrowserActionOutcome::ConfirmationPending {
            self.bind_late_screenshot_daemon(browser_id).await?;
            let wait = self.register_pending_screenshot(
                browser_id, result.request_id.clone(), started_at, screenshot_replay_budget(),
            ).await?;
            Ok(CommandResult::Pending(result, wait))
        } else {
            Ok(CommandResult::Ready(result))
        }
    }

    async fn complete_screenshot_command_result(
        &self, browser_id: &str, dispatch: CommandResult, started_at: Instant,
    ) -> Result<BrowserAutomationResult, String> {
        match dispatch {
            CommandResult::Ready(result) => Ok(result),
            CommandResult::Pending(mut result, wait) => {
                let image = self.await_pending_screenshot(browser_id, wait, started_at).await?;
                result.data = serde_json::json!({ "raw": image, "success": true });
                Ok(result)
            }
        }
    }

    async fn complete_screenshot_result(
        &self, browser_id: &str, dispatch: ScreenshotResult, started_at: Instant,
    ) -> Result<String, String> {
        match dispatch {
            ScreenshotResult::Ready(content) => Ok(content),
            ScreenshotResult::Pending(wait) => self.await_pending_screenshot(browser_id, wait, started_at).await,
        }
    }

    pub async fn pending_confirmation(&self, browser_id: &str) -> Result<Option<BrowserPendingConfirmation>, String> {
        validate_session_name(session_name(browser_id))?;
        let mut sessions = self.sessions.lock().await;
        let Some(entry) = sessions.get_mut(browser_id) else { return Ok(None) };
        self.expire_confirmation_if_needed(browser_id, entry);
        let abandoned_capture = entry.pending_confirmation.as_ref().is_some_and(|pending|
            !pending.decision_in_flight && (entry.pending_screenshot.as_ref().is_some_and(|capture|
                capture.reply.is_closed()) || pending.screenshot_dispatch_deadline
                    .is_some_and(|latest| Instant::now() >= latest)));
        if abandoned_capture {
            self.guard_unresolved_screenshot(browser_id, entry);
            entry.fail_pending_screenshot("Browser screenshot approval can no longer reach its caller");
            if let Some(pending) = entry.pending_confirmation.as_mut() {
                public_screenshot_expiry_at(pending, Instant::now());
            }
        }
        Ok(entry.pending_confirmation.as_ref().map(|pending| pending.details.clone()))
    }

    pub async fn respond_confirmation(&self, browser_id: &str, id: &str, approve: bool) -> Result<Option<BrowserPendingConfirmation>, String> {
        let session = session_name(browser_id).to_owned();
        validate_session_name(&session)?;
        if safe_confirmation_id(id).as_deref() != Some(id) {
            return Err("Invalid browser confirmation ID".into());
        }
        let manager = self.clone();
        let browser_id = browser_id.to_owned();
        let id = id.to_owned();
        run_detached_browser_lifecycle(session, async move {
            manager.respond_confirmation_locked(&browser_id, &id, approve).await
        }).await
    }

    async fn respond_confirmation_locked(&self, browser_id: &str, id: &str, approve: bool) -> Result<Option<BrowserPendingConfirmation>, String> {
        self.respond_confirmation_locked_with(browser_id, id, approve,
            |session, port, pending, upstream_id, approve| {
                run_browser_confirmation_decision(&session, port, &pending, &upstream_id, approve)
            }).await
    }

    async fn respond_confirmation_locked_with<F>(
        &self, browser_id: &str, id: &str, approve: bool, decide: F,
    ) -> Result<Option<BrowserPendingConfirmation>, String>
    where
        F: FnOnce(String, u16, PendingBrowserConfirmation, String, bool)
            -> Result<(BrowserPidRecord, BrowserConfirmationResponse), BrowserConfirmationFailure> + Send + 'static,
    {
        let session = session_name(browser_id).to_owned();
        let (port, pending, upstream_id) = {
            let mut sessions = self.sessions.lock().await;
            let entry = sessions.get_mut(browser_id).ok_or("Browser session has no pending confirmation")?;
            self.expire_confirmation_if_needed(browser_id, entry);
            if approve && entry.pending_confirmation.as_ref().is_some_and(|pending|
                pending.details.id.as_deref() == Some(id) && pending.screenshot_caller_ended) {
                return Err("Browser screenshot caller ended; deny the pending approval or close the session".into());
            }
            let screenshot_budget_exhausted = approve && entry.pending_screenshot.as_ref().is_some_and(|capture|
                capture.prompt_id == id && (capture.reply.is_closed()
                    || capture.deadline.saturating_duration_since(Instant::now()) < capture.replay_budget));
            if screenshot_budget_exhausted {
                self.guard_unresolved_screenshot(browser_id, entry);
                entry.fail_pending_screenshot("Browser screenshot approval exceeded the request deadline");
                if let Some(pending) = entry.pending_confirmation.as_mut() {
                    public_screenshot_expiry_at(pending, Instant::now());
                }
                return Err("Browser screenshot approval exceeded the request deadline; deny the pending approval or close the session".into());
            }
            let pending = entry.pending_confirmation.as_mut().ok_or("Browser session has no pending confirmation")?;
            let (pending, upstream_id) = pending.begin_decision(id)?;
            (entry.port, pending, upstream_id)
        };
        let close_dir = if approve && pending.closes_browser {
            run_dir_for_session(&session)
        } else {
            None
        };
        let pending_for_command = pending.clone();
        let session_for_command = session.clone();
        let result = tokio::task::spawn_blocking(move || {
            if screenshot_approval_dispatch_expired(&pending_for_command, approve) {
                return Err(BrowserConfirmationFailure::BeforeSend(
                    "Browser screenshot approval exceeded the request deadline before dispatch".into()));
            }
            decide(session_for_command, port, pending_for_command, upstream_id, approve)
        }).await.map_err(|error| BrowserConfirmationFailure::MaybeApplied(
            format!("Browser confirmation task failed: {error}"), None))
            .and_then(|result| result);
        let result = if approve && pending.closes_browser {
            match result {
                Ok((record, BrowserConfirmationResponse::ResolvedClosed)) => {
                    if pending.daemon.as_ref() != Some(&record) || record.token != browser_owner_token() {
                        Err(BrowserConfirmationFailure::MaybeApplied(
                            "Browser daemon changed before close completed".into(), Some(record),
                        ))
                    } else {
                        let check_session = session.clone();
                        let check_record = record.clone();
                        let departed = if let Some(dir) = close_dir {
                            tokio::task::spawn_blocking(move || {
                                confirmed_browser_close_departed(
                                    &check_session, &dir, &check_record, Instant::now() + CLOSE_TIMEOUT,
                                )
                            }).await.unwrap_or(false)
                        } else {
                            false
                        };
                        if departed {
                            Ok((record, BrowserConfirmationResponse::ResolvedClosed))
                        } else {
                            Err(BrowserConfirmationFailure::MaybeApplied(
                                "Browser close confirmation did not verify daemon departure".into(), Some(record),
                            ))
                        }
                    }
                }
                Ok((record, decision @ BrowserConfirmationResponse::FollowUp(_))) => Ok((record, decision)),
                Ok((record, BrowserConfirmationResponse::ConsumedFailure(error)))
                    if pending.daemon.as_ref() == Some(&record)
                        && record.token == browser_owner_token()
                        && browser_close_policy_denial_error(&error) =>
                {
                    Ok((record, BrowserConfirmationResponse::ConsumedFailure(error)))
                }
                Ok((record, _)) => Err(BrowserConfirmationFailure::MaybeApplied(
                    "Browser close confirmation did not report a completed close".into(), Some(record),
                )),
                Err(error) => Err(error),
            }
        } else {
            result
        };
        let mut sessions = self.sessions.lock().await;
        let entry = sessions.get_mut(browser_id).ok_or("Browser session closed during confirmation")?;
        if entry.pending_confirmation.as_ref().is_none_or(|current| current.daemon != pending.daemon || current.details.id.as_deref() != Some(id)) {
            entry.fail_pending_screenshot("Browser screenshot approval changed while it was processed");
            if result.as_ref().map_or_else(
                |error| error.may_have_applied(), |_| true,
            ) {
                let verified_daemon = match &result {
                    Ok((record, _)) => Some(record.clone()),
                    Err(error) => error.verified_daemon().cloned().or_else(|| pending.daemon.clone()),
                };
                if approve {
                    mark_uncertain_preset_confirmation(entry, id);
                }
                self.confirmation_recovery_required.lock().unwrap()
                    .entry(browser_id.to_owned()).or_insert_with(|| BrowserConfirmationRecovery {
                        daemon: verified_daemon, port,
                    });
                entry.revoke_active_bridges();
                entry.browser_ready = false;
                if entry.pending_confirmation.as_ref().is_some_and(|current|
                    current.details.id.as_deref() == Some(id)) {
                    entry.confirmation_pending = false;
                    entry.pending_confirmation = None;
                }
            }
            return Err("Browser confirmation changed while it was processed".into());
        }
        let (record, mut decision) = match result {
            Ok(known) => {
                entry.pending_confirmation.as_mut().unwrap().decision_in_flight = false;
                known
            }
            Err(error) => {
                if error.may_have_applied() {
                    entry.fail_pending_screenshot("Browser screenshot approval outcome is uncertain");
                    mark_uncertain_preset_confirmation(entry, id);
                    self.confirmation_recovery_required.lock().unwrap()
                        .entry(browser_id.to_owned()).or_insert_with(|| BrowserConfirmationRecovery {
                            daemon: error.verified_daemon().cloned().or_else(|| pending.daemon.clone()), port,
                        });
                    entry.revoke_active_bridges();
                    entry.browser_ready = false;
                    entry.confirmation_pending = false;
                    entry.pending_confirmation = None;
                } else {
                    entry.pending_confirmation.as_mut().unwrap().decision_in_flight = false;
                    if approve && entry.pending_screenshot.as_ref().is_some_and(|capture|
                        capture.prompt_id == id && (capture.reply.is_closed()
                            || screenshot_approval_dispatch_expired(&pending, true))) {
                        self.guard_unresolved_screenshot(browser_id, entry);
                        entry.fail_pending_screenshot("Browser screenshot approval exceeded the request deadline");
                    }
                }
                return Err(error.into_message());
            }
        };
        if approve && pending.closes_browser && matches!(&decision, BrowserConfirmationResponse::ResolvedClosed) {
            Self::finish_closed_browser_entry(entry);
            return Ok(None);
        }
        let record_pid = record.pid;
        let record_start = record.start_time;
        let recovered = matches!(&decision, BrowserConfirmationResponse::Resolved
            | BrowserConfirmationResponse::ResolvedClosed | BrowserConfirmationResponse::ResolvedPath(_))
            && pending.daemon.as_ref() == Some(&record)
            && record.token == browser_owner_token()
            && self.confirmation_recovery_required.lock().unwrap().get(browser_id)
                .is_some_and(|original| original.daemon.as_ref() == Some(&record));
        let preset_phase = preset_phase_for_confirmation(approve, &decision);
        let screenshot_path = match &mut decision {
            BrowserConfirmationResponse::ResolvedPath(path) => Some(std::mem::take(path)),
            _ => None,
        };
        let screenshot_matches = entry.pending_screenshot.as_ref().is_some_and(|capture|
            capture.prompt_id == id && capture.daemon == record);
        if entry.pending_screenshot.is_some() && !screenshot_matches {
            entry.fail_pending_screenshot("Browser screenshot approval no longer matches its capture");
        }
        let mut response = Self::finish_confirmation_decision(entry, &session, record, decision);
        settle_preset_confirmation(entry, id, record_pid, record_start, preset_phase);
        let mut screenshot_delivery = None;
        if screenshot_matches {
            if response.as_ref().ok().and_then(|pending| pending.as_ref()).is_some() {
                let budget = entry.pending_screenshot.as_ref().map(|capture|
                    (capture.deadline, capture.replay_budget));
                let next = budget.and_then(|(deadline, replay_budget)| {
                    let pending = entry.pending_confirmation.as_mut()?;
                    screenshot_prompt_has_replay_budget(pending, deadline, replay_budget).then(|| {
                        pending.screenshot_dispatch_deadline = Some(deadline - replay_budget);
                        public_screenshot_expiry_at(pending, deadline - replay_budget);
                        pending.details.clone()
                    })
                });
                if let Some(next) = next.filter(|prompt| prompt.id.is_some()) {
                    entry.pending_screenshot.as_mut().unwrap().prompt_id = next.id.clone().unwrap();
                    response = Ok(Some(next));
                } else {
                    self.guard_unresolved_screenshot(browser_id, entry);
                    entry.fail_pending_screenshot("Follow-up screenshot approval exceeded the request deadline");
                    if let Some(pending) = entry.pending_confirmation.as_mut() {
                        public_screenshot_expiry_at(pending, Instant::now());
                        response = Ok(Some(pending.details.clone()));
                    }
                }
            } else {
                let result = if !approve {
                    Err("Browser screenshot approval was denied".to_string())
                } else if let Err(error) = &response {
                    Err(error.clone())
                } else {
                    screenshot_path.ok_or_else(|| "Approved screenshot did not return a saved file".to_string())
                };
                if let Some(capture) = entry.pending_screenshot.take() {
                    screenshot_delivery = Some((capture.reply, result));
                }
            }
        }
        if recovered && response.is_ok() {
            self.confirmation_recovery_required.lock().unwrap().remove(browser_id);
        }
        drop(sessions);
        if let Some((reply, result)) = screenshot_delivery {
            if reply.is_closed() {
                return response;
            }
            let result = match result {
                Ok(path) => read_confirmed_screenshot_bounded(path).await,
                Err(error) => Err(error),
            };
            let _ = reply.send(result);
        }
        response
    }

    fn finish_confirmation_decision(
        entry: &mut StreamSession,
        session: &str,
        record: BrowserPidRecord,
        decision: BrowserConfirmationResponse,
    ) -> Result<Option<BrowserPendingConfirmation>, String> {
        let screenshot_caller_ended = entry.pending_confirmation.as_ref()
            .is_some_and(|pending| pending.screenshot_caller_ended);
        let closes_browser = entry.pending_confirmation.as_ref()
            .is_some_and(|pending| pending.closes_browser);
        entry.revoke_active_bridges();
        entry.browser_ready = false;
        entry.running = true;
        refresh_stream_session_identity(entry, &record, session);
        match decision {
            BrowserConfirmationResponse::Resolved | BrowserConfirmationResponse::ResolvedClosed
            | BrowserConfirmationResponse::ResolvedPath(_) => {
                entry.confirmation_pending = false;
                entry.pending_confirmation = None;
                Ok(None)
            }
            BrowserConfirmationResponse::FollowUp(details) => {
                let mut next = PendingBrowserConfirmation::new(details, Some(record));
                next.screenshot_caller_ended = screenshot_caller_ended;
                next.closes_browser = closes_browser;
                let public = next.details.clone();
                entry.confirmation_pending = true;
                entry.pending_confirmation = Some(next);
                Ok(Some(public))
            }
            BrowserConfirmationResponse::ConsumedFailure(error) => {
                entry.confirmation_pending = false;
                entry.pending_confirmation = None;
                Err(format!("Browser action failed after confirmation: {error}"))
            }
        }
    }

    /// Reconcile a provisional `running` flag with the verified daemon after
    /// a first or failed command. The lifecycle gate remains held by callers.
    async fn refresh_running_session(
        &self, browser_id: &str, session: &str, outcome: BrowserActionOutcome,
        details: Option<BrowserConfirmationDetails>,
    ) -> Result<bool, String> {
        let previous = self.sessions.lock().await.get(browser_id)
            .map(|entry| (entry.pid, entry.pid_start_time));
        let lookup_session = session.to_owned();
        // Socket connect and process inspection may wait on the OS. Keep
        // both off the async executor and outside the shared session map.
        let (record, confirmed_gone, endpoint_live) = tokio::task::spawn_blocking(move || {
            let record = live_owned_browser_record(&lookup_session);
            let confirmed_gone = previous.is_some_and(|(pid, start)| {
                pid.is_some_and(process_exit_confirmed)
                    || pid.zip(start).is_some_and(|(old_pid, old_start)| {
                        process_start_time(old_pid).is_some_and(|live_start| live_start != old_start)
                    })
            });
            let endpoint_live = record.is_none() && run_dir_for_session(&lookup_session)
                .map_or(true, |dir| {
                    #[cfg(windows)]
                    if confirmed_gone {
                        if let Some((pid, start)) = previous.and_then(|(pid, start)| pid.zip(start)) {
                            if unambiguous_browser_pid_record_in(
                                browser_record_root_from_daemon_dir(&dir), &lookup_session,
                                |old| old.pid == pid && old.start_time == start
                                    && departed_browser_control_endpoint_absent(&lookup_session, &dir, old),
                            ).is_some() {
                                return false;
                            }
                        }
                    }
                    browser_control_endpoint_ready(&lookup_session, &dir)
                });
            (record, confirmed_gone, endpoint_live)
        })
            .await
            .map_err(|error| format!("Could not inspect browser session {session}: {error}"))?;
        let mut ready = false;
        if let Some(entry) = self.sessions.lock().await.get_mut(browser_id) {
            if outcome == BrowserActionOutcome::ConfirmationPending {
                entry.revoke_active_bridges();
            }
            if record.is_none() {
                if (!confirmed_gone || endpoint_live) && (entry.running || entry.browser_ready || entry.confirmation_pending
                    || outcome == BrowserActionOutcome::ConfirmationPending) {
                    if outcome == BrowserActionOutcome::ConfirmationPending {
                        entry.running = true;
                        entry.browser_ready = false;
                        entry.confirmation_pending = true;
                        if entry.pending_confirmation.is_none() {
                            entry.pending_confirmation = Some(PendingBrowserConfirmation::new(
                                details.clone().unwrap_or(BrowserConfirmationDetails {
                                    id: None,
                                    description: "Browser action requires confirmation".into(),
                                }),
                                None,
                            ));
                        }
                    }
                    let detail = if entry.confirmation_pending { "pending browser daemon" } else { "browser daemon" };
                    return Err(format!("Could not verify {detail} for session {session}"));
                }
            }
            let replaced = record.as_ref().is_some_and(|record| {
                entry.pid.is_some_and(|old_pid| old_pid != record.pid)
                    || entry.pid_start_time.is_some_and(|old_start| old_start != record.start_time)
            });
            if replaced || record.is_none() {
                entry.fail_pending_screenshot("Browser daemon changed before screenshot approval completed");
            }
            ready = record.is_some() && (outcome == BrowserActionOutcome::Completed || (entry.browser_ready && !replaced));
            if outcome == BrowserActionOutcome::ConfirmationPending {
                ready = false;
            }
            entry.running = record.is_some();
            entry.browser_ready = ready;
            if outcome == BrowserActionOutcome::ConfirmationPending && record.is_some() {
                entry.confirmation_pending = true;
                entry.pending_confirmation = Some(PendingBrowserConfirmation::new(
                    details.unwrap_or(BrowserConfirmationDetails {
                        id: None,
                        description: "Browser action requires confirmation".into(),
                    }),
                    record.as_ref().filter(|record| record.token == browser_owner_token()).cloned(),
                ));
            } else if ready || record.is_none() || replaced {
                entry.confirmation_pending = false;
                entry.pending_confirmation = None;
            } else if let (Some(pending), Some(record)) = (entry.pending_confirmation.as_mut(), record.as_ref()) {
                if pending.daemon.is_none() && record.token == browser_owner_token() {
                    pending.daemon = Some(record.clone());
                }
            }
            if let Some(record) = record {
                refresh_stream_session_identity(entry, &record, session_name(browser_id));
            } else {
                entry.pid = None;
                entry.pid_start_time = None;
                entry.stream_generation = 0;
            }
        }
        Ok(ready)
    }

    /// **Deprecated.** No-op kept for binary/source compatibility with any
    /// external caller that linked against the old aliasing-based API.
    ///
    /// The previous design registered the same port under multiple keys
    /// (workspace_id and cli_session_name) so different code paths could
    /// look up the session by whichever id they had. That dual-keying was
    /// the root cause of the leaked-alias bug: `close()` only
    /// cleaned the key it was passed, leaving the alias entry pinning the
    /// port forever.
    ///
    /// All in-tree call sites now allocate by `cli_session_name` directly
    /// (see `control.rs::browser_automation`), so the alias is never
    /// needed. This function is kept as a no-op rather than removed so
    /// downstream forks or stale call sites compile cleanly while we
    /// migrate.
    #[deprecated(
        note = "Allocate ports by cli_session_name directly; no aliasing required."
    )]
    pub async fn ensure_port(&self, _session_key: &str, _port: u16) {
        // Intentionally empty. See doc comment.
    }

    pub async fn spawn(&self, browser_id: &str) -> Result<(), String> {
        let session = session_name(browser_id).to_string();
        validate_session_name(&session)?;
        let manager = self.clone();
        let browser_id = browser_id.to_owned();
        run_detached_browser_lifecycle(session, async move {
            manager.spawn_locked(&browser_id).await
        }).await
    }

    async fn spawn_locked(&self, browser_id: &str) -> Result<(), String> {
        let session = session_name(browser_id).to_string();
        self.require_no_pending_confirmation(browser_id).await?;
        #[cfg(not(windows))]
        self.settle_provisional_session(browser_id, &session, None).await;
        let port = self.allocate_port(browser_id).await?;

        let was_running = {
            let sessions = self.sessions.lock().await;
            sessions.get(browser_id).is_some_and(|s| s.running)
        };
        if was_running {
            let ready = self.refresh_running_session(browser_id, &session, BrowserActionOutcome::Failed, None).await?;
            let pending = self.sessions.lock().await.get(browser_id)
                .is_some_and(|entry| entry.running && entry.confirmation_pending);
            if pending {
                return Err(format!("Browser confirmation is pending for session {session}"));
            }
            if ready {
                return Ok(());
            }
        }

        // The launch shells out to agent-browser (which forks the daemon) and
        // can block on a real page load — run it on a blocking thread with a
        // hard timeout so it can never stall the async runtime (issue #96).
        let (record, outcome, details) = tokio::task::spawn_blocking(move || -> Result<(BrowserPidRecord, BrowserActionOutcome, Option<BrowserConfirmationDetails>), String> {
            require_owned_browser_session(&session)?;
            let bin = resolve_binary()?;
            stop_previous_app_browser_daemon(&session, &bin)?;

            #[cfg(target_os = "windows")]
            let output = {
                // `--executable-path` is a top-level flag — must come before
                // the `open` subcommand or clap rejects it.
                let mut argv: Vec<String> = windows_executable_path_args();
                argv.extend([
                    "open".into(),
                    "about:blank".into(),
                    "--json".into(),
                    "--session".into(),
                    session.clone(),
                ]);
                run_agent_browser_native(&bin, &argv, &session, port, false, OPEN_TIMEOUT)
                    .map_err(|e| format!("Failed to start agent-browser: {}", e))?
            };
            #[cfg(not(target_os = "windows"))]
            let output = {
                let cmd = browser_open_command(&bin, &session, port)?;
                output_capture_and_track_browser_daemon(cmd, OPEN_TIMEOUT, &session)
                    .map_err(|e| format!("Failed to start agent-browser: {}", e))?
            };

            let outcome = browser_action_outcome(output.status.success(), &String::from_utf8_lossy(&output.stdout));
            let details = browser_confirmation_details(&String::from_utf8_lossy(&output.stdout));
            if outcome == BrowserActionOutcome::Failed {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(format!("Failed to start browser: {} {}", String::from_utf8_lossy(&output.stdout), stderr));
            }
            track_current_browser_daemon(&session)
                .map(|record| (record, outcome, details))
                .ok_or_else(|| "Could not verify the started browser daemon".to_string())
        })
        .await
        .map_err(|e| format!("agent-browser spawn task failed: {e}"))??;

        self.sessions.lock().await.entry(browser_id.to_string()).and_modify(|s| {
            if outcome == BrowserActionOutcome::ConfirmationPending {
                s.revoke_active_bridges();
            }
            s.running = true;
            s.browser_ready = outcome == BrowserActionOutcome::Completed;
            s.confirmation_pending = outcome == BrowserActionOutcome::ConfirmationPending;
            s.pending_confirmation = s.confirmation_pending.then(|| PendingBrowserConfirmation::new(
                details.clone().unwrap_or(BrowserConfirmationDetails {
                    id: None,
                    description: "Browser action requires confirmation".into(),
                }),
                (record.token == browser_owner_token()).then(|| record.clone()),
            ));
            s.pid = Some(record.pid);
            s.pid_start_time = Some(record.start_time);
            s.stream_generation = uuid::Uuid::new_v4().as_u128();
        });
        if outcome == BrowserActionOutcome::ConfirmationPending {
            Err(format!("Browser confirmation is pending for session {}", session_name(browser_id)))
        } else {
            Ok(())
        }
    }

    /// Record that a command is about to run and return whether the daemon
    /// was already considered running.
    ///
    /// For every action except "close" this marks the session running BEFORE
    /// the blocking CLI call. The CLI auto-starts the daemon on first
    /// invocation, so it's effectively "running" as soon as we call it.
    /// Setting this early prevents a concurrent start_stream (from
    /// BrowserPane mounting) from killing the daemon mid-command. The prior
    /// flag is returned so the fresh-launch viewport default in run_command
    /// fires exactly once per daemon lifetime.
    ///
    /// "close" only reads the flag: the early-mark exists to protect a
    /// daemon we want alive, which is pointless when we're about to kill it
    /// ourselves — and marking it running would leave a stale `true` behind.
    async fn note_action_start(&self, browser_id: &str, action: &str) -> bool {
        let mut sessions = self.sessions.lock().await;
        match sessions.get_mut(browser_id) {
            Some(s) => {
                if action == "close" {
                    s.running
                } else {
                    let was_running = std::mem::replace(&mut s.running, true);
                    if !was_running {
                        s.stream_generation = uuid::Uuid::new_v4().as_u128();
                    }
                    was_running
                }
            }
            None => false,
        }
    }

    #[cfg(not(windows))]
    async fn prepare_unix_action(
        &self,
        browser_id: &str,
        session: &str,
        action: &str,
        params: &serde_json::Value,
        binary: &str,
    ) -> Result<bool, String> {
        require_unix_browser_launcher(binary)?;
        build_agent_browser_argv_groups(session, action, params)?;
        Ok(self.note_action_start(browser_id, action).await)
    }

    /// Reset session state only after a completed agent-facing close. A
    /// pre-dispatch failure can leave a parked confirmation on the daemon.
    /// The port allocation / map entry stays intact.
    fn finish_closed_browser_entry(entry: &mut StreamSession) {
        entry.fail_pending_screenshot("Browser closed before screenshot approval completed");
        entry.running = false;
        entry.browser_ready = false;
        entry.confirmation_pending = false;
        entry.pending_confirmation = None;
        entry.pid = None;
        entry.pid_start_time = None;
        entry.stream_generation = 0;
        entry.preset_navigation = None;
    }

    async fn note_close_finished(&self, browser_id: &str) {
        let mut sessions = self.sessions.lock().await;
        if let Some(entry) = sessions.get_mut(browser_id) {
            Self::finish_closed_browser_entry(entry);
        }
    }

    async fn guard_uncertain_close(&self, browser_id: &str) {
        let mut sessions = self.sessions.lock().await;
        if let Some(entry) = sessions.get_mut(browser_id) {
            self.guard_unresolved_confirmation(browser_id, entry);
            entry.fail_pending_screenshot("Browser close outcome is uncertain");
            entry.confirmation_pending = false;
            entry.pending_confirmation = None;
        }
    }

    async fn reconcile_action_result(
        &self,
        browser_id: &str,
        session: &str,
        action: &str,
        result: &Result<(BrowserAutomationResult, BrowserActionOutcome), BrowserActionFailure>,
    ) {
        // A JSON error may be returned as a payload after a failed exit, and
        // a confirmation response may exit successfully before the action.
        if action == "close" {
            match result {
                Ok((response, BrowserActionOutcome::Completed)) if browser_close_completed_response(response) => {
                    self.note_close_finished(browser_id).await;
                }
                Ok((response, BrowserActionOutcome::Failed)) if browser_close_policy_denial(response).is_some() => {}
                Ok((response, BrowserActionOutcome::ConfirmationPending)) => {
                    let details = browser_result_confirmation_details(response);
                    let verified = if details.as_ref().and_then(|details| details.id.as_ref()).is_some() {
                        if self.refresh_running_session(browser_id, session, BrowserActionOutcome::ConfirmationPending, details)
                            .await.is_ok() {
                            let mut sessions = self.sessions.lock().await;
                            if let Some(pending) = sessions.get_mut(browser_id)
                                .and_then(|entry| entry.pending_confirmation.as_mut()) {
                                pending.closes_browser = pending.daemon.is_some();
                                pending.closes_browser
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if !verified {
                        self.guard_uncertain_close(browser_id).await;
                    }
                }
                Err(error) if !error.may_have_launched => {}
                _ => self.guard_uncertain_close(browser_id).await,
            }
        } else {
            let outcome = result.as_ref().map_or(BrowserActionOutcome::Failed, |(_, outcome)| *outcome);
            let details = result.as_ref().ok().and_then(|(result, _)| browser_result_confirmation_details(result));
            let _ = self.refresh_running_session(browser_id, session, outcome, details).await;
        }
    }

    #[cfg(not(windows))]
    async fn settle_provisional_session(
        &self,
        browser_id: &str,
        session: &str,
        action_result: Option<(&str, &Result<(BrowserAutomationResult, BrowserActionOutcome), BrowserActionFailure>)>,
    ) {
        // A CLI can exit before its detached daemon publishes a PID. Hold
        // the per-session lifecycle gate through the late tracker, then
        // retire a provisional session only when both PID files and the
        // endpoint are absent. Spawn, command, and pane retries call this too.
        let provisional = self.sessions.lock().await.get(browser_id).is_some_and(|entry| {
            entry.running && entry.pid.is_none() && !entry.browser_ready && !entry.confirmation_pending
        });
        if !provisional || !wait_for_late_browser_daemon_tracking(session).await {
            return;
        }
        if let Some((action, result)) = action_result {
            self.reconcile_action_result(browser_id, session, action, result).await;
        }
        let lookup_session = session.to_owned();
        let confirmed_absent = tokio::task::spawn_blocking(move || {
            retire_exited_provisional_browser_files(&lookup_session);
            let file_absent = |path: Option<PathBuf>| path.is_some_and(|path| {
                matches!(std::fs::symlink_metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
            });
            let Some(dir) = run_dir_for_session(&lookup_session) else { return false };
            let legacy_safe = browser_run_root_for_session(&lookup_session)
                .and_then(|root| legacy_session_pid_path_in(&root, &lookup_session)).is_some_and(|path| {
                match std::fs::symlink_metadata(&path) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
                    Ok(_) => read_browser_pid_record(&path)
                        .map_or_else(|| read_daemon_pid_file(&path).is_some(), |record| {
                            provisional_browser_record_departed(&record, &lookup_session)
                        }),
                    Err(_) => false,
                }
            });
            live_owned_browser_record(&lookup_session).is_none()
                && file_absent(agent_browser_daemon_pid_path(&lookup_session))
                && file_absent(session_pid_path(&lookup_session))
                && legacy_safe
                && probe_browser_control_endpoint(&lookup_session, &dir) == BrowserControlEndpointProbe::Absent
        }).await.unwrap_or(false);
        if confirmed_absent {
            let mut sessions = self.sessions.lock().await;
            if sessions.get(browser_id).is_some_and(|entry| {
                entry.pid.is_none() && !entry.browser_ready && !entry.confirmation_pending
            }) {
                self.retire_stream_allocation(&mut sessions, browser_id);
            }
        }
    }

    pub async fn run_command(&self, browser_id: &str, action: &str, params: serde_json::Value) -> Result<BrowserAutomationResult, String> {
        let started_at = Instant::now();
        let session = session_name(browser_id).to_string();
        validate_session_name(&session)?;
        let manager = self.clone();
        let browser_id = browser_id.to_owned();
        let wait_browser_id = browser_id.clone();
        let action = action.to_owned();
        let dispatch = run_detached_browser_lifecycle(session, async move {
            if action == "screenshot" {
                let (result, outcome) = manager.run_command_locked_with_outcome(
                    &browser_id, &action, params,
                    crate::browser_viewport::configured_default_viewport(), None,
                ).await?;
                manager.prepare_screenshot_command_result(&browser_id, result, outcome, started_at).await
            } else {
                manager.run_command_locked(
                    &browser_id, &action, params,
                    crate::browser_viewport::configured_default_viewport(),
                ).await.map(CommandResult::Ready)
            }
        }).await?;
        self.complete_screenshot_command_result(&wait_browser_id, dispatch, started_at).await
    }

    /// Direct stream and OS input must share the confirmation lifecycle
    /// gate with CLI actions. Otherwise input could pass a recovery check
    /// just before a lost confirmation reply closes the session.
    pub(crate) async fn run_direct_input_action(
        &self, browser_id: &str, action: &str, params: serde_json::Value,
    ) -> Result<BrowserAutomationResult, String> {
        let session = session_name(browser_id).to_owned();
        validate_session_name(&session)?;
        let manager = self.clone();
        let browser_id = browser_id.to_owned();
        let action = action.to_owned();
        run_detached_browser_lifecycle(session, async move {
            manager.require_no_pending_confirmation(&browser_id).await?;
            match action.as_str() {
                "click_at" | "type_at" | "scroll_at" | "key_press" | "drag" => {
                    let identity = manager.verified_stream_identity(&browser_id).await?;
                    crate::stream_input::handle_vision_action(identity, &action, params, &browser_id).await
                }
                "click_os" | "type_os" => {
                    crate::os_input::handle_os_action(&action, params, &browser_id).await
                }
                _ => Err(format!("Unknown direct browser action: {action}")),
            }
        }).await
    }

    /// Submit the pane's preset URL at most once for each verified daemon.
    /// This shares the command lifecycle gate, so a remounted pane waits for
    /// an in-flight open and observes its result instead of replaying it.
    pub async fn ensure_preset_navigation(
        &self, browser_id: &str, url: String, retry_failed: bool,
    ) -> Result<BrowserPresetNavigationStatus, String> {
        let session = session_name(browser_id).to_string();
        validate_session_name(&session)?;
        let manager = self.clone();
        let browser_id = browser_id.to_owned();
        run_detached_browser_lifecycle(session, async move {
            manager.ensure_preset_navigation_locked(&browser_id, url, retry_failed).await
        }).await
    }

    /// Read the cached preset result without running an action. Remote panes
    /// use this to notice a host approval without receiving its prompt token.
    pub async fn preset_navigation_status(
        &self, browser_id: &str,
    ) -> Result<Option<BrowserPresetNavigationStatus>, String> {
        validate_session_name(session_name(browser_id))?;
        self.clear_expired_confirmation(browser_id).await;
        let mut sessions = self.sessions.lock().await;
        let Some(stream) = sessions.get_mut(browser_id) else { return Ok(None) };
        let attempt = stream.preset_navigation.clone();
        let preset_prompt_pending = attempt.as_ref().is_some_and(|attempt| pending_preset_matches(stream, attempt));
        if (stream.confirmation_pending || stream.pending_confirmation.is_some()) && !preset_prompt_pending {
            // A separate approval blocks navigation, but its prompt belongs
            // to the host and must not be exposed through this status read.
            return Ok(Some(BrowserPresetNavigationStatus::ApprovalPending));
        }
        let Some(attempt) = attempt else { return Ok(None) };
        let tracked = stream.pid.zip(stream.pid_start_time).map(|(pid, start_time)| BrowserStreamIdentity {
            port: stream.port, pid, start_time, generation: stream.stream_generation,
            listener_token: attempt.identity.listener_token,
        });
        let status = match attempt.phase {
            PresetNavigationPhase::Running if tracked == Some(attempt.identity) => Some(BrowserPresetNavigationStatus::Pending),
            PresetNavigationPhase::Pending if preset_prompt_pending => Some(BrowserPresetNavigationStatus::Pending),
            PresetNavigationPhase::Pending => {
                stream.preset_navigation.as_mut().unwrap().phase = PresetNavigationPhase::Failed;
                Some(BrowserPresetNavigationStatus::Failed)
            }
            PresetNavigationPhase::Completed if tracked == Some(attempt.identity) => Some(BrowserPresetNavigationStatus::Completed),
            PresetNavigationPhase::Failed if tracked.is_some_and(|current| same_stream_process(current, attempt.identity)) => Some(BrowserPresetNavigationStatus::Failed),
            PresetNavigationPhase::FailedAmbiguous => Some(BrowserPresetNavigationStatus::Failed),
            _ => None,
        };
        Ok(status)
    }

    async fn ensure_preset_navigation_locked(
        &self, browser_id: &str, url: String, retry_failed: bool,
    ) -> Result<BrowserPresetNavigationStatus, String> {
        let (recovery, _) = self.confirmation_state_after_expiry(browser_id).await;
        if recovery {
            return Err(Self::confirmation_recovery_error(browser_id));
        }
        {
            let mut sessions = self.sessions.lock().await;
            if let Some(stream) = sessions.get_mut(browser_id) {
                let matching = stream.preset_navigation.as_ref()
                    .is_some_and(|attempt| pending_preset_matches(stream, attempt));
                if matching {
                    // PID discovery may have completed while the prompt was
                    // parked. Keep the same-process attempt on that generation.
                    if stream.pid == stream.preset_navigation.as_ref().map(|attempt| attempt.identity.pid)
                        && stream.pid_start_time == stream.preset_navigation.as_ref().map(|attempt| attempt.identity.start_time)
                        && stream.stream_generation != 0 {
                        stream.preset_navigation.as_mut().unwrap().identity.generation = stream.stream_generation;
                    }
                    return Ok(BrowserPresetNavigationStatus::Pending);
                }
            }
        }

        // Reverify before accepting a cached completion or issuing a new open.
        let identity = self.verified_stream_identity(browser_id).await?;
        {
            let mut sessions = self.sessions.lock().await;
            let stream = sessions.get_mut(browser_id)
                .ok_or_else(|| "Browser session closed before preset navigation".to_string())?;
            if let Some(status) = begin_preset_navigation(stream, identity, retry_failed) {
                return Ok(status);
            }
        }

        let result = self.run_command_locked_with_outcome(
            browser_id,
            "open",
            serde_json::json!({"url": url}),
            crate::browser_viewport::configured_default_viewport(),
            Some(identity),
        ).await;
        let (pending_id, tracked_identity) = self.sessions.lock().await.get(browser_id).map_or((None, None), |stream| {
            let tracked = stream.pid.zip(stream.pid_start_time).map(|(pid, start_time)| BrowserStreamIdentity {
                port: stream.port, pid, start_time, generation: stream.stream_generation,
                listener_token: identity.listener_token,
            });
            (matching_preset_prompt_id(stream, identity, cfg!(target_os = "windows")), tracked)
        });
        let outcome = result.as_ref().ok().map(|(_, outcome)| *outcome);
        let (phase, response, prompt_id) = if let Some((phase, status, prompt_id)) = classify_preset_noncompleted_outcome(
            pending_id,
            outcome,
            cfg!(target_os = "windows"),
        ) {
            (phase, Ok(status), prompt_id)
        } else {
            let (phase, response) = classify_completed_preset_verification(
                identity, self.verified_stream_identity(browser_id).await, cfg!(target_os = "windows"),
            );
            (phase, response, None)
        };
        let mut stored = false;
        if let Some(stream) = self.sessions.lock().await.get_mut(browser_id) {
            stored = settle_preset_navigation(stream, identity, tracked_identity, phase, prompt_id);
        }
        if !stored { return Ok(BrowserPresetNavigationStatus::Failed); }
        response
    }

    async fn run_command_locked(
        &self,
        browser_id: &str,
        action: &str,
        params: serde_json::Value,
        default_viewport: Option<crate::browser_viewport::ViewportSpec>,
    ) -> Result<BrowserAutomationResult, String> {
        self.run_command_locked_with_outcome(browser_id, action, params, default_viewport, None)
            .await.map(|(result, _)| result)
    }

    async fn run_command_locked_with_outcome(
        &self,
        browser_id: &str,
        action: &str,
        params: serde_json::Value,
        default_viewport: Option<crate::browser_viewport::ViewportSpec>,
        expected_identity: Option<BrowserStreamIdentity>,
    ) -> Result<(BrowserAutomationResult, BrowserActionOutcome), String> {
        let session = session_name(browser_id).to_string();
        let (recovery_required, pending) = self.confirmation_state_after_expiry(browser_id).await;
        if recovery_required {
            return Err(Self::confirmation_recovery_error(browser_id));
        }
        if pending {
            return Err(format!("Browser confirmation is pending for session {session}"));
        }
        #[cfg(not(windows))]
        self.settle_provisional_session(browser_id, &session, None).await;
        self.require_no_pending_confirmation(browser_id).await?;
        let port = self.allocate_port(browser_id).await?;
        let browser_binary = self.browser_binary()?;
        // Reject an invalid requested action before a configured viewport
        // could launch a daemon for a command that will never run.
        #[cfg(windows)]
        let was_running = {
            build_agent_browser_argv_groups(&session, action, &params)?;
            self.note_action_start(browser_id, action).await
        };
        #[cfg(not(windows))]
        let was_running = self.prepare_unix_action(
            browser_id, &session, action, &params, &browser_binary,
        ).await?;

        // User-configured default viewport (`browser.default_viewport`,
        // synced settings): apply it to a freshly launched daemon BEFORE the
        // requested action, so even a first-command screenshot renders at
        // the user's preferred size (e.g. 2560×1440 to match their monitor)
        // instead of the agent-browser built-in. Only when the setting is
        // present — unset keeps today's behavior byte-for-byte. Skipped for:
        // - "viewport": the caller is setting an explicit size anyway;
        // - "close": don't boot a daemon just to resize-then-kill it.
        // Never re-applied to a running daemon, so an agent's own viewport
        // choice survives subsequent commands. Best-effort: a failure here
        // must not block the real action.
        let mut viewport_may_have_launched = false;
        if !was_running && action != "viewport" && action != "close" {
            if let Some(spec) = default_viewport {
                let bid = browser_id.to_string();
                let vp_params = crate::browser_viewport::socket_action(spec);
                let viewport_binary = browser_binary.clone();
                let viewport_result = tokio::task::spawn_blocking(move || {
                    execute_agent_browser_action_with_binary(&bid, "viewport", vp_params, port, None, viewport_binary)
                })
                .await;
                viewport_may_have_launched = match viewport_result {
                    Ok(Ok(_)) | Err(_) => true,
                    Ok(Err(error)) => error.may_have_launched,
                };
            }
        }

        // Run the (timeout-bounded) CLI work on a blocking thread so a slow
        // agent-browser round-trip never stalls the async executor.
        let owned_browser_id = browser_id.to_string();
        let owned_action = action.to_string();
        let result = tokio::task::spawn_blocking(move || {
            execute_agent_browser_action_with_binary(&owned_browser_id, &owned_action, params, port, expected_identity, browser_binary)
        })
        .await
        .map_err(|e| BrowserActionFailure::after_launch(format!("agent-browser action task failed: {e}")))
        .and_then(|result| result);

        self.reconcile_action_attempt(
            browser_id, &session, action, was_running, viewport_may_have_launched, &result,
        ).await;

        if action == "close" {
            self.require_confirmation_recovered(browser_id)?;
            if let Ok((response, outcome)) = &result {
                match outcome {
                    BrowserActionOutcome::Completed => {}
                    BrowserActionOutcome::ConfirmationPending => {
                        return Err(format!("Browser confirmation is pending for session {session}"));
                    }
                    BrowserActionOutcome::Failed => {
                        return Err(browser_close_policy_denial(response)
                            .unwrap_or("Browser close failed").to_owned());
                    }
                }
            }
        }

        result.map_err(|error| error.message)
    }

    async fn reconcile_action_attempt(
        &self,
        browser_id: &str,
        session: &str,
        action: &str,
        was_running: bool,
        viewport_may_have_launched: bool,
        result: &Result<(BrowserAutomationResult, BrowserActionOutcome), BrowserActionFailure>,
    ) {
        // The agent-facing "close" goes through run_command (not close()),
        // so completed attempts must reset its state before the next open.
        let before_launch = result.as_ref().err().is_some_and(|error| !error.may_have_launched);
        if before_launch && !viewport_may_have_launched {
            if !was_running {
                let mut sessions = self.sessions.lock().await;
                if let Some(entry) = sessions.get_mut(browser_id) {
                    if entry.pid.is_none() && !entry.browser_ready && !entry.confirmation_pending {
                        entry.running = false;
                    }
                }
            }
        } else {
            self.reconcile_action_result(browser_id, session, action, result).await;
            #[cfg(not(windows))]
            if !was_running && action != "close" {
                self.settle_provisional_session(browser_id, session, Some((action, result))).await;
            }
        }
    }

    async fn reconcile_screenshot_confirmation(
        &self, browser_id: &str, session: &str, stdout: &str, status_success: bool,
    ) -> Result<Option<String>, String> {
        if browser_action_outcome(status_success, stdout) != BrowserActionOutcome::ConfirmationPending {
            return Ok(None);
        }
        let request_id = make_request_id();
        let result = Ok((BrowserAutomationResult {
            request_id: request_id.clone(),
            browser_id: browser_id.to_owned(),
            data: serde_json::json!({ "raw": stdout }),
            message: None,
        }, BrowserActionOutcome::ConfirmationPending));
        self.reconcile_action_result(browser_id, session, "screenshot", &result).await;
        Ok(Some(request_id))
    }

    pub async fn get_screenshot(&self, browser_id: &str) -> Result<String, String> {
        let started_at = Instant::now();
        let session = session_name(browser_id).to_string();
        validate_session_name(&session)?;
        let manager = self.clone();
        let browser_id = browser_id.to_owned();
        let wait_browser_id = browser_id.clone();
        let dispatch = run_detached_browser_lifecycle(session, async move {
            manager.get_screenshot_locked(&browser_id, started_at).await
        }).await?;
        self.complete_screenshot_result(&wait_browser_id, dispatch, started_at).await
    }

    async fn get_screenshot_locked(&self, browser_id: &str, started_at: Instant) -> Result<ScreenshotResult, String> {
        self.require_no_pending_confirmation(browser_id).await?;
        let session = session_name(browser_id).to_string();
        let port = self.allocate_port(browser_id).await?;
        let session_for_command = session.clone();
        let bin = self.browser_binary()?;

        // Keep both the CLI call and the later bounded file read off the
        // async executor.
        let (stdout, status_success) = tokio::task::spawn_blocking(move || {
            capture_screenshot_with_binary(&session_for_command, port, &bin)
        })
        .await
        .map_err(|e| format!("agent-browser screenshot task failed: {e}"))??;
        if let Some(request_id) = self.reconcile_screenshot_confirmation(browser_id, &session, &stdout, status_success).await? {
            self.bind_late_screenshot_daemon(browser_id).await?;
            let wait = self.register_pending_screenshot(
                browser_id, request_id, started_at, screenshot_replay_budget(),
            ).await?;
            Ok(ScreenshotResult::Pending(wait))
        } else {
            Ok(ScreenshotResult::Ready(screenshot_content_bounded(stdout).await?))
        }
    }

    /// Atomic teardown for a session. Ordered so each step's failure
    /// leaves the system in a recoverable state:
    ///
    ///   1. Pin any pending approval for recovery, then pop the session from
    ///      the map under the lock so later callers cannot reuse it.
    ///   2. Verify the daemon's process marker, session, and start time.
    ///   3. Close the verified daemon using the platform's bound process or
    ///      control peer, with a Linux pidfd fallback when necessary.
    ///   4. Clean up our PID file in the private record directory.
    ///
    /// Pending Chrome cleanup or an unconfirmed close restores the session
    /// and returns a retryable error. An uncertain confirmation also returns a
    /// retryable error until teardown or a verified reset clears its recovery
    /// guard. Other teardown failures remain best-effort.
    pub async fn close(&self, browser_id: &str) -> Result<(), String> {
        let session = session_name(browser_id).to_string();
        validate_session_name(&session)?;
        let manager = self.clone();
        let browser_id = browser_id.to_owned();
        run_detached_browser_lifecycle(session, async move {
            manager.close_locked(&browser_id).await
        }).await
    }

    async fn close_locked(&self, browser_id: &str) -> Result<(), String> {
        let session = session_name(browser_id).to_string();

        // Step 1: pin a pending approval before retiring its session state.
        let (removed, recovery) = {
            let mut sessions = self.sessions.lock().await;
            if let Some(entry) = sessions.get_mut(browser_id) {
                if entry.confirmation_pending || entry.pending_confirmation.is_some()
                    || entry.pending_screenshot.is_some()
                {
                    self.guard_unresolved_confirmation(browser_id, entry);
                }
            }
            let removed = sessions.remove(browser_id);
            self.ambiguous_presets.lock().unwrap().remove(browser_id);
            let recovery = self.confirmation_recovery_required.lock().unwrap().get(browser_id).cloned();
            (removed, recovery)
        };
        // Capture the old control namespace before teardown can change the
        // path selected by run_dir_for_session.
        let recovery_dir = recovery.as_ref().and_then(|_| run_dir_for_session(&session));
        #[cfg(not(target_os = "macos"))]
        let had_session = removed.is_some();
        #[cfg(target_os = "macos")]
        let closing_files = if let Some(removed) = removed.as_ref() {
            let session = session.clone();
            let removed_identity = removed.pid.zip(removed.pid_start_time);
            tokio::task::spawn_blocking(move || {
                let dir = run_dir_for_session(&session)?;
                let root = browser_record_root_from_daemon_dir(&dir);
                let (_, record) = if let Some((pid, start)) = removed_identity {
                    unambiguous_browser_pid_record_in(root, &session, |record| {
                        record.pid == pid && record.start_time == start
                    })?
                } else {
                    // A provisional close may lack a tracked PID. Capture only
                    // a live daemon whose control directory and owner match.
                    unambiguous_browser_pid_record_in(root, &session, |record| {
                        record.token == browser_owner_token()
                            && browser_process_uses_control_dir(record, &session, &dir)
                    })?
                };
                if record.token != browser_owner_token()
                {
                    return None;
                }
                let files = capture_closed_browser_files(&dir, &session, &record)?;
                Some((dir, record, files))
            })
            .await
            .ok()
            .flatten()
        } else {
            None
        };

        // Steps 2–3 spawn external processes for a verified daemon. They are compiled
        // out of unit-test builds: the close() tests assert session-map and
        // port-allocator semantics and must not depend on a real
        // agent-browser binary on the test host. Every CLI/kill invocation
        // now carries a hard timeout, and the whole teardown runs on a
        // blocking thread so a wedged daemon can't hang close() or stall the
        // async executor — the failure mode that hung `cargo test` to the
        // 30-minute CI job timeout on Windows runners (issue #96).
        #[cfg(not(test))]
        let shutdown_outcome = {
            let session_for_shutdown = session.clone();
            let removed_pid = removed.as_ref().and_then(|stream| stream.pid);
            let pinned_daemon = recovery.as_ref().and_then(|guard| guard.daemon.clone());
            tokio::task::spawn_blocking(move || {
                Self::shutdown_session_processes(&session_for_shutdown, removed_pid, pinned_daemon)
            })
            .await
            .unwrap_or(BrowserDaemonStopOutcome::Attempted)
        };
        #[cfg(test)]
        let shutdown_outcome = BrowserDaemonStopOutcome::Attempted;

        self.restore_pending_close_session(browser_id, removed, shutdown_outcome).await?;

        // Failed stream attempts keep their launch marker even after the
        // taken port allocation is released. Closing the pane retries
        // verified cleanup of any still-live daemon from those attempts.
        #[cfg(unix)]
        let had_failed_attempts = tokio::task::spawn_blocking({
            let session = session.clone();
            move || stop_failed_stream_daemons_on_close(&session)
        })
        .await
        .unwrap_or(false);
        #[cfg(not(unix))]
        let had_failed_attempts = false;

        // Keep the ownership record if verified teardown failed so the
        // process-exit sweep can retry stopping the same daemon.
        #[cfg(not(target_os = "macos"))]
        {
            if had_session || had_failed_attempts {
                let session = session.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let owned_daemon_still_running = read_agent_browser_daemon_pid(&session)
                        .and_then(|pid| owned_browser_pid(&session, pid))
                        .is_some_and(|record| browser_process_matches(&record, &session));
                    #[cfg(target_os = "linux")]
                    let namespace_clear = linux_browser_close_namespaces_clear(&session);
                    // Keep the Windows record for guarded retry: a foreign
                    // process may reuse the former control port after close.
                    #[cfg(windows)]
                    let namespace_clear = false;
                    #[cfg(not(any(target_os = "linux", windows)))]
                    let namespace_clear = true;
                    if !owned_daemon_still_running && namespace_clear {
                        clear_session_pid(&session);
                    }
                })
                .await;
            }
        }
        // A daemon can exit between the first ownership check and the peer
        // close. Retire only the files captured before teardown, and keep
        // the record if a replacement endpoint or file appeared.
        #[cfg(target_os = "macos")]
        {
            let _ = had_failed_attempts;
            if let Some((dir, record, files)) = closing_files {
                let cleanup_session = session.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    cleanup_closed_browser_files(&dir, &cleanup_session, &record, &files, || {
                        macos_browser_process_exited(&record)
                    })
                })
                .await;
            }
        }

        // Close is best-effort. A failed teardown must not let a later
        // allocation attach to the daemon whose confirmation is unresolved.
        if let Some(recovery) = recovery {
            let expected = recovery.clone();
            let session_for_check = session.clone();
            let departed = tokio::task::spawn_blocking(move || match recovery.daemon {
                Some(record) => {
                    #[cfg(target_os = "macos")]
                    let process_gone = macos_browser_process_exited(&record);
                    #[cfg(not(target_os = "macos"))]
                    let process_gone = process_exit_confirmed(record.pid)
                        || (record.native_start && process_start_time(record.pid)
                            .is_some_and(|start| start != record.start_time));
                    process_gone && recovery_dir.as_ref().is_some_and(|dir| {
                        let endpoint_absent = probe_browser_control_endpoint(&session_for_check, dir)
                            == BrowserControlEndpointProbe::Absent;
                        #[cfg(windows)]
                        let endpoint_absent = endpoint_absent || departed_pinned_browser_control_endpoint_absent(
                            &session_for_check, dir, &record,
                        );
                        endpoint_absent
                    })
                }
                None => confirmation_recovery_namespace_clear(&session_for_check)
                    && std::net::TcpListener::bind(("127.0.0.1", recovery.port)).is_ok(),
            }).await.unwrap_or(false);
            if departed {
                let mut guards = self.confirmation_recovery_required.lock().unwrap();
                if guards.get(browser_id) == Some(&expected) {
                    guards.remove(browser_id);
                }
            }
        }

        if self.confirmation_recovery_required.lock().unwrap().contains_key(browser_id) {
            return Err(format!(
                "Browser confirmation recovery for session {session} is unverified; retry close after the daemon exits",
            ));
        }

        Ok(())
    }

    async fn restore_pending_close_session(
        &self,
        browser_id: &str,
        removed: Option<StreamSession>,
        outcome: BrowserDaemonStopOutcome,
    ) -> Result<(), String> {
        let retry_error = match outcome {
            BrowserDaemonStopOutcome::CleanupPending => Some(MANAGED_CHROME_CLEANUP_PENDING_ERROR),
            BrowserDaemonStopOutcome::Unconfirmed => Some(BROWSER_CLOSE_UNCONFIRMED_ERROR),
            BrowserDaemonStopOutcome::Attempted => None,
        };
        if let Some(error) = retry_error {
            if let Some(mut removed) = removed {
                removed.revoke_active_bridges();
                removed.fail_pending_screenshot("Browser close is still pending; retry the screenshot");
                removed.running = true;
                removed.browser_ready = false;
                removed.confirmation_pending = false;
                removed.pending_confirmation = None;
                removed.stream_generation = 0;
                removed.preset_navigation = None;
                self.sessions.lock().await.insert(browser_id.to_owned(), removed);
            }
            return Err(error.into());
        }
        Ok(())
    }

    /// Best-effort teardown of the daemon behind a closed session. Linux
    /// uses CLI close with a pidfd fallback; macOS sends close to a verified
    /// control peer. This can block, so close runs it off the async executor.
    #[cfg(not(test))]
    fn shutdown_session_processes(
        session: &str, removed_pid: Option<u32>, pinned_daemon: Option<BrowserPidRecord>,
    ) -> BrowserDaemonStopOutcome {
        let record = match pinned_daemon {
            Some(pinned) => shutdown_record_owned_by_this_app(session, Some(pinned.pid))
                .filter(|record| record == &pinned),
            None => shutdown_record_owned_by_this_app(session, removed_pid),
        };
        let Some(record) = record else { return BrowserDaemonStopOutcome::Attempted };
        if let Ok(bin) = resolve_binary() {
            stop_owned_browser_daemon(session, &record, &bin)
        } else {
            kill_verified_browser_pid(&record, session)
        }
    }

    /// Start the browser session and return the WebSocket stream URL.
    ///
    /// With agent-browser v0.24.0+, the Rust daemon auto-starts on first
    /// command and streaming is enabled by default. The flow is:
    ///   1. Allocate a unique port for this session.
    ///   2. Set `AGENT_BROWSER_STREAM_PORT` so the daemon binds to our port.
    ///   3. Run `agent-browser open` to trigger daemon + browser launch,
    ///      with stderr redirected to `~/.codemux/run/agent-browser-{name}.log`
    ///      so the next investigation has a paper trail.
    ///   4. Probe the port and read its WebSocket status — only mark
    ///      `running = true` when its owned daemon reports an attached browser. The
    ///      old "sleep(1s) and trust" approach lied to the frontend when
    ///      the daemon crashed mid-startup, leaving the BrowserPane to
    ///      retry-loop a dead URL forever.
    ///   5. Capture the daemon PID from `~/.codemux/run/{name}.pid` and
    ///      mirror it into our own `~/.codemux/run/{name}.pid` so the next
    ///      process-tree teardown can target it directly.
    ///   6. Return the WebSocket URL.
    pub async fn start_stream(&self, browser_id: &str) -> Result<String, String> {
        let session = session_name(browser_id).to_string();
        validate_session_name(&session)?;
        let manager = self.clone();
        let browser_id = browser_id.to_owned();
        run_detached_browser_lifecycle(session, async move {
            manager.start_stream_locked(&browser_id).await
        }).await
    }

    async fn note_stream_open_confirmation_pending(
        &self,
        browser_id: &str,
        port_alive: bool,
        record: Option<BrowserPidRecord>,
        details: Option<BrowserConfirmationDetails>,
    ) {
        self.sessions.lock().await.entry(browser_id.to_string()).and_modify(|entry| {
            entry.fail_pending_screenshot("Browser approval changed before screenshot capture completed");
            entry.revoke_active_bridges();
            entry.running = port_alive;
            entry.browser_ready = false;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(PendingBrowserConfirmation::new(
                details.clone().unwrap_or(BrowserConfirmationDetails {
                    id: None,
                    description: "Browser action requires confirmation".into(),
                }),
                record.as_ref().filter(|record| record.token == browser_owner_token()).cloned(),
            ));
            if let Some(record) = &record {
                entry.pid = Some(record.pid);
                entry.pid_start_time = Some(record.start_time);
            }
        });
    }

    async fn reconcile_existing_stream_attachment(
        &self,
        browser_id: &str,
        session: &str,
        attachment: BrowserAttachment,
    ) -> Result<bool, String> {
        let mut sessions = self.sessions.lock().await;
        self.require_confirmation_recovered(browser_id)?;
        match attachment {
            BrowserAttachment::Attached => {
                let stream = sessions.get_mut(browser_id)
                    .ok_or_else(|| format!("Browser session {session} closed during attachment check"))?;
                if stream.confirmation_pending || stream.pending_confirmation.is_some() {
                    return Err(format!("Browser confirmation is pending for session {session}"));
                }
                stream.running = true;
                stream.browser_ready = true;
                Ok(true)
            }
            BrowserAttachment::Unattached => {
                if sessions.get(browser_id).is_some_and(|stream| stream.confirmation_pending) {
                    Err(format!("Browser confirmation is pending for session {session}"))
                } else {
                    Ok(false)
                }
            }
            BrowserAttachment::Inconclusive => {
                Err(format!("Could not verify browser attachment for session {session}"))
            }
        }
    }

    async fn reconcile_existing_stream_listener(
        &self,
        browser_id: &str,
        session: &str,
        port: u16,
        ownership: Option<bool>,
    ) -> Result<(), String> {
        match ownership {
            Some(true) => Ok(()),
            Some(false) => {
                let mut sessions = self.sessions.lock().await;
                if let Some(entry) = sessions.get_mut(browser_id).filter(|entry| entry.port == port) {
                    self.expire_confirmation_if_needed(browser_id, entry);
                    let mut recovery = self.confirmation_recovery_required.lock().unwrap().contains_key(browser_id);
                    if !recovery && entry.pending_screenshot.is_some()
                        && !entry.confirmation_pending && entry.pending_confirmation.is_none() {
                        self.guard_unresolved_screenshot(browser_id, entry);
                        entry.fail_pending_screenshot("Browser stream listener was lost during screenshot recovery");
                        recovery = true;
                    }
                    if recovery || entry.confirmation_pending || entry.pending_confirmation.is_some() {
                        // A lost stream listener does not prove that the
                        // separate control daemon released its parked action.
                        entry.revoke_active_bridges();
                        entry.running = false;
                        entry.browser_ready = false;
                        return Err(if recovery { Self::confirmation_recovery_error(browser_id) }
                            else { format!("Browser confirmation is pending for session {session}") });
                    }
                }
                drop(sessions);
                self.clear_stale_running_stream_allocation(browser_id, port).await;
                Err(format!("Browser stream port {port} is not owned by session {session}"))
            }
            None => Err(format!("Could not verify stream listener ownership for session {session}")),
        }
    }

    async fn reconcile_existing_stream_process(
        &self,
        browser_id: &str,
        session: &str,
        port: u16,
        expected_pid: u32,
        record: Option<BrowserPidRecord>,
        ownership: Option<bool>,
    ) -> Result<BrowserPidRecord, String> {
        let expected_start = self.sessions.lock().await.get(browser_id).and_then(|entry| entry.pid_start_time);
        let lookup_session = session.to_owned();
        let record_missing = record.is_none();
        // Process inspection and Unix socket connection can block. Do not
        // hold up the async executor while checking whether a session exited.
        let departed = tokio::task::spawn_blocking(move || -> Result<Option<&'static str>, String> {
            let reused = expected_start.is_some_and(|start| {
                process_start_time(expected_pid).is_some_and(|current| current != start)
            });
            if reused {
                let dir = run_dir_for_session(&lookup_session)
                    .ok_or_else(|| format!("Cannot inspect browser session {lookup_session}"))?;
                if read_daemon_pid_file(&dir.join(format!("{lookup_session}.pid"))) == Some(expected_pid) {
                    let old = unambiguous_browser_pid_record_in(
                        browser_record_root_from_daemon_dir(&dir), &lookup_session,
                        |old| old.pid == expected_pid && Some(old.start_time) == expected_start,
                    ).map(|(_, record)| record)
                        .ok_or_else(|| format!("Could not retire replaced browser session {lookup_session}"))?;
                    if !cleanup_reused_browser_lock_files_in(&dir, &lookup_session, &old) {
                        return Err(format!("Could not retire replaced browser session {lookup_session}"));
                    }
                } else if !departed_tracked_browser_endpoint_absent(
                    &lookup_session, &dir, expected_pid, expected_start,
                ) {
                    return Err(format!("Could not verify replaced browser session {lookup_session} control endpoint"));
                }
                return Ok(Some("daemon was replaced"));
            }
            if record_missing && process_exit_confirmed(expected_pid) {
                let endpoint_absent = run_dir_for_session(&lookup_session)
                    .is_some_and(|dir| departed_tracked_browser_endpoint_absent(
                        &lookup_session, &dir, expected_pid, expected_start,
                    ));
                if !endpoint_absent {
                    return Err(format!("Could not verify browser session {lookup_session} control endpoint"));
                }
                return Ok(Some("daemon exited"));
            }
            Ok(None)
        })
        .await
        .map_err(|error| format!("Could not inspect browser session {session}: {error}"))??;
        if let Some(reason) = departed {
            {
                let mut sessions = self.sessions.lock().await;
                if let Some(entry) = sessions.get_mut(browser_id).filter(|entry| entry.port == port) {
                    self.expire_confirmation_if_needed(browser_id, entry);
                    if entry.confirmation_pending || entry.pending_confirmation.is_some()
                        || entry.pending_screenshot.is_some() {
                        self.guard_unresolved_confirmation(browser_id, entry);
                        entry.fail_pending_screenshot("Browser daemon exited before approval completed");
                        entry.confirmation_pending = false;
                        entry.pending_confirmation = None;
                    }
                }
            }
            self.clear_stale_running_stream_allocation(browser_id, port).await;
            return Err(format!("Browser session {session} {reason}"));
        }
        if record.as_ref().is_some_and(|record| record.pid != expected_pid) {
            return Err(format!("Could not verify browser session {session} daemon identity"));
        }
        self.reconcile_existing_stream_listener(browser_id, session, port, ownership).await?;
        record.ok_or_else(|| format!("Could not verify ownership of browser session {session}"))
    }

    async fn start_stream_locked(&self, browser_id: &str) -> Result<String, String> {
        let session = session_name(browser_id).to_string();
        let (recovery, _) = self.confirmation_state_after_expiry(browser_id).await;
        if recovery {
            return Err(Self::confirmation_recovery_error(browser_id));
        }
        #[cfg(not(windows))]
        self.settle_provisional_session(browser_id, &session, None).await;

        // The per-session lifecycle gate serializes competing starts and
        // commands for this session. A manager-wide gate would make starts
        // for unrelated sessions wait after their callers were cancelled.
        // Re-check running after acquiring that session gate.
        // A tracked daemon might still have a live browser. Verify its
        // listener and attachment before deciding whether to reuse it.
        if let Some(port) = self.get_port(browser_id).await {
            let (tracked, mut ready_pid, confirmation_pending) = {
                let sessions = self.sessions.lock().await;
                sessions.get(browser_id).map_or((false, None, false), |s| {
                    (s.running || s.browser_ready || s.confirmation_pending, s.pid, s.confirmation_pending)
                })
            };
            if tracked && ready_pid.is_none() {
                let lookup_session = session.clone();
                let record = tokio::task::spawn_blocking(move || live_owned_browser_record(&lookup_session))
                    .await.ok().flatten()
                    .filter(|record| record.token == browser_owner_token());
                let Some(record) = record else {
                    return Err(if confirmation_pending {
                        format!("Browser confirmation is pending for session {session}")
                    } else {
                        format!("Could not verify ownership of browser session {session}")
                    });
                };
                let mut sessions = self.sessions.lock().await;
                let entry = sessions.get_mut(browser_id)
                    .filter(|entry| entry.port == port)
                    .ok_or_else(|| format!("Browser session {session} closed during daemon lookup"))?;
                refresh_stream_session_identity(entry, &record, &session);
                ready_pid = Some(record.pid);
                if entry.confirmation_pending {
                    if let Some(pending) = entry.pending_confirmation.as_mut() {
                        if pending.daemon.is_none() {
                            pending.daemon = Some(record);
                        }
                    }
                    return Err(format!("Browser confirmation is pending for session {session}"));
                }
            }
            if let Some(pid) = ready_pid {
                let lookup_session = session.clone();
                let (owned, ownership) = inspect_existing_stream_identity_with(move || {
                    (owned_browser_pid(&lookup_session, pid), listener_ownership(port, pid))
                }).await?;
                let record = self.reconcile_existing_stream_process(
                    browser_id, &session, port, pid, owned, ownership,
                ).await?;
                if run_dir_for_session(&session)
                    .is_some_and(|dir| browser_daemon_has_protected_stream(&session, &dir))
                    && self.reconcile_existing_stream_attachment(
                        browser_id,
                        &session,
                        browser_stream_attached_to_daemon(&session, port, record.pid, 3).await,
                    ).await? {
                    return Ok(format!("ws://127.0.0.1:{port}"));
                }
            }
            // A dead socket or a live daemon without an attached browser
            // cannot satisfy the stream. Reopen it below.
            self.require_no_pending_confirmation(browser_id).await?;
            self.sessions
                .lock()
                .await
                .entry(browser_id.to_string())
                .and_modify(|s| {
                    s.running = false;
                    s.browser_ready = false;
                    s.confirmation_pending = false;
                    s.pending_confirmation = None;
                    s.pid = None;
                    s.pid_start_time = None;
                    s.stream_generation = 0;
                });
        }

        // A previous daemon for this session must be stopped before we assign
        // a new stream port. Only a verified Codemux-owned daemon is eligible.
        self.require_no_pending_confirmation(browser_id).await?;
        let bin = {
            let session_for_close = session.clone();
            tokio::task::spawn_blocking(move || -> Result<String, String> {
                let bin = resolve_binary()?;
                stop_previous_browser_daemon_before_stream(&session_for_close, &bin)?;
                Ok(bin)
            })
            .await
            .map_err(|e| format!("agent-browser stale-close task failed: {e}"))??
        };

        let port = self.allocate_port(browser_id).await?;

        // Launch the daemon, health-probe it, and capture
        // its PID. Every step here shells out, sleeps, or blocks on a TCP
        // probe, so the whole sequence runs on a blocking thread under hard
        // timeouts so it can never stall the async runtime (issue #96).
        let session_after_launch = session.clone();
        let launch_result = tokio::task::spawn_blocking(move || -> Result<(bool, Option<BrowserPidRecord>, BrowserOpenOutcome), String> {
            if std::net::TcpListener::bind(("127.0.0.1", port)).is_err() {
                return Err(format!("Browser stream port {port} was taken by another process"));
            }

            // Launch browser via CLI. The v0.24.0 Rust daemon auto-starts and
            // streaming is enabled by default when AGENT_BROWSER_STREAM_PORT is set.
            eprintln!(
                "[codemux::browser] Starting browser session={} port={}",
                session, port
            );

            // Send stderr to a per-session log file under ~/.codemux/run/.
            // Best-effort — if we can't open the log file we fall back to the
            // inherited stderr so behavior matches the pre-fix baseline.
            let log_path = session_log_path(&session);
            let log_file = log_path.as_deref().and_then(open_session_log);

            #[cfg(target_os = "windows")]
            let open_outcome = {
                let started = Instant::now();
                let (record, started_here) = ensure_owned_browser_daemon(&bin, &session, port, OPEN_TIMEOUT)
                    .map_err(|error| format!("Browser daemon startup failed: {error}"))?;
                // The daemon exists before the CLI issues `open`. Persist
                // its identity now so failed opens remain visible to teardown.
                track_browser_daemon_before_command(&session, &bin, &record, started_here)
                    .map_err(|error| format!("Cannot track browser daemon: {error}"))?;
                let mut argv: Vec<String> = windows_executable_path_args();
                argv.extend([
                    "open".into(),
                    "about:blank".into(),
                    "--json".into(),
                    "--session".into(),
                    session.clone(),
                ]);
                finish_browser_stream_open(
                    run_agent_browser_native_with_record(
                        &bin,
                        &argv,
                        &session,
                        port,
                        false,
                        OPEN_TIMEOUT.saturating_sub(started.elapsed()),
                        record.clone(),
                        None,
                    ),
                    log_file,
                    &session,
                    &bin,
                    &record,
                    started_here,
                )?
            };
            #[cfg(not(target_os = "windows"))]
            {
                let before_open = track_current_browser_daemon(&session);
                let attempt = uuid::Uuid::new_v4().simple().to_string();
                let mut cmd = browser_open_command(&bin, &session, port)?;
                cmd.env("CODEMUX_BROWSER_OPEN_ATTEMPT", &attempt);
                if let Some(log) = log_file {
                    cmd.stderr(log);
                }
                let opened = require_successful_browser_stream_open_status(
                    launch_status_with_timeout(cmd, OPEN_TIMEOUT),
                );
                let open_outcome = match opened {
                    Ok(outcome) => outcome,
                    Err(error) => {
                        rollback_failed_unix_stream_open(&session, before_open.as_ref(), &attempt);
                        return Err(error);
                    }
                };
                let (port_alive, record) = verify_unix_stream_after_open(&session, port, before_open.as_ref(), &attempt)?;
                return Ok((port_alive, record, open_outcome));
            }

            #[cfg(windows)]
            {
            // Probe the port up to ~5s; only mark
            // running when we have actual evidence the daemon is alive.
            let port_alive = probe_stream_port(port, 25, Duration::from_millis(200));

            // Capture the daemon's PID. agent-browser writes its PID file
            // synchronously while initialising, so by the time the probe
            // succeeds the file should exist. We try once before and once
            // after to handle either ordering.
            let mut record = track_current_browser_daemon(&session);
            if record.is_none() {
                std::thread::sleep(Duration::from_millis(100));
                record = track_current_browser_daemon(&session);
            }

            if !port_alive {
                return Err(format!("Browser daemon did not open stream port {port}"));
            }
            let Some(record) = record else { return Err(format!("Could not verify ownership of browser session {session}")) };
            if !listener_owned_by_pid(port, record.pid) {
                return Err(format!("Browser stream port {port} is not owned by session {session}"));
            }

            Ok((port_alive, Some(record), open_outcome))
            }
        })
        .await
        .map_err(|e| format!("agent-browser launch task failed: {e}"))
        .and_then(|result| result);
        let (port_alive, record, open_outcome) = match launch_result {
            Ok(result) => result,
            Err(error) => {
                // A failed Windows `open` can leave a daemon alive if
                // verified teardown itself fails. Keep that PID attached to
                // the session so close() and process-exit cleanup can retry.
                #[cfg(windows)]
                let lingering = read_agent_browser_daemon_pid(&session_after_launch)
                    .and_then(|pid| owned_browser_pid(&session_after_launch, pid))
                    .filter(|record| browser_process_matches(record, &session_after_launch));
                #[cfg(windows)]
                if let Some(record) = lingering {
                    self.sessions.lock().await.entry(browser_id.to_string()).and_modify(|entry| {
                        entry.running = false;
                        entry.browser_ready = false;
                        entry.confirmation_pending = false;
                        entry.pending_confirmation = None;
                        entry.pid = Some(record.pid);
                        entry.pid_start_time = Some(record.start_time);
                    });
                    return Err(error);
                }
                // The next attempt must choose a fresh port if another
                // process claimed this allocation before the launch.
                self.clear_failed_stream_allocation(browser_id, port).await;
                return Err(error);
            }
        };

        if let BrowserOpenOutcome::ConfirmationPending(details) = open_outcome {
            self.note_stream_open_confirmation_pending(browser_id, port_alive, record, Some(details)).await;
            return Err(format!("Browser confirmation is pending for session {session_after_launch}"));
        }

        let attachment = if let Some(record) = &record {
            browser_stream_attached_to_daemon(session_name(browser_id), port, record.pid, 20).await
        } else {
            BrowserAttachment::Inconclusive
        };
        if attachment != BrowserAttachment::Attached {
            // Keep the verified PID with its allocation so pane close can
            // retry attachment or teardown, even if the CLI exited first.
            self.sessions.lock().await.entry(browser_id.to_string()).and_modify(|entry| {
                entry.running = false;
                entry.browser_ready = false;
                entry.confirmation_pending = false;
                entry.pending_confirmation = None;
                entry.pid = record.as_ref().map(|record| record.pid);
                entry.pid_start_time = record.as_ref().map(|record| record.start_time);
                entry.pending_confirmation = None;
            });
            return Err(format!("Browser session {session_after_launch} has no verified attached browser ({attachment:?})"));
        }

        let now = Some(Instant::now());
        self.sessions
            .lock()
            .await
            .entry(browser_id.to_string())
            .and_modify(|s| {
                s.running = port_alive;
                s.browser_ready = port_alive;
                s.confirmation_pending = false;
                s.pending_confirmation = None;
                s.pid = record.as_ref().map(|record| record.pid);
                s.pid_start_time = record.as_ref().map(|record| record.start_time);
                s.pending_confirmation = None;
                s.stream_generation = uuid::Uuid::new_v4().as_u128();
                s.last_seen_at = now;
            });

        Ok(format!("ws://127.0.0.1:{port}"))
    }

    /// Update the freshness timestamp on a session. Called from the
    /// frontend whenever a frame is decoded so an external reaper task
    /// (or an admin debug command) can tell live sessions from stuck
    /// ones. No-op if the session was already removed.
    #[allow(dead_code)]
    pub async fn note_frame_seen(&self, session_key: &str) {
        let now = Some(Instant::now());
        self.sessions
            .lock()
            .await
            .entry(session_key.to_string())
            .and_modify(|s| s.last_seen_at = now);
    }

    /// Return the session keys currently tracked in the in-memory map.
    /// Used by the periodic orphan sweep (issue #126): the sweep only ever
    /// considers sessions THIS app instance spawned, so it can never kill
    /// a daemon belonging to another codemux instance.
    pub async fn session_keys(&self) -> Vec<String> {
        self.sessions.lock().await.keys().cloned().collect()
    }
}

/// Decide which tracked session keys are orphaned `ws-*` sessions.
/// Only workspace-scoped names (`ws-` prefix) are eligible — user
/// browser-pane sessions (`browser-NNN`) and the `default` session are
/// never swept. A key survives if any live workspace still maps to it.
///
/// Pure and synchronous on purpose: it takes plain data (no lock guards,
/// no I/O) so it's trivially unit-testable and callable from the lib.rs
/// sweep loop without holding either the manager's or the state store's
/// lock while deciding what to close.
pub(crate) fn orphaned_ws_sessions(
    tracked_keys: &[String],
    live_names: &std::collections::HashSet<String>,
) -> Vec<String> {
    tracked_keys
        .iter()
        .filter(|key| key.starts_with("ws-") && !live_names.contains(*key))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    struct WindowsFixtureBinary {
        executable: PathBuf,
        manifest: Option<PathBuf>,
    }

    #[cfg(windows)]
    impl Drop for WindowsFixtureBinary {
        fn drop(&mut self) {
            if let Some(manifest) = &self.manifest {
                let _ = std::fs::remove_file(manifest);
            }
            let _ = std::fs::remove_file(&self.executable);
        }
    }

    /// Keep the renamed test executable beside its DLLs and copy its
    /// activation manifest, which CI installs under the original EXE name.
    #[cfg(windows)]
    fn windows_agent_browser_fixture_binary() -> WindowsFixtureBinary {
        let executable = std::env::current_exe().unwrap();
        let binary = executable.parent().unwrap().join(format!(
            "agent-browser-fixture-{}.exe", uuid::Uuid::new_v4().simple(),
        ));
        std::fs::hard_link(&executable, &binary)
            .or_else(|_| std::fs::copy(&executable, &binary).map(|_| ()))
            .unwrap();
        let source_manifest = executable.with_extension("exe.manifest");
        let manifest = if source_manifest.exists() {
            let target = binary.with_extension("exe.manifest");
            std::fs::copy(source_manifest, &target).unwrap();
            Some(target)
        } else {
            None
        };
        WindowsFixtureBinary { executable: binary, manifest }
    }

    #[cfg(windows)]
    fn windows_fixture_exit(child: &mut std::process::Child) -> Option<String> {
        use std::io::Read;

        let status = child.try_wait().unwrap()?;
        let mut stderr = String::new();
        if let Some(mut output) = child.stderr.take() {
            let _ = output.read_to_string(&mut stderr);
        }
        Some(format!("status={status}, stderr={stderr}"))
    }

    #[cfg(windows)]
    fn windows_fixture_exit_code(handle: &std::os::windows::io::OwnedHandle) -> Option<u32> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::Threading::GetExitCodeProcess;

        let mut code = 0;
        (unsafe { GetExitCodeProcess(handle.as_raw_handle(), &mut code) } != 0).then_some(code)
    }

    #[cfg(windows)]
    fn windows_fixture_listen_timeout(child: &mut std::process::Child, binary: &std::path::Path) -> ! {
        let _ = child.kill();
        let _ = child.wait();
        let exit = windows_fixture_exit(child).unwrap_or_else(|| "exit status unavailable".into());
        panic!("Windows fixture did not listen: {exit}, binary={}", binary.display());
    }

    #[cfg(target_os = "linux")]
    fn saturated_control_socket(path: &std::path::Path) -> (socket2::Socket, Vec<socket2::Socket>) {
        let address = socket2::SockAddr::unix(path).unwrap();
        let listener = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None).unwrap();
        listener.bind(&address).unwrap();
        listener.listen(1).unwrap();
        let mut clients = Vec::new();
        for _ in 0..32 {
            let client = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None).unwrap();
            client.set_nonblocking(true).unwrap();
            match client.connect(&address) {
                Ok(()) => clients.push(client),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    clients.push(client);
                    return (listener, clients);
                }
                Err(error) => panic!("Could not fill browser control backlog: {error}"),
            }
        }
        panic!("Browser control backlog did not fill");
    }

    #[cfg(unix)]
    #[test]
    fn control_endpoint_probe_distinguishes_absence_from_inspection_error() {
        let dir = tempfile::tempdir().unwrap();
        let session = "browser-control-probe";
        assert_eq!(probe_browser_control_endpoint(session, dir.path()), BrowserControlEndpointProbe::Absent);
        assert!(!browser_control_endpoint_ready(session, dir.path()));

        let socket_path = dir.path().join(format!("{session}.sock"));
        let listener = std::os::unix::net::UnixListener::bind(&socket_path).unwrap();
        assert_eq!(probe_browser_control_endpoint(session, dir.path()), BrowserControlEndpointProbe::Reachable);
        drop(listener);
        std::fs::remove_file(socket_path).unwrap();

        let overlong_dir = dir.path().join("x".repeat(120));
        assert_eq!(probe_browser_control_endpoint(session, &overlong_dir), BrowserControlEndpointProbe::Inconclusive);
        assert!(browser_control_endpoint_ready(session, &overlong_dir));
    }

    #[cfg(windows)]
    #[test]
    fn control_endpoint_probe_distinguishes_reachable_from_absent_port() {
        let dir = tempfile::tempdir().unwrap();
        let session = "browser-control-probe";
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(dir.path().join(format!("{session}.port")), port.to_string()).unwrap();
        assert_eq!(probe_browser_control_endpoint(session, dir.path()), BrowserControlEndpointProbe::Reachable);
        drop(listener);
        assert_eq!(probe_browser_control_endpoint(session, dir.path()), BrowserControlEndpointProbe::Absent);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn full_control_socket_backlog_is_bounded_and_inconclusive() {
        let dir = tempfile::tempdir().unwrap();
        let session = "browser-control-backlog";
        let socket_path = dir.path().join(format!("{session}.sock"));
        let (_listener, _clients) = saturated_control_socket(&socket_path);
        let start = Instant::now();
        assert_eq!(probe_browser_control_endpoint(session, dir.path()), BrowserControlEndpointProbe::Inconclusive);
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(browser_control_endpoint_ready(session, dir.path()));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn unix_control_connect_recovers_when_backlog_drains() {
        let dir = tempfile::tempdir().unwrap();
        let socket_path = dir.path().join("browser-control-drain.sock");
        let (listener, _clients) = saturated_control_socket(&socket_path);
        let accept_listener = listener.try_clone().unwrap();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            accept_listener.accept().unwrap().0
        });
        let connected = connect_unix_browser_control_until(&socket_path, Instant::now() + Duration::from_secs(1));
        assert!(connected.is_ok(), "{connected:?}");
        let _accepted = releaser.join().unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "current_thread")]
    async fn stalled_control_probe_keeps_session_map_and_executor_available() {
        let manager = std::sync::Arc::new(AgentBrowserManager::new());
        let session = format!("browser-probe-lock-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let socket_path = dir.join(format!("{session}.sock"));
        let (_listener, _clients) = saturated_control_socket(&socket_path);
        manager.allocate_port(&session).await.unwrap();
        manager.sessions.lock().await.get_mut(&session).unwrap().running = true;

        let start = Instant::now();
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let manager = manager.clone();
            let session = session.clone();
            tasks.push(tokio::spawn(async move {
                manager.refresh_running_session(&session, &session, BrowserActionOutcome::Failed, None).await
            }));
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(start.elapsed() < Duration::from_millis(250), "Control probes blocked the async executor");
        let guard = tokio::time::timeout(Duration::from_millis(250), manager.sessions.lock()).await.unwrap();
        assert!(guard.get(&session).unwrap().running);
        drop(guard);
        for task in tasks {
            assert!(task.await.unwrap().is_err());
        }
        std::fs::remove_file(socket_path).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "current_thread")]
    async fn pane_close_with_saturated_legacy_sockets_keeps_executor_available() {
        let manager = std::sync::Arc::new(AgentBrowserManager::new());
        let mut sockets = Vec::new();
        let mut sessions = Vec::new();
        for _ in 0..6 {
            let session = format!("browser-close-probe-{}", uuid::Uuid::new_v4().simple());
            manager.allocate_port(&session).await.unwrap();
            let root = browser_run_root_for_session(&session).unwrap();
            let socket_path = root.join(format!("{session}.sock"));
            let (listener, clients) = saturated_control_socket(&socket_path);
            sockets.push((socket_path, listener, clients));
            sessions.push(session);
        }
        let mut closing = Vec::new();
        for session in sessions {
            let manager = manager.clone();
            closing.push(tokio::spawn(async move { manager.close(&session).await }));
        }

        let started = Instant::now();
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(started.elapsed() < Duration::from_millis(200), "Pane close probes blocked the async executor");
        for task in closing {
            task.await.unwrap().unwrap();
        }
        for (socket_path, listener, clients) in sockets {
            drop(clients);
            drop(listener);
            std::fs::remove_file(socket_path).unwrap();
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn slow_stream_identity_lookup_keeps_executor_available() {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let started = Instant::now();
        let lookup = tokio::spawn(async move {
            inspect_existing_stream_identity_with(move || {
                let _ = entered_tx.send(());
                std::thread::sleep(Duration::from_millis(600));
                (None, None)
            }).await
        });
        entered_rx.await.unwrap();
        assert!(started.elapsed() < Duration::from_millis(300), "stream identity lookup blocked the async executor");
        tokio::time::timeout(Duration::from_millis(300), tokio::time::sleep(Duration::from_millis(10)))
            .await.unwrap();
        assert!(matches!(lookup.await.unwrap(), Ok((None, None))));
    }

    fn test_browser_record(pid: u32, start_time: u64, token: String) -> BrowserPidRecord {
        let (owner_pid, owner_start_time) = current_app_process_identity().unwrap();
        BrowserPidRecord { pid, start_time, token, owner_pid, owner_start_time, native_start: true }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn different_native_start_in_same_second(start: u64) -> u64 {
        #[cfg(target_os = "linux")]
        let per_second = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).unwrap();
        #[cfg(target_os = "macos")]
        let per_second = 1_000_000;
        assert!(per_second > 1);
        let other = if start % per_second + 1 < per_second { start + 1 } else { start - 1 };
        assert_eq!(other / per_second, start / per_second);
        other
    }

    #[cfg(unix)]
    #[test]
    fn browser_open_passes_session_as_one_argument_for_native_binary() {
        let session = "browser-safe_session";
        let native = browser_open_command("/tmp/my browser/agent-browser", session, 9223).unwrap();
        assert_eq!(native.get_program(), std::ffi::OsStr::new("/tmp/my browser/agent-browser"));
        let args: Vec<_> = native.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert_eq!(args, ["open", "about:blank", "--json", "--session", session]);
        let token = native.get_envs()
            .find(|(name, _)| *name == "CODEMUX_BROWSER_SECRET")
            .and_then(|(_, value)| value)
            .unwrap();
        assert_eq!(token, std::ffi::OsStr::new(&hex_token(&browser_listener_token_bytes(session))));
        assert_ne!(token, std::ffi::OsStr::new(&hex_token(&browser_listener_token_bytes("another-session"))));

        assert!(browser_open_command("/tmp/my browser/agent-browser", "browser-'$(id);x", 9223).is_err());
    }

    #[test]
    fn stream_request_authenticates_without_a_url_token() {
        let identity = BrowserStreamIdentity {
            port: 9223,
            pid: 1,
            start_time: 1,
            generation: 1,
            listener_token: browser_listener_token_bytes("browser-test"),
        };
        let request = authenticated_stream_request(identity);
        let token = identity.listener_token_header();
        assert_eq!(request.headers()["x-codemux-browser-token"], token);
        assert_eq!(request.uri().to_string(), "ws://127.0.0.1:9223/");
        assert!(!request.uri().to_string().contains(&token));
    }

    struct TestBrowserPidFile(PathBuf);

    impl TestBrowserPidFile {
        fn unowned(session: &str) -> Self {
            let dir = run_dir_for_session(session).unwrap();
            let path = dir.join(format!("{session}.pid"));
            std::fs::write(&path, std::process::id().to_string()).unwrap();
            Self(path)
        }
    }

    impl Drop for TestBrowserPidFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[tokio::test]
    async fn failed_first_command_does_not_make_explicit_spawn_succeed() {
        let session = format!("browser-failed-spawn-{}", uuid::Uuid::new_v4().simple());
        let pid_file = TestBrowserPidFile::unowned(&session);
        let mgr = AgentBrowserManager::new();
        assert!(mgr.run_command(&session, "viewport", serde_json::json!({})).await.is_err());
        // The ownership check failed before launch, so its provisional flag
        // must not block a later attempt after the conflicting PID is gone.
        assert!(!mgr.sessions.lock().await.get(&session).unwrap().running);
        let spawn = mgr.spawn(&session).await;
        assert!(spawn.as_ref().is_err_and(|error| error.contains("already used by another process")), "{spawn:?}");
        drop(pid_file);
        assert!(require_owned_browser_session(&session).is_ok());
        mgr.allocate_port(&session).await.unwrap();
        assert!(!mgr.note_action_start(&session, "viewport").await);
    }

    #[tokio::test]
    async fn invalid_first_action_clears_its_prelaunch_flag() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-invalid-first-{}", uuid::Uuid::new_v4().simple());
        let error = manager.run_command_locked(
            &session,
            "not_an_action",
            serde_json::json!({}),
            Some(crate::browser_viewport::ViewportSpec::new(1920, 1080, 1.0)),
        ).await.unwrap_err();
        assert!(error.contains("Unknown action"), "{error}");
        let entry = manager.sessions.lock().await;
        assert!(!entry.get(&session).unwrap().running);
    }

    #[tokio::test]
    async fn failed_default_viewport_and_action_do_not_mark_session_running() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-failed-viewport-{}", uuid::Uuid::new_v4().simple());
        let _pid_file = TestBrowserPidFile::unowned(&session);
        let error = manager.run_command_locked(
            &session,
            "open",
            serde_json::json!({"url": "about:blank"}),
            Some(crate::browser_viewport::ViewportSpec::new(1920, 1080, 1.0)),
        ).await.unwrap_err();
        assert!(error.contains("already used by another process"), "{error}");
        let entry = manager.sessions.lock().await;
        assert!(!entry.get(&session).unwrap().running);
    }

    #[tokio::test]
    async fn stream_start_and_command_wait_for_the_same_session_lifecycle() {
        let session = format!("browser-overlap-{}", uuid::Uuid::new_v4().simple());
        let _pid_file = TestBrowserPidFile::unowned(&session);
        let mgr = Arc::new(AgentBrowserManager::new());
        let held = browser_lifecycle_gate(&session).lock_owned().await;
        let stream_mgr = mgr.clone();
        let stream_session = session.clone();
        let mut stream = tokio::spawn(async move { stream_mgr.start_stream(&stream_session).await });
        let command_mgr = mgr.clone();
        let command_session = session.clone();
        let mut command = tokio::spawn(async move {
            command_mgr.run_command(&command_session, "viewport", serde_json::json!({})).await
        });
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut stream).await.is_err());
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut command).await.is_err());
        drop(held);
        assert!(tokio::time::timeout(Duration::from_secs(10), stream).await.unwrap().unwrap().is_err());
        assert!(tokio::time::timeout(Duration::from_secs(10), command).await.unwrap().unwrap().is_err());
    }

    #[tokio::test]
    async fn cancelled_caller_does_not_release_a_running_lifecycle_worker() {
        let session = format!("browser-cancel-{}", uuid::Uuid::new_v4().simple());
        let (started, started_rx) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let caller = tokio::spawn(run_detached_browser_lifecycle(session.clone(), async move {
            tokio::task::spawn_blocking(move || {
                started.send(()).unwrap();
                release_rx.recv().unwrap();
            })
            .await
            .unwrap();
            Ok(())
        }));
        tokio::task::spawn_blocking(move || started_rx.recv_timeout(Duration::from_secs(5)))
            .await
            .unwrap()
            .unwrap();
        caller.abort();
        let gate = browser_lifecycle_gate(&session);
        assert!(tokio::time::timeout(Duration::from_millis(50), gate.clone().lock_owned()).await.is_err());
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), gate.lock_owned()).await.unwrap();
    }

    #[tokio::test]
    async fn cancelled_queued_lifecycle_request_never_runs() {
        let session = format!("browser-queued-cancel-{}", uuid::Uuid::new_v4().simple());
        let held = browser_lifecycle_gate(&session).lock_owned().await;
        let (ran, ran_rx) = tokio::sync::oneshot::channel();
        let caller = tokio::spawn(run_detached_browser_lifecycle(session, async move {
            let _ = ran.send(());
            Ok(())
        }));
        tokio::task::yield_now().await;
        assert!(!caller.is_finished());
        caller.abort();
        assert!(caller.await.unwrap_err().is_cancelled());
        drop(held);
        assert!(ran_rx.await.is_err(), "cancelled queued command ran after the gate opened");
    }

    #[cfg(unix)]
    #[test]
    fn failed_open_never_rolls_back_a_foreign_or_preexisting_daemon() {
        let own = test_browser_record(10, 100, browser_owner_token().to_owned());
        let foreign = BrowserPidRecord {
            token: uuid::Uuid::new_v4().simple().to_string(),
            ..own.clone()
        };
        assert!(!failed_open_daemon_started_here(&foreign, None));
        assert!(!failed_open_daemon_started_here(&own, Some(&own)));
        assert!(failed_open_daemon_started_here(&own, None));
        let new_own = BrowserPidRecord { pid: 11, ..own.clone() };
        assert!(failed_open_daemon_started_here(&new_own, Some(&own)));
    }

    #[test]
    fn protected_stream_requires_a_versioned_browser_daemon() {
        let temp = tempfile::tempdir().unwrap();
        let version_file = temp.path().join("session.version");
        assert!(!browser_daemon_has_protected_stream("session", temp.path()));
        std::fs::write(&version_file, "0.24.0").unwrap();
        assert!(!browser_daemon_has_protected_stream("session", temp.path()));
        std::fs::write(&version_file, "0.44.0").unwrap();
        assert!(!browser_daemon_has_protected_stream("session", temp.path()));
        for unverifying in ["0.44.0+codemux.1", "0.44.0+codemux.2", "0.44.0+codemux.3", "0.44.0+codemux.4", "0.44.0+codemux.5", "0.44.0+codemux.6", "0.44.0+codemux.7", "0.44.0+codemux.8", "0.44.0+codemux.9", "0.44.0+codemux.10", "0.44.0+codemux.11", "0.44.0+codemux.12", "0.44.0+codemux.13", "0.44.0+codemux.14", "0.44.0+codemux.15", "0.44.0+codemux.16", "0.44.0+codemux.17", "0.44.0+codemux.18", "0.44.0+codemux.19", "0.44.0+codemux.20", "0.44.0+codemux.21", "0.44.0+codemux.22"] {
            std::fs::write(&version_file, unverifying).unwrap();
            assert!(!browser_daemon_has_protected_stream("session", temp.path()));
        }
        std::fs::write(&version_file, PATCHED_BROWSER_VERSION).unwrap();
        assert!(browser_daemon_has_protected_stream("session", temp.path()));
        std::fs::write(&version_file, "invalid").unwrap();
        assert!(!browser_daemon_has_protected_stream("session", temp.path()));
    }

    #[test]
    fn stream_listener_must_belong_to_expected_pid() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(listener_owned_by_pid(port, std::process::id()));
        assert!(!listener_owned_by_pid(port, u32::MAX));
    }

    #[cfg(windows)]
    #[test]
    fn browser_start_lock_obeys_caller_timeout() {
        let guard = BROWSER_DAEMON_START_LOCK.lock().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let result = ensure_owned_browser_daemon("unused.exe", "browser-lock-timeout", 0, Duration::from_millis(30))
                .map(|_| ())
                .map_err(|error| error.kind());
            let _ = sender.send(result);
        });
        let result = receiver.recv_timeout(Duration::from_secs(5));
        drop(guard);
        worker.join().unwrap();
        assert_eq!(result.unwrap(), Err(std::io::ErrorKind::TimedOut));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn failed_windows_daemon_spawn_allows_next_start_attempt() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-spawn-retry-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        let was_running = manager.note_action_start(&session, "open").await;
        assert!(!was_running);

        let missing = std::env::temp_dir().join(format!("missing-agent-browser-{}.exe", uuid::Uuid::new_v4().simple()));
        assert!(!missing.exists());
        let failure = run_agent_browser_native_with_status(
            missing.to_str().unwrap(),
            &["open".into(), "about:blank".into(), "--session".into(), session.clone()],
            &session,
            port,
            false,
            Duration::from_secs(5),
        ).unwrap_err();
        assert!(failure.error.to_string().contains("Cannot verify browser CLI version"));
        assert!(!failure.may_have_launched);
        let result = Err(BrowserActionFailure::before_launch(failure.error.to_string()));
        manager.reconcile_action_attempt(&session, &session, "open", was_running, false, &result).await;
        assert!(!manager.sessions.lock().await.get(&session).unwrap().running);

        // A now-available executable gets a fresh launch attempt. It exits
        // without publishing a browser control endpoint, which must also
        // release the provisional state after the direct child is reaped.
        let second_was_running = manager.note_action_start(&session, "open").await;
        assert!(!second_was_running);
        // Exercise the direct-child exit path after the exact sidecar version
        // gate, without starting a real daemon or weakening that gate.
        let fixture = tempfile::tempdir().unwrap();
        let source = fixture.path().join("exit_without_control.rs");
        let available = fixture.path().join("agent-browser-exit-fixture.exe");
        std::fs::write(&source, format!(
            "fn main() {{\n    if std::env::args().any(|arg| arg == \"--version\") {{\n        println!(\"agent-browser {}\");\n    }}\n}}\n",
            PATCHED_BROWSER_VERSION,
        )).unwrap();
        let compile = std::process::Command::new(which::which("rustc").unwrap())
            .arg(&source).arg("-o").arg(&available).output().unwrap();
        assert!(compile.status.success(), "failed to compile browser exit fixture: {}",
            String::from_utf8_lossy(&compile.stderr));
        assert!(native_browser_version(&available, Duration::from_secs(5))
            .is_some_and(|version| version.to_string() == PATCHED_BROWSER_VERSION));
        let second_failure = run_agent_browser_native_with_status(
            available.to_str().unwrap(),
            &["open".into(), "about:blank".into(), "--session".into(), session.clone()],
            &session,
            port,
            false,
            Duration::from_secs(5),
        ).unwrap_err();
        assert!(second_failure.error.to_string().contains("exited before control startup"));
        assert!(!second_failure.may_have_launched);
        let second_result = Err(BrowserActionFailure::before_launch(second_failure.error.to_string()));
        manager.reconcile_action_attempt(&session, &session, "open", second_was_running, false, &second_result).await;
        assert!(!manager.note_action_start(&session, "open").await);
    }

    #[cfg(windows)]
    #[test]
    fn browser_relay_port_is_exclusive() {
        let listener = bind_exclusive_browser_relay_listener(0).unwrap();
        let address = listener.local_addr().unwrap();
        let contender = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::STREAM, Some(socket2::Protocol::TCP)).unwrap();
        contender.set_reuse_address(true).unwrap();
        assert!(contender.bind(&socket2::SockAddr::from(address)).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn browser_stream_rejects_failed_open_with_owned_listener() {
        use std::os::windows::process::ExitStatusExt;

        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(listener_owned_by_pid(port, std::process::id()));

        let output = std::process::Output {
            status: std::process::ExitStatus::from_raw(1),
            stdout: Vec::new(),
            stderr: b"open failed".to_vec(),
        };
        assert!(require_successful_browser_stream_open(Ok(output), None).is_err());
        assert!(require_successful_browser_stream_open(Err(std::io::Error::other("relay failed")), None).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn failed_browser_stream_open_stops_its_owned_daemon() {
        use std::os::windows::process::ExitStatusExt;

        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser.exe");
        std::fs::copy(which::which("ping").unwrap(), &binary).unwrap();
        let session = format!("browser-failed-open-{}", uuid::Uuid::new_v4().simple());
        let token = browser_owner_token().to_owned();
        let child = std::process::Command::new(&binary)
            .args(["-t", "127.0.0.1"])
            .env("CODEMUX_BROWSER_OWNER", &token)
            .env("CODEMUX_BROWSER_SESSION", &session)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut child = ChildGuard(child);
        let pid = child.0.id();
        let started_waiting = Instant::now();
        let start_time = loop {
            if let Some(start) = browser_process_start(pid, &session, &token) {
                break start;
            }
            assert!(started_waiting.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(pid, start_time, token);
        let dir = run_dir_for_session(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        let own_record_path = session_pid_path(&session).unwrap();
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();

        let output = std::process::Output {
            status: std::process::ExitStatus::from_raw(1),
            stdout: Vec::new(),
            stderr: b"open failed".to_vec(),
        };
        assert!(finish_browser_stream_open(Ok(output), None, &session, "unused.exe", &record, true).is_err());
        let stopped_waiting = Instant::now();
        while child.0.try_wait().unwrap().is_none() {
            assert!(stopped_waiting.elapsed() < Duration::from_secs(3), "failed open left an owned daemon running");
            std::thread::sleep(Duration::from_millis(25));
        }
        let _ = std::fs::remove_file(pid_path);
        let _ = std::fs::remove_file(own_record_path);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn failed_first_browser_command_stops_a_tracked_daemon_and_allows_retry() {
        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser.exe");
        std::fs::copy(which::which("ping").unwrap(), &binary).unwrap();
        let session = format!("browser-first-command-{}", uuid::Uuid::new_v4().simple());
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        let was_running = manager.note_action_start(&session, "open").await;
        assert!(!was_running);
        let token = browser_owner_token().to_owned();
        let child = std::process::Command::new(&binary)
            .args(["-t", "127.0.0.1"])
            .env("CODEMUX_BROWSER_OWNER", &token)
            .env("CODEMUX_BROWSER_SESSION", &session)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut child = ChildGuard(child);
        let pid = child.0.id();
        let started_waiting = Instant::now();
        let start_time = loop {
            if let Some(start) = browser_process_start(pid, &session, &token) {
                break start;
            }
            assert!(started_waiting.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(pid, start_time, token);
        let dir = run_dir_for_session(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        let own_record_path = session_pid_path(&session).unwrap();
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        track_browser_daemon_before_command(&session, "unused.exe", &record, true).unwrap();
        assert_eq!(read_browser_pid_record(&own_record_path).unwrap().pid, pid);
        let retained = open_verified_browser_handle(&record, &session).expect("verified daemon handle");

        let failed = finish_browser_command_with_status(
            Err(std::io::Error::other("relay failed")),
            &session,
            "unused.exe",
            &record,
            true,
            Some(&retained),
        );
        let failure = failed.err().expect("relay error must be reported");
        assert!(!failure.may_have_launched, "reaped daemon must release provisional state");
        let stopped_waiting = Instant::now();
        while child.0.try_wait().unwrap().is_none() {
            assert!(stopped_waiting.elapsed() < Duration::from_secs(3), "failed command left its daemon running");
            std::thread::sleep(Duration::from_millis(25));
        }
        let result = Err(BrowserActionFailure {
            message: failure.error.to_string(),
            may_have_launched: failure.may_have_launched,
        });
        manager.reconcile_action_attempt(&session, &session, "open", was_running, false, &result).await;
        assert!(!manager.note_action_start(&session, "open").await, "next launch must be fresh");
        let _ = std::fs::remove_file(pid_path);
        let _ = std::fs::remove_file(own_record_path);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn reused_browser_daemon_exit_allows_first_action_retry() {
        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser.exe");
        std::fs::copy(which::which("ping").unwrap(), &binary).unwrap();
        let session = format!("browser-reused-exit-{}", uuid::Uuid::new_v4().simple());
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        let was_running = manager.note_action_start(&session, "open").await;
        assert!(!was_running);

        let prior_owner = uuid::Uuid::new_v4().simple().to_string();
        let child = std::process::Command::new(&binary)
            .args(["-t", "127.0.0.1"])
            .env("CODEMUX_BROWSER_OWNER", &prior_owner)
            .env("CODEMUX_BROWSER_SESSION", &session)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut child = ChildGuard(child);
        let pid = child.0.id();
        let started_waiting = Instant::now();
        let start_time = loop {
            if let Some(start) = browser_process_start(pid, &session, &prior_owner) {
                break start;
            }
            assert!(started_waiting.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(pid, start_time, prior_owner);
        let retained = open_verified_browser_handle(&record, &session).expect("verified reused daemon handle");

        child.0.kill().unwrap();
        child.0.wait().unwrap();
        let failure = finish_browser_command_with_status(
            Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "daemon exited during command")),
            &session,
            "unused.exe",
            &record,
            false,
            Some(&retained),
        ).err().expect("failed command must be reported");
        assert!(!failure.may_have_launched, "reused daemon exit must release provisional state");
        let result = Err(BrowserActionFailure {
            message: failure.error.to_string(),
            may_have_launched: failure.may_have_launched,
        });
        manager.reconcile_action_attempt(&session, &session, "open", was_running, false, &result).await;
        assert!(!manager.note_action_start(&session, "open").await, "next launch must be fresh");
    }

    #[cfg(windows)]
    #[test]
    fn control_listener_must_belong_to_browser_daemon() {
        let temp = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(temp.path().join("owned.port"), port.to_string()).unwrap();
        assert!(browser_control_listener_owned_by_pid("owned", temp.path(), std::process::id()));
        assert!(!browser_control_listener_owned_by_pid("owned", temp.path(), u32::MAX));

        std::fs::write(temp.path().join("owned.port"), "invalid").unwrap();
        assert!(!browser_control_listener_owned_by_pid("owned", temp.path(), std::process::id()));
        assert_eq!(browser_control_port("default", temp.path()), None);
        std::fs::write(temp.path().join("default.port"), "invalid").unwrap();
        assert_eq!(browser_control_port("default", temp.path()), None);
    }

    #[tokio::test]
    async fn unrelated_listener_in_browser_range_is_not_proxy_authorized() {
        let manager = AgentBrowserManager::new();
        let port = manager.allocate_port("unowned-listener-test").await.unwrap();
        let _listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
        assert!(!manager.owns_stream_port(port).await);
    }

    #[cfg(windows)]
    #[test]
    fn shutdown_does_not_send_close_to_a_stale_control_listener() {
        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        struct RuntimeFiles([std::path::PathBuf; 2]);
        impl Drop for RuntimeFiles {
            fn drop(&mut self) {
                for path in &self.0 {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser.exe");
        std::fs::copy(which::which("ping").unwrap(), &binary).unwrap();
        let session = format!("browser-stop-{}", uuid::Uuid::new_v4().simple());
        let token = browser_owner_token().to_owned();
        let child = std::process::Command::new(&binary)
            .args(["-t", "127.0.0.1"])
            .env("CODEMUX_BROWSER_OWNER", &token)
            .env("CODEMUX_BROWSER_SESSION", &session)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut child = ChildGuard(child);
        let pid = child.0.id();
        let started_waiting = Instant::now();
        let start_time = loop {
            if let Some(start) = browser_process_start(pid, &session, &token) {
                break start;
            }
            if started_waiting.elapsed() >= Duration::from_secs(3) {
                panic!("browser identity unavailable: pid={pid}, child_status={:?}", child.0.try_wait().unwrap());
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(pid, start_time, token);

        let dir = run_dir_for_session(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        let port_path = dir.join(format!("{session}.port"));
        let _runtime_files = RuntimeFiles([pid_path.clone(), port_path.clone()]);
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        let unrelated = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = unrelated.local_addr().unwrap().port();
        std::fs::write(&port_path, port.to_string()).unwrap();
        assert!(!browser_control_listener_owned_by_pid(&session, &dir, pid));
        assert!(connect_verified_browser_control(&session, &record).is_err());

        let marker = temp.path().join("close-called");
        let fake_cli = temp.path().join("close-marker.cmd");
        std::fs::write(&fake_cli, "@echo off\r\necho called>\"%~dp0close-called\"\r\n").unwrap();
        let bin = fake_cli.to_str().unwrap();
        let close_args = ["close".into(), "--session".into(), session.clone()];
        let mut fake_command = std::process::Command::new(bin);
        fake_command.args(&close_args);
        set_browser_owner_env(&mut fake_command, &session).unwrap();
        assert!(output_capture_with_timeout(fake_command, Duration::from_secs(2)).unwrap().status.success());
        assert!(marker.exists(), "test CLI must reveal a close invocation");
        std::fs::remove_file(&marker).unwrap();

        stop_owned_browser_daemon(&session, &record, bin);
        assert!(!marker.exists(), "shutdown must not invoke the control CLI");
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_ok());
        let stopped_waiting = Instant::now();
        while child.0.try_wait().unwrap().is_none() {
            assert!(stopped_waiting.elapsed() < Duration::from_secs(3), "verified daemon must stop");
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_cleanup_pending_daemon_fixture() {
        use std::io::{BufRead, Write};

        let Some(session) = std::env::var_os("CODEMUX_TEST_WINDOWS_PENDING_SESSION") else { return };
        let session = session.to_str().unwrap();
        let dir = run_dir_for_session(session).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        std::fs::write(
            dir.join(format!("{session}.port")),
            listener.local_addr().unwrap().port().to_string(),
        ).unwrap();
        for connection in listener.incoming() {
            let mut stream = connection.unwrap();
            let mut request = String::new();
            std::io::BufReader::new(&stream).read_line(&mut request).unwrap();
            if request.is_empty() {
                continue;
            }
            let request: serde_json::Value = serde_json::from_str(&request).unwrap();
            assert_eq!(request["action"], "close");
            assert_eq!(request["codemuxToken"], std::env::var("CODEMUX_BROWSER_SECRET").unwrap());
            let marker = std::env::var_os("CODEMUX_TEST_WINDOWS_PENDING_MARKER").unwrap();
            let mut log = std::fs::OpenOptions::new().create(true).append(true).open(marker).unwrap();
            log.write_all(b"close\n").unwrap();
            if std::env::var_os("CODEMUX_TEST_WINDOWS_PENDING_NO_REPLY").is_some() {
                continue;
            }
            stream.write_all(b"{\"success\":false,\"code\":\"managed_chrome_cleanup_pending\"}\n").unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_previous_owner_fixture() {
        use std::process::{Command, Stdio};

        let Some(identity_path) = std::env::var_os("CODEMUX_TEST_WINDOWS_PRIOR_IDENTITY") else { return };
        let session = std::env::var("CODEMUX_TEST_WINDOWS_PRIOR_SESSION").unwrap();
        let binary = std::env::var_os("CODEMUX_TEST_WINDOWS_PRIOR_BINARY").unwrap();
        let marker = std::env::var_os("CODEMUX_TEST_WINDOWS_PRIOR_MARKER").unwrap();
        let daemon_stderr = std::env::var_os("CODEMUX_TEST_WINDOWS_PRIOR_DAEMON_STDERR").unwrap();
        let token = std::env::var("CODEMUX_TEST_WINDOWS_PRIOR_TOKEN").unwrap();
        let dir = run_dir_for_session(&session).unwrap();
        let (owner_pid, owner_start) = current_app_process_identity().unwrap();
        let mut command = Command::new(binary);
        command.args(["--exact", "agent_browser::tests::windows_cleanup_pending_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_WINDOWS_PENDING_SESSION", &session)
            .env("CODEMUX_TEST_WINDOWS_PENDING_MARKER", marker)
            .env("CODEMUX_BROWSER_OWNER", token)
            .env("CODEMUX_BROWSER_SESSION", &session)
            .env("AGENT_BROWSER_SOCKET_DIR", dir)
            .env_remove("CODEMUX_BROWSER_SECRET")
            .env_remove("CODEMUX_TEST_WINDOWS_PENDING_NO_REPLY")
            .stdin(Stdio::null()).stdout(Stdio::null())
            .stderr(Stdio::from(std::fs::File::create(daemon_stderr).unwrap()));
        if let Some(secret) = std::env::var_os("CODEMUX_TEST_WINDOWS_PRIOR_SECRET") {
            command.env("CODEMUX_BROWSER_SECRET", secret);
        }
        let daemon = command.spawn().unwrap();
        std::fs::write(identity_path, format!("{owner_pid} {owner_start} {}", daemon.id())).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_listener_secret_requires_one_valid_environment_entry() {
        let secret = "a".repeat(64);
        let valid = std::ffi::OsString::from(format!("CODEMUX_BROWSER_SECRET={secret}"));
        assert_eq!(windows_browser_listener_token_from_environ(&[valid.clone()]), Some(secret));
        assert_eq!(windows_browser_listener_token_from_environ(&[valid.clone(), valid]), None);
        assert_eq!(windows_browser_listener_token_from_environ(&[std::ffi::OsString::from("CODEMUX_BROWSER_SECRET=short")]), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_previous_app_close_recovers_secret_or_keeps_daemon() {
        use std::os::windows::io::{AsRawHandle, FromRawHandle};
        use std::process::{Command, Stdio};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, TerminateProcess, WaitForSingleObject,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        };

        struct ProcessGuard(std::os::windows::io::OwnedHandle);
        impl Drop for ProcessGuard {
            fn drop(&mut self) {
                unsafe {
                    TerminateProcess(self.0.as_raw_handle(), 1);
                    WaitForSingleObject(self.0.as_raw_handle(), 1_000);
                }
            }
        }
        struct RuntimeFiles(Vec<PathBuf>);
        impl Drop for RuntimeFiles {
            fn drop(&mut self) {
                for path in &self.0 {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        for secret in [Some("a".repeat(64)), None] {
            let session = format!("cmx-win-prior-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
            if let Some(secret) = &secret {
                assert_ne!(secret, &hex_token(&browser_listener_token_bytes(&session)));
            }
            let dir = run_dir_for_session(&session).unwrap();
            let pid_path = dir.join(format!("{session}.pid"));
            let port_path = dir.join(format!("{session}.port"));
            let record_path = session_pid_path(&session).unwrap();
            let _runtime_files = RuntimeFiles(vec![pid_path.clone(), port_path.clone(), record_path.clone()]);
            let temp = tempfile::tempdir().unwrap();
            let binary = windows_agent_browser_fixture_binary();
            let identity_path = temp.path().join("identity");
            let marker = temp.path().join("close-requests");
            let daemon_stderr = temp.path().join("daemon-stderr");
            let owner_stderr = temp.path().join("owner-stderr");
            let token = uuid::Uuid::new_v4().simple().to_string();
            let mut owner = Command::new(&binary.executable);
            owner.args(["--exact", "agent_browser::tests::windows_previous_owner_fixture", "--nocapture"])
                .env("CODEMUX_TEST_WINDOWS_PRIOR_IDENTITY", &identity_path)
                .env("CODEMUX_TEST_WINDOWS_PRIOR_SESSION", &session)
                .env("CODEMUX_TEST_WINDOWS_PRIOR_BINARY", &binary.executable)
                .env("CODEMUX_TEST_WINDOWS_PRIOR_MARKER", &marker)
                .env("CODEMUX_TEST_WINDOWS_PRIOR_DAEMON_STDERR", &daemon_stderr)
                .env("CODEMUX_TEST_WINDOWS_PRIOR_TOKEN", &token)
                .stdin(Stdio::null()).stdout(Stdio::null())
                .stderr(Stdio::from(std::fs::File::create(&owner_stderr).unwrap()));
            if let Some(secret) = &secret {
                owner.env("CODEMUX_TEST_WINDOWS_PRIOR_SECRET", secret);
            } else {
                owner.env_remove("CODEMUX_TEST_WINDOWS_PRIOR_SECRET");
            }
            let mut owner = owner.spawn().unwrap();
            let spawned_owner_pid = owner.id();
            let owner_status = wait_with_timeout(&mut owner, Duration::from_secs(20));
            assert!(owner_status.as_ref().is_ok_and(std::process::ExitStatus::success),
                "previous owner fixture failed: status={owner_status:?}, stderr={}, binary={}",
                std::fs::read_to_string(&owner_stderr).unwrap_or_default(), binary.executable.display());
            let identity = std::fs::read_to_string(&identity_path).unwrap();
            let ids: Vec<u64> = identity.split_whitespace().map(|value| value.parse().unwrap()).collect();
            assert_eq!(ids.len(), 3);
            let owner_pid = u32::try_from(ids[0]).unwrap();
            let owner_start_time = ids[1];
            let daemon_pid = u32::try_from(ids[2]).unwrap();
            assert_eq!(spawned_owner_pid, owner_pid);
            let raw = unsafe {
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, daemon_pid)
            };
            assert!(!raw.is_null(), "previous daemon exited before inspection");
            let daemon = ProcessGuard(unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(raw) });

            let started = Instant::now();
            let (start_time, port) = loop {
                if let Some(start_time) = browser_process_start(daemon_pid, &session, &token) {
                    if let Some(port) = browser_control_port(&session, &dir) {
                        if listener_owned_by_pid(port, daemon_pid) {
                            break (start_time, port);
                        }
                    }
                }
                assert!(!verified_browser_handle_exited(&daemon.0), "previous daemon exited before listening: exit_code={:?}, stderr={}, binary={}",
                    windows_fixture_exit_code(&daemon.0),
                    std::fs::read_to_string(&daemon_stderr).unwrap_or_default(), binary.executable.display());
                assert!(started.elapsed() < Duration::from_secs(20), "previous daemon did not listen: exit_code={:?}, stderr={}, binary={}",
                    windows_fixture_exit_code(&daemon.0),
                    std::fs::read_to_string(&daemon_stderr).unwrap_or_default(), binary.executable.display());
                std::thread::sleep(Duration::from_millis(25));
            };
            let record = BrowserPidRecord {
                owner_pid, owner_start_time,
                ..test_browser_record(daemon_pid, start_time, token)
            };
            std::fs::write(&pid_path, daemon_pid.to_string()).unwrap();
            write_session_pid(&session, &record).unwrap();
            assert!(previous_app_has_exited(&record));
            assert!(listener_owned_by_pid(port, daemon_pid));
            assert!(connect_verified_browser_control(&session, &record).is_ok());

            let expected = if secret.is_some() {
                MANAGED_CHROME_CLEANUP_PENDING_ERROR
            } else {
                PREVIOUS_BROWSER_CLOSE_UNCONFIRMED_ERROR
            };
            assert_eq!(stop_previous_app_browser_daemon(&session, "").unwrap_err(), expected);
            assert_eq!(stop_previous_browser_daemon_before_stream(&session, "").unwrap_err(), expected);
            assert_eq!(marker.exists(), secret.is_some(), "unexpected authenticated close request");
            if secret.is_some() {
                assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 2);
            }
            assert!(!verified_browser_handle_exited(&daemon.0), "previous daemon was terminated");
            assert_eq!(read_browser_pid_record(&record_path), Some(record));
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_verified_close_preserves_pending_daemon() {
        use std::process::{Child, Command, Stdio};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        struct RuntimeFiles(Vec<PathBuf>);
        impl Drop for RuntimeFiles {
            fn drop(&mut self) {
                for path in &self.0 {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        let session = format!("cmx-win-pending-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let dir = run_dir_for_session(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        let port_path = dir.join(format!("{session}.port"));
        let record_path = session_pid_path(&session).unwrap();
        let _runtime_files = RuntimeFiles(vec![pid_path.clone(), port_path.clone(), record_path.clone()]);
        let temp = tempfile::tempdir().unwrap();
        let binary = windows_agent_browser_fixture_binary();
        let marker = temp.path().join("close-requests");
        let mut command = Command::new(&binary.executable);
        command.args(["--exact", "agent_browser::tests::windows_cleanup_pending_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_WINDOWS_PENDING_SESSION", &session)
            .env("CODEMUX_TEST_WINDOWS_PENDING_MARKER", &marker)
            .env_remove("CODEMUX_TEST_WINDOWS_PENDING_NO_REPLY")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        set_browser_owner_env(&mut command, &session).unwrap();
        let mut daemon = ChildGuard(command.spawn().unwrap());
        let started = Instant::now();
        let (start_time, port) = loop {
            if let Some(start_time) = browser_process_start(daemon.0.id(), &session, browser_owner_token()) {
                if let Some(port) = browser_control_port(&session, &dir) {
                    if listener_owned_by_pid(port, daemon.0.id()) {
                        break (start_time, port);
                    }
                }
            }
            if let Some(exit) = windows_fixture_exit(&mut daemon.0) {
                panic!("pending fixture exited before listening: {exit}, binary={}", binary.executable.display());
            }
            if started.elapsed() >= Duration::from_secs(20) {
                windows_fixture_listen_timeout(&mut daemon.0, &binary.executable);
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(daemon.0.id(), start_time, browser_owner_token().to_owned());
        std::fs::write(&pid_path, daemon.0.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();
        assert!(listener_owned_by_pid(port, record.pid));
        assert!(connect_verified_browser_control(&session, &record).is_ok());

        assert_eq!(stop_owned_browser_daemon(&session, &record, ""), BrowserDaemonStopOutcome::CleanupPending);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 1);
        assert!(daemon.0.try_wait().unwrap().is_none(), "pending close killed daemon");
        assert!(record_path.exists(), "pending close retired ownership record");

        assert_eq!(kill_verified_browser_pid(&record, &session), BrowserDaemonStopOutcome::CleanupPending);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 2);
        assert!(daemon.0.try_wait().unwrap().is_none(), "binary-missing fallback killed pending daemon");
        assert!(record_path.exists(), "binary-missing fallback retired ownership record");
    }

    #[cfg(windows)]
    #[test]
    fn windows_verified_close_without_reply_keeps_live_daemon() {
        use std::process::{Child, Command, Stdio};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        struct RuntimeFiles(Vec<PathBuf>);
        impl Drop for RuntimeFiles {
            fn drop(&mut self) {
                for path in &self.0 {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        let session = format!("cmx-win-no-reply-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let dir = run_dir_for_session(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        let port_path = dir.join(format!("{session}.port"));
        let version_path = dir.join(format!("{session}.version"));
        let record_path = session_pid_path(&session).unwrap();
        let _runtime_files = RuntimeFiles(vec![pid_path.clone(), port_path, version_path.clone(), record_path.clone()]);
        let temp = tempfile::tempdir().unwrap();
        let binary = windows_agent_browser_fixture_binary();
        let marker = temp.path().join("close-requests");
        let mut command = Command::new(&binary.executable);
        command.args(["--exact", "agent_browser::tests::windows_cleanup_pending_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_WINDOWS_PENDING_SESSION", &session)
            .env("CODEMUX_TEST_WINDOWS_PENDING_MARKER", &marker)
            .env("CODEMUX_TEST_WINDOWS_PENDING_NO_REPLY", "1")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        set_browser_owner_env(&mut command, &session).unwrap();
        let mut daemon = ChildGuard(command.spawn().unwrap());
        let started = Instant::now();
        let start_time = loop {
            if let Some(start_time) = browser_process_start(daemon.0.id(), &session, browser_owner_token()) {
                if let Some(port) = browser_control_port(&session, &dir) {
                    if listener_owned_by_pid(port, daemon.0.id()) {
                        break start_time;
                    }
                }
            }
            if let Some(exit) = windows_fixture_exit(&mut daemon.0) {
                panic!("no-reply daemon exited before listening: {exit}, binary={}", binary.executable.display());
            }
            if started.elapsed() >= Duration::from_secs(20) {
                windows_fixture_listen_timeout(&mut daemon.0, &binary.executable);
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(daemon.0.id(), start_time, browser_owner_token().to_owned());
        std::fs::write(&pid_path, daemon.0.id().to_string()).unwrap();
        std::fs::write(&version_path, PATCHED_BROWSER_VERSION).unwrap();
        write_session_pid(&session, &record).unwrap();
        assert!(verified_browser_daemon_has_protected_stream(&session, &record, &dir));

        assert_eq!(stop_owned_browser_daemon(&session, &record, ""), BrowserDaemonStopOutcome::Unconfirmed);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 1);
        assert!(daemon.0.try_wait().unwrap().is_none(), "unconfirmed close terminated the daemon");
        assert_eq!(read_browser_pid_record(&record_path), Some(record.clone()));
        assert_eq!(kill_verified_browser_pid(&record, &session), BrowserDaemonStopOutcome::Unconfirmed);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 2);
        assert!(daemon.0.try_wait().unwrap().is_none());
        assert_eq!(read_browser_pid_record(&record_path), Some(record));
    }

    #[cfg(windows)]
    #[test]
    fn stopping_legacy_daemon_cleans_broad_acl_port_file() {
        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        struct RuntimeFiles(Vec<PathBuf>);
        impl Drop for RuntimeFiles {
            fn drop(&mut self) {
                for path in &self.0 {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser.exe");
        std::fs::copy(which::which("ping").unwrap(), &binary).unwrap();
        let session = format!("legacy-stop-{}", uuid::Uuid::new_v4().simple());
        let root = browser_run_root_for_session(&session).unwrap();
        let token = browser_owner_token().to_owned();
        let child = std::process::Command::new(&binary)
            .args(["-t", "127.0.0.1"])
            .env("CODEMUX_BROWSER_OWNER", &token)
            .env("CODEMUX_BROWSER_SESSION", &session)
            .env("AGENT_BROWSER_SOCKET_DIR", &root)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let mut child = ChildGuard(child);
        let pid = child.0.id();
        let started = Instant::now();
        let start_time = loop {
            if let Some(start_time) = browser_process_start(pid, &session, &token) {
                break start_time;
            }
            assert!(started.elapsed() < Duration::from_secs(3), "browser identity unavailable");
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(pid, start_time, token);
        let pid_path = root.join(format!("{session}.pid"));
        let port_path = root.join(format!("{session}.port"));
        let record_path = legacy_session_pid_path_in(&root, &session).unwrap();
        let _runtime_files = RuntimeFiles(vec![pid_path.clone(), port_path.clone(), record_path.clone()]);
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        write_browser_pid_record(&record_path, &record).unwrap();
        let ephemeral = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        // The daemon uses fs::write, which can inherit a broader legacy ACL.
        std::fs::write(&port_path, ephemeral.local_addr().unwrap().port().to_string()).unwrap();
        let acl = std::process::Command::new("icacls")
            .arg(&port_path).args(["/grant", "*S-1-5-32-545:R"])
            .output().unwrap();
        assert!(acl.status.success(), "could not set legacy ACL: {acl:?}");
        assert!(clack_private_fs::require_private_file(&port_path).is_err());
        drop(ephemeral);

        assert_eq!(verified_browser_control_dir(&session, &record), Some(root.clone()));
        stop_owned_browser_daemon(&session, &record, "unused.exe");
        let stopped = Instant::now();
        while child.0.try_wait().unwrap().is_none() {
            assert!(stopped.elapsed() < Duration::from_secs(3), "verified legacy daemon survived stop");
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(!pid_path.exists(), "cleanup must use the root captured before process exit");
        assert!(!port_path.exists());
        assert_eq!(run_dir_for_session(&session), Some(root.join(BROWSER_DAEMON_DIR)));
    }

    #[cfg(windows)]
    #[test]
    fn captured_legacy_cleanup_preserves_replacement_daemon_files() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let session = format!("legacy-replaced-{}", uuid::Uuid::new_v4().simple());
        let current = root.join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let old_pid = u32::MAX;
        let old_pid_path = root.join(format!("{session}.pid"));
        std::fs::write(&old_pid_path, old_pid.to_string()).unwrap();
        let ephemeral = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mut port_file = clack_private_fs::create_new_file(&root.join(format!("{session}.port"))).unwrap();
        write!(port_file, "{}", ephemeral.local_addr().unwrap().port()).unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);
        drop(ephemeral);
        for ext in ["engine", "stream"] {
            std::fs::write(root.join(format!("{session}.{ext}")), b"old").unwrap();
        }
        let record = test_browser_record(old_pid, 1, browser_owner_token().to_owned());
        let captured = capture_legacy_windows_browser_files(root, &session, &record).unwrap();
        for ext in ["pid", "port", "engine", "stream"] {
            std::fs::write(current.join(format!("{session}.{ext}")), old_pid.to_string()).unwrap();
        }
        assert_eq!(browser_daemon_dir_in(root, &session), Some(current.clone()));

        assert!(cleanup_captured_legacy_windows_browser_files(&session, &record, captured, || true));
        for ext in ["pid", "port", "engine", "stream"] {
            assert!(!root.join(format!("{session}.{ext}")).exists());
            assert_eq!(std::fs::read_to_string(current.join(format!("{session}.{ext}"))).unwrap(),
                old_pid.to_string(), "replacement d/ file was touched: {ext}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn captured_legacy_cleanup_keeps_replaced_root_port() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let session = format!("legacy-port-replaced-{}", uuid::Uuid::new_v4().simple());
        let old_pid = u32::MAX;
        let pid_path = root.join(format!("{session}.pid"));
        let port_path = root.join(format!("{session}.port"));
        std::fs::write(&pid_path, old_pid.to_string()).unwrap();
        std::fs::write(&port_path, b"53001").unwrap();
        let record = test_browser_record(old_pid, 1, browser_owner_token().to_owned());
        let captured = capture_legacy_windows_browser_files(root, &session, &record).unwrap();
        let old_port = root.join("captured-old.port");
        std::fs::rename(&port_path, &old_port).unwrap();
        std::fs::write(&port_path, b"53001").unwrap();

        assert!(!cleanup_captured_legacy_windows_browser_files(&session, &record, captured, || true));
        assert!(pid_path.exists());
        assert!(port_path.exists());
        assert!(old_port.exists());
    }

    #[cfg(windows)]
    #[test]
    fn captured_legacy_cleanup_blocks_in_place_writes_and_keeps_late_replacement() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let session = format!("legacy-late-replacement-{}", uuid::Uuid::new_v4().simple());
        let old_pid = u32::MAX;
        let pid_path = root.join(format!("{session}.pid"));
        let port_path = root.join(format!("{session}.port"));
        std::fs::write(&pid_path, old_pid.to_string()).unwrap();
        let ephemeral = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        std::fs::write(&port_path, ephemeral.local_addr().unwrap().port().to_string()).unwrap();
        drop(ephemeral);
        let record = test_browser_record(old_pid, 1, browser_owner_token().to_owned());
        let captured = capture_legacy_windows_browser_files(root, &session, &record).unwrap();
        let moved = root.join("original.pid");
        let mut reached_pid_delete = false;

        assert!(!cleanup_captured_legacy_windows_browser_files_with_hook(
            &session, &record, captured, || true, |ext| {
                if ext == "pid" {
                    reached_pid_delete = true;
                    assert!(std::fs::OpenOptions::new().write(true).open(&pid_path).is_err(),
                        "the pinned handle must prevent in-place metadata rewrites");
                    std::fs::rename(&pid_path, &moved).unwrap();
                    std::fs::write(&pid_path, old_pid.to_string()).unwrap();
                }
            },
        ));
        assert!(reached_pid_delete);
        assert_eq!(std::fs::read_to_string(&pid_path).unwrap(), old_pid.to_string(),
            "cleanup must not delete a replacement published after validation");
        assert!(moved.exists(), "the old file remains when its path was replaced");
    }

    #[cfg(windows)]
    #[test]
    fn identifies_the_peer_of_an_established_control_connection() {
        use std::io::Read;

        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let script = format!(
            "$client = [Net.Sockets.TcpClient]::new('127.0.0.1', {port}); Start-Sleep -Seconds 10"
        );
        let mut child = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let child_pid = child.id();
        listener.set_nonblocking(true).unwrap();
        let started = Instant::now();
        let server = loop {
            match listener.accept() {
                Ok((server, _)) => break server,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if started.elapsed() >= Duration::from_secs(20) {
                        let _ = child.kill();
                        let status = child.wait().unwrap();
                        let mut stderr = String::new();
                        if let Some(mut output) = child.stderr.take() {
                            let _ = output.read_to_string(&mut stderr);
                        }
                        panic!("PowerShell TCP fixture did not connect: pid={child_pid}, status={status}, stderr={stderr}");
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(error) => panic!("TCP fixture accept failed: {error}"),
            }
        };
        let peer_pid = connected_tcp_peer_pid(&server);
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(peer_pid, Some(child_pid));
    }

    #[cfg(windows)]
    #[test]
    fn delayed_windows_screenshot_relay_expires_before_upstream_write() {
        use std::io::Write;

        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mut cli = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut relay, _) = listener.accept().unwrap();
        assert_eq!(connected_tcp_peer_pid(&relay), Some(std::process::id()));
        let record = test_browser_record(std::process::id(), 1, browser_owner_token().to_owned());
        let send_state = std::sync::atomic::AtomicU8::new(RELAY_APPROVAL_NOT_SENT);
        let latest = Instant::now() + Duration::from_millis(50);
        std::thread::sleep(Duration::from_millis(70));
        cli.write_all(b"{\"id\":\"late\",\"action\":\"confirm\"}\n").unwrap();
        let error = relay_browser_command(&mut relay, "delayed-relay-test", &record,
            std::process::id(), Duration::from_secs(2), Some(latest), &send_state).unwrap_err();
        assert!(error.get_ref().is_some_and(|source|
            source.downcast_ref::<BrowserApprovalDispatchExpired>().is_some()));
        assert_eq!(send_state.load(Ordering::Acquire), RELAY_APPROVAL_EXPIRED_BEFORE_SEND);

        let maybe_applied = std::sync::atomic::AtomicU8::new(RELAY_APPROVAL_WRITE_ATTEMPTED);
        let error = expire_relay_approval_before_send(&maybe_applied);
        assert!(!error.get_ref().is_some_and(|source|
            source.downcast_ref::<BrowserApprovalDispatchExpired>().is_some()));
        assert_eq!(maybe_applied.load(Ordering::Acquire), RELAY_APPROVAL_WRITE_ATTEMPTED);
    }

    #[cfg(unix)]
    #[test]
    fn live_control_socket_without_pid_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let session = "missing-pid-control-test";
        let socket = temp.path().join(format!("{session}.sock"));
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        assert!(require_owned_browser_session_in(session, temp.path()).is_err());
        drop(listener);
        assert!(require_owned_browser_session_in(session, temp.path()).is_ok());
    }

    // ── External-process timeout guard (issue #96) ───────────────────
    //
    // These exercise the hard-timeout wrappers with OS built-ins
    // (`sh`/`cmd`/`sleep`/`ping`) so they stay hermetic — no agent-browser
    // binary required. The whole point of the feature is that a wedged
    // child is killed, so a broken implementation fails fast (or trips the
    // assertion), it does not hang the suite.

    #[test]
    fn action_timeout_open_and_wait_get_long_ceiling() {
        assert_eq!(action_timeout("open"), OPEN_TIMEOUT);
        assert_eq!(action_timeout("open_url"), OPEN_TIMEOUT);
        assert_eq!(action_timeout("wait"), OPEN_TIMEOUT);
        // Snappy already-connected DOM actions get the shorter ceiling.
        assert_eq!(action_timeout("click"), ACTION_TIMEOUT);
        assert_eq!(action_timeout("screenshot"), ACTION_TIMEOUT);
        assert_eq!(action_timeout("snapshot"), ACTION_TIMEOUT);
        assert_eq!(action_timeout("eval"), ACTION_TIMEOUT);
    }

    #[test]
    fn approved_confirmation_gets_open_ceiling_for_replay() {
        assert_eq!(action_timeout("confirm"), OPEN_TIMEOUT);
        assert_eq!(action_timeout("deny"), ACTION_TIMEOUT);
    }

    #[cfg(unix)]
    #[test]
    fn output_capture_with_timeout_collects_stdout_on_fast_exit() {
        let mut cmd = std::process::Command::new("sh");
        cmd.args(["-c", "printf hello"]);
        let out = output_capture_with_timeout(cmd, Duration::from_secs(5))
            .expect("fast command should complete");
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout), "hello");
    }

    #[cfg(unix)]
    #[test]
    fn output_capture_with_timeout_kills_wedged_child_fast() {
        // A 30s sleeper bounded to 300ms must return promptly with
        // TimedOut — proving the child was killed, not waited out.
        let mut cmd = std::process::Command::new("sh");
        cmd.args(["-c", "sleep 30"]);
        let start = Instant::now();
        let result = output_capture_with_timeout(cmd, Duration::from_millis(300));
        let elapsed = start.elapsed();
        let err = result.expect_err("a 30s sleep must trip the 300ms timeout");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(
            elapsed < Duration::from_secs(5),
            "timed-out child should be killed quickly, took {elapsed:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn timeout_kills_whole_process_group_not_just_the_shell() {
        // `sh -c 'sleep 30; true'` forces sh to FORK `sleep` as a
        // grandchild rather than exec it in place. A naive `child.kill()`
        // on the shell would orphan that sleep; the process-group SIGKILL
        // must reap it too.
        use std::os::unix::process::CommandExt;
        let mut cmd = std::process::Command::new("sh");
        cmd.args(["-c", "sleep 30; true"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        cmd.process_group(0);
        let mut child = cmd.spawn().expect("spawn sh");
        let pgid = child.id() as i32;

        let result = wait_with_timeout(&mut child, Duration::from_millis(300));
        assert!(result.is_err(), "wedged child should time out");

        // Poll until the process group is empty (init reaps the SIGKILL'd
        // grandchild). `kill(-pgid, 0)` returns 0 while any member is
        // alive, -1/ESRCH once the group is gone.
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut group_gone = false;
        while Instant::now() < deadline {
            let alive = unsafe { libc::kill(-pgid, 0) } == 0;
            if !alive {
                group_gone = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            group_gone,
            "process group {pgid} still has live members — grandchild sleep was not killed"
        );
    }

    #[cfg(unix)]
    #[test]
    fn launch_status_with_timeout_returns_status_on_fast_exit() {
        let mut cmd = std::process::Command::new("sh");
        cmd.args(["-c", "exit 0"]);
        let status = launch_status_with_timeout(cmd, Duration::from_secs(5))
            .expect("fast launch should complete");
        assert!(status.status.success());
    }

    #[cfg(unix)]
    #[test]
    fn stream_open_preserves_a_pending_confirmation_reply() {
        for (command, expected_id) in [
            ("printf 'Confirmation required:\\n  Navigate to example.com\\n  Run: agent-browser confirm c1\\n  Or:  agent-browser deny c1\\n'", Some("c1")),
            ("printf 'Confirmation required:\\n  navigation: example.com\\n  Run: agent-browser confirm \\n  Or:  agent-browser deny \\n'", None),
        ] {
            let mut cmd = std::process::Command::new("sh");
            cmd.args(["-c", command]);
            let output = launch_status_with_timeout(cmd, Duration::from_secs(5)).unwrap();
            let result = require_successful_browser_stream_open_status(Ok(output)).unwrap();
            let BrowserOpenOutcome::ConfirmationPending(details) = result else { panic!("expected pending confirmation") };
            assert_eq!(details.id.as_deref(), expected_id);
        }
    }

    #[cfg(unix)]
    #[test]
    fn failed_unix_open_is_rejected_even_with_a_live_stream_port() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(probe_stream_port(port, 1, Duration::from_millis(0)));

        let mut cmd = std::process::Command::new("sh");
        cmd.args(["-c", "exit 7"]);
        let result = launch_status_with_timeout(cmd, Duration::from_secs(5));
        assert!(require_successful_browser_stream_open_status(result).is_err());
        assert!(require_successful_browser_stream_open_status(Err(
            std::io::Error::new(std::io::ErrorKind::TimedOut, "open timed out")
        )).is_err());
        assert!(probe_stream_port(port, 1, Duration::from_millis(0)));
    }

    #[cfg(unix)]
    #[test]
    fn launch_status_with_timeout_kills_wedged_launch() {
        let mut cmd = std::process::Command::new("sh");
        cmd.args(["-c", "sleep 30"]);
        let start = Instant::now();
        let err = launch_status_with_timeout(cmd, Duration::from_millis(300))
            .expect_err("wedged launch must time out");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[cfg(windows)]
    #[test]
    fn output_capture_with_timeout_collects_stdout_on_fast_exit_windows() {
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "echo hello"]);
        let out = output_capture_with_timeout(cmd, Duration::from_secs(5))
            .expect("fast command should complete");
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("hello"));
    }

    #[cfg(windows)]
    #[test]
    fn output_capture_with_timeout_kills_wedged_child_fast_windows() {
        // `ping -n 30 127.0.0.1` sleeps ~29s; bound it to 500ms. This is
        // the exact failure shape that hung `cargo test` on the Windows CI
        // image before the timeout guard.
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "ping -n 30 127.0.0.1"]);
        let start = Instant::now();
        let err = output_capture_with_timeout(cmd, Duration::from_millis(500))
            .expect_err("a ~29s ping must trip the 500ms timeout");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(start.elapsed() < Duration::from_secs(8));
    }

    #[test]
    fn resolver_fails_closed_without_a_secure_native_binary() {
        assert!(resolve_verified_candidate(&[]).is_err());
        if let Ok(path) = resolve_binary() {
            assert!(std::path::Path::new(&path).is_file());
        }
    }

    #[test]
    fn resolver_retries_a_failed_probe_and_keeps_a_verified_success() {
        let cache = OnceLock::new();
        assert_eq!(
            resolve_cached_browser_binary(&cache, || Err("sidecar unavailable".into())),
            Err("sidecar unavailable".into()),
        );
        assert!(cache.get().is_none());
        assert_eq!(
            resolve_cached_browser_binary(&cache, || Ok("verified-sidecar".into())),
            Ok("verified-sidecar".into()),
        );
        assert_eq!(
            resolve_cached_browser_binary(&cache, || panic!("a successful path should stay cached")),
            Ok("verified-sidecar".into()),
        );
    }

    #[test]
    fn resolver_candidates_ignore_an_untrusted_working_directory() {
        let temp = tempfile::tempdir().unwrap();
        let untrusted = temp.path().join("workspace");
        let trusted = temp.path().join("app");
        let dev_root = temp.path().join("source");
        std::fs::create_dir_all(&untrusted).unwrap();
        let candidates = native_binary_candidates(
            Some(&trusted),
            Some(&dev_root),
            "agent-browser",
        );
        assert!(candidates.iter().all(|path| !path.starts_with(&untrusted)));
        assert_eq!(candidates[0], trusted.join("agent-browser"));
        assert!(candidates[1].starts_with(&dev_root));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let planted = untrusted.join("node_modules/@agent-browser/cli-linux-x64-gnu/bin/agent-browser");
            std::fs::create_dir_all(planted.parent().unwrap()).unwrap();
            let marker = temp.path().join("executed");
            std::fs::write(&planted, format!("#!/bin/sh\ntouch '{}'\necho 'agent-browser 0.44.0'\n", marker.display())).unwrap();
            std::fs::set_permissions(&planted, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert!(resolve_verified_candidate(&candidates).is_err());
            assert!(!marker.exists(), "untrusted cwd binary must never execute");
        }
    }

    #[cfg(unix)]
    #[test]
    fn resolver_finds_release_style_bundled_binary_without_a_dev_fallback() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let app_dir = temp.path().join("app");
        std::fs::create_dir(&app_dir).unwrap();
        let binary = app_dir.join("agent-browser");
        std::fs::write(&binary, b"#!/bin/sh\necho 'agent-browser 0.44.0+codemux.27'\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(bundled_browser_binary_name(), "agent-browser");
        let candidates = native_binary_candidates(
            Some(&app_dir),
            None,
            bundled_browser_binary_name(),
        );
        assert_eq!(candidates, vec![binary.clone()]);
        assert_eq!(resolve_verified_candidate(&candidates).unwrap(), binary.to_string_lossy());
    }

    #[cfg(unix)]
    #[test]
    fn resolver_rejects_old_native_binary_and_accepts_secure_version() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser");
        std::fs::write(&binary, b"#!/bin/sh\necho 'agent-browser 0.24.0'\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(resolve_verified_candidate(&[binary.clone()]).is_err());

        std::fs::write(&binary, b"#!/bin/sh\necho 'agent-browser 0.44.0'\n").unwrap();
        assert!(resolve_verified_candidate(&[binary.clone()]).is_err());

        std::fs::write(&binary, b"#!/bin/sh\necho 'agent-browser 0.44.0+codemux.1'\n").unwrap();
        assert!(resolve_verified_candidate(&[binary.clone()]).is_err());

        // `.2` does not verify the daemon peer; `.3` can trust a reaped
        // spawned PID and move the live snapshot away before promotion; `.4`
        // can recreate a snapshot after `state clear`; `.5` can block close
        // on a stalled clear-generation read; `.6` can make `state clear` wait
        // forever behind a stuck save; `.7` can stop a clear at an undeletable
        // candidate and can reuse a clear generation; `.8` clears every
        // session's state for a session-scoped `state clear`; `.9` confuses
        // sessions that share a name prefix; `.10` merges keys that differ
        // only in case on a case-insensitive volume; `.11` can decode
        // unmarked names as another session's state; `.12` can skip token
        // rotation for a path clear it cannot list or that has hard links;
        // `.13` turns away every session's save for an unattributed path;
        // `.14` can let a pending save undo an interrupted path clear;
        // `.15` can block unrelated saves and let an export mask the unlink;
        // `.16` can stall Close during export and block unrelated path clears;
        // `.17` can recreate a snapshot under an alias or broaden its mode;
        // `.18` can truncate a live Windows export or replace its ACL;
        // `.19` misses unnamed-stream aliases and crash backups at startup;
        // `.20` can discard a recovery backup during migration or rename;
        // `.21` can mistake a busy backup for missing state; `.22` can block
        // a healthy restore behind an unrelated save.
        for older in ["0.44.0+codemux.2", "0.44.0+codemux.3", "0.44.0+codemux.4", "0.44.0+codemux.5", "0.44.0+codemux.6", "0.44.0+codemux.7", "0.44.0+codemux.8", "0.44.0+codemux.9", "0.44.0+codemux.10", "0.44.0+codemux.11", "0.44.0+codemux.12", "0.44.0+codemux.13", "0.44.0+codemux.14", "0.44.0+codemux.15", "0.44.0+codemux.16", "0.44.0+codemux.17", "0.44.0+codemux.18", "0.44.0+codemux.19", "0.44.0+codemux.20"] {
            std::fs::write(&binary, format!("#!/bin/sh\necho 'agent-browser {older}'\n")).unwrap();
            assert!(resolve_verified_candidate(&[binary.clone()]).is_err());
        }

        std::fs::write(&binary, b"#!/bin/sh\necho 'agent-browser 0.44.0+codemux.27'\n").unwrap();
        assert_eq!(resolve_verified_candidate(&[binary.clone()]).unwrap(), binary.to_string_lossy());
    }

    #[test]
    fn verified_replacement_rotates_stale_stream_capability() {
        let mut stream = StreamSession {
            port: 9223,
            running: true,
            browser_ready: true,
            confirmation_pending: false,
            pending_confirmation: None,
            pending_screenshot: None,
            pid: Some(41),
            pid_start_time: Some(100),
            stream_generation: 1,
            preset_navigation: None,
            stream_revocation: watch::channel(0).0,
            last_seen_at: None,
        };
        let replacement = test_browser_record(42, 200, "a".repeat(32));
        let identity = refresh_stream_session_identity(&mut stream, &replacement, "test");
        assert_eq!(identity.pid, 42);
        assert_eq!(identity.start_time, 200);
        assert_ne!(identity.generation, 1);
        assert_eq!(refresh_stream_session_identity(&mut stream, &replacement, "test"), identity);

        // A replacement may reuse the same PID and port; its process start
        // still invalidates the old capability.
        let reused_pid = BrowserPidRecord {
            start_time: 201,
            ..replacement
        };
        let reused_identity = refresh_stream_session_identity(&mut stream, &reused_pid, "test");
        assert_eq!(reused_identity.pid, identity.pid);
        assert_ne!(reused_identity.generation, identity.generation);
    }

    #[test]
    fn preset_navigation_decision_reuses_exact_daemon_and_requires_explicit_failed_retry() {
        let identity = BrowserStreamIdentity {
            port: 9223, pid: 41, start_time: 100, generation: 1,
            listener_token: browser_listener_token_bytes("test"),
        };
        let mut stream = StreamSession {
            port: identity.port,
            running: true,
            browser_ready: true,
            confirmation_pending: false,
            pending_confirmation: None,
            pending_screenshot: None,
            pid: Some(identity.pid),
            pid_start_time: Some(identity.start_time),
            stream_generation: identity.generation,
            preset_navigation: None,
            stream_revocation: watch::channel(0).0,
            last_seen_at: None,
        };
        assert_eq!(begin_preset_navigation(&mut stream, identity, false), None);
        assert_eq!(begin_preset_navigation(&mut stream, identity, false), Some(BrowserPresetNavigationStatus::Failed));
        assert_eq!(begin_preset_navigation(&mut stream, identity, true), None);
        stream.preset_navigation.as_mut().unwrap().phase = PresetNavigationPhase::Completed;
        assert_eq!(begin_preset_navigation(&mut stream, identity, true), Some(BrowserPresetNavigationStatus::Completed));

        // A replacement can reuse the port, but not its verified generation.
        let replacement = BrowserStreamIdentity { generation: 2, ..identity };
        assert_eq!(begin_preset_navigation(&mut stream, replacement, false), None);
        assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, replacement);
        stream.preset_navigation.as_mut().unwrap().phase = PresetNavigationPhase::Failed;
        let same_process_new_generation = BrowserStreamIdentity { generation: 3, ..replacement };
        assert_eq!(begin_preset_navigation(&mut stream, same_process_new_generation, false), Some(BrowserPresetNavigationStatus::Failed));
        assert_eq!(begin_preset_navigation(&mut stream, same_process_new_generation, true), None);

        // If the failed command left a replacement daemon at the same port,
        // its first preset open must not inherit the old daemon's failure.
        let replaced_during_open = BrowserStreamIdentity {
            pid: 42, start_time: 200, generation: 4, ..same_process_new_generation
        };
        stream.pid = Some(replaced_during_open.pid);
        stream.pid_start_time = Some(replaced_during_open.start_time);
        stream.stream_generation = replaced_during_open.generation;
        assert!(settle_preset_navigation(&mut stream, same_process_new_generation,
            Some(replaced_during_open), PresetNavigationPhase::Failed, None));
        assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, same_process_new_generation);
        assert_eq!(begin_preset_navigation(&mut stream, replaced_during_open, false), None);

        // A successful open with an unknown command peer must not be
        // replayed automatically, even after verifying a replacement.
        stream.preset_navigation = Some(PresetNavigationAttempt {
            identity: same_process_new_generation,
            phase: PresetNavigationPhase::FailedAmbiguous,
            prompt_id: None,
        });
        assert_eq!(begin_preset_navigation(&mut stream, replaced_during_open, false),
            Some(BrowserPresetNavigationStatus::Failed));
        assert_eq!(stream.preset_navigation.as_ref().unwrap().phase, PresetNavigationPhase::FailedAmbiguous);
        assert_eq!(begin_preset_navigation(&mut stream, replaced_during_open, true), None);
        assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, replaced_during_open);
    }

    #[tokio::test]
    async fn completed_preset_open_survives_one_failed_identity_probe_without_reopening() {
        let manager = AgentBrowserManager::new();
        let session = format!("preset-probe-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = manager.verified_stream_identity(&session).await.unwrap();
        let (phase, response) = classify_completed_preset_verification(
            identity, Err("transient listener lookup".into()), true,
        );
        assert_eq!(phase, PresetNavigationPhase::CompletedUnverified);
        assert!(response.is_err());
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(begin_preset_navigation(stream, identity, false), None);
            assert!(settle_preset_navigation(stream, identity, Some(identity), phase, None));
        }
        let unresolved = manager.sessions.lock().await.get(&session).unwrap().preset_navigation.clone().unwrap();
        // A status read cannot claim verification. Explicit retry rechecks
        // the same daemon and caches completion for later remounts.
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), None);
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), true).await.unwrap(),
            BrowserPresetNavigationStatus::Completed);
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Completed);

        let mut sessions = manager.sessions.lock().await;
        let stream = sessions.get_mut(&session).unwrap();
        // A newly verified daemon can perform its own first open, even if
        // the previous completed command never passed its final probe.
        let new_generation = BrowserStreamIdentity { generation: identity.generation.wrapping_add(1), ..identity };
        stream.preset_navigation = Some(PresetNavigationAttempt {
            identity,
            phase: PresetNavigationPhase::Running,
            prompt_id: None,
        });
        assert!(settle_preset_navigation(stream, identity, Some(new_generation),
            PresetNavigationPhase::CompletedUnverified, None));
        assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, identity);
        stream.preset_navigation = Some(unresolved.clone());
        assert_eq!(begin_preset_navigation(stream, new_generation, false), None);
        assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, new_generation);
        let replacement = BrowserStreamIdentity {
            pid: identity.pid.wrapping_add(1),
            start_time: identity.start_time.wrapping_add(1),
            generation: new_generation.generation.wrapping_add(1),
            ..identity
        };
        stream.preset_navigation = Some(unresolved);
        assert_eq!(begin_preset_navigation(stream, replacement, false), None);
        assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, replacement);
    }

    #[test]
    fn preset_dispatch_rejects_pre_command_replacement_and_post_command_replacement_is_not_completion() {
        let identity = BrowserStreamIdentity { port: 9223, pid: 41, start_time: 100, generation: 1, listener_token: [7; 32] };
        let original = test_browser_record(identity.pid, identity.start_time, "a".repeat(32));
        let replacement = test_browser_record(42, 200, "a".repeat(32));

        // This guard runs after Windows selects a daemon but before the
        // private relay and CLI can send the preset command.
        assert!(require_preset_dispatch_record(Some(identity), identity.port, &original).is_ok());
        assert!(require_preset_dispatch_record(Some(identity), identity.port, &replacement).is_err());
        assert!(require_preset_dispatch_record(Some(identity), identity.port + 1, &original).is_err());

        // A different daemon discovered only after the original command
        // returns must not inherit the original command's completion.
        let later = BrowserStreamIdentity {
            pid: replacement.pid,
            start_time: replacement.start_time,
            generation: 2,
            ..identity
        };
        let (phase, response) = classify_completed_preset_verification(identity, Ok(later), true);
        assert_eq!(phase, PresetNavigationPhase::FailedAmbiguous);
        assert_eq!(response.unwrap(), BrowserPresetNavigationStatus::Failed);
    }

    #[tokio::test]
    async fn unbound_preset_open_with_failed_probe_does_not_replay_on_replacement_reconnect() {
        let manager = AgentBrowserManager::new();
        let session = format!("preset-unbound-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let original = manager.verified_stream_identity(&session).await.unwrap();
        let replacement = BrowserStreamIdentity {
            pid: original.pid.wrapping_add(1),
            start_time: original.start_time.wrapping_add(1),
            generation: original.generation.wrapping_add(1),
            ..original
        };

        // The Unix CLI can select and open the replacement after the pane's
        // precheck. If the final probe fails, its command peer is unknown.
        let (phase, response) = classify_completed_preset_verification(
            original, Err("transient listener lookup".into()), false,
        );
        assert_eq!(phase, PresetNavigationPhase::FailedAmbiguous);
        assert!(response.is_err());
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(begin_preset_navigation(stream, original, false), None);
            stream.pid = Some(replacement.pid);
            stream.pid_start_time = Some(replacement.start_time);
            stream.stream_generation = replacement.generation;
            assert!(settle_preset_navigation(stream, original, Some(replacement), phase, None));
            assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, original);
        }
        manager.test_stream_ports.lock().await.insert(original.port, (replacement, watch::channel(0u64).0));
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::Failed));
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Failed);
        let mut sessions = manager.sessions.lock().await;
        let stream = sessions.get_mut(&session).unwrap();
        assert_eq!(stream.preset_navigation.as_ref().unwrap().phase, PresetNavigationPhase::FailedAmbiguous);
        assert_eq!(begin_preset_navigation(stream, replacement, true), None);
        assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, replacement);
    }

    #[test]
    fn unbound_pending_preset_requires_tracked_daemon_and_prompt_record() {
        let identity = BrowserStreamIdentity { port: 9223, pid: 41, start_time: 100, generation: 1, listener_token: [7; 32] };
        let pending = PendingBrowserConfirmation::new(
            BrowserConfirmationDetails { id: Some("open".into()), description: "Approve open".into() },
            Some(test_browser_record(identity.pid, identity.start_time, "a".repeat(32))),
        );
        let prompt_id = pending.details.id.clone();
        let mut stream = StreamSession {
            port: identity.port,
            running: true,
            browser_ready: false,
            confirmation_pending: true,
            pending_confirmation: Some(pending),
            pending_screenshot: None,
            pid: Some(identity.pid),
            pid_start_time: Some(identity.start_time),
            stream_generation: identity.generation,
            preset_navigation: None,
            stream_revocation: watch::channel(0).0,
            last_seen_at: None,
        };
        assert_eq!(matching_preset_prompt_id(&stream, identity, false), prompt_id);
        assert_eq!(classify_preset_noncompleted_outcome(
            matching_preset_prompt_id(&stream, identity, false), Some(BrowserActionOutcome::ConfirmationPending), false,
        ).unwrap().0, PresetNavigationPhase::Pending);

        stream.pid = None;
        assert_eq!(matching_preset_prompt_id(&stream, identity, false), None);
        assert_eq!(matching_preset_prompt_id(&stream, identity, true), prompt_id);
        stream.pid = Some(identity.pid);
        stream.pending_confirmation.as_mut().unwrap().daemon = None;
        assert_eq!(matching_preset_prompt_id(&stream, identity, false), None);
        assert_eq!(matching_preset_prompt_id(&stream, identity, true), prompt_id);
    }

    #[tokio::test]
    async fn unbound_pending_preset_on_replacement_does_not_replay_after_approval() {
        let manager = AgentBrowserManager::new();
        let session = format!("preset-pending-replacement-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let original = manager.verified_stream_identity(&session).await.unwrap();
        let replacement = BrowserStreamIdentity {
            pid: original.pid.wrapping_add(1),
            start_time: original.start_time.wrapping_add(1),
            generation: original.generation.wrapping_add(1),
            ..original
        };
        let replacement_record = test_browser_record(replacement.pid, replacement.start_time, "a".repeat(32));
        let pending = PendingBrowserConfirmation::new(
            BrowserConfirmationDetails { id: Some("replacement-open".into()), description: "Approve open".into() },
            Some(replacement_record.clone()),
        );
        let prompt_id = pending.details.id.clone().unwrap();

        // The pane verified the original, but the unbound Unix CLI selected
        // the replacement and returned a pending approval for its open.
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(begin_preset_navigation(stream, original, false), None);
            stream.pid = Some(replacement.pid);
            stream.pid_start_time = Some(replacement.start_time);
            stream.stream_generation = replacement.generation;
            stream.browser_ready = false;
            stream.confirmation_pending = true;
            stream.pending_confirmation = Some(pending);
            assert_eq!(matching_preset_prompt_id(stream, original, false), None);
            let (phase, status, tracked_prompt_id) = classify_preset_noncompleted_outcome(
                matching_preset_prompt_id(stream, original, false), Some(BrowserActionOutcome::ConfirmationPending), false,
            ).unwrap();
            assert_eq!(phase, PresetNavigationPhase::FailedAmbiguous);
            assert_eq!(status, BrowserPresetNavigationStatus::Failed);
            assert_eq!(tracked_prompt_id, None);
            assert!(settle_preset_navigation(stream, original, Some(replacement), phase, tracked_prompt_id));
            assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, original);
        }
        assert_eq!(classify_preset_noncompleted_outcome(None, Some(BrowserActionOutcome::ConfirmationPending), true).unwrap().0,
            PresetNavigationPhase::Failed);
        assert_eq!(classify_preset_noncompleted_outcome(None, Some(BrowserActionOutcome::Completed), true), None);
        assert_eq!(classify_preset_noncompleted_outcome(None, Some(BrowserActionOutcome::Failed), false).unwrap().0,
            PresetNavigationPhase::FailedAmbiguous);
        manager.test_stream_ports.lock().await.insert(original.port, (replacement, watch::channel(0u64).0));
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::ApprovalPending));

        apply_preset_decision_for_test(&manager, &session, &prompt_id, replacement_record, true,
            BrowserConfirmationResponse::Resolved).await.unwrap();
        manager.sessions.lock().await.get_mut(&session).unwrap().browser_ready = true;
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::Failed));
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(begin_preset_navigation(stream, replacement, false), Some(BrowserPresetNavigationStatus::Failed));
            assert_eq!(stream.preset_navigation.as_ref().unwrap().phase, PresetNavigationPhase::FailedAmbiguous);
        }
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Failed);
    }

    #[tokio::test]
    async fn uncertain_confirmation_blocks_attachment_stream_and_commands_until_close() {
        let (manager, session, _record, prompt_id) = preset_pending_fixture().await;
        let identity = current_process_stream_identity(manager.get_port(&session).await.unwrap());
        manager.respond_confirmation_locked_with(&session, &prompt_id, true,
            |_session, _port, _pending, _upstream_id, _approve| {
                Err(BrowserConfirmationFailure::MaybeApplied("reply lost".into(), None))
            }).await.unwrap_err();
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(manager.reconcile_existing_stream_attachment(
            &session, &session, BrowserAttachment::Attached,
        ).await.unwrap_err().contains("confirmation outcome is uncertain"));
        assert!(!manager.sessions.lock().await.get(&session).unwrap().browser_ready);

        // Even a stale readiness write cannot publish the old capability.
        manager.sessions.lock().await.get_mut(&session).unwrap().browser_ready = true;
        assert!(manager.verified_stream_identity(&session).await.is_err());
        assert!(manager.verified_stream_identity_for_port(identity.port).await.is_none());
        assert!(manager.subscribe_active_stream(identity).await.is_none());
        assert!(manager.run_command_locked_with_outcome(&session, "open",
            serde_json::json!({"url": "https://example.com"}), None, None,
        ).await.unwrap_err().contains("confirmation outcome is uncertain"));
        assert!(manager.spawn_locked(&session).await.unwrap_err().contains("confirmation outcome is uncertain"));
        assert!(manager.start_stream_locked(&session).await.unwrap_err().contains("confirmation outcome is uncertain"));
        assert!(manager.get_screenshot_locked(&session, Instant::now()).await.unwrap_err().contains("confirmation outcome is uncertain"));
        assert!(manager.run_direct_input_action(&session, "click_at", serde_json::json!({"x": 1, "y": 1}))
            .await.unwrap_err().contains("confirmation outcome is uncertain"));
        assert!(manager.run_direct_input_action(&session, "click_os", serde_json::json!({"x": 1, "y": 1}))
            .await.unwrap_err().contains("confirmation outcome is uncertain"));

        assert!(manager.close_locked(&session).await.unwrap_err().contains("recovery"));
        // Unit-test close skips process shutdown. A still-live daemon cannot
        // qualify as recovery, even after its session allocation is removed.
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(manager.verified_stream_identity_for_port(identity.port).await.is_none());
        assert!(manager.subscribe_active_stream(identity).await.is_none());
        manager.allow_test_stream_session(&session, identity.port).await;
        assert!(manager.verified_stream_identity(&session).await.is_err());
    }

    #[tokio::test]
    async fn direct_input_checks_recovery_after_waiting_for_confirmation_gate() {
        let manager = AgentBrowserManager::new();
        let session = format!("confirmation-input-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        let gate = browser_lifecycle_gate(&session).lock_owned().await;
        let input_manager = manager.clone();
        let input_session = session.clone();
        let input = tokio::spawn(async move {
            input_manager.run_direct_input_action(&input_session, "click_at",
                serde_json::json!({"x": 1, "y": 1})).await
        });
        tokio::task::yield_now().await;
        manager.confirmation_recovery_required.lock().unwrap().insert(session,
            BrowserConfirmationRecovery { daemon: None, port });
        drop(gate);
        assert!(input.await.unwrap().unwrap_err().contains("confirmation outcome is uncertain"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn close_releases_confirmation_guard_only_after_old_process_exits() {
        let manager = AgentBrowserManager::new();
        let session = format!("confirmation-close-{}", uuid::Uuid::new_v4().simple());
        manager.allocate_port(&session).await.unwrap();
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let record = test_browser_record(child.id(), process_start_time(child.id()).unwrap(),
            browser_owner_token().to_owned());
        let port = manager.get_port(&session).await.unwrap();
        manager.confirmation_recovery_required.lock().unwrap()
            .insert(session.clone(), BrowserConfirmationRecovery {
                daemon: Some(record), port,
            });

        assert!(manager.close_locked(&session).await.unwrap_err().contains("recovery"));
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        child.kill().unwrap();
        child.wait().unwrap();
        manager.close_locked(&session).await.unwrap();
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
    }

    #[tokio::test]
    async fn close_requires_empty_namespace_when_confirmation_daemon_was_unpinned() {
        let manager = AgentBrowserManager::new();
        let session = format!("confirmation-unpinned-{}", uuid::Uuid::new_v4().simple());
        manager.allocate_port(&session).await.unwrap();
        let dir = run_dir_for_session(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&pid_path, b"unverified").unwrap();
        let port = manager.get_port(&session).await.unwrap();
        manager.confirmation_recovery_required.lock().unwrap().insert(session.clone(),
            BrowserConfirmationRecovery { daemon: None, port });

        assert!(manager.close_locked(&session).await.unwrap_err().contains("recovery"));
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        std::fs::remove_file(pid_path).unwrap();
        manager.close_locked(&session).await.unwrap();
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn expired_unpinned_prompt_close_accepts_departed_windows_owner_record() {
        let manager = AgentBrowserManager::new();
        let session = format!("confirmation-unpinned-win-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        let mut pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("expired".into()), description: "Approve action".into(),
        }, None);
        pending.expires_at = Instant::now() - Duration::from_millis(1);
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap()
            .get(&session), Some(&BrowserConfirmationRecovery { daemon: None, port }));

        let record = test_browser_record(u32::MAX, 1, browser_owner_token().to_owned());
        let record_path = session_pid_path(&session).unwrap();
        let mut foreign = record.clone();
        foreign.token = "other-app".into();
        write_browser_pid_record(&record_path, &foreign).unwrap();
        assert!(manager.close_locked(&session).await.unwrap_err().contains("recovery"));
        assert!(record_path.exists(), "an unverified close must retain the owner record");

        // Test builds skip process shutdown. The retained record can release
        // unpinned recovery once it belongs to this app and its PID has gone.
        write_browser_pid_record(&record_path, &record).unwrap();
        manager.close_locked(&session).await.unwrap();
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(record_path.exists(), "verified close keeps the Windows record");
        std::fs::remove_file(record_path).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn pinned_close_ignores_unrelated_listener_on_departed_daemon_port() {
        use std::io::Write;

        let manager = AgentBrowserManager::new();
        let session = format!("confirmation-stale-port-{}", uuid::Uuid::new_v4().simple());
        let stream_port = manager.allocate_port(&session).await.unwrap();
        let old = test_browser_record(u32::MAX, 1, browser_owner_token().to_owned());
        let dir = run_dir_for_session(&session).unwrap();
        let record_path = session_pid_path(&session).unwrap();
        write_browser_pid_record(&record_path, &old).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&pid_path, old.pid.to_string()).unwrap();
        let unrelated = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = unrelated.local_addr().unwrap().port();
        let port_path = dir.join(format!("{session}.port"));
        let mut port_file = clack_private_fs::create_new_file(&port_path).unwrap();
        port_file.write_all(b"invalid").unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);
        manager.confirmation_recovery_required.lock().unwrap().insert(session.clone(),
            BrowserConfirmationRecovery { daemon: Some(old.clone()), port: stream_port });

        assert!(manager.close_locked(&session).await.unwrap_err().contains("recovery"));
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        std::fs::write(&port_path, port.to_string()).unwrap();
        assert_eq!(probe_browser_control_endpoint(&session, &dir), BrowserControlEndpointProbe::Reachable);
        assert!(departed_pinned_browser_control_endpoint_absent(&session, &dir, &old));

        manager.close_locked(&session).await.unwrap();
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(record_path.exists(), "Windows keeps the exact owner record");
        assert!(std::net::TcpStream::connect(unrelated.local_addr().unwrap()).is_ok(),
            "close must not stop the unrelated listener");
        std::fs::remove_file(port_path).unwrap();
        std::fs::remove_file(pid_path).unwrap();
        std::fs::remove_file(record_path).unwrap();
    }

    #[tokio::test]
    async fn before_dispatch_agent_close_preserves_confirmation_and_screenshot_waiter_for_deny() {
        let (manager, session, record, host_id) = preset_pending_fixture().await;
        let wait = manager.register_pending_screenshot(
            &session, "close-failed-screenshot".into(), Instant::now(), Duration::from_secs(1),
        ).await.unwrap();
        let result = Err(BrowserActionFailure::before_launch("close was not sent".into()));
        manager.reconcile_action_attempt(&session, &session, "close", true, false, &result).await;

        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id.as_deref(),
            Some(host_id.as_str()));
        assert!(manager.sessions.lock().await.get(&session).unwrap().pending_screenshot.is_some());
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        manager.respond_confirmation_locked_with(&session, &host_id, false,
            move |_session, _port, _pending, _upstream_id, approve| {
                assert!(!approve);
                Ok((record, BrowserConfirmationResponse::Resolved))
            }).await.unwrap();
        assert!(wait.reply.await.unwrap().unwrap_err().contains("denied"));
    }

    #[tokio::test]
    async fn pane_close_with_live_pending_daemon_requires_recovery() {
        let (manager, session, record, _host_id) = preset_pending_fixture().await;
        let wait = manager.register_pending_screenshot(
            &session, "pane-close-screenshot".into(), Instant::now(), Duration::from_secs(1),
        ).await.unwrap();
        assert_eq!(record.pid, std::process::id(), "test owner must stay alive through close");

        assert!(manager.close_locked(&session).await.unwrap_err().contains("recovery"));
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()), Some(&record));
        assert!(manager.sessions.lock().await.get(&session).is_none());
        assert!(tokio::time::timeout(Duration::from_secs(1), wait.reply).await.unwrap().is_err());
        assert!(manager.run_command_locked_with_outcome(&session, "open",
            serde_json::json!({"url": "about:blank"}), None, None,
        ).await.unwrap_err().contains("uncertain"));
        assert!(manager.start_stream_locked(&session).await.unwrap_err().contains("uncertain"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_agent_close_dispatch_rejection_requires_recovery() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("agent-browser");
        std::fs::write(&launcher,
            "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$0.called\"\nprintf '%s\\n' '{\"success\":false,\"error\":\"close failed\"}'\nexit 1\n",
        ).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        let manager = AgentBrowserManager::new();
        let session = format!("close-rejected-{}", uuid::Uuid::new_v4().simple());
        manager.allocate_port(&session).await.unwrap();
        *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());
        assert!(manager.run_command(&session, "close", serde_json::Value::Null).await
            .unwrap_err().contains("uncertain"));
        assert!(std::fs::read_to_string(temp.path().join("agent-browser.called")).unwrap()
            .contains("close --json --session"));
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));

        // An already parked action must not receive a second close command.
        std::fs::remove_file(temp.path().join("agent-browser.called")).unwrap();
        let (manager, session, record, host_id) = preset_pending_fixture().await;
        *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());
        assert!(manager.run_command(&session, "close", serde_json::Value::Null).await
            .unwrap_err().contains("confirmation is pending"));
        assert!(!temp.path().join("agent-browser.called").exists());
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id.as_deref(),
            Some(host_id.as_str()));
        manager.respond_confirmation_locked_with(&session, &host_id, false,
            move |_session, _port, _pending, _upstream_id, approve| {
                assert!(!approve);
                Ok((record, BrowserConfirmationResponse::Resolved))
            }).await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn policy_denied_agent_close_keeps_session_available() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("agent-browser");
        std::fs::write(&launcher,
            "#!/bin/sh\ncat <<'JSON'\n{\"success\":false,\"error\":\"Action 'close' denied by policy: forbidden\"}\nJSON\nexit 1\n",
        ).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        let session = format!("close-policy-deny-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let (_daemon_bin, mut daemon, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&dir),
        );
        let pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&pid_path, daemon.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        manager.sessions.lock().await.get_mut(&session).unwrap().running = true;
        *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());

        assert!(manager.run_command(&session, "close", serde_json::Value::Null).await
            .unwrap_err().contains("denied by policy"));
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(manager.sessions.lock().await.get(&session).unwrap().running);
        daemon.kill().unwrap();
        daemon.wait().unwrap();
        std::fs::remove_file(pid_path).unwrap();
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agent_close_requires_closed_ack_before_resetting_session() {
        use std::os::unix::fs::PermissionsExt;

        for closed in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let launcher = temp.path().join("agent-browser");
            let reply = serde_json::json!({"success":true, "data":{"closed":closed}});
            std::fs::write(&launcher, format!("#!/bin/sh\ncat <<'JSON'\n{reply}\nJSON\n")).unwrap();
            std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
            let manager = AgentBrowserManager::new();
            let session = format!("close-ack-{closed}-{}", uuid::Uuid::new_v4().simple());
            manager.allocate_port(&session).await.unwrap();
            manager.sessions.lock().await.get_mut(&session).unwrap().running = true;
            *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());

            let result = manager.run_command(&session, "close", serde_json::Value::Null).await;
            if closed {
                assert!(result.is_ok());
                assert!(!manager.sessions.lock().await.get(&session).unwrap().running);
                assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
            } else {
                assert!(result.unwrap_err().contains("uncertain"));
                assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn policy_pending_agent_close_publishes_verified_prompt() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("agent-browser");
        std::fs::write(&launcher,
            "#!/bin/sh\nprintf '%s\\n' '{\"success\":true,\"data\":{\"confirmation_required\":true,\"confirmation_id\":\"close_1\",\"action\":\"close\"}}'\n",
        ).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        let session = format!("close-policy-pending-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let (_daemon_bin, mut daemon, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&dir),
        );
        let pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&pid_path, daemon.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();
        assert_eq!(live_owned_browser_record(&session), Some(record.clone()));
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());

        assert!(manager.run_command(&session, "close", serde_json::Value::Null).await
            .unwrap_err().contains("confirmation is pending"));
        let prompt = manager.pending_confirmation(&session).await.unwrap().unwrap();
        let host_id = prompt.id.unwrap();
        assert_ne!(host_id, "close_1");
        let pending = manager.sessions.lock().await.get(&session).unwrap().pending_confirmation.clone().unwrap();
        assert_eq!(pending.upstream_id.as_deref(), Some("close_1"));
        assert_eq!(pending.daemon.as_ref(), Some(&record));
        assert!(pending.closes_browser);
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        manager.respond_confirmation_locked_with(&session, &host_id, false,
            move |_session, _port, _pending, upstream_id, approve| {
                assert_eq!(upstream_id, "close_1");
                assert!(!approve);
                Ok((record, BrowserConfirmationResponse::Resolved))
            }).await.unwrap();
        daemon.kill().unwrap();
        daemon.wait().unwrap();
        std::fs::remove_file(pid_path).unwrap();
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn approved_close_replay_policy_denial_keeps_live_session_available() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("agent-browser");
        std::fs::write(&launcher,
            "#!/bin/sh\nprintf '%s\\n' '{\"success\":true,\"data\":{\"confirmation_required\":true,\"confirmation_id\":\"close_1\",\"action\":\"close\"}}'\n",
        ).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        let session = format!("close-replay-deny-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let (_daemon_bin, mut daemon, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&dir),
        );
        let pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&pid_path, daemon.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());

        assert!(manager.run_command(&session, "close", serde_json::Value::Null).await
            .unwrap_err().contains("confirmation is pending"));
        let host_id = manager.pending_confirmation(&session).await.unwrap().unwrap().id.unwrap();
        let expected = record.clone();
        let error = manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_session, _port, pending, upstream_id, approve| {
                assert!(approve && pending.closes_browser);
                assert_eq!(upstream_id, "close_1");
                let reply = br#"{"success":true,"data":{"confirmed":true,"result":{"success":false,"error":"Action 'close' denied by policy: changed rule"}}}"#;
                let decision = browser_confirmation_output(reply, true, true).unwrap();
                Ok((record, decision))
            }).await.unwrap_err();
        assert!(error.contains("Action 'close' denied by policy: changed rule"), "{error}");
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
        let sessions = manager.sessions.lock().await;
        let entry = sessions.get(&session).unwrap();
        assert!(entry.running && entry.pid == Some(expected.pid));
        drop(sessions);
        assert_eq!(live_owned_browser_record(&session), Some(expected));
        daemon.kill().unwrap();
        daemon.wait().unwrap();
        std::fs::remove_file(pid_path).unwrap();
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn approved_agent_close_confirmation_retires_only_after_verified_departure() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("agent-browser");
        std::fs::write(&launcher,
            "#!/bin/sh\nprintf '%s\\n' '{\"success\":true,\"data\":{\"confirmation_required\":true,\"confirmation_id\":\"close_1\",\"action\":\"close\"}}'\n",
        ).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        let session = format!("close-approved-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let socket_path = dir.join(format!("{session}.sock"));
        let listener = UnixListener::bind(&socket_path).unwrap();
        let (_daemon_bin, mut daemon, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&dir),
        );
        let pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&pid_path, daemon.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());

        assert!(manager.run_command(&session, "close", serde_json::Value::Null).await
            .unwrap_err().contains("confirmation is pending"));
        let host_id = manager.pending_confirmation(&session).await.unwrap().unwrap().id.unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let reaper = tokio::task::spawn_blocking(move || {
            receive.recv_timeout(Duration::from_secs(3)).unwrap();
            daemon.kill().unwrap();
            daemon.wait().unwrap();
        });
        let expected = record.clone();
        assert!(manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_session, _port, pending, upstream_id, approve| {
                assert!(approve && pending.closes_browser);
                assert_eq!(upstream_id, "close_1");
                drop(listener);
                send.send(()).unwrap();
                let reply = br#"{"success":true,"data":{"confirmed":true,"result":{"success":true,"data":{"closed":true}}}}"#;
                let decision = browser_confirmation_output(reply, true, true).unwrap();
                Ok((record, decision))
            }).await.unwrap().is_none());
        reaper.await.unwrap();
        {
            let sessions = manager.sessions.lock().await;
            let entry = sessions.get(&session).unwrap();
            assert!(!entry.running && !entry.browser_ready && !entry.confirmation_pending);
            assert!(entry.pending_confirmation.is_none() && entry.pid.is_none());
        }
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(confirmed_browser_close_departed(&session, &dir, &expected, Instant::now()));
        std::fs::remove_file(pid_path).unwrap();
        std::fs::remove_file(socket_path).unwrap();
        clear_session_pid(&session);
    }

    #[tokio::test]
    async fn approved_agent_close_without_closed_ack_requires_recovery() {
        let (manager, session, record, host_id) = preset_pending_fixture().await;
        manager.sessions.lock().await.get_mut(&session).unwrap()
            .pending_confirmation.as_mut().unwrap().closes_browser = true;
        assert!(manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_session, _port, _pending, _upstream_id, _approve| {
                Ok((record, BrowserConfirmationResponse::Resolved))
            }).await.unwrap_err().contains("completed close"));
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn approved_close_replay_non_policy_failure_requires_recovery() {
        let (manager, session, record, host_id) = preset_pending_fixture().await;
        manager.sessions.lock().await.get_mut(&session).unwrap()
            .pending_confirmation.as_mut().unwrap().closes_browser = true;
        assert!(manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_session, _port, _pending, _upstream_id, _approve| {
                Ok((record, BrowserConfirmationResponse::ConsumedFailure("close failed".into())))
            }).await.unwrap_err().contains("completed close"));
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn ambiguous_agent_close_pins_recovery_and_invalidates_old_confirmation() {
        let (manager, session, record, host_id) = preset_pending_fixture().await;
        let wait = manager.register_pending_screenshot(
            &session, "close-uncertain-screenshot".into(), Instant::now(), Duration::from_secs(1),
        ).await.unwrap();
        let result = Err(BrowserActionFailure::after_launch("close reply was lost".into()));
        manager.reconcile_action_attempt(&session, &session, "close", true, false, &result).await;

        assert_eq!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()), Some(&record));
        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
        assert!(manager.sessions.lock().await.get(&session).unwrap().pending_screenshot.is_none());
        assert!(wait.reply.await.unwrap().unwrap_err().contains("uncertain"));
        assert!(manager.respond_confirmation_locked_with(&session, &host_id, false,
            |_session, _port, _pending, _upstream_id, _approve| unreachable!(),
        ).await.unwrap_err().contains("no pending confirmation"));
        assert!(manager.require_confirmation_recovered(&session).unwrap_err().contains("uncertain"));
    }

    #[tokio::test]
    async fn lost_reply_pins_verified_sender_when_prompt_was_unpinned() {
        let (manager, session, record, host_id) = preset_pending_fixture().await;
        manager.sessions.lock().await.get_mut(&session).unwrap()
            .pending_confirmation.as_mut().unwrap().daemon = None;
        let verified = record.clone();
        manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_session, _port, pending, _upstream_id, _approve| {
                assert!(pending.daemon.is_none());
                Err(BrowserConfirmationFailure::MaybeApplied("reply lost".into(), Some(record)))
            }).await.unwrap_err();
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap()
            .get(&session).unwrap().daemon.as_ref(), Some(&verified));
        assert!(manager.verified_stream_identity(&session).await.is_err());
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn unix_confirmation_authenticates_both_decisions_to_the_verified_peer() {
        use std::io::{BufRead, Write};
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("control.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let listener_token = "a".repeat(64);
        let expected_token = listener_token.clone();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for response in [
                serde_json::json!({"success": true, "data": {
                    "confirmed": true,
                    "result": {"success": true, "data": {"large": "x".repeat(70 * 1024)}},
                }}),
                serde_json::json!({"success": true, "data": {"denied": true}}),
                serde_json::json!({"success": true, "data": {"confirmed": true,
                    "result": {"success": true}}}),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut line = String::new();
                std::io::BufReader::new(&stream).read_line(&mut line).unwrap();
                let request = serde_json::from_str::<serde_json::Value>(&line).unwrap();
                let authorized = request["codemuxToken"].as_str() == Some(expected_token.as_str());
                requests.push(request);
                let response = if authorized { response } else {
                    serde_json::json!({"success": false, "error": "unauthorized"})
                };
                let mut response = response.to_string();
                response.push('\n');
                stream.write_all(response.as_bytes()).unwrap();
            }
            requests
        });
        let current = test_browser_record(std::process::id(), 1, browser_owner_token().to_owned());
        for approve in [true, false] {
            let result = send_verified_unix_browser_confirmation(
                &socket, &current, "upstream-prompt", approve, &listener_token,
                Instant::now() + Duration::from_secs(2), None, || true,
            );
            assert!(matches!(result, Ok(BrowserConfirmationResponse::Resolved)));
        }
        let wrong_token = send_verified_unix_browser_confirmation(
            &socket, &current, "upstream-prompt", true, &"b".repeat(64),
            Instant::now() + Duration::from_secs(2), None, || true,
        );
        assert!(matches!(wrong_token, Err(BrowserConfirmationFailure::MaybeApplied(_, _))));
        let requests = server.join().unwrap();
        assert_eq!(requests[0]["action"], "confirm");
        assert_eq!(requests[1]["action"], "deny");
        for request in &requests[..2] {
            assert_eq!(request["confirmationId"], "upstream-prompt");
            assert!(request["id"].as_str().is_some_and(|id| !id.is_empty()));
            assert_eq!(request["codemuxToken"], listener_token);
        }
        assert_eq!(requests[2]["codemuxToken"], "b".repeat(64));
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn unix_confirmation_rejects_a_different_connected_peer_before_writing() {
        use std::io::Read;
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("control.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut bytes = [0u8; 8];
            stream.read(&mut bytes).unwrap()
        });
        let wrong = test_browser_record(std::process::id() + 1, 1, browser_owner_token().to_owned());
        let result = send_verified_unix_browser_confirmation(
            &socket, &wrong, "upstream-prompt", true, &"a".repeat(64),
            Instant::now() + Duration::from_secs(2), None, || true,
        );
        assert!(matches!(result, Err(BrowserConfirmationFailure::BeforeSend(_))));
        assert_eq!(server.join().unwrap(), 0, "no decision bytes may reach an unverified peer");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn unix_screenshot_approval_rechecks_budget_after_peer_verification() {
        use std::io::Read;
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("control.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut bytes = [0u8; 8];
            stream.read(&mut bytes).unwrap()
        });
        let record = test_browser_record(std::process::id(), 1, browser_owner_token().to_owned());
        let latest_dispatch = Instant::now() + Duration::from_millis(50);
        let result = send_verified_unix_browser_confirmation(
            &socket, &record, "upstream-prompt", true, &"a".repeat(64),
            Instant::now() + Duration::from_secs(2), Some(latest_dispatch), || {
                std::thread::sleep(Duration::from_millis(70));
                true
            },
        );
        assert!(matches!(result, Err(BrowserConfirmationFailure::BeforeSend(_))));
        assert_eq!(server.join().unwrap(), 0, "late approval must not write decision bytes");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn exited_unix_confirmation_peer_does_not_start_a_replacement() {
        let (manager, session, record, host_id) = preset_pending_fixture().await;
        let verified = record.clone();
        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("exited.sock");
        let started = Instant::now();
        let error = manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_session, _port, _pending, upstream_id, approve| {
                send_verified_unix_browser_confirmation(
                    &socket, &record, &upstream_id, approve, &"a".repeat(64),
                    Instant::now() + Duration::from_secs(2), None, || true,
                ).map(|decision| (record, decision))
            }).await.unwrap_err();
        assert!(error.contains("socket is unavailable"), "{error}");
        assert!(!temp.path().join("exited.sock").exists(), "decision dispatch must not start a daemon");
        assert!(manager.confirmation_recovery_required.lock().unwrap().get(&session).is_none());
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id.as_deref(), Some(host_id.as_str()));
        assert!(manager.close_locked(&session).await.unwrap_err().contains("recovery"));
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()), Some(&verified));
        assert!(manager.run_command_locked_with_outcome(&session, "open",
            serde_json::json!({"url": "about:blank"}), None, None,
        ).await.unwrap_err().contains("uncertain"));
        assert!(started.elapsed() < Duration::from_secs(3), "close remained blocked after a before-send failure");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn lost_unix_confirmation_reply_pins_the_verified_peer() {
        use std::io::BufRead;
        use std::os::unix::net::UnixListener;

        let (manager, session, record, host_id) = preset_pending_fixture().await;
        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("control.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut line = String::new();
            std::io::BufReader::new(&stream).read_line(&mut line).unwrap();
            serde_json::from_str::<serde_json::Value>(&line).unwrap()
        });
        let expected = record.clone();
        let listener_token = hex_token(&browser_listener_token_bytes(&session));
        let sent_token = listener_token.clone();
        let error = manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_session, _port, _pending, upstream_id, approve| {
                send_verified_unix_browser_confirmation(
                    &socket, &record, &upstream_id, approve, &sent_token,
                    Instant::now() + Duration::from_secs(2), None, || true,
                ).map(|decision| (record, decision))
            }).await.unwrap_err();
        assert!(error.contains("ended early"), "{error}");
        let request = server.join().unwrap();
        assert_eq!(request["action"], "confirm");
        assert_eq!(request["codemuxToken"], listener_token);
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap()
            .get(&session).unwrap().daemon.as_ref(), Some(&expected));
        assert!(manager.close_locked(&session).await.unwrap_err().contains("recovery"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn unpinned_reply_recovery_accepts_windows_retained_owner_record() {
        let (manager, session, _record, host_id) = preset_pending_fixture().await;
        manager.sessions.lock().await.get_mut(&session).unwrap()
            .pending_confirmation.as_mut().unwrap().daemon = None;
        let verified = test_browser_record(u32::MAX, 1, browser_owner_token().to_owned());
        let record_path = session_pid_path(&session).unwrap();
        write_browser_pid_record(&record_path, &verified).unwrap();
        let sent_by = verified.clone();
        manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_session, _port, pending, _upstream_id, _approve| {
                assert!(pending.daemon.is_none());
                Err(BrowserConfirmationFailure::MaybeApplied("reply lost".into(), Some(sent_by)))
            }).await.unwrap_err();
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap()
            .get(&session).unwrap().daemon.as_ref(), Some(&verified));

        manager.close_locked(&session).await.unwrap();
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(record_path.exists(), "Windows retains the owner record after close");
        std::fs::remove_file(record_path).unwrap();
    }

    #[tokio::test]
    async fn fresh_verified_resolved_prompt_clears_uncertain_confirmation() {
        let (manager, session, record, old_host_id) = preset_pending_fixture().await;
        manager.respond_confirmation_locked_with(&session, &old_host_id, true,
            |_session, _port, _pending, _upstream_id, _approve| {
                Err(BrowserConfirmationFailure::MaybeApplied("reply lost".into(), None))
            }).await.unwrap_err();
        let fresh = PendingBrowserConfirmation::new(
            BrowserConfirmationDetails { id: Some("upstream-next".into()), description: "Approve follow-up".into() },
            Some(record.clone()),
        );
        let fresh_host_id = fresh.details.id.clone().unwrap();
        assert_ne!(fresh_host_id, old_host_id);
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.confirmation_pending = true;
            stream.pending_confirmation = Some(fresh);
        }
        apply_preset_decision_for_test(&manager, &session, &fresh_host_id, record, true,
            BrowserConfirmationResponse::Resolved).await.unwrap();
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(manager.reconcile_existing_stream_attachment(
            &session, &session, BrowserAttachment::Attached,
        ).await.unwrap());
        assert!(manager.verified_stream_identity(&session).await.is_ok());
    }

    #[tokio::test]
    async fn changed_confirmation_after_send_requires_recovery() {
        let (manager, session, record, old_host_id) = preset_pending_fixture().await;
        manager.sessions.lock().await.get_mut(&session).unwrap()
            .pending_confirmation.as_mut().unwrap().daemon = None;
        let changed = manager.clone();
        let changed_session = session.clone();
        let verified = record.clone();
        manager.respond_confirmation_locked_with(&session, &old_host_id, true,
            move |_session, _port, _pending, _upstream_id, _approve| {
                let mut sessions = changed.sessions.blocking_lock();
                let stream = sessions.get_mut(&changed_session).unwrap();
                stream.pending_confirmation = Some(PendingBrowserConfirmation::new(
                    BrowserConfirmationDetails { id: Some("upstream-next".into()), description: "Follow-up".into() },
                    Some(record.clone()),
                ));
                Err(BrowserConfirmationFailure::MaybeApplied("reply lost".into(), Some(record)))
            }).await.unwrap_err();
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap()
            .get(&session).unwrap().daemon.as_ref(), Some(&verified));
        assert!(!manager.sessions.lock().await.get(&session).unwrap().browser_ready);
        assert!(manager.verified_stream_identity(&session).await.is_err());
    }

    #[tokio::test]
    async fn unbound_lost_preset_reply_does_not_replay_on_replacement_reconnect() {
        let manager = AgentBrowserManager::new();
        let session = format!("preset-lost-reply-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let original = manager.verified_stream_identity(&session).await.unwrap();
        let replacement = BrowserStreamIdentity {
            pid: original.pid.wrapping_add(1),
            start_time: original.start_time.wrapping_add(1),
            generation: original.generation.wrapping_add(1),
            ..original
        };

        // The unbound CLI may have sent the open to the replacement before
        // timing out. No pending prompt or command reply reached the manager.
        let (phase, status, prompt_id) = classify_preset_noncompleted_outcome(None, None, false).unwrap();
        assert_eq!(phase, PresetNavigationPhase::FailedAmbiguous);
        assert_eq!(status, BrowserPresetNavigationStatus::Failed);
        assert_eq!(prompt_id, None);
        assert_eq!(classify_preset_noncompleted_outcome(Some("old-prompt".into()), None, false).unwrap().0,
            PresetNavigationPhase::FailedAmbiguous);
        assert_eq!(classify_preset_noncompleted_outcome(Some("old-prompt".into()), None, true).unwrap().0,
            PresetNavigationPhase::Pending);
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(begin_preset_navigation(stream, original, false), None);
            stream.pid = Some(replacement.pid);
            stream.pid_start_time = Some(replacement.start_time);
            stream.stream_generation = replacement.generation;
            assert!(settle_preset_navigation(stream, original, Some(replacement), phase, prompt_id));
            assert_eq!(stream.preset_navigation.as_ref().unwrap().identity, original);
        }
        manager.test_stream_ports.lock().await.insert(original.port, (replacement, watch::channel(0u64).0));
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::Failed));
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(begin_preset_navigation(stream, replacement, false), Some(BrowserPresetNavigationStatus::Failed));
        }
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Failed);
    }

    #[tokio::test]
    async fn ambiguous_preset_survives_stream_port_reallocation_until_explicit_retry_or_close() {
        let manager = AgentBrowserManager::new();
        let session = format!("preset-reallocated-{}", uuid::Uuid::new_v4().simple());
        let old_port = manager.allocate_port(&session).await.unwrap();
        manager.allow_test_stream_session(&session, old_port).await;
        let original = manager.verified_stream_identity(&session).await.unwrap();

        // An unbound Unix open may have reached a daemon before its reply was
        // lost. The old daemon then exits, so startup retires its port.
        let (phase, response) = classify_completed_preset_verification(
            original, Err("lost preset reply".into()), false,
        );
        assert_eq!(phase, PresetNavigationPhase::FailedAmbiguous);
        assert!(response.is_err());
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(begin_preset_navigation(stream, original, false), None);
            assert!(settle_preset_navigation(stream, original, None, phase, None));
        }
        manager.clear_stale_running_stream_allocation(&session, old_port).await;
        assert_eq!(manager.get_port(&session).await, None);

        let new_port = manager.allocate_port(&session).await.unwrap();
        assert_ne!(new_port, old_port);
        manager.allow_test_stream_port(new_port).await;
        let replacement = current_process_stream_identity(new_port);
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(replacement.pid);
            stream.pid_start_time = Some(replacement.start_time);
            stream.stream_generation = replacement.generation;
            assert_eq!(stream.preset_navigation.as_ref().unwrap().phase,
                PresetNavigationPhase::FailedAmbiguous);
        }
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(),
            Some(BrowserPresetNavigationStatus::Failed));
        // This returns the guarded result before invoking the CLI a second time.
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Failed);

        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(begin_preset_navigation(stream, replacement, true), None);
            assert_eq!(stream.preset_navigation.as_ref().unwrap().phase,
                PresetNavigationPhase::Running);
            stream.preset_navigation.as_mut().unwrap().phase = PresetNavigationPhase::FailedAmbiguous;
        }
        manager.clear_stale_running_stream_allocation(&session, new_port).await;
        assert!(manager.ambiguous_presets.lock().unwrap().contains_key(&session));
        manager.close(&session).await.unwrap();
        assert!(!manager.ambiguous_presets.lock().unwrap().contains_key(&session));
    }

    #[tokio::test]
    async fn cached_preset_completion_and_matching_prompt_are_read_only() {
        let manager = AgentBrowserManager::new();
        let session = format!("preset-cache-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = manager.verified_stream_identity(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.preset_navigation = Some(PresetNavigationAttempt {
                identity,
                phase: PresetNavigationPhase::Completed,
                prompt_id: None,
            });
        }
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Completed);
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::Completed));

        let details = BrowserConfirmationDetails { id: Some("upstream".into()), description: "Approve".into() };
        let pending = PendingBrowserConfirmation::new(details, Some(test_browser_record(identity.pid, identity.start_time, "a".repeat(32))));
        let prompt_id = pending.details.id.clone();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.browser_ready = false;
            stream.confirmation_pending = true;
            stream.pending_confirmation = Some(pending);
            stream.preset_navigation = Some(PresetNavigationAttempt {
                identity,
                phase: PresetNavigationPhase::Pending,
                prompt_id,
            });
        }
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::Pending));
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Pending);
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.preset_navigation.as_mut().unwrap().prompt_id = Some("other-prompt".into());
        }
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::ApprovalPending));
        manager.sessions.lock().await.get_mut(&session).unwrap().preset_navigation = Some(PresetNavigationAttempt {
            identity,
            phase: PresetNavigationPhase::FailedAmbiguous,
            prompt_id: None,
        });
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::ApprovalPending));
    }

    #[tokio::test]
    async fn unrelated_approval_precedes_cached_preset_result_without_exposing_prompt() {
        let manager = AgentBrowserManager::new();
        let session = format!("preset-other-approval-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = manager.verified_stream_identity(&session).await.unwrap();

        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), None);
        {
            let mut sessions = manager.sessions.lock().await;
            sessions.get_mut(&session).unwrap().confirmation_pending = true;
        }
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::ApprovalPending));
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.confirmation_pending = false;
            stream.pending_confirmation = Some(PendingBrowserConfirmation::new(
                BrowserConfirmationDetails {
                    id: Some("private-host-prompt".into()),
                    description: "Private host approval".into(),
                },
                Some(test_browser_record(identity.pid, identity.start_time, "a".repeat(32))),
            ));
        }
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::ApprovalPending));

        for (phase, cached_status) in [
            (PresetNavigationPhase::Completed, BrowserPresetNavigationStatus::Completed),
            (PresetNavigationPhase::Failed, BrowserPresetNavigationStatus::Failed),
            (PresetNavigationPhase::FailedAmbiguous, BrowserPresetNavigationStatus::Failed),
        ] {
            {
                let mut sessions = manager.sessions.lock().await;
                let stream = sessions.get_mut(&session).unwrap();
                stream.confirmation_pending = false;
                stream.pending_confirmation = None;
                stream.preset_navigation = Some(PresetNavigationAttempt {
                    identity,
                    phase,
                    prompt_id: None,
                });
            }
            assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(cached_status));

            {
                let mut sessions = manager.sessions.lock().await;
                let stream = sessions.get_mut(&session).unwrap();
                stream.confirmation_pending = true;
                stream.pending_confirmation = Some(PendingBrowserConfirmation::new(
                    BrowserConfirmationDetails {
                        id: Some("private-host-prompt".into()),
                        description: "Private host approval".into(),
                    },
                    Some(test_browser_record(identity.pid, identity.start_time, "a".repeat(32))),
                ));
            }
            let status = manager.preset_navigation_status(&session).await.unwrap();
            assert_eq!(status, Some(BrowserPresetNavigationStatus::ApprovalPending));
            assert_eq!(serde_json::to_value(status).unwrap(), serde_json::json!("approval_pending"));
        }
    }

    async fn preset_pending_fixture() -> (AgentBrowserManager, String, BrowserPidRecord, String) {
        let manager = AgentBrowserManager::new();
        let session = format!("preset-decision-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = manager.verified_stream_identity(&session).await.unwrap();
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(
            BrowserConfirmationDetails { id: Some("upstream".into()), description: "Approve preset".into() },
            Some(record.clone()),
        );
        let prompt_id = pending.details.id.clone().unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.browser_ready = false;
            stream.confirmation_pending = true;
            stream.pending_confirmation = Some(pending);
            stream.preset_navigation = Some(PresetNavigationAttempt {
                identity,
                phase: PresetNavigationPhase::Pending,
                prompt_id: Some(prompt_id.clone()),
            });
        }
        (manager, session, record, prompt_id)
    }

    async fn apply_preset_decision_for_test(
        manager: &AgentBrowserManager,
        session: &str,
        prompt_id: &str,
        record: BrowserPidRecord,
        approve: bool,
        decision: BrowserConfirmationResponse,
    ) -> Result<Option<BrowserPendingConfirmation>, String> {
        manager.respond_confirmation_locked_with(session, prompt_id, approve,
            move |_session, _port, _pending, _upstream_id, _approve| Ok((record, decision))).await
    }

    #[tokio::test]
    async fn preset_confirmation_rotates_followup_id_and_resolves_without_reopening() {
        let (manager, session, record, first_id) = preset_pending_fixture().await;
        let followup = BrowserConfirmationDetails { id: Some("upstream-next".into()), description: "Approve plugin".into() };
        let next = apply_preset_decision_for_test(&manager, &session, &first_id, record.clone(), true,
            BrowserConfirmationResponse::FollowUp(followup)).await.unwrap().unwrap();
        let next_id = next.id.unwrap();
        assert_ne!(next_id, first_id);
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::Pending));
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Pending);

        apply_preset_decision_for_test(&manager, &session, &next_id, record, true,
            BrowserConfirmationResponse::Resolved).await.unwrap();
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::Completed));
        manager.sessions.lock().await.get_mut(&session).unwrap().browser_ready = true;
        assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
            BrowserPresetNavigationStatus::Completed);
    }

    #[tokio::test]
    async fn uncertain_preset_approval_keeps_no_replay_guard_after_reallocation() {
        let (manager, session, _record, prompt_id) = preset_pending_fixture().await;
        let old_port = manager.get_port(&session).await.unwrap();
        let error = manager.respond_confirmation_locked_with(&session, &prompt_id, true,
            |_session, _port, _pending, _upstream_id, _approve| {
                Err(BrowserConfirmationFailure::MaybeApplied("approval reply was lost".into(), None))
            }).await.unwrap_err();
        assert_eq!(error, "approval reply was lost");
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert_eq!(stream.preset_navigation.as_ref().unwrap().phase,
                PresetNavigationPhase::FailedAmbiguous);
            assert_eq!(stream.preset_navigation.as_ref().unwrap().prompt_id, None);
            assert!(!stream.confirmation_pending);
            assert!(stream.pending_confirmation.is_none());
        }
        manager.clear_expired_confirmation(&session).await;
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(),
            Some(BrowserPresetNavigationStatus::Failed));

        // The daemon exits and the stream gets a new port. The approved open
        // may have run before its reply was lost, so reconnect cannot repeat it.
        manager.clear_stale_running_stream_allocation(&session, old_port).await;
        manager.next_port.store(old_port.saturating_add(1), Ordering::Relaxed);
        let new_port = manager.allocate_port(&session).await.unwrap();
        assert_ne!(new_port, old_port);
        manager.allow_test_stream_port(new_port).await;
        let replacement = current_process_stream_identity(new_port);
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(replacement.pid);
            stream.pid_start_time = Some(replacement.start_time);
            stream.stream_generation = replacement.generation;
            assert_eq!(stream.preset_navigation.as_ref().unwrap().phase,
                PresetNavigationPhase::FailedAmbiguous);
        }
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(),
            Some(BrowserPresetNavigationStatus::Failed));
        assert!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await
            .unwrap_err().contains("confirmation outcome is uncertain"));
    }

    #[tokio::test]
    async fn preset_approval_before_send_error_stays_retryable_and_known_retry_settles() {
        let (manager, session, record, prompt_id) = preset_pending_fixture().await;
        let error = manager.respond_confirmation_locked_with(&session, &prompt_id, true,
            |_session, _port, _pending, _upstream_id, _approve| {
                Err(BrowserConfirmationFailure::BeforeSend("daemon changed before send".into()))
            }).await.unwrap_err();
        assert_eq!(error, "daemon changed before send");
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(),
            Some(BrowserPresetNavigationStatus::Pending));

        apply_preset_decision_for_test(&manager, &session, &prompt_id, record, true,
            BrowserConfirmationResponse::Resolved).await.unwrap();
        assert_eq!(manager.preset_navigation_status(&session).await.unwrap(),
            Some(BrowserPresetNavigationStatus::Completed));
    }

    #[tokio::test]
    async fn uncertain_preset_approval_invalidates_old_token_even_if_upstream_id_is_reused() {
        let (manager, session, record, old_host_id) = preset_pending_fixture().await;
        manager.respond_confirmation_locked_with(&session, &old_host_id, true,
            |_session, _port, _pending, _upstream_id, _approve| {
                Err(BrowserConfirmationFailure::MaybeApplied("reply lost".into(), None))
            }).await.unwrap_err();
        let stale = manager.respond_confirmation_locked_with(&session, &old_host_id, true,
            |_session, _port, _pending, _upstream_id, _approve| {
                panic!("stale host token dispatched a second decision")
            }).await.unwrap_err();
        assert!(stale.contains("no pending confirmation"), "{stale}");

        // The daemon may have advanced to a follow-up using the same upstream
        // command ID. Its new host token must not be the spent token.
        let followup = PendingBrowserConfirmation::new(
            BrowserConfirmationDetails { id: Some("upstream".into()), description: "Follow-up".into() },
            Some(record),
        );
        let new_host_id = followup.details.id.clone().unwrap();
        assert_ne!(new_host_id, old_host_id);
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.confirmation_pending = true;
            stream.pending_confirmation = Some(followup);
        }
        let stale = manager.respond_confirmation_locked_with(&session, &old_host_id, true,
            |_session, _port, _pending, _upstream_id, _approve| {
                panic!("stale host token decided a reused upstream ID")
            }).await.unwrap_err();
        assert!(stale.contains("no longer matches"), "{stale}");
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id,
            Some(new_host_id));
        assert_eq!(manager.sessions.lock().await.get(&session).unwrap()
            .preset_navigation.as_ref().unwrap().phase, PresetNavigationPhase::FailedAmbiguous);
    }

    #[tokio::test]
    async fn denied_and_consumed_preset_confirmations_require_explicit_retry() {
        for consumed_failure in [false, true] {
            let (manager, session, record, prompt_id) = preset_pending_fixture().await;
            let decision = if consumed_failure {
                BrowserConfirmationResponse::ConsumedFailure("navigation failed".into())
            } else {
                BrowserConfirmationResponse::Resolved
            };
            let response = apply_preset_decision_for_test(&manager, &session, &prompt_id, record,
                consumed_failure, decision).await;
            assert_eq!(response.is_err(), consumed_failure);
            assert_eq!(manager.preset_navigation_status(&session).await.unwrap(), Some(BrowserPresetNavigationStatus::Failed));
            manager.sessions.lock().await.get_mut(&session).unwrap().browser_ready = true;
            assert_eq!(manager.ensure_preset_navigation(&session, "https://example.com".into(), false).await.unwrap(),
                BrowserPresetNavigationStatus::Failed);
        }
    }

    #[tokio::test]
    async fn published_stream_identity_stays_available_during_long_command() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-status-{}", uuid::Uuid::new_v4().simple());
        let identity = current_process_stream_identity(9223);
        manager.sessions.lock().await.insert(session.clone(), StreamSession {
            port: identity.port,
            running: true,
            browser_ready: true,
            confirmation_pending: false,
            pending_confirmation: None,
            pending_screenshot: None,
            pid: Some(identity.pid),
            pid_start_time: Some(identity.start_time),
            stream_generation: identity.generation,
            preset_navigation: None,
            stream_revocation: watch::channel(0).0,
            last_seen_at: None,
        });
        manager.allow_test_stream_port(identity.port).await;

        // An automation worker holds this gate during a long open/wait.
        let command = browser_lifecycle_gate(&session).lock_owned().await;
        let observed = tokio::time::timeout(
            Duration::from_secs(1),
            manager.verified_stream_identity(&session),
        )
        .await
        .expect("status identity was blocked by the automation command")
        .unwrap();
        assert_eq!(observed, identity);
        drop(command);
    }

    #[tokio::test]
    async fn pending_confirmation_cannot_publish_a_stream_identity() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-pending-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        manager.note_stream_open_confirmation_pending(&session, true, None, None).await;
        manager.allow_test_stream_port(port).await;
        assert!(manager.verified_stream_identity(&session).await.is_err());
    }

    #[cfg(not(target_os = "windows"))]
    #[tokio::test]
    async fn missing_unix_launcher_is_rejected_before_command_build_and_can_retry() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("agent-browser");
        let session = "browser-launcher-retry";
        let params = serde_json::json!({"url": "about:blank"});
        let manager = AgentBrowserManager::new();
        manager.allocate_port(session).await.unwrap();
        let binary = launcher.to_str().unwrap();
        assert!(manager.prepare_unix_action(session, session, "open", &params, binary).await.is_err());
        assert!(!manager.sessions.lock().await.get(session).unwrap().running);

        std::fs::write(&launcher, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        require_unix_browser_launcher(binary).unwrap();
        let argv = build_agent_browser_argv_groups(session, "open", &params).unwrap().remove(0);
        assert_eq!(argv, ["open", "about:blank", "--session", "browser-launcher-retry"]);
        assert!(!manager.prepare_unix_action(session, session, "open", &params, binary).await.unwrap(),
            "the same session must accept a fresh first action");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_launcher_with_missing_interpreter_releases_first_action_for_retry() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let temp = tempfile::tempdir().unwrap();
        let interpreter = temp.path().join("interpreter");
        let launcher = temp.path().join("agent-browser");
        std::fs::write(&launcher, format!("#!{}\nexit 0\n", interpreter.display())).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        let binary = launcher.to_str().unwrap();
        let session = format!("browser-exec-retry-{}", uuid::Uuid::new_v4().simple());
        let params = serde_json::json!({"url": "about:blank"});
        let manager = AgentBrowserManager::new();
        let port = manager.allocate_port(&session).await.unwrap();
        let was_running = manager.prepare_unix_action(&session, &session, "open", &params, binary).await.unwrap();
        assert!(!was_running);

        let argv = build_agent_browser_argv_groups(&session, "open", &params).unwrap().remove(0);
        let command = browser_action_command(binary, &argv, &session, port).unwrap();
        let failure = output_capture_and_track_browser_daemon_with_status(
            command, Duration::from_secs(2), &session,
        ).err().expect("a missing shebang interpreter must prevent exec");
        assert_eq!(failure.error.kind(), std::io::ErrorKind::NotFound);
        assert!(!failure.may_have_launched);
        let result = Err(BrowserActionFailure::before_launch(failure.error.to_string()));
        manager.reconcile_action_attempt(&session, &session, "open", was_running, false, &result).await;
        assert!(!manager.sessions.lock().await.get(&session).unwrap().running);

        symlink("/bin/sh", &interpreter).unwrap();
        assert!(!manager.prepare_unix_action(&session, &session, "open", &params, binary).await.unwrap());
        let command = browser_action_command(binary, &argv, &session, port).unwrap();
        let output = output_capture_and_track_browser_daemon_with_status(
            command, Duration::from_secs(2), &session,
        ).unwrap();
        assert!(output.status.success());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exited_unix_launcher_without_daemon_allows_same_session_retry() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("agent-browser");
        std::fs::write(&launcher, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        let binary = launcher.to_str().unwrap();
        let session = format!("browser-exited-retry-{}", uuid::Uuid::new_v4().simple());
        let params = serde_json::json!({"url": "about:blank"});
        let manager = AgentBrowserManager::new();
        let port = manager.allocate_port(&session).await.unwrap();
        let was_running = manager.prepare_unix_action(&session, &session, "open", &params, binary).await.unwrap();
        assert!(!was_running);

        let argv = build_agent_browser_argv_groups(&session, "open", &params).unwrap().remove(0);
        let command = browser_action_command(binary, &argv, &session, port).unwrap();
        let output = output_capture_and_track_browser_daemon_with_status(
            command, Duration::from_secs(2), &session,
        ).unwrap();
        assert!(!output.status.success());
        let result = Err(BrowserActionFailure::after_launch("launcher exited without a daemon".into()));
        manager.reconcile_action_attempt(&session, &session, "open", was_running, false, &result).await;
        assert!(manager.sessions.lock().await.get(&session).is_none(), "failed first action must release its provisional port");

        std::fs::write(&launcher, "#!/bin/sh\nexit 0\n").unwrap();
        let retry_port = manager.allocate_port(&session).await.unwrap();
        assert!(!manager.prepare_unix_action(&session, &session, "open", &params, binary).await.unwrap());
        let command = browser_action_command(binary, &argv, &session, retry_port).unwrap();
        let output = output_capture_and_track_browser_daemon_with_status(
            command, Duration::from_secs(2), &session,
        ).unwrap();
        assert!(output.status.success());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failed_viewport_launch_then_missing_action_releases_first_session() {
        let session = format!("browser-viewport-retry-{}", uuid::Uuid::new_v4().simple());
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        let was_running = manager.note_action_start(&session, "open").await;
        assert!(!was_running);

        let mut viewport = std::process::Command::new("sh");
        viewport.args(["-c", "exit 1"]);
        let output = output_capture_and_track_browser_daemon_with_status(
            viewport, Duration::from_secs(2), &session,
        ).unwrap();
        assert!(!output.status.success());

        let result = Err(BrowserActionFailure::before_launch("main action did not spawn".into()));
        manager.reconcile_action_attempt(&session, &session, "open", was_running, true, &result).await;
        assert!(manager.sessions.lock().await.get(&session).is_none());
        manager.allocate_port(&session).await.unwrap();
        assert!(!manager.note_action_start(&session, "open").await);
        assert!(manager.sessions.lock().await.get(&session).unwrap().running);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn malformed_daemon_pid_file_keeps_provisional_session() {
        let session = format!("browser-malformed-pid-{}", uuid::Uuid::new_v4().simple());
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        assert!(!manager.note_action_start(&session, "open").await);
        let pid_path = agent_browser_daemon_pid_path(&session).unwrap();
        std::fs::write(&pid_path, "still writing").unwrap();

        let result = Err(BrowserActionFailure::after_launch("launcher failed".into()));
        manager.settle_provisional_session(&session, &session, Some(("open", &result))).await;
        assert!(manager.sessions.lock().await.get(&session).unwrap().running);
        std::fs::remove_file(pid_path).unwrap();

        let record_path = session_pid_path(&session).unwrap();
        std::fs::write(&record_path, "still writing").unwrap();
        manager.settle_provisional_session(&session, &session, None).await;
        assert!(manager.sessions.lock().await.get(&session).unwrap().running);
        std::fs::remove_file(record_path).unwrap();

        manager.settle_provisional_session(&session, &session, None).await;
        assert!(manager.sessions.lock().await.get(&session).is_none());
        manager.allocate_port(&session).await.unwrap();
        assert!(!manager.note_action_start(&session, "open").await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reaped_daemon_pid_file_allows_provisional_spawn_and_pane_retries() {
        for (retry, write_record) in [("spawn", false), ("pane", true)] {
            let session = format!("browser-dead-pid-{retry}-{}", uuid::Uuid::new_v4().simple());
            let (_temp, mut daemon, record) = browser_identity_fixture(&session, browser_owner_token());
            let pid_path = agent_browser_daemon_pid_path(&session).unwrap();
            std::fs::write(&pid_path, record.pid.to_string()).unwrap();
            if write_record {
                write_session_pid(&session, &record).unwrap();
            }
            let manager = AgentBrowserManager::new();
            manager.allocate_port(&session).await.unwrap();
            assert!(!manager.note_action_start(&session, "open").await);

            daemon.kill().unwrap();
            daemon.wait().unwrap();
            assert!(process_exit_confirmed(record.pid));
            let new_port_path = run_dir_for_session(&session).unwrap().join(format!("{session}.port"));
            std::fs::write(&new_port_path, b"new launch metadata").unwrap();
            manager.settle_provisional_session(&session, &session, None).await;
            assert!(!pid_path.exists(), "{retry} left a dead daemon PID file");
            assert!(!session_pid_path(&session).unwrap().exists(), "{retry} left a dead ownership record");
            assert_eq!(std::fs::read(&new_port_path).unwrap(), b"new launch metadata");
            assert!(manager.sessions.lock().await.get(&session).is_none(), "{retry} kept the provisional session");
            std::fs::remove_file(new_port_path).unwrap();
            manager.allocate_port(&session).await.unwrap();
            assert!(!manager.note_action_start(&session, "open").await);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn automation_close_retains_identity_until_daemon_exit() {
        let session = format!("automation-close-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let (_temp, mut daemon, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&dir),
        );
        let pid_path = dir.join(format!("{session}.pid"));
        let record_path = session_pid_path(&session).unwrap();
        std::fs::write(&pid_path, record.pid.to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();

        // The CLI can report close success before the daemon has exited.
        retire_exited_provisional_browser_files(&session);
        assert_eq!(read_daemon_pid_file(&pid_path), Some(record.pid));
        assert_eq!(read_browser_pid_record(&record_path), Some(record.clone()));

        daemon.kill().unwrap();
        daemon.wait().unwrap();
        retire_exited_provisional_browser_files(&session);
        assert!(!pid_path.exists());
        assert!(!record_path.exists());
    }

    /// Drives `close` through the automation handler: a CLI that reports
    /// success before its daemon exits must leave the ownership record, and a
    /// later open must work once the old PID belongs to an unrelated process.
    #[cfg(target_os = "linux")]
    #[test]
    fn automation_close_handler_keeps_record_until_exit_and_reopens_after_pid_reuse() {
        use std::os::unix::fs::PermissionsExt;

        let session = format!("automation-close-handler-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let (temp, mut daemon, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&dir),
        );
        let pid_path = dir.join(format!("{session}.pid"));
        let record_path = session_pid_path(&session).unwrap();
        std::fs::write(&pid_path, record.pid.to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();

        // The CLI records which daemon Codemux named, then reports success.
        let peers = temp.path().join("peers");
        let staged = temp.path().join("cli.tmp");
        std::fs::write(&staged, format!(
            "#!/bin/sh\nprintf '%s %s\\n' \"$1\" \"$CODEMUX_BROWSER_DAEMON_PEER\" >> {}\n\
             printf '%s' '{{\"success\":true,\"data\":{{\"closed\":true}}}}'\n",
            shell_quote(peers.to_str().unwrap()),
        )).unwrap();
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o700)).unwrap();
        let cli = temp.path().join("cli");
        std::fs::rename(&staged, &cli).unwrap();
        let cli = cli.to_str().unwrap().to_owned();

        let closed = execute_agent_browser_action_with_binary(
            &session, "close", serde_json::json!({}), 9223, None, cli.clone(),
        );
        assert!(closed.is_ok(), "{:?}", closed.err().map(|failure| failure.message));
        assert_eq!(read_daemon_pid_file(&pid_path), Some(record.pid), "close retired a live daemon's PID file");
        assert_eq!(read_browser_pid_record(&record_path), Some(record.clone()),
            "close retired the ownership record before the daemon exited");

        daemon.kill().unwrap();
        daemon.wait().unwrap();
        // The old daemon PID now names an unrelated live process.
        let reused = std::process::id();
        let reused_start = process_start_time(reused).unwrap();
        std::fs::write(&pid_path, reused.to_string()).unwrap();
        write_session_pid(&session, &test_browser_record(reused, reused_start + 1, browser_owner_token().to_owned())).unwrap();

        let reopened = execute_agent_browser_action_with_binary(
            &session, "open", serde_json::json!({"url": "about:blank"}), 9223, None, cli,
        );
        assert!(reopened.is_ok(), "{:?}", reopened.err().map(|failure| failure.message));
        assert_eq!(process_start_time(reused), Some(reused_start), "the unrelated process was affected");
        let peers = std::fs::read_to_string(&peers).unwrap();
        let peers: Vec<_> = peers.lines().collect();
        assert_eq!(peers, [format!("close {}:{}", record.pid, record.start_time), "open spawn".to_owned()]);

        let _ = std::fs::remove_file(pid_path);
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recycled_daemon_pid_file_allows_provisional_spawn_and_pane_retries() {
        let pid = std::process::id();
        let current_start = process_start_time(pid).unwrap();
        assert_eq!(process_looks_like_agent_browser(pid), Some(false));
        for retry in ["spawn", "pane"] {
            let session = format!("browser-reused-pid-{retry}-{}", uuid::Uuid::new_v4().simple());
            let record = test_browser_record(pid, current_start + 1, browser_owner_token().to_owned());
            let daemon_pid_path = agent_browser_daemon_pid_path(&session).unwrap();
            std::fs::write(&daemon_pid_path, pid.to_string()).unwrap();
            write_session_pid(&session, &record).unwrap();
            let historical_path = legacy_session_pid_path_in(
                &browser_run_root_for_session(&session).unwrap(), &session,
            ).unwrap();
            if retry == "pane" {
                let historical = test_browser_record(pid, current_start + 2, browser_owner_token().to_owned());
                write_browser_pid_record(&historical_path, &historical).unwrap();
            }
            let manager = AgentBrowserManager::new();
            manager.allocate_port(&session).await.unwrap();
            assert!(!manager.note_action_start(&session, "open").await);

            manager.settle_provisional_session(&session, &session, None).await;
            assert!(!daemon_pid_path.exists(), "{retry} left a reused daemon PID marker");
            assert!(!session_pid_path(&session).unwrap().exists(), "{retry} left a stale ownership record");
            assert!(manager.sessions.lock().await.get(&session).is_none(), "{retry} kept the provisional session");
            assert_eq!(process_start_time(pid), Some(current_start), "unrelated process was affected");
            assert!(require_owned_browser_session_for_cleanup(&session).is_ok(),
                "{retry} must allow a fresh pane launch");
            if retry == "pane" {
                assert!(historical_path.exists(), "historical record was touched during pane retry");
                std::fs::remove_file(historical_path).unwrap();
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn legacy_record_blocks_provisional_retry_only_while_its_daemon_may_live() {
        let session = format!("browser-legacy-retry-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, record) = browser_identity_fixture(&session, browser_owner_token());
        let dir = browser_run_root_for_session(&session).unwrap();
        let legacy = legacy_session_pid_path_in(&dir, &session).unwrap();
        write_browser_pid_record(&legacy, &record).unwrap();
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        assert!(!manager.note_action_start(&session, "open").await);

        manager.settle_provisional_session(&session, &session, None).await;
        assert!(manager.sessions.lock().await.get(&session).unwrap().running);
        daemon.kill().unwrap();
        daemon.wait().unwrap();
        manager.settle_provisional_session(&session, &session, None).await;
        assert!(manager.sessions.lock().await.get(&session).is_none());
        assert!(legacy.exists(), "legacy records are left for coordinated migration");
        std::fs::remove_file(legacy).unwrap();

        let colliding = format!("browser-numeric-legacy-{}", uuid::Uuid::new_v4().simple());
        let dir = browser_run_root_for_session(&colliding).unwrap();
        let numeric = legacy_session_pid_path_in(&dir, &colliding).unwrap();
        std::fs::write(&numeric, b"12345\n").unwrap();
        manager.allocate_port(&colliding).await.unwrap();
        assert!(!manager.note_action_start(&colliding, "open").await);
        manager.settle_provisional_session(&colliding, &colliding, None).await;
        assert!(manager.sessions.lock().await.get(&colliding).is_none());
        assert_eq!(std::fs::read(&numeric).unwrap(), b"12345\n");
        std::fs::remove_file(numeric).unwrap();

        let reused = format!("browser-reused-legacy-{}", uuid::Uuid::new_v4().simple());
        let dir = browser_run_root_for_session(&reused).unwrap();
        let legacy = legacy_session_pid_path_in(&dir, &reused).unwrap();
        let pid = std::process::id();
        let old = test_browser_record(pid, process_start_time(pid).unwrap() + 1, browser_owner_token().to_owned());
        write_browser_pid_record(&legacy, &old).unwrap();
        manager.allocate_port(&reused).await.unwrap();
        assert!(!manager.note_action_start(&reused, "open").await);
        manager.settle_provisional_session(&reused, &reused, None).await;
        assert!(manager.sessions.lock().await.get(&reused).is_none());
        assert_eq!(read_browser_pid_record(&legacy), Some(old));
        std::fs::remove_file(legacy).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_new_action_extends_late_daemon_tracking_for_the_same_session() {
        let session = format!("browser-tracker-extension-{}", uuid::Uuid::new_v4().simple());
        track_late_browser_daemon(&session);
        let first = browser_daemon_trackers().lock().unwrap()[&session];
        std::thread::sleep(Duration::from_millis(20));
        track_late_browser_daemon(&session);
        let second = browser_daemon_trackers().lock().unwrap()[&session];
        assert!(second > first);
        browser_daemon_trackers().lock().unwrap().remove(&session);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn failed_unix_action_preserves_a_daemon_that_publishes_its_pid_late() {
        let session = format!("browser-action-late-pid-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, record) = browser_identity_fixture(&session, browser_owner_token());
        let pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        let was_running = manager.note_action_start(&session, "open").await;
        assert!(!was_running);
        let daemon_pid = daemon.id();
        let pid_path_for_writer = pid_path.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            std::fs::write(pid_path_for_writer, daemon_pid.to_string()).unwrap();
        });

        let mut command = std::process::Command::new("sh");
        command.args(["-c", "exit 1"]);
        let output = output_capture_and_track_browser_daemon_with_status(
            command, Duration::from_secs(2), &session,
        ).unwrap();
        assert!(!output.status.success());
        let result = Err(BrowserActionFailure::after_launch("launcher exited before PID publication".into()));
        manager.reconcile_action_attempt(&session, &session, "open", was_running, false, &result).await;
        writer.join().unwrap();
        let current = manager.sessions.lock().await.get(&session).map(|entry| (entry.running, entry.pid));
        assert_eq!(current, Some((true, Some(record.pid))));

        kill_verified_browser_pid(&record, &session);
        let _ = daemon.wait();
        let _ = std::fs::remove_file(pid_path);
        clear_session_pid(&session);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn build_command_open_uses_navigation_load_wait_only() {
        let cmd = build_action_args_for_test("test-session", "open", &serde_json::json!({"url": "https://example.com"})).unwrap();
        assert!(cmd.starts_with("open "), "Command should start with open: {}", cmd);
        assert!(cmd.contains("--session test-session"));
        assert!(cmd.contains("https://example.com"));
        assert!(!cmd.contains("wait --load"), "open already waits for load: {}", cmd);
        assert!(!cmd.contains("stream disable"), "Should NOT restart stream: {}", cmd);
    }

    #[test]
    fn browser_action_operands_are_never_options() {
        let argv = |action: &str, params: serde_json::Value| {
            build_agent_browser_argv_groups("s", action, &params).map(|mut groups| groups.remove(0))
        };
        for (action, key) in [
            ("click", "selector"),
            ("fill", "selector"),
            ("get_text", "selector"),
            ("get_box", "selector"),
            ("get_styles", "selector"),
            ("wait", "selector"),
            ("wait", "text"),
            ("open", "url"),
        ] {
            let result = argv(action, serde_json::json!({ key: "--headed" }));
            assert!(result.is_err(), "{action} {key}");
        }

        // Free text keeps its exact value and sits where the CLI reads data.
        let fill = argv("fill", serde_json::json!({"selector": "#q", "value": "--json"})).unwrap();
        assert_eq!(fill, ["fill", "--session", "s", "#q", "--", "--json"]);
        let typed = argv("type_text", serde_json::json!({"text": "-v"})).unwrap();
        assert_eq!(typed, ["type", "--session", "s", "body", "--", "-v"]);
        let eval = argv("eval", serde_json::json!({"script": "--debug"})).unwrap();
        assert_eq!(eval, ["eval", " --debug", "--session", "s"]);
        let eval = argv("eval", serde_json::json!({"script": "1 + 1"})).unwrap();
        assert_eq!(eval, ["eval", "1 + 1", "--session", "s"]);
    }

    #[cfg(not(target_os = "windows"))]
    fn build_action_args_for_test(session: &str, action: &str, params: &serde_json::Value) -> Result<String, String> {
        let groups = build_agent_browser_argv_groups(session, action, params)?;
        Ok(groups[0].join(" "))
    }

    #[cfg(unix)]
    #[test]
    fn direct_browser_actions_keep_session_and_executable_path_intact() {
        let bin = "/tmp/my browser/agent-browser";
        let groups = build_agent_browser_argv_groups(
            "app-v2",
            "click",
            &serde_json::json!({"selector": "button[data-id='save now']"}),
        ).unwrap();
        let action = browser_action_command(bin, &groups[0], "app-v2", 9223).unwrap();
        assert_eq!(action.get_program(), std::ffi::OsStr::new(bin));
        let args = action.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect::<Vec<_>>();
        assert_eq!(args, ["click", "button[data-id='save now']", "--session", "app-v2"]);

        let open = browser_open_command(bin, "browser-safe_session", 9223).unwrap();
        assert_eq!(open.get_program(), std::ffi::OsStr::new(bin));
        let args = open.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect::<Vec<_>>();
        assert_eq!(args, ["open", "about:blank", "--json", "--session", "browser-safe_session"]);
    }

    #[tokio::test]
    async fn generated_dotted_workspace_session_is_accepted() {
        // The shape `state::stable_browser_session_name` gives "/workspaces/app.v2".
        // This module is also compiled by the browser benchmark, without `state`.
        let session = "ws-app-v2-0123abcd";
        validate_session_name(session).unwrap();
        let manager = AgentBrowserManager::new();
        assert!(manager.allocate_port(session).await.is_ok());
    }

    #[tokio::test]
    async fn direct_browser_callers_reject_unsafe_session_names() {
        let manager = AgentBrowserManager::new();
        for session in ["browser-$(id)", "browser;touch", "../escape", "browser name", "app.v2", "caf\u{e9}"] {
            assert!(manager.allocate_port(session).await.is_err());
            assert!(manager.spawn(session).await.is_err());
            assert!(manager.start_stream(session).await.is_err());
            assert!(manager.get_screenshot(session).await.is_err());
            assert!(manager.run_command(session, "snapshot", serde_json::json!({})).await.is_err());
            assert!(manager.close(session).await.is_err());
            assert!(build_agent_browser_argv_groups(session, "snapshot", &serde_json::json!({})).is_err());
            assert!(session_pid_path(session).is_none());
            assert!(session_log_path(session).is_none());
            assert_eq!(manager.get_port(session).await, None);
        }
    }

    #[tokio::test]
    async fn browser_session_names_cannot_escape_runtime_directory() {
        let manager = AgentBrowserManager::new();
        assert!(manager.allocate_port("../outside").await.is_err());
        assert!(manager.close("../outside").await.is_err());
        assert!(manager.start_stream("../outside").await.is_err());
        assert!(session_pid_path("../outside").is_none());
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn build_command_viewport_uses_set_viewport() {
        let cmd = build_action_args_for_test("s", "viewport", &serde_json::json!({"width": 800, "height": 600})).unwrap();
        assert!(cmd.contains("set viewport 800 600"), "v0.24.0 uses 'set viewport', got: {}", cmd);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn build_command_viewport_omits_dpr_when_one() {
        // Backwards-compat with the pre-preset call sites (BrowserPane's
        // ResizeObserver, the old socket clients): a plain {width, height}
        // payload must produce the same exact `set viewport W H` shell
        // string with no trailing scale arg.
        let cmd = build_action_args_for_test("s",
            "viewport",
            &serde_json::json!({"width": 800, "height": 600, "scale": 1.0}),
        )
        .unwrap();
        assert!(
            cmd.contains("set viewport 800 600 --session"),
            "scale=1.0 should be omitted to keep argv tight: {}",
            cmd
        );
        assert!(!cmd.contains(" 1 --session"), "no stray '1' DPR arg: {}", cmd);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn build_command_viewport_emits_dpr_when_retina() {
        // Mobile presets always pass scale=2 or scale=3 — that must
        // surface as a 3rd positional arg so agent-browser actually
        // applies the retina factor (not just resizes the box).
        let cmd = build_action_args_for_test("s",
            "viewport",
            &serde_json::json!({"width": 390, "height": 844, "scale": 3.0}),
        )
        .unwrap();
        assert!(
            cmd.contains("set viewport 390 844 3 --session"),
            "DPR=3 must be 3rd positional arg: {}",
            cmd
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn build_command_viewport_resolves_preset_name() {
        // Preset-name path (CLI / MCP path) must resolve through
        // browser_viewport::parse_spec and produce the right argv —
        // catches a regression where someone forgets to wire preset
        // resolution into the legacy width/height path.
        let cmd = build_action_args_for_test("s",
            "viewport",
            &serde_json::json!({"preset": "mobile"}),
        )
        .unwrap();
        // mobile = 390x844 @ DPR 3
        assert!(
            cmd.contains("set viewport 390 844 3 --session"),
            "'mobile' preset → 390x844x3: {}",
            cmd
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn build_command_viewport_preset_unknown_falls_back() {
        // An unknown preset must fall back to width/height defaults
        // (1280×720) rather than fail mid-stream. The CLI / MCP layer is
        // expected to validate up front; this is the last-line defence.
        let cmd = build_action_args_for_test("s",
            "viewport",
            &serde_json::json!({"preset": "iphone-99-pro-max-ultra"}),
        )
        .unwrap();
        assert!(
            cmd.contains("set viewport 1280 720"),
            "unknown preset should fall back to defaults: {}",
            cmd
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn build_command_viewport_preset_reset() {
        // "reset" preset = RESET_SPEC = 1280x800 @ DPR 1.0; DPR 1.0 must
        // be omitted from argv (same backwards-compat rule).
        let cmd = build_action_args_for_test("s",
            "viewport",
            &serde_json::json!({"preset": "reset"}),
        )
        .unwrap();
        assert!(
            cmd.contains("set viewport 1280 800 --session"),
            "'reset' preset → 1280x800 with no scale: {}",
            cmd
        );
    }

    #[test]
    fn format_dpr_integer_round_trips() {
        // DPRs are floats internally but the CLI argv looks cleaner with
        // integer DPRs as integers (no trailing ".0").
        assert_eq!(format_dpr(1.0), "1");
        assert_eq!(format_dpr(2.0), "2");
        assert_eq!(format_dpr(3.0), "3");
    }

    #[test]
    fn format_dpr_preserves_fractional() {
        // Odd values (1.5x, 2.75x — yes, some Android phones) must
        // round-trip to two decimals so we don't silently truncate to 1x.
        // Note: Rust's `{:.2}` uses banker's rounding (round half to even),
        // so 2.625 actually rounds to 2.62 — pick values that don't hit
        // the half-to-even ambiguity to keep this test stable across
        // platforms and rustc versions.
        assert_eq!(format_dpr(1.5), "1.50");
        assert_eq!(format_dpr(2.75), "2.75");
        assert_eq!(format_dpr(2.626), "2.63");
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn build_command_unknown_action_returns_error() {
        let result = build_action_args_for_test("s", "nonexistent_action", &serde_json::json!({}));
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Unknown action"));
    }

    /// Windows-only sibling test that exercises the argv builder. The Linux
    /// tests above assert shell-string shape; the argv form has different
    /// semantics (no shell quoting, separate args), so this test asserts the
    /// argv shape directly instead of trying to share assertions.
    #[cfg(target_os = "windows")]
    #[test]
    fn build_argv_open_uses_navigation_load_wait_only() {
        let groups = build_agent_browser_argv_groups(
            "test-session",
            "open",
            &serde_json::json!({"url": "https://example.com"}),
        )
        .unwrap();
        assert_eq!(groups.len(), 1, "open already waits for load");

        // `windows_executable_path_args()` may prepend a global
        // `--executable-path <path>` pair when Chrome / Brave / Edge is
        // detected. The GitHub `windows-latest` runner ships Edge, so on
        // CI this is always the case; on a developer box without any
        // supported browser installed it's empty. The contract is: any
        // global flags must precede the `open` subcommand, otherwise clap
        // rejects them and agent-browser exits silently (the runtime bug
        // the argv-position fix originally addressed). Assert both that
        // `open` is present and that any `--executable-path` precedes it.
        let argv = &groups[0];
        let open_pos = argv
            .iter()
            .position(|a| a == "open")
            .expect("open subcommand must appear in argv");
        if let Some(exec_pos) = argv.iter().position(|a| a == "--executable-path") {
            assert!(
                exec_pos < open_pos,
                "--executable-path must precede the `open` subcommand (clap requires global flags first); argv: {:?}",
                argv
            );
        }
        assert!(argv.contains(&"https://example.com".to_string()));
        assert!(argv.contains(&"--session".to_string()));
        assert!(argv.contains(&"test-session".to_string()));
        assert!(!argv.contains(&"wait".to_string()));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn build_argv_viewport_uses_set_viewport() {
        let groups = build_agent_browser_argv_groups(
            "s",
            "viewport",
            &serde_json::json!({"width": 800, "height": 600}),
        )
        .unwrap();
        assert_eq!(groups.len(), 1);
        let argv = &groups[0];
        assert_eq!(argv[0], "set");
        assert_eq!(argv[1], "viewport");
        assert_eq!(argv[2], "800");
        assert_eq!(argv[3], "600");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn build_argv_unknown_action_returns_error() {
        let result =
            build_agent_browser_argv_groups("s", "nonexistent_action", &serde_json::json!({}));
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Unknown action"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn native_browser_program_rejects_wrappers() {
        assert!(native_browser_program("npx.cmd agent-browser").is_err());
        assert!(native_browser_program(r"C:\Tools\agent-browser.cmd").is_err());
        assert_eq!(native_browser_program(r"C:\Tools\agent-browser.exe").unwrap(), r"C:\Tools\agent-browser.exe");
    }

    #[cfg(windows)]
    #[test]
    fn relay_rewrites_only_the_cli_transport_session() {
        let args = ["eval".into(), "--session".into(), "real".into(), "--session".into(), "real".into()];
        let rewritten = relay_cli_argv(&args, "real", "relay-private").unwrap();
        assert_eq!(rewritten[2], "real");
        assert_eq!(rewritten[4], "relay-private");
        assert!(relay_cli_argv(&["open".into()], "real", "relay-private").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn relay_metadata_is_private_and_removed_after_use() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("relay");
        clack_private_fs::create_dir(&path).unwrap();
        let directory = RelayDirectory {
            port_file: path.join("alias.port"),
            version_file: path.join("alias.version"),
            config_file: path.join("alias.config"),
            lock_file: path.join("alias.lock"),
            path: path.clone(),
        };
        write_private_relay_file(&directory.port_file, b"54321").unwrap();
        write_private_relay_file(&directory.version_file, PATCHED_BROWSER_VERSION.as_bytes()).unwrap();
        write_private_relay_file(&directory.config_file, br#"{"debug":false}"#).unwrap();
        write_private_relay_file(&directory.lock_file, b"").unwrap();

        assert_eq!(std::fs::read_to_string(&directory.version_file).unwrap(), PATCHED_BROWSER_VERSION);
        let config: serde_json::Value = serde_json::from_slice(&std::fs::read(&directory.config_file).unwrap()).unwrap();
        assert_eq!(config["debug"], false);
        drop(directory);
        assert!(!path.exists(), "relay metadata must be removed after the CLI exits");
    }

    #[tokio::test]
    async fn two_sessions_get_different_ports() {
        let mgr = AgentBrowserManager::new();
        let p1 = mgr.allocate_port("workspace-a").await.unwrap();
        let p2 = mgr.allocate_port("workspace-b").await.unwrap();
        assert_ne!(p1, p2, "Two workspaces must get different ports");
        assert!(p1 >= DEFAULT_STREAM_PORT && p1 <= MAX_STREAM_PORT);
        assert!(p2 >= DEFAULT_STREAM_PORT && p2 <= MAX_STREAM_PORT);
    }

    #[tokio::test]
    async fn allocate_port_is_idempotent() {
        let mgr = AgentBrowserManager::new();
        let p1 = mgr.allocate_port("workspace-x").await.unwrap();
        let p2 = mgr.allocate_port("workspace-x").await.unwrap();
        assert_eq!(p1, p2, "Same session key must return same port");
    }

    #[tokio::test]
    async fn failed_stream_launch_releases_taken_port_for_retry() {
        let mgr = AgentBrowserManager::new();
        let session = format!("browser-port-race-{}", uuid::Uuid::new_v4().simple());
        let mut blocked = None;
        for _ in 0..5 {
            let port = mgr.allocate_port(&session).await.unwrap();
            if let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", port)) {
                blocked = Some((port, listener));
                break;
            }
            mgr.clear_failed_stream_allocation(&session, port).await;
        }
        let (port, blocker) = blocked.expect("could not reserve an allocated stream port");
        let error = mgr.start_stream(&session).await.unwrap_err();
        assert!(error.contains("was taken by another process"), "{error}");
        assert!(mgr.get_port(&session).await.is_none());
        let retry_port = mgr.allocate_port(&session).await.unwrap();
        assert_ne!(retry_port, port);
        drop(blocker);
    }

    #[tokio::test]
    async fn unverified_running_stream_allocation_keeps_its_port_for_retry() {
        let mgr = AgentBrowserManager::new();
        let session = format!("browser-stale-running-{}", uuid::Uuid::new_v4().simple());
        let mut blocked = None;
        for _ in 0..5 {
            let port = mgr.allocate_port(&session).await.unwrap();
            if let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", port)) {
                blocked = Some((port, listener));
                break;
            }
            mgr.clear_failed_stream_allocation(&session, port).await;
        }
        let (port, blocker) = blocked.expect("could not reserve an allocated stream port");
        let mut sessions = mgr.sessions.lock().await;
        let stream = sessions.get_mut(&session).unwrap();
        stream.running = true;
        stream.browser_ready = true;
        drop(sessions);

        let error = mgr.start_stream(&session).await.unwrap_err();
        assert!(error.contains("Could not verify ownership"), "{error}");
        assert_eq!(mgr.get_port(&session).await, Some(port));
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_ok());
        assert_eq!(mgr.allocate_port(&session).await.unwrap(), port);
        drop(blocker);
    }

    /// Regression test for the open→close→open gap: the agent-facing
    /// "close" runs through run_command (not close()), so the session entry
    /// used to keep running = true after a close. The second open then
    /// skipped the fresh-launch default-viewport apply even though it booted
    /// a brand-new daemon. Locks in the state transitions via the helpers
    /// run_command itself calls, without shelling out to agent-browser.
    #[tokio::test]
    async fn close_resets_running_so_reopen_reapplies_default_viewport() {
        let mgr = AgentBrowserManager::new();
        mgr.allocate_port("ws-reopen").await.unwrap();

        // First command on a fresh daemon: not yet running → default
        // viewport would be applied.
        assert!(!mgr.note_action_start("ws-reopen", "open").await);
        // Second command on the running daemon: no re-apply.
        assert!(mgr.note_action_start("ws-reopen", "open").await);
        // Close sees a running daemon and must NOT flip the flag itself.
        assert!(mgr.note_action_start("ws-reopen", "close").await);
        assert!(
            mgr.note_action_start("ws-reopen", "close").await,
            "close must only read the running flag, not modify it",
        );
        // After the close action completes, state resets...
        mgr.note_close_finished("ws-reopen").await;
        {
            let sessions = mgr.sessions.lock().await;
            let s = sessions.get("ws-reopen").expect("entry survives close");
            assert!(!s.running);
            assert!(s.pid.is_none());
        }
        // ...so the next open counts as a fresh daemon again and the
        // default viewport would be re-applied.
        assert!(!mgr.note_action_start("ws-reopen", "open").await);
    }

    #[tokio::test]
    async fn ports_never_collide() {
        let mgr = AgentBrowserManager::new();
        let mut ports = std::collections::HashSet::new();
        // Allocate 10 sessions — all should get unique ports
        for i in 0..10 {
            let port = mgr.allocate_port(&format!("ws-{}", i)).await.unwrap();
            assert!(
                ports.insert(port),
                "Port {} was already assigned to another session",
                port,
            );
        }
    }

    #[tokio::test]
    async fn close_releases_session() {
        let mgr = AgentBrowserManager::new();
        let p = mgr.allocate_port("ws-close-test").await.unwrap();
        assert!(mgr.get_port("ws-close-test").await.is_some());
        let _ = mgr.close("ws-close-test").await;
        assert!(mgr.get_port("ws-close-test").await.is_none(), "Session should be removed after close");
        // Port range still works after release
        let p2 = mgr.allocate_port("ws-close-test-2").await.unwrap();
        assert!(p2 >= DEFAULT_STREAM_PORT && p2 <= MAX_STREAM_PORT);
        assert_ne!(p, p2, "New allocation should skip the (possibly still in-use) released port");
    }

    #[tokio::test]
    async fn retryable_pane_close_keeps_session_for_retry() {
        for (session, outcome, error) in [
            ("ws-pending-pane-close", BrowserDaemonStopOutcome::CleanupPending, MANAGED_CHROME_CLEANUP_PENDING_ERROR),
            ("ws-unconfirmed-pane-close", BrowserDaemonStopOutcome::Unconfirmed, BROWSER_CLOSE_UNCONFIRMED_ERROR),
        ] {
            let manager = AgentBrowserManager::new();
            let port = manager.allocate_port(session).await.unwrap();
            {
                let mut sessions = manager.sessions.lock().await;
                let entry = sessions.get_mut(session).unwrap();
                entry.running = true;
                entry.browser_ready = true;
                entry.pid = Some(12345);
                entry.pid_start_time = Some(67890);
                entry.stream_generation = 42;
            }
            let mut revocation = manager.sessions.lock().await.get(session).unwrap().stream_revocation.subscribe();

            let retry_manager = manager.clone();
            let result = run_detached_browser_lifecycle(session.to_owned(), async move {
                let removed = retry_manager.sessions.lock().await.remove(session);
                retry_manager.restore_pending_close_session(session, removed, outcome).await
            }).await;
            assert_eq!(result.unwrap_err(), error);
            tokio::time::timeout(Duration::from_secs(1), revocation.changed()).await.unwrap().unwrap();
            {
                let sessions = manager.sessions.lock().await;
                let restored = sessions.get(session).unwrap();
                assert_eq!(restored.port, port);
                assert!(restored.running);
                assert!(!restored.browser_ready);
                assert_eq!(restored.pid, Some(12345));
                assert_eq!(restored.pid_start_time, Some(67890));
                assert_eq!(restored.stream_generation, 0);
            }

            manager.close(session).await.unwrap();
            assert!(manager.get_port(session).await.is_none());
        }
    }

    // ── Browser stream lifecycle regression tests ──
    //
    // These tests target only behavior that lives entirely in this
    // module: pure helpers and the manager's public surface. The
    // daemon-spawning paths (start_stream/spawn) are exercised in the
    // existing manual-smoke flow and intentionally not unit-tested
    // here — they would require staging an agent-browser binary inside
    // CI's sandbox, which is out of scope.

    /// The Windows process-tree fallback must never target PID 0.
    #[cfg(windows)]
    #[test]
    fn kill_pid_zero_is_safe_noop() {
        kill_pid(0);
    }

    /// `pid_alive(0)` returns false. PID 0 is "any process in this
    /// group" on Unix and "Idle Process" on Windows; both should be
    /// treated as "not a tracked daemon".
    #[test]
    fn pid_alive_zero_returns_false() {
        assert!(!pid_alive(0));
    }

    /// `probe_stream_port` returns true when there is a live TCP
    /// listener on the port. We bind a `TcpListener` ourselves so the
    /// test is self-contained and does not depend on agent-browser
    /// running.
    #[test]
    fn probe_stream_port_succeeds_against_live_listener() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        // One attempt is enough — localhost handshake completes well
        // under the 500ms connect timeout baked into the helper.
        assert!(probe_stream_port(port, 1, Duration::from_millis(0)));
        drop(listener);
    }

    /// `probe_stream_port` returns false (not panic, not loop forever)
    /// when no one is listening. Use port 1 — IANA-reserved, root-only
    /// to bind on Unix, and free in CI containers, so we get a
    /// reliable ECONNREFUSED.
    #[test]
    fn probe_stream_port_fails_when_nothing_is_listening() {
        // Probe port 1 (IANA-reserved tcpmux, root-only to bind on Unix
        // and unused in CI containers) for a reliable ECONNREFUSED. The
        // earlier bind-an-ephemeral-port-then-drop-it approach was flaky
        // under parallel test load: a merely-bound-then-dropped listener
        // has no TIME_WAIT, so the OS could immediately hand the freed
        // port to a concurrent test binding `127.0.0.1:0`, making the
        // probe connect and this assertion fail. Port 1 is never bound
        // by any test, so nothing races us.
        assert!(!probe_stream_port(1, 2, Duration::from_millis(10)));
    }

    /// `allocate_port` must reject a port that something else is already
    /// binding. We bind 9223
    /// ourselves before the manager wakes up and assert the manager
    /// hands out 9224+ instead.
    #[tokio::test]
    async fn allocate_port_skips_bound_ports() {
        // Bind the lowest port in the manager's range so the manager
        // is forced to skip past it. If the bind-test regresses to
        // Windows-only, this test fails on Linux/macOS.
        let blocker = std::net::TcpListener::bind(("127.0.0.1", DEFAULT_STREAM_PORT));
        // If 9223 happens to be unavailable on the test host (another
        // codemux instance running), skip the assertion rather than
        // failing — the test is opportunistic.
        let Ok(blocker) = blocker else {
            eprintln!(
                "[test] could not bind {DEFAULT_STREAM_PORT} — skipping allocate_port_skips_bound_ports"
            );
            return;
        };
        let mgr = AgentBrowserManager::new();
        let port = mgr.allocate_port("ws-bind-test").await.unwrap();
        assert_ne!(
            port, DEFAULT_STREAM_PORT,
            "allocate_port handed out a port we are actively binding (bind-test regressed)"
        );
        drop(blocker);
    }

    /// `close()` must remove the session from the in-memory map even
    /// when the daemon was never actually spawned. This is the
    /// regression that fed the leaked-alias bug — `close()` returning
    /// without cleaning the map would let entries pin ports forever.
    #[tokio::test]
    async fn close_removes_session_entry_for_unstarted_session() {
        let mgr = AgentBrowserManager::new();
        let _port = mgr.allocate_port("ws-close-unstarted").await.unwrap();
        assert!(mgr.get_port("ws-close-unstarted").await.is_some());
        let _ = mgr.close("ws-close-unstarted").await;
        assert!(
            mgr.get_port("ws-close-unstarted").await.is_none(),
            "close() must drop the session entry even when no daemon was running"
        );
    }

    /// Allocate, close, allocate, close — repeated 30 times — must
    /// never exhaust the 9223–9299 range as long as no daemon
    /// genuinely holds the port. Guards against the leak where an
    /// alias was kept under a second key after `close()`.
    #[tokio::test]
    async fn many_allocate_close_cycles_do_not_exhaust_range() {
        let mgr = AgentBrowserManager::new();
        for i in 0..30 {
            let key = format!("ws-cycle-{i}");
            let port = mgr
                .allocate_port(&key)
                .await
                .expect("allocator exhausted: leaked entries on close");
            assert!(
                (DEFAULT_STREAM_PORT..=MAX_STREAM_PORT).contains(&port),
                "port {port} outside the reserved range"
            );
            let _ = mgr.close(&key).await;
            assert!(mgr.get_port(&key).await.is_none());
        }
    }

    /// `note_frame_seen` updates `last_seen_at` only for an existing
    /// session and is a no-op for unknown keys (so the frontend can
    /// fire-and-forget without races at teardown).
    #[tokio::test]
    async fn note_frame_seen_is_noop_for_unknown_session() {
        let mgr = AgentBrowserManager::new();
        // Should not panic, should not insert.
        mgr.note_frame_seen("ws-never-allocated").await;
        assert!(mgr.get_port("ws-never-allocated").await.is_none());
    }

    #[tokio::test]
    async fn note_frame_seen_updates_existing_session() {
        let mgr = AgentBrowserManager::new();
        let _ = mgr.allocate_port("ws-frame-tracked").await.unwrap();
        // Before: last_seen_at = None.
        let before = mgr
            .sessions
            .lock()
            .await
            .get("ws-frame-tracked")
            .and_then(|s| s.last_seen_at);
        assert!(before.is_none());
        mgr.note_frame_seen("ws-frame-tracked").await;
        let after = mgr
            .sessions
            .lock()
            .await
            .get("ws-frame-tracked")
            .and_then(|s| s.last_seen_at);
        assert!(
            after.is_some(),
            "note_frame_seen should set last_seen_at on a tracked session"
        );
    }

    /// `session_pid_path` returns a path under the private record dir when
    /// `HOME` is set. Sanity-check the layout so the safe-adoption
    /// path can find files written here.
    #[test]
    fn session_pid_path_lives_under_run_dir() {
        // Skip the test in environments where dirs::home_dir() can't
        // resolve a home — CI sandboxes occasionally lack one.
        let Some(_home) = dirs::home_dir() else {
            eprintln!("[test] no home dir — skipping session_pid_path layout check");
            return;
        };
        let path = session_pid_path("ws-layout-test").expect("path resolves");
        let s = path.to_string_lossy();
        assert!(
            s.ends_with("agent-browser-ws-layout-test.pid"),
            "unexpected pid path filename: {s}"
        );
        assert_eq!(path.parent().unwrap(), browser_run_root_for_session("ws-layout-test").unwrap().join(BROWSER_RECORD_DIR));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        #[cfg(windows)]
        clack_private_fs::require_private_directory(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn startup_keeps_dead_record_until_daemon_files_are_checked() {
        let session = format!("retained-browser-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let old = test_browser_record(u32::MAX, 1, browser_owner_token().to_owned());
        let record_path = session_pid_path(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        write_session_pid(&session, &old).unwrap();
        std::fs::write(&pid_path, u32::MAX.to_string()).unwrap();

        let _manager = AgentBrowserManager::new_with_adoption();
        assert_eq!(read_browser_pid_record(&record_path), Some(old));
        assert_eq!(read_daemon_pid_file(&pid_path), Some(u32::MAX));

        std::fs::remove_file(pid_path).unwrap();
        clear_session_pid(&session);
    }

    #[test]
    fn browser_record_namespace_does_not_collide_with_another_daemon_pid() {
        let temp = tempfile::tempdir().unwrap();
        let first = format!("x-{}", uuid::Uuid::new_v4().simple());
        let second = format!("agent-browser-{first}");
        validate_session_name(&second).unwrap();
        let first_record = test_browser_record(12345, 100, "a".repeat(32));
        let second_record = test_browser_record(23456, 200, "b".repeat(32));
        let first_path = session_pid_path_in(temp.path(), &first).unwrap();
        let second_path = session_pid_path_in(temp.path(), &second).unwrap();
        let second_daemon_pid = temp.path().join(format!("{second}.pid"));
        assert_eq!(second_daemon_pid, legacy_session_pid_path_in(temp.path(), &first).unwrap());

        write_browser_pid_record(&first_path, &first_record).unwrap();
        write_browser_pid_record(&second_path, &second_record).unwrap();
        std::fs::write(&second_daemon_pid, b"23456\n").unwrap();
        assert_eq!(session_pid_record_in(temp.path(), &first).unwrap().1, first_record);
        assert_eq!(session_pid_record_in(temp.path(), &second).unwrap().1, second_record);
        assert_eq!(read_daemon_pid_file(&second_daemon_pid), Some(23456));

        std::fs::remove_file(&first_path).unwrap();
        assert!(session_pid_record_in(temp.path(), &first).is_none());
        assert_eq!(session_pid_record_in(temp.path(), &second).unwrap().1, second_record);
        assert_eq!(read_daemon_pid_file(&second_daemon_pid), Some(23456));
    }

    #[test]
    fn new_daemon_directory_avoids_structured_legacy_record_collision() {
        let temp = tempfile::tempdir().unwrap();
        let first = format!("x-{}", uuid::Uuid::new_v4().simple());
        let second = format!("agent-browser-{first}");
        let old_record = test_browser_record(12345, 100, "a".repeat(32));
        let old_path = legacy_session_pid_path_in(temp.path(), &first).unwrap();
        write_browser_pid_record(&old_path, &old_record).unwrap();

        let selected = browser_daemon_dir_in(temp.path(), &second).unwrap();
        assert_eq!(selected, temp.path().join(BROWSER_DAEMON_DIR));
        let new_pid = selected.join(format!("{second}.pid"));
        std::fs::write(&new_pid, b"23456\n").unwrap();
        assert_eq!(browser_daemon_dir_in(temp.path(), &second), Some(selected));
        assert_eq!(read_browser_pid_record(&old_path), Some(old_record));
        assert_eq!(read_daemon_pid_file(&new_pid), Some(23456));
    }

    #[test]
    fn differing_records_for_one_pid_are_not_selected_by_path_order() {
        let temp = tempfile::tempdir().unwrap();
        let session = "ambiguous-browser-record";
        let current_path = session_pid_path_in(temp.path(), session).unwrap();
        let legacy_path = legacy_session_pid_path_in(temp.path(), session).unwrap();
        let current = test_browser_record(12345, 100, "a".repeat(32));
        let mut legacy = current.clone();
        legacy.owner_start_time = legacy.owner_start_time.saturating_add(1);
        write_browser_pid_record(&current_path, &current).unwrap();
        write_browser_pid_record(&legacy_path, &legacy).unwrap();

        assert!(unambiguous_browser_pid_record_in(temp.path(), session, |record| {
            record.pid == 12345 && record.start_time == 100
        }).is_none());
        write_browser_pid_record(&legacy_path, &current).unwrap();
        assert_eq!(unambiguous_browser_pid_record_in(temp.path(), session, |record| {
            record.pid == 12345 && record.start_time == 100
        }), Some((current_path, current)));
    }

    #[test]
    fn numeric_legacy_record_does_not_block_new_daemon_namespace() {
        let temp = tempfile::tempdir().unwrap();
        let first = format!("x-{}", uuid::Uuid::new_v4().simple());
        let second = format!("agent-browser-{first}");
        let old_path = legacy_session_pid_path_in(temp.path(), &first).unwrap();
        std::fs::write(&old_path, b"12345\n").unwrap();

        let selected = browser_daemon_dir_in(temp.path(), &second).unwrap();
        assert_eq!(selected, temp.path().join(BROWSER_DAEMON_DIR));
        assert_eq!(std::fs::read(&old_path).unwrap(), b"12345\n");
        let new_pid = selected.join(format!("{second}.pid"));
        std::fs::write(&new_pid, b"23456\n").unwrap();
        assert_eq!(browser_daemon_dir_in(temp.path(), &second), Some(selected));
        assert_eq!(std::fs::read(&old_path).unwrap(), b"12345\n");
        assert_eq!(read_daemon_pid_file(&new_pid), Some(23456));
    }

    #[cfg(unix)]
    #[test]
    fn live_legacy_endpoint_blocks_a_second_daemon_namespace() {
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().unwrap();
        let session = "legacy-endpoint-busy";
        std::fs::write(temp.path().join(format!("{session}.pid")), b"12345\n").unwrap();
        let socket = temp.path().join(format!("{session}.sock"));
        let listener = UnixListener::bind(&socket).unwrap();
        assert!(browser_daemon_dir_in(temp.path(), session).is_none());
        drop(listener);
    }

    #[cfg(windows)]
    #[test]
    fn windows_stale_root_port_attributes_verified_daemon_child() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let (session, listener) = (0..32).find_map(|_| {
            let first = format!("x-{}", uuid::Uuid::new_v4().simple());
            let session = format!("agent-browser-{first}");
            let port = browser_control_fallback_port(&session);
            std::net::TcpListener::bind(("127.0.0.1", port)).ok().map(|listener| (session, listener))
        }).expect("a free hash-derived browser port");
        let first = session.strip_prefix("agent-browser-").unwrap();
        let foreign = legacy_session_pid_path_in(temp.path(), first).unwrap();
        std::fs::write(&foreign, u32::MAX.to_string()).unwrap();
        let selected = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&selected, true).unwrap();
        std::fs::write(selected.join(format!("{session}.pid")), std::process::id().to_string()).unwrap();
        let mut stale_port = clack_private_fs::create_new_file(&temp.path().join(format!("{session}.port"))).unwrap();
        write!(stale_port, "{}", browser_control_fallback_port(&session)).unwrap();
        stale_port.sync_all().unwrap();
        let listener_pid = windows_loopback_listener_pid(browser_control_fallback_port(&session)).unwrap();
        assert_eq!(listener_pid, Some(std::process::id()));
        let clean_root = tempfile::tempdir().unwrap();
        assert_eq!(probe_legacy_browser_control_endpoint(&session, clean_root.path(), &clean_root.path().join(BROWSER_DAEMON_DIR)),
            BrowserControlEndpointProbe::Absent,
            "a hash-port listener does not establish legacy ownership without root metadata");
        assert_eq!(classify_legacy_browser_listener(listener_pid, Some(u32::MAX), Some(std::process::id()), true),
            BrowserControlEndpointProbe::Absent);
        assert_eq!(classify_legacy_browser_listener(listener_pid, Some(u32::MAX), Some(std::process::id()), false),
            BrowserControlEndpointProbe::Inconclusive);
        assert_eq!(probe_current_browser_control_endpoint(&session, &selected, std::process::id()),
            BrowserControlEndpointProbe::Absent,
            "a verified legacy daemon's hash listener is not a d/ endpoint");
        assert_eq!(classify_current_browser_listener(Some(Some(std::process::id())), u32::MAX),
            BrowserControlEndpointProbe::Inconclusive,
            "another process's listener must keep the conflict blocked");
        assert_eq!(probe_legacy_browser_control_endpoint(&session, temp.path(), &selected),
            BrowserControlEndpointProbe::Absent,
            "the stale root PID and foreign listener do not own this session");
        assert_eq!(browser_daemon_dir_in(temp.path(), &session), Some(selected),
            "stale legacy metadata must not block the private daemon namespace");
        assert_eq!(std::fs::read_to_string(&foreign).unwrap(), u32::MAX.to_string());
        drop(listener);
    }

    #[cfg(windows)]
    #[test]
    fn windows_stale_legacy_recorded_port_does_not_block_daemon_child() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let session = format!("legacy-recorded-{}", uuid::Uuid::new_v4().simple());
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let pid_path = temp.path().join(format!("{session}.pid"));
        let port_path = temp.path().join(format!("{session}.port"));
        std::fs::write(&pid_path, u32::MAX.to_string()).unwrap();
        let mut port_file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(port_file, "{port}").unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);
        let acl = std::process::Command::new("icacls")
            .arg(&port_path).args(["/grant", "*S-1-5-32-545:R"])
            .output().unwrap();
        assert!(acl.status.success(), "could not set legacy port ACL: {acl:?}");
        assert!(clack_private_fs::require_private_file(&port_path).is_err());

        let current = temp.path().join(BROWSER_DAEMON_DIR);
        assert_eq!(browser_daemon_dir_in(temp.path(), &session), Some(current.clone()));
        assert_eq!(std::fs::read_to_string(pid_path).unwrap(), u32::MAX.to_string());
        assert_eq!(std::fs::read_to_string(&port_path).unwrap(), port.to_string());
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());

        std::fs::remove_file(temp.path().join(format!("{session}.pid"))).unwrap();
        assert!(browser_daemon_dir_in(temp.path(), &session).is_none(),
            "an orphaned legacy port without a record remains inconclusive");
        let old = test_browser_record(u32::MAX, 1, browser_owner_token().to_owned());
        let legacy_record_path = legacy_session_pid_path_in(temp.path(), &session).unwrap();
        let current_record_path = session_pid_path_in(temp.path(), &session).unwrap();
        let newer = test_browser_record(u32::MAX - 1, 1, uuid::Uuid::new_v4().simple().to_string());
        write_browser_pid_record(&legacy_record_path, &old).unwrap();
        write_browser_pid_record(&current_record_path, &newer).unwrap();
        assert_eq!(browser_daemon_dir_in(temp.path(), &session), Some(current),
            "the historical record proves the orphaned port is unrelated even beside a newer record");
        assert!(!port_path.exists(), "the orphaned port is retired before another launch");
        assert_eq!(read_browser_pid_record(&legacy_record_path), Some(old));
        assert_eq!(read_browser_pid_record(&current_record_path), Some(newer));
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_recycled_legacy_pid_cannot_claim_its_new_process_listener() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let session = format!("legacy-recycled-{}", uuid::Uuid::new_v4().simple());
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let pid = std::process::id();
        let start = process_start_time(pid).unwrap();
        let old = test_browser_record(pid, start.saturating_add(1), browser_owner_token().to_owned());
        let record_path = session_pid_path_in(temp.path(), &session).unwrap();
        let legacy_path = legacy_session_pid_path_in(temp.path(), &session).unwrap();
        let historical = test_browser_record(pid, start.saturating_add(2), uuid::Uuid::new_v4().simple().to_string());
        write_browser_pid_record(&record_path, &old).unwrap();
        write_browser_pid_record(&legacy_path, &historical).unwrap();
        let pid_path = temp.path().join(format!("{session}.pid"));
        let port_path = temp.path().join(format!("{session}.port"));
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        let mut port_file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(port_file, "{}", listener.local_addr().unwrap().port()).unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);

        assert_eq!(probe_legacy_browser_control_endpoint(
            &session, temp.path(), &temp.path().join(BROWSER_DAEMON_DIR),
        ), BrowserControlEndpointProbe::Absent);
        assert_eq!(browser_daemon_dir_in(temp.path(), &session), Some(temp.path().join(BROWSER_DAEMON_DIR)));
        assert_eq!(read_browser_pid_record(&record_path), Some(old));
        assert_eq!(read_browser_pid_record(&legacy_path), Some(historical));
        assert_eq!(std::fs::read_to_string(&pid_path).unwrap(), pid.to_string());
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
        assert_eq!(process_start_time(pid), Some(start));
    }

    #[cfg(windows)]
    #[test]
    fn windows_historical_record_does_not_block_recycled_current_daemon_pid() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let session = format!("current-recycled-{}", uuid::Uuid::new_v4().simple());
        let dir = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&dir, true).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let pid = std::process::id();
        let start = process_start_time(pid).unwrap();
        let current_record = test_browser_record(pid, start.saturating_add(1), browser_owner_token().to_owned());
        let historical_record = test_browser_record(pid, start.saturating_add(2), browser_owner_token().to_owned());
        let current_path = session_pid_path_in(temp.path(), &session).unwrap();
        let historical_path = legacy_session_pid_path_in(temp.path(), &session).unwrap();
        write_browser_pid_record(&current_path, &current_record).unwrap();
        write_browser_pid_record(&historical_path, &historical_record).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        let port_path = dir.join(format!("{session}.port"));
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        let mut port_file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(port_file, "{}", listener.local_addr().unwrap().port()).unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);

        assert!(require_owned_browser_session_in(&session, &dir).is_ok());
        assert!(!pid_path.exists());
        assert!(!port_path.exists());
        assert!(!current_path.exists());
        assert_eq!(read_browser_pid_record(&historical_path), Some(historical_record));
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_verified_legacy_hash_listener_selects_root_without_daemon_child() {
        let temp = tempfile::tempdir().unwrap();
        let (session, listener) = (0..32).find_map(|_| {
            let session = format!("legacy-{}", uuid::Uuid::new_v4().simple());
            let port = browser_control_fallback_port(&session);
            std::net::TcpListener::bind(("127.0.0.1", port)).ok().map(|listener| (session, listener))
        }).expect("a free hash-derived browser port");
        let current = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let pid = std::process::id();
        let legacy_pid_path = temp.path().join(format!("{session}.pid"));
        std::fs::write(&legacy_pid_path, pid.to_string()).unwrap();
        let record = test_browser_record(pid, process_start_time(pid).unwrap(), browser_owner_token().to_owned());
        let record_path = legacy_session_pid_path_in(temp.path(), &session).unwrap();
        write_browser_pid_record(&record_path, &record).unwrap();
        assert_eq!(read_browser_pid_record(&record_path), Some(record));

        // The caller has already verified the root process identity; here
        // the listener owner must not masquerade as a d/ endpoint.
        assert_eq!(select_verified_legacy_browser_dir(
            temp.path(), &current, &session, &current.join(format!("{session}.pid")), false, pid,
        ), Some(temp.path().to_path_buf()));
        assert_eq!(classify_current_browser_listener(Some(Some(pid)), u32::MAX),
            BrowserControlEndpointProbe::Inconclusive);
        drop(listener);
    }

    #[cfg(windows)]
    #[test]
    fn windows_legacy_ephemeral_port_ignores_unattributed_hash_listener() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let (session, listener) = (0..32).find_map(|_| {
            let session = format!("legacy-{}", uuid::Uuid::new_v4().simple());
            let port = browser_control_fallback_port(&session);
            std::net::TcpListener::bind(("127.0.0.1", port)).ok().map(|listener| (session, listener))
        }).expect("a free hash-derived browser port");
        let current = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let ephemeral = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mut legacy_port = clack_private_fs::create_new_file(&temp.path().join(format!("{session}.port"))).unwrap();
        write!(legacy_port, "{}", ephemeral.local_addr().unwrap().port()).unwrap();
        legacy_port.sync_all().unwrap();
        drop(ephemeral);

        let legacy_pid = u32::MAX;
        assert_eq!(windows_loopback_listener_pid(browser_control_fallback_port(&session)),
            Some(Some(std::process::id())));
        assert_eq!(probe_current_browser_control_endpoint(&session, &current, legacy_pid),
            BrowserControlEndpointProbe::Absent);
        assert!(require_owned_browser_session_in(&session, &current).is_ok(),
            "a fresh d/ session must reach agent-browser's ephemeral-port fallback");
        assert_eq!(select_verified_legacy_browser_dir(
            temp.path(), &current, &session, &current.join(format!("{session}.pid")), false, legacy_pid,
        ), Some(temp.path().to_path_buf()));

        let current_pid = current.join(format!("{session}.pid"));
        std::fs::write(&current_pid, legacy_pid.to_string()).unwrap();
        assert_eq!(probe_current_browser_control_endpoint(&session, &current, legacy_pid),
            BrowserControlEndpointProbe::Inconclusive,
            "d/ PID metadata keeps an unrelated hash listener ambiguous");
        std::fs::remove_file(current_pid).unwrap();
        let mut current_port = clack_private_fs::create_new_file(&current.join(format!("{session}.port"))).unwrap();
        write!(current_port, "{}", browser_control_fallback_port(&session)).unwrap();
        current_port.sync_all().unwrap();
        assert_eq!(probe_current_browser_control_endpoint(&session, &current, legacy_pid),
            BrowserControlEndpointProbe::Inconclusive,
            "d/ port metadata also keeps the listener ambiguous");
        assert!(require_owned_browser_session_in(&session, &current).is_err(),
            "startup must still reject a port file without an owner PID");
        drop(current_port);
        std::fs::write(current.join(format!("{session}.port")), b"invalid").unwrap();
        assert!(require_owned_browser_session_in(&session, &current).is_err(),
            "invalid d/ metadata must stay fail-closed");
        drop(listener);
    }

    #[cfg(windows)]
    #[test]
    fn windows_ephemeral_close_cleanup_allows_restart_with_hash_port_occupied() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let (session, hash_listener) = (0..32).find_map(|_| {
            let session = format!("ephemeral-cleanup-{}", uuid::Uuid::new_v4().simple());
            std::net::TcpListener::bind(("127.0.0.1", browser_control_fallback_port(&session)))
                .ok().map(|listener| (session, listener))
        }).expect("a free hash-derived browser port");
        let current = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let pid = u32::MAX;
        let pid_path = current.join(format!("{session}.pid"));
        let port_path = current.join(format!("{session}.port"));
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        let ephemeral = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mut port_file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(port_file, "{}", ephemeral.local_addr().unwrap().port()).unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);
        drop(ephemeral);
        assert!(!browser_control_endpoint_ready_in_namespace(&session, &current));

        cleanup_owned_browser_lock_files_in(&current, &session, pid);
        assert!(!pid_path.exists(), "close must retire the dead daemon PID");
        assert!(!port_path.exists());
        assert!(std::net::TcpStream::connect(hash_listener.local_addr().unwrap()).is_ok(),
            "unrelated hash listener must remain running");
        assert!(require_owned_browser_session_in(&session, &current).is_ok(),
            "the next start must be admitted while the hash port is occupied");
    }

    #[cfg(windows)]
    #[test]
    fn windows_stale_recorded_port_owned_by_another_process_allows_restart() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let current = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let session = format!("recorded-port-reuse-{}", uuid::Uuid::new_v4().simple());
        let pid_path = current.join(format!("{session}.pid"));
        let port_path = current.join(format!("{session}.port"));
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(&pid_path, u32::MAX.to_string()).unwrap();
        let mut port_file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(port_file, "{port}").unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);
        assert_eq!(windows_loopback_listener_pid(port), Some(Some(std::process::id())));

        assert!(require_owned_browser_session_in(&session, &current).is_ok(),
            "a different process on the old ephemeral port must not pin the stale PID");
        assert!(!pid_path.exists());
        assert!(!port_path.exists());
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_partial_shutdown_without_port_allows_restart_past_foreign_hash_listener() {
        let temp = tempfile::tempdir().unwrap();
        let (session, hash_listener) = (0..32).find_map(|_| {
            let session = format!("partial-cleanup-{}", uuid::Uuid::new_v4().simple());
            std::net::TcpListener::bind(("127.0.0.1", browser_control_fallback_port(&session)))
                .ok().map(|listener| (session, listener))
        }).expect("a free hash-derived browser port");
        let current = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let pid = u32::MAX;
        let pid_path = current.join(format!("{session}.pid"));
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        for ext in ["engine", "stream"] {
            std::fs::write(current.join(format!("{session}.{ext}")), b"old").unwrap();
        }
        assert_eq!(windows_loopback_listener_pid(browser_control_fallback_port(&session)),
            Some(Some(std::process::id())));
        assert_eq!(process_looks_like_agent_browser(std::process::id()), Some(false));
        assert!(browser_control_endpoint_ready_in_namespace(&session, &current),
            "the ordinary probe must keep an unattributed hash listener ambiguous");

        assert!(require_owned_browser_session_in(&session, &current).is_ok(),
            "startup must retire the dead PID while the foreign hash listener remains");
        for ext in ["pid", "port", "engine", "stream"] {
            assert!(!current.join(format!("{session}.{ext}")).exists(),
                "partial shutdown left stale {ext} metadata");
        }
        assert!(std::net::TcpStream::connect(hash_listener.local_addr().unwrap()).is_ok());
        assert!(require_owned_browser_session_in(&session, &current).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn failed_hash_listener_or_process_lookup_keeps_stale_cleanup_inconclusive() {
        let stale = u32::MAX;
        let foreign = std::process::id();
        let session = "stale-browser";
        assert!(stale_browser_listener_is_unrelated(stale, session, Some(None), |_, _| None));
        assert!(stale_browser_listener_is_unrelated(stale, session, Some(Some(foreign)), |_, _| Some(true)));
        assert!(!stale_browser_listener_is_unrelated(stale, session, None, |_, _| Some(true)));
        assert!(!stale_browser_listener_is_unrelated(stale, session, Some(Some(stale)), |_, _| Some(true)));
        assert!(!stale_browser_listener_is_unrelated(stale, session, Some(Some(foreign)), |_, _| None));
        assert!(!stale_browser_listener_is_unrelated(stale, session, Some(Some(foreign)), |_, _| Some(false)));
    }

    #[cfg(windows)]
    #[test]
    fn windows_partial_shutdown_ignores_another_browser_sessions_hash_listener() {
        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser.exe");
        std::fs::copy(which::which("node").unwrap(), &binary).unwrap();
        let (stale_session, port) = (0..32).find_map(|_| {
            let session = format!("stale-other-browser-{}", uuid::Uuid::new_v4().simple());
            let port = browser_control_fallback_port(&session);
            std::net::TcpListener::bind(("127.0.0.1", port)).ok().map(|listener| {
                drop(listener);
                (session, port)
            })
        }).expect("a free hash-derived browser port");
        let other_session = format!("other-browser-{}", uuid::Uuid::new_v4().simple());
        let current = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let script = "require('net').createServer(() => {}).listen(Number(process.argv[1]), '127.0.0.1')";
        let child = std::process::Command::new(&binary)
            .args(["-e", script, &port.to_string()])
            .env("CODEMUX_BROWSER_OWNER", browser_owner_token())
            .env("CODEMUX_BROWSER_SESSION", &other_session)
            .env("AGENT_BROWSER_SOCKET_DIR", &current)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let mut child = ChildGuard(child);
        let started = Instant::now();
        while windows_loopback_listener_pid(port) != Some(Some(child.0.id())) {
            assert!(child.0.try_wait().unwrap().is_none(), "other browser fixture exited before binding");
            assert!(started.elapsed() < Duration::from_secs(5), "other browser fixture did not bind");
            std::thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(browser_listener_is_other_session(child.0.id(), &stale_session), Some(true));
        assert_eq!(browser_listener_is_other_session(child.0.id(), &other_session), Some(false));

        let stale_pid = u32::MAX;
        let pid_path = current.join(format!("{stale_session}.pid"));
        std::fs::write(&pid_path, stale_pid.to_string()).unwrap();
        assert!(browser_control_endpoint_ready_in_namespace(&stale_session, &current));
        assert!(require_owned_browser_session_in(&stale_session, &current).is_ok(),
            "startup must retire the stale PID while another browser owns the hash port");
        assert!(!pid_path.exists(), "stale metadata must not pin this browser session");
        assert_eq!(windows_loopback_listener_pid(port), Some(Some(child.0.id())),
            "cleanup must not stop the other session");
        assert!(require_owned_browser_session_in(&stale_session, &current).is_ok());

        let start = process_start_time(child.0.id()).unwrap();
        let old = test_browser_record(
            child.0.id(), start.saturating_add(1), browser_owner_token().to_owned(),
        );
        assert!(!reused_browser_listener_is_unrelated(&old, &other_session, Some(Some(child.0.id()))),
            "a same-session browser replacement must remain blocked");
        let record_path = session_pid_path_in(temp.path(), &stale_session).unwrap();
        write_browser_pid_record(&record_path, &old).unwrap();
        std::fs::write(&pid_path, child.0.id().to_string()).unwrap();
        assert!(reused_browser_listener_is_unrelated(&old, &stale_session, Some(Some(child.0.id()))));
        assert!(require_owned_browser_session_in(&stale_session, &current).is_ok(),
            "a verified other-session browser must not pin the recycled PID");
        assert!(!pid_path.exists());
        assert!(!record_path.exists());
        assert_eq!(windows_loopback_listener_pid(port), Some(Some(child.0.id())));
        assert!(child.0.try_wait().unwrap().is_none());
    }

    #[test]
    fn new_browser_commands_use_the_private_daemon_directory() {
        let session = format!("new-{}", uuid::Uuid::new_v4().simple());
        let root = browser_run_root_for_session(&session).unwrap();
        let mut command = std::process::Command::new("unused-browser-fixture");
        set_browser_owner_env(&mut command, &session).unwrap();
        let selected = command.get_envs()
            .find(|(key, _)| *key == "AGENT_BROWSER_SOCKET_DIR")
            .and_then(|(_, value)| value)
            .map(PathBuf::from)
            .unwrap();
        assert_eq!(selected, root.join(BROWSER_DAEMON_DIR));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&selected).unwrap().permissions().mode() & 0o777, 0o700);
        }
        #[cfg(windows)]
        clack_private_fs::require_private_directory(&selected).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn verified_legacy_daemon_keeps_its_original_control_directory() {
        let session = format!("legacy-{}", uuid::Uuid::new_v4().simple());
        let root = browser_run_root_for_session(&session).unwrap();
        let (_temp, mut child, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&root),
        );
        let old_pid = root.join(format!("{session}.pid"));
        let old_record = legacy_session_pid_path_in(&root, &session).unwrap();
        write_browser_pid_record(&old_record, &record).unwrap();
        std::fs::write(&old_pid, child.id().to_string()).unwrap();

        assert_eq!(run_dir_for_session(&session), Some(root.clone()));
        assert!(require_owned_browser_session(&session).is_ok());
        let mut command = std::process::Command::new("unused-browser-fixture");
        set_browser_owner_env(&mut command, &session).unwrap();
        let selected = command.get_envs()
            .find(|(key, _)| *key == "AGENT_BROWSER_SOCKET_DIR")
            .and_then(|(_, value)| value)
            .map(PathBuf::from);
        assert_eq!(selected, Some(root));

        child.kill().unwrap();
        child.wait().unwrap();
        std::fs::remove_file(old_pid).unwrap();
        std::fs::remove_file(old_record).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn dead_current_record_does_not_hide_a_live_legacy_daemon() {
        let session = format!("legacy-record-{}", uuid::Uuid::new_v4().simple());
        let root = browser_run_root_for_session(&session).unwrap();
        let prior_token = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut child, legacy_record) = browser_identity_fixture_with_attempt_and_dir(
            &session, &prior_token, None, Some(&root),
        );
        let legacy_pid_path = root.join(format!("{session}.pid"));
        let legacy_record_path = legacy_session_pid_path_in(&root, &session).unwrap();
        let current_record_path = session_pid_path_in(&root, &session).unwrap();
        std::fs::write(&legacy_pid_path, child.id().to_string()).unwrap();
        write_browser_pid_record(&legacy_record_path, &legacy_record).unwrap();
        write_browser_pid_record(
            &current_record_path,
            &test_browser_record(u32::MAX, 1, browser_owner_token().to_owned()),
        ).unwrap();

        assert!(verified_legacy_browser_pid_in(&root, &session));
        assert_eq!(run_dir_for_session(&session), Some(root));
        assert_eq!(owned_browser_pid(&session, child.id()), Some(legacy_record));

        child.kill().unwrap();
        child.wait().unwrap();
        std::fs::remove_file(legacy_pid_path).unwrap();
        std::fs::remove_file(legacy_record_path).unwrap();
        std::fs::remove_file(current_record_path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn historical_record_does_not_hide_a_live_adopted_root_daemon() {
        let session = format!("adopted-root-{}", uuid::Uuid::new_v4().simple());
        let root = browser_run_root_for_session(&session).unwrap();
        let (_temp, mut child, current_record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&root),
        );
        let pid_path = root.join(format!("{session}.pid"));
        let current_path = session_pid_path_in(&root, &session).unwrap();
        let historical_path = legacy_session_pid_path_in(&root, &session).unwrap();
        let historical = test_browser_record(u32::MAX, 1, uuid::Uuid::new_v4().simple().to_string());
        std::fs::write(&pid_path, child.id().to_string()).unwrap();
        write_browser_pid_record(&current_path, &current_record).unwrap();
        write_browser_pid_record(&historical_path, &historical).unwrap();

        assert!(verified_legacy_browser_pid_in(&root, &session));
        assert_eq!(run_dir_for_session(&session), Some(root));
        assert_eq!(owned_browser_pid(&session, child.id()), Some(current_record));
        assert!(require_owned_browser_session_for_cleanup(&session).is_ok());
        retire_exited_provisional_browser_files(&session);
        assert_eq!(read_daemon_pid_file(&pid_path), Some(child.id()));

        child.kill().unwrap();
        child.wait().unwrap();
        std::fs::remove_file(pid_path).unwrap();
        std::fs::remove_file(current_path).unwrap();
        std::fs::remove_file(historical_path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stale_legacy_pid_equal_to_new_daemon_pid_does_not_redirect_control() {
        let first = format!("x-{}", uuid::Uuid::new_v4().simple());
        let session = format!("agent-browser-{first}");
        let root = browser_run_root_for_session(&session).unwrap();
        let current = browser_daemon_dir_in(&root, &session).unwrap();
        let (_temp, mut child, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&current),
        );
        let current_pid = current.join(format!("{session}.pid"));
        let foreign_numeric = root.join(format!("{session}.pid"));
        std::fs::write(&current_pid, child.id().to_string()).unwrap();
        std::fs::write(&foreign_numeric, child.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();

        assert!(!verified_legacy_browser_pid_in(&root, &session));
        assert_eq!(run_dir_for_session(&session), Some(current));
        assert_eq!(read_agent_browser_daemon_pid(&session), Some(child.id()));
        assert_eq!(std::fs::read_to_string(&foreign_numeric).unwrap(), child.id().to_string());

        child.kill().unwrap();
        child.wait().unwrap();
        std::fs::remove_file(current_pid).unwrap();
        std::fs::remove_file(foreign_numeric).unwrap();
        clear_session_pid(&session);
    }

    #[test]
    fn legacy_record_fallback_never_touches_daemon_pid_files() {
        let temp = tempfile::tempdir().unwrap();
        let session = "legacy-browser-record";
        let legacy = legacy_session_pid_path_in(temp.path(), session).unwrap();
        let record = test_browser_record(12345, 100, "a".repeat(32));
        write_browser_pid_record(&legacy, &record).unwrap();
        let current = session_pid_path_in(temp.path(), session).unwrap();
        assert!(!current.exists());
        assert_eq!(session_pid_record_in(temp.path(), session), Some((legacy.clone(), record.clone())));
        assert_eq!(browser_pid_record_paths_in(temp.path()), vec![legacy.clone()]);
        assert!(legacy.exists(), "legacy names must not be unlinked across a daemon PID race");
        let colliding_daemon = format!("agent-browser-{session}");
        assert!(require_owned_browser_session_in(&colliding_daemon, temp.path())
            .unwrap_err().contains("invalid daemon PID file"));

        let numeric_session = "other-daemon-pid";
        let numeric = legacy_session_pid_path_in(temp.path(), numeric_session).unwrap();
        std::fs::write(&numeric, b"54321\n").unwrap();
        assert!(session_pid_record_in(temp.path(), numeric_session).is_none());
        assert_eq!(std::fs::read(&numeric).unwrap(), b"54321\n");

        std::fs::remove_dir(current.parent().unwrap()).unwrap();
        std::fs::write(current.parent().unwrap(), b"unusable directory").unwrap();
        assert!(session_pid_path_in(temp.path(), session).is_none());
        assert_eq!(session_pid_record_in(temp.path(), session), Some((legacy, record)));
    }

    #[cfg(unix)]
    #[test]
    fn long_home_uses_short_private_runtime_for_browser_socket() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let runtime_root = temp.path().join("rt");
        std::fs::create_dir(&runtime_root).unwrap();
        std::fs::set_permissions(&runtime_root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let home = temp.path().join("long-home-segment-".repeat(8));
        let session = "browser-long-home";
        assert!(!browser_socket_path_fits(&browser_run_dir_for(&home), session));

        let dir = run_dir_for_roots(Some(&home), Some(&runtime_root), session).unwrap();
        assert_eq!(dir, runtime_root.join("cmx-browser"));
        assert_eq!(run_dir_for_roots(None, Some(&runtime_root), session), Some(dir.clone()));
        assert!(browser_socket_path_fits(&dir.join(BROWSER_DAEMON_DIR), session));
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);

        let fallback_home = temp.path().join("home");
        std::fs::create_dir(&fallback_home).unwrap();
        assert_eq!(
            run_dir_for_roots(Some(&fallback_home), Some(&runtime_root), session),
            Some(browser_run_dir_for(&fallback_home)),
            "existing sessions that fit under home must stay in their original runtime directory"
        );
        std::fs::set_permissions(&runtime_root, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            run_dir_for_roots(Some(&fallback_home), Some(&runtime_root), session),
            Some(browser_run_dir_for(&fallback_home))
        );
    }

    #[cfg(unix)]
    #[test]
    fn short_runtime_dir_preserves_socket_path_boundary_with_daemon_child() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir_in("/tmp").unwrap();
        let root_name_len = 19usize.checked_sub(temp.path().as_os_str().as_bytes().len() + 1).unwrap();
        let runtime_root = temp.path().join("r".repeat(root_name_len));
        std::fs::create_dir(&runtime_root).unwrap();
        std::fs::set_permissions(&runtime_root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let session = "s".repeat(64);
        validate_session_name(&session).unwrap();
        assert_eq!(runtime_root.join("agent-browser").join(format!("{session}.sock")).as_os_str().as_bytes().len(), 103);
        let dir = private_runtime_run_dir(&runtime_root).unwrap();
        assert!(browser_socket_path_fits(&dir, &session));
        assert_eq!(dir.join(BROWSER_DAEMON_DIR).join(format!("{session}.sock")).as_os_str().as_bytes().len(), 103);
        assert!(browser_socket_path_fits(&dir.join(BROWSER_DAEMON_DIR), &session));
    }

    #[cfg(unix)]
    #[test]
    fn live_legacy_home_endpoint_prevents_switch_to_short_runtime() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir_in("/tmp").unwrap();
        let session = "s".repeat(20);
        let home = (1..100).map(|length| temp.path().join("h".repeat(length)))
            .find(|home| browser_run_dir_for(home).join(format!("{session}.sock"))
                .as_os_str().as_bytes().len() == 103).unwrap();
        std::fs::create_dir(&home).unwrap();
        let root = browser_run_dir_for(&home);
        prepare_run_dir(&root).unwrap();
        assert!(!browser_socket_path_fits(&root.join(BROWSER_DAEMON_DIR), &session));
        let listener = UnixListener::bind(root.join(format!("{session}.sock"))).unwrap();
        let runtime_root = temp.path().join("rt");
        std::fs::create_dir(&runtime_root).unwrap();
        std::fs::set_permissions(&runtime_root, std::fs::Permissions::from_mode(0o700)).unwrap();

        assert_eq!(browser_run_root_for_roots(Some(&home), Some(&runtime_root), &session), Some(root.clone()));
        assert!(browser_daemon_dir_in(&root, &session).is_none());
        drop(listener);
    }

    #[cfg(unix)]
    #[test]
    fn live_legacy_short_runtime_endpoint_prevents_home_fallback() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir_in("/tmp").unwrap();
        let session = "s".repeat(20);
        let runtime_root = (1..100).map(|length| temp.path().join("r".repeat(length)))
            .find(|runtime_root| runtime_root.join("cmx-browser").join(format!("{session}.sock"))
                .as_os_str().as_bytes().len() == 103).unwrap();
        std::fs::create_dir(&runtime_root).unwrap();
        std::fs::set_permissions(&runtime_root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let root = private_runtime_run_dir(&runtime_root).unwrap();
        prepare_run_dir(&root).unwrap();
        assert!(!browser_socket_path_fits(&root.join(BROWSER_DAEMON_DIR), &session));
        let listener = UnixListener::bind(root.join(format!("{session}.sock"))).unwrap();
        let home = temp.path().join("h".repeat(120));
        std::fs::create_dir(&home).unwrap();

        assert_eq!(browser_run_root_for_roots(Some(&home), Some(&runtime_root), &session), Some(root.clone()));
        assert!(browser_daemon_dir_in(&root, &session).is_none());
        drop(listener);
    }

    #[cfg(windows)]
    #[test]
    fn legacy_inherited_run_acl_does_not_block_browser_after_upgrade() {
        let temp = tempfile::tempdir().unwrap();
        let legacy = temp.path().join(".codemux").join("run");
        std::fs::create_dir_all(&legacy).unwrap();
        let private = browser_run_dir_for(temp.path());
        assert_ne!(private, legacy);
        prepare_run_dir(&private).expect("new browser runtime directory is private");
        clack_private_fs::require_private_directory(&private).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn runtime_directory_and_browser_logs_are_owner_only() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let temp = tempfile::tempdir().unwrap();
        let run = temp.path().join(".codemux/run");
        std::fs::create_dir_all(&run).unwrap();
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o755)).unwrap();
        prepare_run_dir(&run).unwrap();
        assert_eq!(std::fs::metadata(&run).unwrap().permissions().mode() & 0o777, 0o700);

        let app_dir = run.parent().unwrap();
        std::fs::set_permissions(app_dir, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(prepare_run_dir(&run).is_none());
        std::fs::set_permissions(app_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        let log = run.join("browser.log");
        std::fs::write(&log, b"existing log").unwrap();
        std::fs::set_permissions(&log, std::fs::Permissions::from_mode(0o644)).unwrap();
        open_session_log(&log).unwrap();
        assert_eq!(std::fs::metadata(&log).unwrap().permissions().mode() & 0o777, 0o600);

        let target = temp.path().join("outside.log");
        std::fs::write(&target, b"keep").unwrap();
        symlink(&target, run.join("linked.log")).unwrap();
        assert!(open_session_log(&run.join("linked.log")).is_none());
        assert_eq!(std::fs::read(target).unwrap(), b"keep");

        let outside = temp.path().join("outside-dir");
        std::fs::create_dir(&outside).unwrap();
        let linked_run = temp.path().join("linked-run");
        symlink(outside, &linked_run).unwrap();
        assert!(prepare_run_dir(&linked_run).is_none());

        let linked_app = temp.path().join("linked-app");
        symlink(temp.path().join(".codemux"), &linked_app).unwrap();
        assert!(prepare_run_dir(&linked_app.join("run")).is_none());
    }

    /// Round-trip a PID through `write_session_pid` + the read helper.
    /// Confirms the on-disk format matches what
    /// `read_agent_browser_daemon_pid` expects so the runtime
    /// reconciliation path can actually use what we wrote.
    #[test]
    fn pid_file_round_trip_via_write_session_pid() {
        // We write to the private codemux-records directory and read
        // via session_pid_path (NOT the agent-browser-CLI's own PID
        // file). Use a unique name so parallel test runs don't collide.
        let name = format!("ws-roundtrip-{}", std::process::id());
        let first = test_browser_record(12345, 100, "a".repeat(32));
        write_session_pid(&name, &first).unwrap();
        let path = session_pid_path(&name).expect("path resolves");
        let on_disk = read_browser_pid_record(&path).unwrap();
        assert_eq!(on_disk.pid, 12345);
        assert_eq!(on_disk.start_time, 100);
        assert_eq!(on_disk.token, first.token);
        clear_session_pid(&name);
        assert!(
            !path.exists(),
            "clear_session_pid must remove the file we wrote"
        );

        std::fs::write(&path, b"12345\n").unwrap();
        assert!(read_browser_pid_record(&path).is_none(), "legacy PID-only files are untrusted");
        clear_session_pid(&name);

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let temp = tempfile::tempdir().unwrap();
            let target = temp.path().join("outside.pid");
            std::fs::write(&target, b"keep").unwrap();
            symlink(&target, &path).unwrap();
            let second = test_browser_record(54321, 200, "b".repeat(32));
            write_session_pid(&name, &second).unwrap();
            assert_eq!(std::fs::read(&target).unwrap(), b"keep");
            assert_eq!(read_browser_pid_record(&path).unwrap().pid, 54321);
            assert!(!std::fs::symlink_metadata(&path).unwrap().file_type().is_symlink());
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            clear_session_pid(&name);
        }
    }

    #[cfg(unix)]
    #[test]
    fn browser_process_identity_requires_session_token_and_start_time() {
        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser");
        // Some coreutils binaries dispatch by argv[0] and exit when copied
        // under a different name, so keep a shell process alive instead.
        std::fs::copy(which::which("bash").unwrap(), &binary).unwrap();
        let session = "browser-identity-test";
        let token = "a".repeat(32);
        let mut command = std::process::Command::new(&binary);
        command.args(["-c", "while :; do sleep 1; done"])
            .env("CODEMUX_BROWSER_OWNER", &token)
            .env("CODEMUX_BROWSER_SESSION", session);
        let spawn_started = Instant::now();
        let mut child = loop {
            match command.spawn() {
                Ok(child) => break child,
                Err(error) if error.raw_os_error() == Some(libc::ETXTBSY)
                    && spawn_started.elapsed() < Duration::from_secs(3) =>
                {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(error) => panic!("failed to start browser identity fixture: {error}"),
            }
        };
        let pid = child.id();
        let started_waiting = Instant::now();
        let start_time = loop {
            if let Some(start) = browser_process_start(pid, session, &token) {
                break start;
            }
            if started_waiting.elapsed() >= Duration::from_secs(3) {
                let status = child.try_wait().unwrap();
                let _ = child.kill();
                let _ = child.wait();
                panic!("browser process identity unavailable after 3s: pid={pid}, child_status={status:?}, executable={binary:?}");
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(pid, start_time, token.clone());
        assert!(browser_process_matches(&record, session));
        assert!(!browser_process_matches(&record, "another-session"));
        assert!(!browser_process_matches(&BrowserPidRecord { token: "b".repeat(32), ..record.clone() }, session));
        assert!(!browser_process_matches(&BrowserPidRecord { start_time: start_time + 1, ..record }, session));
        assert!(browser_process_start(std::process::id(), session, &token).is_none());
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[cfg(unix)]
    fn browser_identity_fixture(
        session: &str,
        token: &str,
    ) -> (tempfile::TempDir, std::process::Child, BrowserPidRecord) {
        browser_identity_fixture_with_attempt(session, token, None)
    }

    #[cfg(unix)]
    fn browser_identity_fixture_with_attempt(
        session: &str,
        token: &str,
        attempt: Option<&str>,
    ) -> (tempfile::TempDir, std::process::Child, BrowserPidRecord) {
        browser_identity_fixture_with_attempt_and_dir(session, token, attempt, None)
    }

    #[cfg(unix)]
    fn browser_identity_fixture_with_attempt_and_dir(
        session: &str,
        token: &str,
        attempt: Option<&str>,
        control_dir: Option<&std::path::Path>,
    ) -> (tempfile::TempDir, std::process::Child, BrowserPidRecord) {
        browser_identity_fixture_with_options(session, token, attempt, control_dir, None)
    }

    #[cfg(unix)]
    fn browser_identity_fixture_with_secret(
        session: &str,
        token: &str,
        listener_secret: &str,
    ) -> (tempfile::TempDir, std::process::Child, BrowserPidRecord) {
        browser_identity_fixture_with_options(session, token, None, None, Some(listener_secret))
    }

    #[cfg(unix)]
    fn browser_identity_fixture_with_options(
        session: &str,
        token: &str,
        attempt: Option<&str>,
        control_dir: Option<&std::path::Path>,
        listener_secret: Option<&str>,
    ) -> (tempfile::TempDir, std::process::Child, BrowserPidRecord) {
        let temp = tempfile::tempdir().unwrap();
        let binary = temp.path().join("agent-browser");
        std::fs::copy(which::which("bash").unwrap(), &binary).unwrap();
        let mut command = std::process::Command::new(&binary);
        command.args(["-c", "while :; do sleep 1; done"])
            .env("CODEMUX_BROWSER_OWNER", token)
            .env("CODEMUX_BROWSER_SESSION", session)
            .env_remove("CODEMUX_BROWSER_SECRET");
        if let Some(control_dir) = control_dir {
            command.env("AGENT_BROWSER_SOCKET_DIR", control_dir);
        } else {
            command.env_remove("AGENT_BROWSER_SOCKET_DIR");
        }
        if let Some(attempt) = attempt {
            command.env("CODEMUX_BROWSER_OPEN_ATTEMPT", attempt);
        }
        if let Some(secret) = listener_secret {
            command.env("CODEMUX_BROWSER_SECRET", secret);
        }
        let spawn_started = Instant::now();
        let mut child = loop {
            match command.spawn() {
                Ok(child) => break child,
                Err(error) if error.raw_os_error() == Some(libc::ETXTBSY)
                    && spawn_started.elapsed() < Duration::from_secs(3) =>
                {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(error) => panic!("failed to start browser fixture: {error}"),
            }
        };
        let start = Instant::now();
        let start_time = loop {
            if let Some(start_time) = browser_process_start(child.id(), session, token) {
                break start_time;
            }
            if start.elapsed() >= Duration::from_secs(3) {
                let status = child.try_wait().unwrap();
                let _ = child.kill();
                let _ = child.wait();
                panic!("browser fixture did not expose its identity: {status:?}");
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(child.id(), start_time, token.to_owned());
        (temp, child, record)
    }

    #[cfg(unix)]
    #[test]
    fn browser_listener_secret_parser_rejects_missing_malformed_and_duplicate_values() {
        use std::ffi::OsString;

        let entry = |value: &str| OsString::from(format!("CODEMUX_BROWSER_SECRET={value}"));
        let valid = "a".repeat(64);
        assert_eq!(browser_listener_token_from_environ(&[entry(&valid)]), Some(valid.clone()));
        assert!(browser_listener_token_from_environ(&[]).is_none());
        assert!(browser_listener_token_from_environ(&[entry(&"b".repeat(63))]).is_none());
        assert!(browser_listener_token_from_environ(&[entry(&"g".repeat(64))]).is_none());
        assert!(browser_listener_token_from_environ(&[entry(&valid), entry(&valid)]).is_none());
        assert_eq!(browser_listener_auth_from_environ(&[]), Some(BrowserListenerAuth::Legacy));
        assert_eq!(browser_listener_auth_from_environ(&[entry(&valid)]),
            Some(BrowserListenerAuth::Token(valid.clone())));
        assert!(browser_listener_auth_from_environ(&[entry(&"b".repeat(63))]).is_none());
        assert!(browser_listener_auth_from_environ(&[entry(&valid), entry(&valid)]).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn browser_close_uses_in_memory_current_token_and_verified_prior_token() {
        let session = format!("browser-close-token-{}", uuid::Uuid::new_v4().simple());
        let current_secret = hex_token(&browser_listener_token_bytes(&session));
        let (_current_temp, mut current, current_record) = browser_identity_fixture_with_secret(
            &session, browser_owner_token(), &"f".repeat(64),
        );
        assert_eq!(browser_listener_token_for_close(&current_record, &session), Some(current_secret));
        current.kill().unwrap();
        current.wait().unwrap();

        let prior_owner = uuid::Uuid::new_v4().simple().to_string();
        let prior_secret = "b".repeat(64);
        let (_prior_temp, mut prior, mut prior_record) = browser_identity_fixture_with_secret(
            &session, &prior_owner, &prior_secret,
        );
        let pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        let mut prior_app = std::process::Command::new(which::which("sleep").unwrap())
            .arg("30")
            .spawn()
            .unwrap();
        prior_record.owner_pid = prior_app.id();
        let started = Instant::now();
        prior_record.owner_start_time = loop {
            if let Some(start_time) = process_start_time(prior_app.id()) {
                break start_time;
            }
            assert!(started.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(25));
        };
        assert!(browser_listener_token_for_close(&prior_record, &session).is_none());
        assert!(browser_listener_auth_for_close(&prior_record, &session).is_none(),
            "a still-running prior app must retain its daemon");
        prior_app.kill().unwrap();
        prior_app.wait().unwrap();
        assert!(previous_app_has_exited(&prior_record));
        assert!(browser_listener_token_for_close(&prior_record, &session).is_none(), "missing daemon PID file must fail closed");
        std::fs::write(&pid_path, prior.id().to_string()).unwrap();
        assert!(browser_listener_token_for_close(&prior_record, &session).is_none(), "missing private PID record must fail closed");
        write_session_pid(&session, &prior_record).unwrap();
        assert_eq!(browser_listener_token_for_close(&prior_record, &session), Some(prior_secret));
        write_session_pid(&session, &BrowserPidRecord { owner_pid: std::process::id(), ..prior_record.clone() }).unwrap();
        assert!(browser_listener_token_for_close(&prior_record, &session).is_none(), "changed private PID record must fail closed");
        write_session_pid(&session, &prior_record).unwrap();
        assert!(browser_listener_token_for_close(&prior_record, "different-session").is_none());
        assert!(browser_listener_token_for_close(
            &BrowserPidRecord { token: "c".repeat(32), ..prior_record.clone() }, &session,
        ).is_none());
        assert!(browser_listener_token_for_close(
            &BrowserPidRecord { start_time: prior_record.start_time + 1, ..prior_record.clone() }, &session,
        ).is_none());
        prior.kill().unwrap();
        prior.wait().unwrap();

        let (_bad_temp, mut bad, mut bad_record) = browser_identity_fixture_with_secret(
            &session, &prior_owner, &"z".repeat(64),
        );
        bad_record.owner_pid = prior_record.owner_pid;
        bad_record.owner_start_time = prior_record.owner_start_time;
        std::fs::write(&pid_path, bad.id().to_string()).unwrap();
        write_session_pid(&session, &bad_record).unwrap();
        assert!(browser_listener_token_for_close(&bad_record, &session).is_none());
        assert!(browser_listener_auth_for_close(&bad_record, &session).is_none(),
            "a malformed secret must not be treated as a legacy daemon");
        bad.kill().unwrap();
        bad.wait().unwrap();

        let (_legacy_temp, mut legacy, mut legacy_record) =
            browser_identity_fixture_with_attempt(&session, &prior_owner, None);
        legacy_record.owner_pid = prior_record.owner_pid;
        legacy_record.owner_start_time = prior_record.owner_start_time;
        std::fs::write(&pid_path, legacy.id().to_string()).unwrap();
        write_session_pid(&session, &legacy_record).unwrap();
        assert_eq!(browser_listener_auth_for_close(&legacy_record, &session),
            Some(BrowserListenerAuth::Legacy));
        assert!(browser_listener_token_for_close(&legacy_record, &session).is_none());
        legacy.kill().unwrap();
        legacy.wait().unwrap();
        std::fs::remove_file(pid_path).unwrap();
        clear_session_pid(&session);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    #[ignore = "requires CODEMUX_TEST_BROWSER_SIDECAR_BIN"]
    fn real_sidecar_prior_launch_token_recovery_and_close() {
        use std::ffi::OsString;
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixStream;
        use std::process::{Child, Command, Stdio};

        struct ScopedEnv {
            home: Option<OsString>,
            runtime: Option<OsString>,
        }
        impl ScopedEnv {
            fn new(home: &std::path::Path, runtime: &std::path::Path) -> Self {
                let saved = Self {
                    home: std::env::var_os("HOME"),
                    runtime: std::env::var_os("XDG_RUNTIME_DIR"),
                };
                std::env::set_var("HOME", home);
                std::env::set_var("XDG_RUNTIME_DIR", runtime);
                saved
            }
        }
        impl Drop for ScopedEnv {
            fn drop(&mut self) {
                for (key, saved) in [("HOME", &self.home), ("XDG_RUNTIME_DIR", &self.runtime)] {
                    if let Some(value) = saved {
                        std::env::set_var(key, value);
                    } else {
                        std::env::remove_var(key);
                    }
                }
            }
        }

        struct OwnedChild(Child);
        impl OwnedChild {
            fn stop(&mut self) {
                if self.0.try_wait().ok().flatten().is_none() {
                    let _ = self.0.kill();
                }
                let _ = self.0.wait();
            }
        }
        impl Drop for OwnedChild {
            fn drop(&mut self) {
                self.stop();
            }
        }

        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _env_lock = ENV_LOCK.lock().unwrap();
        let binary = std::path::PathBuf::from(std::env::var_os("CODEMUX_TEST_BROWSER_SIDECAR_BIN")
            .expect("set CODEMUX_TEST_BROWSER_SIDECAR_BIN to the staged patched sidecar"));
        assert!(binary.is_absolute(), "sidecar test path must be absolute");
        let binary = std::fs::canonicalize(binary).expect("sidecar test binary must exist");
        assert!(binary.file_name().unwrap().to_string_lossy().starts_with("agent-browser"));

        #[cfg(target_os = "linux")]
        let temp_root = "/var/tmp";
        #[cfg(target_os = "macos")]
        let temp_root = "/tmp";
        let temp = tempfile::Builder::new().prefix("cmxbr-").tempdir_in(temp_root).unwrap();
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(std::fs::metadata(temp.path()).unwrap().permissions().mode() & 0o777, 0o700);
        let long_home = temp.path().join("h".repeat(120));
        std::fs::create_dir(&long_home).unwrap();
        let _env = ScopedEnv::new(&long_home, temp.path());
        let session = format!("ab-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let run_dir = run_dir_for_session(&session).unwrap();
        assert_eq!(run_dir, temp.path().join("cmx-browser").join("d"));
        assert_eq!(std::fs::metadata(&run_dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert!(browser_socket_path_fits(&run_dir, &session));

        let mut old_app = OwnedChild(Command::new(which::which("sleep").unwrap())
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap());
        let started = Instant::now();
        let old_app_start = loop {
            if let Some(start) = process_start_time(old_app.0.id()) { break start; }
            assert!(started.elapsed() < Duration::from_secs(3), "old app start time unavailable");
            std::thread::sleep(Duration::from_millis(25));
        };

        let old_owner = uuid::Uuid::new_v4().simple().to_string();
        let known_secret = "b".repeat(64);
        let mut daemon_command = Command::new(&binary);
        daemon_command
            .env("AGENT_BROWSER_DAEMON", "1")
            .env("AGENT_BROWSER_SESSION", &session)
            .env("AGENT_BROWSER_SOCKET_DIR", &run_dir)
            .env_remove("AGENT_BROWSER_NAMESPACE")
            .env("CODEMUX_BROWSER_OWNER", &old_owner)
            .env("CODEMUX_BROWSER_SESSION", &session)
            .env("CODEMUX_BROWSER_SECRET", &known_secret)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut daemon = OwnedChild(daemon_command.spawn().expect("staged sidecar failed to start"));
        let socket = run_dir.join(format!("{session}.sock"));
        let started = Instant::now();
        loop {
            assert!(daemon.0.try_wait().unwrap().is_none(), "staged sidecar exited before listening");
            if read_agent_browser_daemon_pid(&session) == Some(daemon.0.id())
                && UnixStream::connect(&socket).is_ok() {
                break;
            }
            assert!(started.elapsed() < Duration::from_secs(10), "staged sidecar listener unavailable");
            std::thread::sleep(Duration::from_millis(25));
        }

        let daemon_start = process_start_time(daemon.0.id()).expect("native daemon start time unavailable");
        let record = BrowserPidRecord {
            pid: daemon.0.id(),
            start_time: daemon_start,
            token: old_owner,
            owner_pid: old_app.0.id(),
            owner_start_time: old_app_start,
            native_start: true,
        };
        write_session_pid(&session, &record).unwrap();
        assert!(browser_listener_token_for_close(&record, &session).is_none(), "live old app must block recovery");
        old_app.stop();
        assert!(previous_app_has_exited(&record));
        let recovered = browser_listener_token_for_close(&record, &session)
            .expect("could not recover secret from verified prior sidecar process");
        assert!(recovered == known_secret, "recovered secret differed from prior sidecar");
        assert!(close_verified_unix_browser_peer(
            &socket, record.pid, Instant::now() + Duration::from_secs(3), BrowserCloseCredential::Token(&"c".repeat(64)),
            || browser_process_matches(&record, &session), || {},
        ).is_err(), "sidecar accepted a wrong close token");
        #[cfg(target_os = "linux")]
        close_verified_unix_browser_peer(
            &socket, record.pid, Instant::now() + Duration::from_secs(3), BrowserCloseCredential::Token(&recovered),
            || browser_process_matches(&record, &session), || {},
        ).expect("sidecar rejected the recovered close token");
        #[cfg(target_os = "macos")]
        close_verified_browser_pid_until(&record, &session, Instant::now() + Duration::from_secs(3));
        let started = Instant::now();
        loop {
            if daemon.0.try_wait().unwrap().is_some() { break; }
            assert!(started.elapsed() < Duration::from_secs(3), "authenticated close left sidecar running");
            std::thread::sleep(Duration::from_millis(25));
        }
    }


    #[cfg(unix)]
    #[test]
    fn browser_close_sends_only_to_a_verified_connected_peer() {
        use std::io::{BufRead, Write};
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("control.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        assert_eq!(
            connect_unix_browser_control_until(&socket, Instant::now()).unwrap_err().kind(),
            std::io::ErrorKind::TimedOut,
        );
        let server = std::thread::spawn(move || {
            let mut received = Vec::new();
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut line = String::new();
                std::io::BufReader::new(&stream).read_line(&mut line).unwrap();
                if !line.is_empty() {
                    received.push(serde_json::from_str::<serde_json::Value>(&line).unwrap());
                    stream.write_all(b"{\"success\":true}\n").unwrap();
                }
            }
            received
        });

        let deadline = || Instant::now() + Duration::from_secs(2);
        let listener_token = "a".repeat(64);
        assert!(close_verified_unix_browser_peer(&socket, std::process::id() + 1, deadline(), BrowserCloseCredential::Token(&listener_token), || true, || {}).is_err());
        assert!(close_verified_unix_browser_peer(&socket, std::process::id(), deadline(), BrowserCloseCredential::Token(&listener_token), || false, || {}).is_err());
        close_verified_unix_browser_peer(&socket, std::process::id(), deadline(), BrowserCloseCredential::Token(&listener_token), || true, || {}).unwrap();
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["action"], "close");
        assert_eq!(requests[0]["codemuxToken"], listener_token);
    }

    #[cfg(unix)]
    #[test]
    fn browser_close_preserves_only_the_cleanup_pending_response() {
        use std::io::{BufRead, Write};
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("control.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            for response in [
                "{\"success\":false,\"code\":\"managed_chrome_cleanup_pending\"}\n",
                "{\"success\":false,\"code\":\"other_error\"}\n",
                "{\"success\":true,\"code\":\"managed_chrome_cleanup_pending\"}\n",
                "{\"code\":\"managed_chrome_cleanup_pending\"}\n",
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = String::new();
                std::io::BufReader::new(&stream).read_line(&mut request).unwrap();
                assert_eq!(serde_json::from_str::<serde_json::Value>(&request).unwrap()["action"], "close");
                stream.write_all(response.as_bytes()).unwrap();
            }
        });

        let close = || close_verified_unix_browser_peer(
            &socket, std::process::id(), Instant::now() + Duration::from_secs(2),
            BrowserCloseCredential::Token(&"a".repeat(64)), || true, || {},
        );
        assert_eq!(close().unwrap(), VerifiedBrowserCloseOutcome::CleanupPending);
        assert!(close().is_err());
        assert_eq!(close().unwrap(), VerifiedBrowserCloseOutcome::Closed);
        assert!(close().is_err());
        server.join().unwrap();
    }

    #[test]
    fn browser_close_response_requires_exact_pending_code() {
        assert_eq!(
            browser_close_response_outcome(b"{\"success\":false,\"code\":\"managed_chrome_cleanup_pending\"}").unwrap(),
            VerifiedBrowserCloseOutcome::CleanupPending,
        );
        assert!(browser_close_response_outcome(b"{\"success\":false,\"code\":\"other_error\"}").is_err());
        assert!(browser_close_response_outcome(b"{\"code\":\"managed_chrome_cleanup_pending\"}").is_err());
        assert_eq!(
            browser_close_response_outcome(b"{\"success\":true,\"code\":\"managed_chrome_cleanup_pending\"}").unwrap(),
            VerifiedBrowserCloseOutcome::Closed,
        );
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_pending_daemon_fixture() {
        use std::io::{BufRead, Write};
        use std::os::unix::net::UnixListener;

        let Some(socket) = std::env::var_os("CODEMUX_TEST_PENDING_DAEMON_SOCKET") else { return };
        let listener = UnixListener::bind(socket).unwrap();
        for connection in listener.incoming() {
            let Ok(mut stream) = connection else { continue };
            let mut request = String::new();
            // Readiness probes connect and close at once; a reset or an empty
            // read is not a request.
            if std::io::BufReader::new(&stream).read_line(&mut request).is_err() || request.is_empty() {
                continue;
            }
            let request: serde_json::Value = serde_json::from_str(&request).unwrap();
            assert_eq!(request["codemuxToken"], std::env::var("CODEMUX_BROWSER_SECRET").unwrap());
            let marker = std::env::var_os("CODEMUX_TEST_PENDING_DAEMON_MARKER").unwrap();
            let mut log = std::fs::OpenOptions::new().create(true).append(true).open(marker).unwrap();
            log.write_all(b"close\n").unwrap();
            if std::env::var_os("CODEMUX_TEST_PENDING_DAEMON_NO_REPLY").is_some() {
                continue;
            }
            stream.write_all(b"{\"success\":false,\"code\":\"managed_chrome_cleanup_pending\"}\n").unwrap();
        }
    }

    /// Every Unix CLI command names the daemon its bytes may reach: this
    /// app's verified daemon by PID and native start, otherwise `spawn`.
    #[cfg(target_os = "linux")]
    #[test]
    fn unix_cli_commands_name_only_the_verified_daemon_peer() {
        use std::process::{Child, Command, Stdio};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let peer_of = |command: &Command| command.get_envs()
            .find(|(name, _)| *name == std::ffi::OsStr::new(BROWSER_DAEMON_PEER_ENV))
            .and_then(|(_, value)| value)
            .map(|value| value.to_string_lossy().into_owned());

        let session = format!("cmx-peer-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let dir = run_dir_for_session(&session).unwrap();
        let argv = build_agent_browser_argv_groups(&session, "snapshot", &serde_json::json!({}))
            .unwrap().remove(0);
        let command = browser_action_command("/bin/false", &argv, &session, 9223).unwrap();
        assert_eq!(peer_of(&command).as_deref(), Some("spawn"));

        let socket = dir.join(format!("{session}.sock"));
        let executable = std::env::current_exe().unwrap();
        let temp = tempfile::tempdir_in(executable.parent().unwrap()).unwrap();
        let binary = temp.path().join("agent-browser");
        std::fs::hard_link(&executable, &binary).unwrap();
        let mut fixture = Command::new(&binary);
        fixture.args(["--exact", "agent_browser::tests::cleanup_pending_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_PENDING_DAEMON_SOCKET", &socket)
            .env("CODEMUX_TEST_PENDING_DAEMON_MARKER", temp.path().join("requests"))
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        set_browser_owner_env(&mut fixture, &session).unwrap();
        let mut daemon = ChildGuard(fixture.spawn().unwrap());
        let started = Instant::now();
        let start_time = loop {
            if let Some(start_time) = browser_process_start(daemon.0.id(), &session, browser_owner_token()) {
                break start_time;
            }
            assert!(daemon.0.try_wait().unwrap().is_none(), "daemon fixture exited early");
            assert!(started.elapsed() < Duration::from_secs(5), "daemon fixture did not start");
            std::thread::sleep(Duration::from_millis(25));
        };
        let pid_path = dir.join(format!("{session}.pid"));
        let staged = dir.join(format!("{session}.pid.tmp"));
        std::fs::write(&staged, daemon.0.id().to_string()).unwrap();
        std::fs::rename(&staged, &pid_path).unwrap();

        for command in [
            browser_action_command("/bin/false", &argv, &session, 9223).unwrap(),
            browser_open_command("/bin/false", &session, 9223).unwrap(),
        ] {
            assert_eq!(peer_of(&command), Some(format!("{}:{start_time}", daemon.0.id())));
        }

        // A live PID without this app's daemon markers is never named.
        std::fs::write(&staged, std::process::id().to_string()).unwrap();
        std::fs::rename(&staged, &pid_path).unwrap();
        let command = browser_action_command("/bin/false", &argv, &session, 9223).unwrap();
        assert_eq!(peer_of(&command).as_deref(), Some("spawn"));

        drop(daemon);
        let _ = std::fs::remove_file(pid_path);
        let _ = std::fs::remove_file(socket);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cleanup_pending_daemon_survives_tracked_and_untracked_sweeps() {
        use std::process::{Child, Command, Stdio};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let session = format!("cmx-pending-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let dir = run_dir_for_session(&session).unwrap();
        let socket = dir.join(format!("{session}.sock"));
        let executable = std::env::current_exe().unwrap();
        let temp = tempfile::tempdir_in(executable.parent().unwrap()).unwrap();
        let binary = temp.path().join("agent-browser");
        let marker = temp.path().join("close-requests");
        std::fs::hard_link(&executable, &binary).unwrap();
        let mut command = Command::new(&binary);
        command.args(["--exact", "agent_browser::tests::cleanup_pending_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_PENDING_DAEMON_SOCKET", &socket)
            .env("CODEMUX_TEST_PENDING_DAEMON_MARKER", &marker)
            .env_remove("CODEMUX_TEST_PENDING_DAEMON_NO_REPLY")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        set_browser_owner_env(&mut command, &session).unwrap();
        let mut daemon = ChildGuard(command.spawn().unwrap());
        let started = Instant::now();
        let start_time = loop {
            if let Some(start_time) = browser_process_start(daemon.0.id(), &session, browser_owner_token()) {
                if std::os::unix::net::UnixStream::connect(&socket).is_ok() {
                    break start_time;
                }
            }
            assert!(daemon.0.try_wait().unwrap().is_none(), "pending fixture exited before listening");
            assert!(started.elapsed() < Duration::from_secs(5), "pending fixture did not listen");
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(daemon.0.id(), start_time, browser_owner_token().to_owned());
        assert!(browser_process_matches(&record, &session));
        let probe = std::os::unix::net::UnixStream::connect(&socket).unwrap();
        assert_eq!(unix_browser_control_peer_pid(&probe).unwrap(), daemon.0.id());
        drop(probe);
        let daemon_pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.0.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();
        let record_path = session_pid_path(&session).unwrap();

        let tracked = tempfile::tempdir().unwrap();
        write_browser_pid_record(&tracked.path().join(format!("agent-browser-{session}.pid")), &record).unwrap();
        assert_eq!(stop_owned_browser_daemon(&session, &record, ""), BrowserDaemonStopOutcome::CleanupPending);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 1);
        kill_owned_browser_daemons_in(tracked.path());
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 2);
        assert!(daemon.0.try_wait().unwrap().is_none(), "tracked sweep killed pending daemon");
        assert!(record_path.exists(), "tracked sweep retired pending ownership record");

        kill_untracked_browser_daemons(Some(&session));
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 3);
        assert!(daemon.0.try_wait().unwrap().is_none(), "untracked sweep killed pending daemon");
        assert!(record_path.exists(), "untracked sweep retired pending ownership record");

        drop(daemon);
        let _ = std::fs::remove_file(socket);
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn verified_close_without_reply_keeps_live_daemon_for_retry() {
        use std::process::{Child, Command, Stdio};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        struct RuntimeFiles(Vec<PathBuf>);
        impl Drop for RuntimeFiles {
            fn drop(&mut self) {
                for path in &self.0 {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        let session = format!("cmx-no-reply-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let dir = run_dir_for_session(&session).unwrap();
        let socket = dir.join(format!("{session}.sock"));
        let pid_path = dir.join(format!("{session}.pid"));
        let version_path = dir.join(format!("{session}.version"));
        let record_path = session_pid_path(&session).unwrap();
        let _runtime_files = RuntimeFiles(vec![socket.clone(), pid_path.clone(), version_path.clone(), record_path.clone()]);
        let executable = std::env::current_exe().unwrap();
        let temp = tempfile::tempdir_in(executable.parent().unwrap()).unwrap();
        let binary = temp.path().join("agent-browser");
        let marker = temp.path().join("close-requests");
        std::fs::hard_link(&executable, &binary).unwrap();
        let mut command = Command::new(&binary);
        command.args(["--exact", "agent_browser::tests::cleanup_pending_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_PENDING_DAEMON_SOCKET", &socket)
            .env("CODEMUX_TEST_PENDING_DAEMON_MARKER", &marker)
            .env("CODEMUX_TEST_PENDING_DAEMON_NO_REPLY", "1")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        set_browser_owner_env(&mut command, &session).unwrap();
        let mut daemon = ChildGuard(command.spawn().unwrap());
        let started = Instant::now();
        let start_time = loop {
            if let Some(start_time) = browser_process_start(daemon.0.id(), &session, browser_owner_token()) {
                if std::os::unix::net::UnixStream::connect(&socket).is_ok() {
                    break start_time;
                }
            }
            assert!(daemon.0.try_wait().unwrap().is_none(), "no-reply daemon exited before listening");
            assert!(started.elapsed() < Duration::from_secs(5), "no-reply daemon did not listen");
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(daemon.0.id(), start_time, browser_owner_token().to_owned());
        std::fs::write(&pid_path, daemon.0.id().to_string()).unwrap();
        std::fs::write(&version_path, PATCHED_BROWSER_VERSION).unwrap();
        write_session_pid(&session, &record).unwrap();
        assert!(verified_browser_daemon_has_protected_stream(&session, &record, &dir));

        assert_eq!(stop_owned_browser_daemon(&session, &record, ""), BrowserDaemonStopOutcome::Unconfirmed);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 1);
        assert!(daemon.0.try_wait().unwrap().is_none(), "unconfirmed close terminated the daemon");
        assert_eq!(read_browser_pid_record(&record_path), Some(record.clone()));

        // A verified peer that accepted close remains ambiguous even if its
        // version file disappears before the retry.
        std::fs::remove_file(&version_path).unwrap();
        assert_eq!(stop_owned_browser_daemon(&session, &record, ""), BrowserDaemonStopOutcome::Unconfirmed);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 2);
        assert!(daemon.0.try_wait().unwrap().is_none());
        assert_eq!(read_browser_pid_record(&record_path), Some(record.clone()));

        // A versioned daemon remains protected even when its control path
        // disappears. With neither a version nor a peer, the stale fallback
        // can still stop the verified process.
        std::fs::remove_file(&socket).unwrap();
        // Earlier pipe-capable builds own the same cleanup lease, so a daemon
        // left running across an upgrade is protected too; `.1` is not.
        for version in MANAGED_CLEANUP_BROWSER_VERSIONS {
            std::fs::write(&version_path, version).unwrap();
            assert_eq!(stop_owned_browser_daemon(&session, &record, ""), BrowserDaemonStopOutcome::Unconfirmed,
                "{version} was force-stopped");
            assert!(daemon.0.try_wait().unwrap().is_none(), "{version} was force-stopped");
            assert_eq!(read_browser_pid_record(&record_path), Some(record.clone()));
        }
        for unprotected in ["0.44.0+codemux.1", "0.44.0", "0.44.0+codemux.99"] {
            std::fs::write(&version_path, unprotected).unwrap();
            assert!(!browser_daemon_supports_managed_cleanup(&session, &dir), "{unprotected}");
        }
        std::fs::remove_file(&version_path).unwrap();
        assert_eq!(stop_owned_browser_daemon(&session, &record, ""), BrowserDaemonStopOutcome::Attempted);
        assert!(daemon.0.try_wait().unwrap().is_some(), "stale fallback did not stop daemon");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_verified_close_without_reply_keeps_live_daemon_files() {
        use std::process::{Child, Command, Stdio};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        struct RuntimeFiles(Vec<PathBuf>);
        impl Drop for RuntimeFiles {
            fn drop(&mut self) {
                for path in &self.0 {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        let session = format!("cmx-mac-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let dir = run_dir_for_session(&session).unwrap();
        let socket = dir.join(format!("{session}.sock"));
        let pid_path = dir.join(format!("{session}.pid"));
        let version_path = dir.join(format!("{session}.version"));
        let record_path = session_pid_path(&session).unwrap();
        let _runtime_files = RuntimeFiles(vec![socket.clone(), pid_path.clone(), version_path.clone(), record_path.clone()]);
        let executable = std::env::current_exe().unwrap();
        let temp = tempfile::tempdir_in(executable.parent().unwrap()).unwrap();
        let binary = temp.path().join("agent-browser");
        std::fs::hard_link(&executable, &binary)
            .or_else(|_| std::fs::copy(&executable, &binary).map(|_| ()))
            .unwrap();
        let marker = temp.path().join("close-requests");
        let mut command = Command::new(&binary);
        command.args(["--exact", "agent_browser::tests::cleanup_pending_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_PENDING_DAEMON_SOCKET", &socket)
            .env("CODEMUX_TEST_PENDING_DAEMON_MARKER", &marker)
            .env("CODEMUX_TEST_PENDING_DAEMON_NO_REPLY", "1")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        set_browser_owner_env(&mut command, &session).unwrap();
        let mut daemon = ChildGuard(command.spawn().unwrap());
        let started = Instant::now();
        let start_time = loop {
            if let Some(start_time) = browser_process_start(daemon.0.id(), &session, browser_owner_token()) {
                if std::os::unix::net::UnixStream::connect(&socket).is_ok() {
                    break start_time;
                }
            }
            assert!(daemon.0.try_wait().unwrap().is_none(), "no-reply daemon exited before listening");
            assert!(started.elapsed() < Duration::from_secs(10), "no-reply daemon did not listen");
            std::thread::sleep(Duration::from_millis(25));
        };
        let record = test_browser_record(daemon.0.id(), start_time, browser_owner_token().to_owned());
        std::fs::write(&pid_path, daemon.0.id().to_string()).unwrap();
        std::fs::write(&version_path, PATCHED_BROWSER_VERSION).unwrap();
        write_session_pid(&session, &record).unwrap();
        assert!(verified_browser_daemon_has_protected_stream(&session, &record, &dir));

        assert_eq!(close_verified_browser_pid_until(&record, &session, Instant::now() + CLOSE_TIMEOUT),
            BrowserDaemonStopOutcome::Unconfirmed);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 1);
        assert!(daemon.0.try_wait().unwrap().is_none(), "unconfirmed close terminated daemon");
        assert_eq!(read_browser_pid_record(&record_path), Some(record.clone()));
        assert_eq!(read_daemon_pid_file(&pid_path), Some(record.pid));
        assert!(socket.exists(), "unconfirmed close retired live control socket");

        std::fs::remove_file(&version_path).unwrap();
        assert_eq!(close_verified_browser_pid_until(&record, &session, Instant::now() + CLOSE_TIMEOUT),
            BrowserDaemonStopOutcome::Unconfirmed);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().lines().count(), 2);
        assert!(daemon.0.try_wait().unwrap().is_none());
        assert_eq!(read_browser_pid_record(&record_path), Some(record));
        assert!(socket.exists());
    }

    #[cfg(unix)]
    #[test]
    fn browser_close_response_uses_one_deadline_across_chunks() {
        use std::io::{BufRead, Write};
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("control.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            std::io::BufReader::new(&stream).read_line(&mut line).unwrap();
            for _ in 0..20 {
                if stream.write_all(b" ").is_err() { break; }
                std::thread::sleep(Duration::from_millis(60));
            }
        });

        let started = Instant::now();
        let result = close_verified_unix_browser_peer(
            &socket, std::process::id(), started + Duration::from_millis(250), BrowserCloseCredential::Token(&"b".repeat(64)), || true, || {},
        );
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
        server.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn browser_close_captures_pid_published_after_peer_connection() {
        use std::io::{BufRead, Write};
        use std::os::unix::net::UnixListener;

        let dir = tempfile::tempdir().unwrap();
        let session = "browser-close-late-pid";
        let record = test_browser_record(std::process::id(), 1, browser_owner_token().to_owned());
        let socket_path = dir.path().join(format!("{session}.sock"));
        assert!(capture_closed_browser_files(dir.path(), session, &record).is_none());
        let listener = UnixListener::bind(&socket_path).unwrap();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let server_dir = dir.path().to_path_buf();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            std::fs::write(server_dir.join(format!("{session}.pid")), std::process::id().to_string()).unwrap();
            std::fs::write(server_dir.join(format!("{session}.stream")), "43210").unwrap();
            ready_tx.send(()).unwrap();
            let mut line = String::new();
            std::io::BufReader::new(&stream).read_line(&mut line).unwrap();
            let request = serde_json::from_str::<serde_json::Value>(&line).unwrap();
            assert_eq!(request["action"], "close");
            assert_eq!(request["codemuxToken"], "c".repeat(64));
            stream.write_all(b"{\"success\":true}\n").unwrap();
        });

        let mut files = None;
        close_verified_unix_browser_peer(
            &socket_path, std::process::id(), Instant::now() + Duration::from_secs(10), BrowserCloseCredential::Token(&"c".repeat(64)),
            || true,
            || {
                ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                files = capture_closed_browser_files(dir.path(), session, &record);
            },
        ).unwrap();
        server.join().unwrap();
        let files = files.expect("late PID and socket were captured after peer verification");
        assert!(files.record.is_none());
        assert!(cleanup_closed_browser_files(dir.path(), session, &record, &files, || true));
        assert!(!socket_path.exists());
    }

    #[cfg(unix)]
    fn closed_browser_file_fixture(
        dir: &std::path::Path,
        session: &str,
        record: &BrowserPidRecord,
        with_record: bool,
    ) -> ClosedBrowserFiles {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::net::UnixListener;

        std::fs::write(dir.join(format!("{session}.pid")), record.pid.to_string()).unwrap();
        std::fs::write(dir.join(format!("{session}.stream")), "43210").unwrap();
        let socket = UnixListener::bind(dir.join(format!("{session}.sock"))).unwrap();
        drop(socket);
        if with_record {
            let mut owned = std::fs::OpenOptions::new().write(true).create_new(true)
                .mode(0o600)
                .open(session_pid_path_in(dir, session).unwrap()).unwrap();
            writeln!(owned, "{} {} {} {} {} v2", record.pid, record.start_time,
                record.token, record.owner_pid, record.owner_start_time).unwrap();
        }
        capture_closed_browser_files(dir, session, record).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn confirmed_browser_close_retires_only_the_captured_files() {
        let dir = tempfile::tempdir().unwrap();
        let session = "browser-close-metadata";
        let record = test_browser_record(12345, 1, browser_owner_token().to_owned());
        let files = closed_browser_file_fixture(dir.path(), session, &record, true);
        assert!(!cleanup_closed_browser_files(dir.path(), session, &record, &files, || false));
        assert!(dir.path().join(format!("{session}.pid")).exists());
        assert!(cleanup_closed_browser_files(dir.path(), session, &record, &files, || true));
        for suffix in ["pid", "stream", "sock"] {
            assert!(!dir.path().join(format!("{session}.{suffix}")).exists());
        }
        assert!(!session_pid_path_in(dir.path(), session).unwrap().exists());
    }

    #[cfg(unix)]
    #[test]
    fn confirmed_browser_close_preserves_legacy_record_and_retires_daemon_files() {
        let dir = tempfile::tempdir().unwrap();
        let session = "browser-close-legacy";
        let record = test_browser_record(12345, 1, browser_owner_token().to_owned());
        closed_browser_file_fixture(dir.path(), session, &record, false);
        let legacy = legacy_session_pid_path_in(dir.path(), session).unwrap();
        write_browser_pid_record(&legacy, &record).unwrap();
        let files = capture_closed_browser_files(dir.path(), session, &record).unwrap();
        assert_eq!(files.record_path, legacy);
        assert!(cleanup_closed_browser_files(dir.path(), session, &record, &files, || true));
        for suffix in ["pid", "stream", "sock"] {
            assert!(!dir.path().join(format!("{session}.{suffix}")).exists());
        }
        assert_eq!(read_browser_pid_record(&legacy), Some(record));
    }

    #[cfg(unix)]
    #[test]
    fn browser_close_metadata_cleanup_preserves_replacement_endpoint_and_record() {
        use std::os::unix::net::UnixListener;

        let dir = tempfile::tempdir().unwrap();
        let session = "browser-close-replaced";
        let record = test_browser_record(12345, 1, browser_owner_token().to_owned());
        let files = closed_browser_file_fixture(dir.path(), session, &record, true);
        let socket_path = dir.path().join(format!("{session}.sock"));
        std::fs::remove_file(&socket_path).unwrap();
        let replacement = UnixListener::bind(&socket_path).unwrap();
        assert!(!cleanup_closed_browser_files(dir.path(), session, &record, &files, || true));
        assert!(dir.path().join(format!("{session}.pid")).exists());
        assert!(session_pid_path_in(dir.path(), session).unwrap().exists());
        drop(replacement);

        std::fs::remove_file(&socket_path).unwrap();
        let mut changed = record.clone();
        changed.token = uuid::Uuid::new_v4().simple().to_string();
        std::fs::write(
            session_pid_path_in(dir.path(), session).unwrap(),
            format!("{} {} {} {} {} v2\n", changed.pid, changed.start_time,
                changed.token, changed.owner_pid, changed.owner_start_time),
        ).unwrap();
        assert!(!cleanup_closed_browser_files(dir.path(), session, &record, &files, || true));
        assert!(read_browser_pid_record(&session_pid_path_in(dir.path(), session).unwrap()).as_ref() == Some(&changed));
    }

    #[cfg(unix)]
    #[test]
    fn browser_close_without_record_retires_only_the_untracked_daemon_files() {
        let dir = tempfile::tempdir().unwrap();
        let session = "browser-close-untracked";
        let record = test_browser_record(12345, 1, browser_owner_token().to_owned());
        let files = closed_browser_file_fixture(dir.path(), session, &record, false);
        assert!(files.record.is_none());
        assert!(!cleanup_closed_browser_files(dir.path(), session, &record, &files, || false));
        assert!(cleanup_closed_browser_files(dir.path(), session, &record, &files, || true));
        for suffix in ["pid", "stream", "sock"] {
            assert!(!dir.path().join(format!("{session}.{suffix}")).exists());
        }
        assert!(!session_pid_path_in(dir.path(), session).unwrap().exists());
    }

    #[cfg(unix)]
    #[test]
    fn browser_close_without_record_preserves_a_new_ownership_record() {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;

        let dir = tempfile::tempdir().unwrap();
        let session = "browser-close-record-race";
        let record = test_browser_record(12345, 1, browser_owner_token().to_owned());
        let files = closed_browser_file_fixture(dir.path(), session, &record, false);
        let path = session_pid_path_in(dir.path(), session).unwrap();
        let mut replacement = std::fs::OpenOptions::new().write(true).create_new(true)
            .mode(0o600).open(&path).unwrap();
        writeln!(replacement, "{} {} {} {} {} v2", record.pid, record.start_time,
            uuid::Uuid::new_v4().simple(), record.owner_pid, record.owner_start_time).unwrap();
        assert!(!cleanup_closed_browser_files(dir.path(), session, &record, &files, || true));
        assert!(dir.path().join(format!("{session}.pid")).exists());
        assert!(path.exists());
    }

    /// Explains which check rejected a legacy daemon, for assertion messages.
    #[cfg(unix)]
    fn legacy_close_diagnostics(record: &BrowserPidRecord, session: &str) -> String {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
        let pid = Pid::from_u32(record.pid);
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_exe(UpdateKind::Always).with_environ(UpdateKind::Always),
        );
        let (exe, codemux_env) = system.process(pid).map(|process| (
            process.exe().map(|exe| exe.display().to_string()),
            process.environ().iter()
                .map(|entry| entry.to_string_lossy().split('=').next().unwrap_or_default().to_owned())
                .filter(|name| name.starts_with("CODEMUX_"))
                .collect::<Vec<_>>(),
        )).unwrap_or_default();
        format!(
            "matches={} exited={} control_dir={} from_process={:?} start={:?}/{} run_dir={:?} record_path={:?} exe={exe:?} env={codemux_env:?}",
            browser_process_matches(record, session),
            previous_app_has_exited(record),
            browser_record_matches_control_dir(record, session),
            verified_browser_listener_auth_from_process(record, session),
            process_start_time(record.pid), record.start_time,
            run_dir_for_session(session),
            session_pid_path(session),
        )
    }

    #[cfg(unix)]
    #[test]
    fn legacy_daemon_fixture() {
        use std::os::unix::net::UnixListener;
        let Ok(session) = std::env::var("CODEMUX_TEST_LEGACY_CLASSIFY_SESSION") else { return };
        let dir = run_dir_for_session(&session).unwrap();
        let _listener = UnixListener::bind(dir.join(format!("{session}.sock"))).unwrap();
        let staged = dir.join(format!("{session}.pid.tmp"));
        std::fs::write(&staged, std::process::id().to_string()).unwrap();
        std::fs::rename(&staged, dir.join(format!("{session}.pid"))).unwrap();
        // The test kills this process once it has classified it.
        std::thread::sleep(Duration::from_secs(60));
    }

    /// A daemon from the pre-auth build (no listener secret) is classified for
    /// the migration-only close once its previous app has exited, and only
    /// then; one with a secret still needs that token.
    #[cfg(unix)]
    #[test]
    fn verified_legacy_daemon_without_a_secret_is_classified_for_migration_close() {
        use std::os::unix::net::UnixStream;
        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        for secret in [None, Some("b".repeat(64))] {
            let session = format!("browser-legacy-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
            let old_owner = uuid::Uuid::new_v4().simple().to_string();
            let mut prior_app = ChildGuard(std::process::Command::new(which::which("sleep").unwrap())
                .arg("30").spawn().unwrap());
            let owner_pid = prior_app.0.id();
            let started = Instant::now();
            let owner_start_time = loop {
                if let Some(start) = process_start_time(owner_pid) { break start; }
                assert!(started.elapsed() < Duration::from_secs(3), "prior app identity unavailable");
                std::thread::sleep(Duration::from_millis(25));
            };
            let executable = std::env::current_exe().unwrap();
            let temp = tempfile::tempdir_in(executable.parent().unwrap()).unwrap();
            let daemon_binary = temp.path().join("agent-browser");
            std::fs::hard_link(executable, &daemon_binary).unwrap();
            let mut command = std::process::Command::new(&daemon_binary);
            command.args(["--exact", "agent_browser::tests::legacy_daemon_fixture", "--nocapture"])
                .env("CODEMUX_TEST_LEGACY_CLASSIFY_SESSION", &session)
                .env("CODEMUX_BROWSER_OWNER", &old_owner)
                .env("CODEMUX_BROWSER_SESSION", &session)
                .env_remove("CODEMUX_BROWSER_SECRET")
                .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
            if let Some(secret) = &secret {
                command.env("CODEMUX_BROWSER_SECRET", secret);
            }
            let daemon = ChildGuard(command.spawn().unwrap());
            let dir = run_dir_for_session(&session).unwrap();
            let socket = dir.join(format!("{session}.sock"));
            let pid_path = dir.join(format!("{session}.pid"));
            let started = Instant::now();
            while read_daemon_pid_file(&pid_path) != Some(daemon.0.id()) || UnixStream::connect(&socket).is_err() {
                // Starting the fixture re-runs the test harness, which is slow
                // on a loaded runner.
                assert!(started.elapsed() < Duration::from_secs(30), "legacy fixture did not listen");
                std::thread::sleep(Duration::from_millis(25));
            }
            let record = BrowserPidRecord {
                pid: daemon.0.id(),
                start_time: process_start_time(daemon.0.id()).unwrap(),
                token: old_owner,
                owner_pid,
                owner_start_time,
                native_start: true,
            };
            write_session_pid(&session, &record).unwrap();
            assert!(browser_listener_auth_for_close(&record, &session).is_none(),
                "a live previous app must protect its daemon");
            drop(prior_app);
            let expected = match &secret {
                None => BrowserListenerAuth::Legacy,
                Some(secret) => BrowserListenerAuth::Token(secret.clone()),
            };
            assert_eq!(browser_listener_auth_for_close(&record, &session), Some(expected),
                "{}", legacy_close_diagnostics(&record, &session));
            drop(daemon);
            let _ = std::fs::remove_file(socket);
            let _ = std::fs::remove_file(pid_path);
            clear_session_pid(&session);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_legacy_daemon_fixture() {
        use std::io::{BufRead, Write};
        use std::os::unix::net::UnixListener;

        let Ok(session) = std::env::var("CODEMUX_TEST_LEGACY_DAEMON_SESSION") else { return };
        let dir = run_dir_for_session(&session).unwrap();
        std::fs::write(dir.join(format!("{session}.pid")), std::process::id().to_string()).unwrap();
        std::fs::write(dir.join(format!("{session}.stream")), "43210").unwrap();
        let listener = UnixListener::bind(dir.join(format!("{session}.sock"))).unwrap();
        loop {
            let Ok((mut stream, _)) = listener.accept() else { continue };
            // The test probes readiness by connecting and closing at once.
            // macOS rejects SO_RCVTIMEO on a socket whose peer already left,
            // and reads can see a reset, so a probe must not end the fixture.
            if stream.set_read_timeout(Some(Duration::from_secs(5))).is_err() { continue; }
            let mut line = String::new();
            if std::io::BufReader::new(&stream).read_line(&mut line).is_err() || line.is_empty() {
                continue;
            }
            let request: serde_json::Value = serde_json::from_str(&line).unwrap();
            if request["action"] != "close" {
                stream.write_all(b"{\"success\":true}\n").unwrap();
                continue;
            }
            assert!(request.get("codemuxToken").is_none(), "legacy close sent a listener token");
            stream.write_all(b"{\"success\":true}\n").unwrap();
            std::process::exit(0);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_reclaims_verified_legacy_daemon_without_a_secret() {
        use std::io::Read;
        use std::os::unix::net::UnixStream;

        let session = format!("browser-mac-legacy-{}", uuid::Uuid::new_v4().simple());
        let old_owner = uuid::Uuid::new_v4().simple().to_string();
        let mut prior_app = std::process::Command::new(which::which("sleep").unwrap())
            .arg("30").spawn().unwrap();
        let owner_pid = prior_app.id();
        let started = Instant::now();
        let owner_start_time = loop {
            if let Some(start) = process_start_time(owner_pid) { break start; }
            assert!(started.elapsed() < Duration::from_secs(3), "prior app identity unavailable");
            std::thread::sleep(Duration::from_millis(25));
        };
        let executable = std::env::current_exe().unwrap();
        let temp = tempfile::tempdir_in(executable.parent().unwrap()).unwrap();
        let daemon_binary = temp.path().join("agent-browser");
        std::fs::hard_link(executable, &daemon_binary).unwrap();
        let mut daemon = std::process::Command::new(&daemon_binary)
            .args(["--exact", "agent_browser::tests::macos_legacy_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_LEGACY_DAEMON_SESSION", &session)
            .env("CODEMUX_BROWSER_OWNER", &old_owner)
            .env("CODEMUX_BROWSER_SESSION", &session)
            .env_remove("CODEMUX_BROWSER_SECRET")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn().unwrap();
        let dir = run_dir_for_session(&session).unwrap();
        let socket = dir.join(format!("{session}.sock"));
        let started = Instant::now();
        while read_daemon_pid_file(&dir.join(format!("{session}.pid"))) != Some(daemon.id())
            || UnixStream::connect(&socket).is_err() {
            assert!(daemon.try_wait().unwrap().is_none(), "legacy fixture exited before listening");
            assert!(started.elapsed() < Duration::from_secs(3), "legacy fixture did not listen");
            std::thread::sleep(Duration::from_millis(25));
        }
        let record = BrowserPidRecord {
            pid: daemon.id(),
            start_time: process_start_time(daemon.id()).unwrap(),
            token: old_owner,
            owner_pid,
            owner_start_time,
            native_start: true,
        };
        write_session_pid(&session, &record).unwrap();
        assert!(browser_listener_auth_for_close(&record, &session).is_none(),
            "a live previous app must protect its daemon");
        prior_app.kill().unwrap();
        prior_app.wait().unwrap();
        assert_eq!(browser_listener_auth_for_close(&record, &session), Some(BrowserListenerAuth::Legacy),
            "{}", legacy_close_diagnostics(&record, &session));

        let (result, status) = std::thread::scope(|scope| {
            let reclaim = scope.spawn(|| stop_previous_browser_daemon_before_stream(
                &session, daemon_binary.to_str().unwrap()));
            let started = Instant::now();
            let status = loop {
                if let Some(status) = daemon.try_wait().unwrap() { break Some(status); }
                if started.elapsed() >= Duration::from_secs(5) { break None; }
                std::thread::sleep(Duration::from_millis(10));
            };
            (reclaim.join().unwrap(), status)
        });
        if status.is_none() {
            let _ = daemon.kill();
            let _ = daemon.wait();
        }
        let mut stderr = String::new();
        daemon.stderr.take().unwrap().read_to_string(&mut stderr).unwrap();
        assert!(status.as_ref().is_some_and(std::process::ExitStatus::success),
            "legacy fixture did not exit after close: {status:?}: {stderr}");
        assert!(result.is_ok(), "legacy daemon could not be reclaimed: {result:?}");
        assert!(!dir.join(format!("{session}.pid")).exists());
        assert!(!dir.join(format!("{session}.stream")).exists());
        assert!(!socket.exists());
        assert!(!session_pid_path(&session).unwrap().exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_failed_open_daemon_fixture() {
        use std::io::{BufRead, Write};
        use std::os::unix::net::UnixListener;

        let Ok(session) = std::env::var("CODEMUX_TEST_FAILED_OPEN_SESSION") else { return };
        let release = std::env::var("CODEMUX_TEST_FAILED_OPEN_RELEASE").unwrap();
        let dir = run_dir_for_session(&session).unwrap();
        let started = Instant::now();
        while !std::path::Path::new(&release).exists() {
            assert!(started.elapsed() < Duration::from_secs(3), "fixture was never released");
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(750));
        std::fs::write(dir.join(format!("{session}.pid")), std::process::id().to_string()).unwrap();
        std::fs::write(dir.join(format!("{session}.stream")), "43210").unwrap();
        let listener = UnixListener::bind(dir.join(format!("{session}.sock"))).unwrap();
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut line = String::new();
        std::io::BufReader::new(&stream).read_line(&mut line).unwrap();
        let request: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(request["action"], "close");
        assert_eq!(request["codemuxToken"], std::env::var("CODEMUX_BROWSER_SECRET").unwrap());
        stream.write_all(b"{\"success\":true}\n").unwrap();
        std::process::exit(0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn failed_mac_open_closes_its_late_published_daemon() {
        use std::io::Read;
        use std::os::unix::ffi::OsStrExt;

        let session = format!("browser-mac-late-{}", uuid::Uuid::new_v4().simple());
        let attempt = uuid::Uuid::new_v4().simple().to_string();
        let executable = std::env::current_exe().unwrap();
        let temp = tempfile::tempdir_in(executable.parent().unwrap()).unwrap();
        let daemon_binary = temp.path().join("agent-browser");
        let release = temp.path().join("release");
        std::fs::hard_link(executable, &daemon_binary).unwrap();
        let mut daemon = std::process::Command::new(&daemon_binary)
            .args(["--exact", "agent_browser::tests::macos_failed_open_daemon_fixture", "--nocapture"])
            .env("CODEMUX_TEST_FAILED_OPEN_SESSION", &session)
            .env("CODEMUX_TEST_FAILED_OPEN_RELEASE", &release)
            .env("CODEMUX_BROWSER_OWNER", browser_owner_token())
            .env("CODEMUX_BROWSER_SECRET", hex_token(&browser_listener_token_bytes(&session)))
            .env("CODEMUX_BROWSER_SESSION", &session)
            .env("CODEMUX_BROWSER_OPEN_ATTEMPT", &attempt)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn().unwrap();
        let started = Instant::now();
        while browser_process_start(daemon.id(), &session, browser_owner_token()).is_none() {
            assert!(started.elapsed() < Duration::from_secs(3), "fixture daemon did not start");
            std::thread::sleep(Duration::from_millis(25));
        }
        let dir = run_dir_for_session(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        let stream_path = dir.join(format!("{session}.stream"));
        let socket_path = dir.join(format!("{session}.sock"));
        assert!(!pid_path.exists(), "fixture published its PID before rollback");

        std::fs::write(&release, b"go").unwrap();
        // Unlike a detached daemon, this fixture is our direct child. Reap it
        // while rollback waits for process exit, so macOS can confirm exit
        // before the inode-guarded cleanup runs.
        let status = std::thread::scope(|scope| {
            let rollback = scope.spawn(|| rollback_failed_unix_stream_open(&session, None, &attempt));
            let started = Instant::now();
            let status = loop {
                if let Some(status) = daemon.try_wait().unwrap() { break Some(status); }
                if started.elapsed() >= Duration::from_secs(3) { break None; }
                std::thread::sleep(Duration::from_millis(10));
            };
            if status.is_none() {
                let _ = daemon.kill();
                let _ = daemon.wait();
            }
            rollback.join().unwrap();
            status
        });
        let mut child_stderr = String::new();
        daemon.stderr.take().unwrap().read_to_string(&mut child_stderr).unwrap();
        assert!(status.as_ref().is_some_and(|status| status.success()),
            "failed macOS open did not close its late daemon (status: {status:?}, socket: {} bytes at {}): {child_stderr}",
            socket_path.as_os_str().as_bytes().len(), socket_path.display());
        assert!(!pid_path.exists(),
            "close left the old daemon PID file (status: {status:?}, socket: {} bytes at {}): {child_stderr}",
            socket_path.as_os_str().as_bytes().len(), socket_path.display());
        assert!(!stream_path.exists(), "close left the old stream file");
        assert!(!socket_path.exists(), "close left the old control socket");
        assert!(!session_pid_path(&session).unwrap().exists(), "close left the old Codemux record");
        assert!(!failed_stream_attempts().lock().unwrap().get(&session)
            .is_some_and(|attempts| attempts.contains(&attempt)));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_shutdown_rejects_a_replaced_control_endpoint() {
        use std::io::Read;
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;

        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        struct RuntimeFiles([PathBuf; 2]);
        impl Drop for RuntimeFiles {
            fn drop(&mut self) {
                for path in &self.0 {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        let session = format!("browser-replaced-close-{}", uuid::Uuid::new_v4().simple());
        let (temp, daemon, record) = browser_identity_fixture(&session, browser_owner_token());
        let mut daemon = ChildGuard(daemon);
        let dir = run_dir_for_session(&session).unwrap();
        let pid_path = dir.join(format!("{session}.pid"));
        let socket_path = dir.join(format!("{session}.sock"));
        let _runtime_files = RuntimeFiles([pid_path.clone(), socket_path.clone()]);
        std::fs::write(&pid_path, record.pid.to_string()).unwrap();
        let replacement = UnixListener::bind(&socket_path).unwrap();

        // The old CLI would resolve the replaced socket after validating the
        // daemon. A marker also catches attempts to invoke that CLI at all.
        let marker = temp.path().join("close-called");
        let cli = temp.path().join("agent-browser-close-marker");
        std::fs::write(&cli, format!("#!/bin/sh\nprintf called > {}\n", shell_quote(marker.to_str().unwrap()))).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
        stop_owned_browser_daemon(&session, &record, cli.to_str().unwrap());

        assert!(!marker.exists(), "shutdown must not resolve the endpoint through the CLI");
        replacement.set_nonblocking(true).unwrap();
        let started = Instant::now();
        let mut connections = 0;
        loop {
            match replacement.accept() {
                Ok((mut connection, _)) => {
                    connection.set_nonblocking(false).unwrap();
                    connection.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
                    let mut request = Vec::new();
                    connection.read_to_end(&mut request).unwrap();
                    assert!(request.is_empty(), "replacement peer must not receive close");
                    connections += 1;
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock
                    && connections == 0 && started.elapsed() < Duration::from_secs(2) =>
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(error) => panic!("verified close did not inspect the replacement endpoint: {error}"),
            }
        }
        assert!(connections > 0, "shutdown must inspect the connected peer");
        assert!(daemon.0.try_wait().unwrap().is_some(), "verified daemon must stop through its pidfd");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_close_retires_files_only_after_the_captured_process_exits() {
        let session = format!("browser-close-pidfd-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, record) = browser_identity_fixture(&session, browser_owner_token());
        let pidfd = verified_browser_pidfd(&record, &session).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let files = closed_browser_file_fixture(dir.path(), &session, &record, true);
        let record_path = session_pid_path_in(dir.path(), &session).unwrap();

        assert!(!linux_browser_pidfd_exited(&pidfd));
        finish_closed_linux_browser_files(dir.path(), &session, &record, &files, &pidfd);
        assert!(dir.path().join(format!("{session}.pid")).exists());
        assert!(record_path.exists());

        daemon.kill().unwrap();
        daemon.wait().unwrap();
        assert!(linux_browser_pidfd_exited(&pidfd));
        finish_closed_linux_browser_files(dir.path(), &session, &record, &files, &pidfd);
        assert!(!dir.path().join(format!("{session}.pid")).exists());
        assert!(!record_path.exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_close_keeps_the_owner_record_while_a_stale_pid_remains() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let current = root.join(BROWSER_DAEMON_DIR);
        std::fs::create_dir(&current).unwrap();
        let roots = [root.to_path_buf()];
        let session = "agent-browser-collision";
        let pid_path = current.join(format!("{session}.pid"));
        assert!(linux_browser_close_namespaces_clear_in(session, &roots));
        std::fs::write(&pid_path, "12345").unwrap();
        assert!(!linux_browser_close_namespaces_clear_in(session, &roots));
        std::fs::remove_file(&pid_path).unwrap();
        assert!(linux_browser_close_namespaces_clear_in(session, &roots));

        let foreign_record = root.join(format!("{session}.pid"));
        let record = test_browser_record(12345, 1, browser_owner_token().to_owned());
        write_browser_pid_record(&foreign_record, &record).unwrap();
        assert!(linux_browser_close_namespaces_clear_in(session, &roots));
        std::fs::write(&foreign_record, "12345").unwrap();
        assert!(linux_browser_close_namespaces_clear_in(session, &roots));
        let own_record = session_pid_path_in(root, session).unwrap();
        write_browser_pid_record(&own_record, &record).unwrap();
        assert!(!linux_browser_close_namespaces_clear_in(session, &roots));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_close_skips_impossible_long_socket_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("a".repeat(95));
        std::fs::create_dir(&root).unwrap();
        let session = "browser-long-control-path";
        assert!(!browser_socket_path_fits(&root, session));
        std::fs::write(root.join(format!("{session}.pid")), "12345").unwrap();
        assert!(linux_browser_close_namespaces_clear_in(session, &[root]));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pidfd_signal_stays_bound_to_the_verified_browser_process() {
        let session = format!("browser-pidfd-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, record) = browser_identity_fixture(&session, browser_owner_token());
        let pidfd = verified_browser_pidfd(&record, &session).expect("verified daemon has a pidfd");
        let stale = BrowserPidRecord { start_time: record.start_time + 1, ..record.clone() };
        assert!(verified_browser_pidfd(&stale, &session).is_none());
        assert!(daemon.try_wait().unwrap().is_none());

        daemon.kill().unwrap();
        daemon.wait().unwrap();
        let error = signal_browser_pidfd(&pidfd, libc::SIGKILL).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::ESRCH));
    }

    #[cfg(unix)]
    #[test]
    fn foreign_daemon_survives_stream_start_and_failed_open() {
        let session = format!("browser-foreign-open-{}", uuid::Uuid::new_v4().simple());
        let token = uuid::Uuid::new_v4().simple().to_string();
        let (temp, mut child, record) = browser_identity_fixture(&session, &token);
        let daemon_pid_path = run_dir_for_session(&session)
            .unwrap()
            .join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, child.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();

        let start = stop_previous_browser_daemon_before_stream(&session, temp.path().join("agent-browser").to_str().unwrap());
        assert!(start.as_ref().is_err_and(|error| error.contains("another running or unverified app instance")), "{start:?}");
        rollback_failed_unix_open(&session, None);
        let still_running = child.try_wait().unwrap().is_none();

        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
        assert!(still_running, "failed open stopped another process's daemon");
    }

    #[cfg(unix)]
    #[test]
    fn pane_shutdown_does_not_stop_a_live_foreign_owner() {
        let session = format!("browser-foreign-close-{}", uuid::Uuid::new_v4().simple());
        let token = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut daemon, mut record) = browser_identity_fixture(&session, &token);
        let daemon_pid_path = run_dir_for_session(&session)
            .unwrap()
            .join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();

        let mut owner = std::process::Command::new(which::which("sleep").unwrap())
            .arg("30")
            .spawn()
            .unwrap();
        record.owner_pid = owner.id();
        let started = Instant::now();
        record.owner_start_time = loop {
            if let Some(start_time) = process_start_time(owner.id()) {
                break start_time;
            }
            assert!(started.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(25));
        };
        write_session_pid(&session, &record).unwrap();
        assert!(!previous_app_has_exited(&record));
        // A locally recorded PID does not authorize this pane to close a
        // daemon that still belongs to another app instance.
        assert!(shutdown_record_owned_by_this_app(&session, Some(daemon.id())).is_none());
        assert!(daemon.try_wait().unwrap().is_none(), "pane shutdown targeted the foreign daemon");

        let _ = daemon.kill();
        let _ = daemon.wait();
        let _ = owner.kill();
        let _ = owner.wait();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn daemon_from_an_exited_app_can_be_reclaimed() {
        let session = format!("browser-dead-owner-{}", uuid::Uuid::new_v4().simple());
        let token = uuid::Uuid::new_v4().simple().to_string();
        let (temp, mut daemon, mut record) = browser_identity_fixture(&session, &token);
        let daemon_pid_path = run_dir_for_session(&session)
            .unwrap()
            .join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();

        let mut prior_app = std::process::Command::new(which::which("sleep").unwrap())
            .arg("30")
            .spawn()
            .unwrap();
        record.owner_pid = prior_app.id();
        let started = Instant::now();
        record.owner_start_time = loop {
            if let Some(start_time) = process_start_time(prior_app.id()) {
                break start_time;
            }
            assert!(started.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(25));
        };
        write_session_pid(&session, &record).unwrap();
        assert!(!previous_app_has_exited(&record));
        prior_app.kill().unwrap();
        prior_app.wait().unwrap();
        assert!(previous_app_has_exited(&record));

        let reaper = std::thread::spawn(move || {
            let start = Instant::now();
            loop {
                if daemon.try_wait().unwrap().is_some() {
                    return true;
                }
                if start.elapsed() >= Duration::from_secs(5) {
                    let _ = daemon.kill();
                    let _ = daemon.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        });
        let reclaimed = stop_previous_browser_daemon_before_stream(
            &session,
            temp.path().join("agent-browser").to_str().unwrap(),
        );
        let stopped = reaper.join().unwrap();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
        assert!(reclaimed.is_ok(), "{reclaimed:?}");
        assert!(stopped, "daemon survived reclaim from an exited app");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn failed_first_command_tracks_daemon_for_app_exit_cleanup() {
        let session = format!("browser-failed-command-{}", uuid::Uuid::new_v4().simple());
        let (temp, mut child, record) = browser_identity_fixture(&session, browser_owner_token());
        let daemon_pid_path = run_dir_for_session(&session)
            .unwrap()
            .join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, child.id().to_string()).unwrap();

        let mut failed = std::process::Command::new("sh");
        failed.args(["-c", "exit 7"]);
        let output = output_capture_and_track_browser_daemon(failed, Duration::from_secs(2), &session).unwrap();
        assert!(!output.status.success());
        let tracked_path = session_pid_path(&session).unwrap();
        assert_eq!(read_browser_pid_record(&tracked_path).unwrap().pid, record.pid);

        std::fs::remove_file(&tracked_path).unwrap();
        let mut timed_out = std::process::Command::new("sh");
        timed_out.args(["-c", "sleep 30"]);
        assert!(output_capture_and_track_browser_daemon(timed_out, Duration::from_millis(100), &session).is_err());
        assert_eq!(read_browser_pid_record(&tracked_path).unwrap().pid, record.pid);

        let cleanup_record = session_pid_path_in(temp.path(), &session).unwrap();
        std::fs::copy(&tracked_path, &cleanup_record).unwrap();
        kill_owned_browser_daemons_in(temp.path());
        let start = Instant::now();
        let exited = loop {
            if child.try_wait().unwrap().is_some() {
                break true;
            }
            if start.elapsed() >= Duration::from_secs(3) {
                break false;
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        if !exited {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
        assert!(exited, "app exit cleanup missed the failed command's daemon");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failed_first_json_command_daemon_cannot_satisfy_stream_fast_path() {
        let session = format!("browser-unready-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, _record) = browser_identity_fixture(&session, browser_owner_token());
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();

        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        assert!(!manager.note_action_start(&session, "get_styles").await);
        // JSON error output is still returned to the caller, but its failed
        // process status cannot establish that a browser attached.
        assert!(browser_action_has_usable_output(false, r#"{"error":"browser launch failed"}"#));
        let result = Ok((BrowserAutomationResult {
            request_id: "failed-json".into(),
            browser_id: session.clone(),
            data: serde_json::json!({"error": "browser launch failed"}),
            message: None,
        }, BrowserActionOutcome::Failed));
        manager.reconcile_action_result(&session, &session, "get_styles", &result).await;
        assert!(result.is_ok());
        let sessions = manager.sessions.lock().await;
        let tracked = sessions.get(&session).unwrap();
        assert!(tracked.running);
        assert_eq!(tracked.pid, Some(daemon.id()));
        assert!(!stream_can_reuse_browser(tracked));
        drop(sessions);

        let _ = daemon.kill();
        let _ = daemon.wait();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn failed_first_command_without_daemon_releases_provisional_port_for_pane_retry() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-no-daemon-{}", uuid::Uuid::new_v4().simple());
        let first_port = manager.allocate_port(&session).await.unwrap();
        let was_running = manager.note_action_start(&session, "open").await;
        assert!(!was_running);
        let result = Err(BrowserActionFailure::after_launch("browser launch failed".into()));
        manager.reconcile_action_attempt(&session, &session, "open", was_running, false, &result).await;

        assert!(manager.get_port(&session).await.is_none());
        let retry_port = manager.allocate_port(&session).await.unwrap();
        assert_ne!(retry_port, first_port);
        assert!(!manager.note_action_start(&session, "open").await);
    }

    #[test]
    fn confirmation_response_does_not_complete_a_browser_action() {
        assert!(!browser_action_completed(true, "Confirmation required:\n  Navigate to example.com\n  Run: agent-browser confirm c1\n  Or:  agent-browser deny c1\n"));
        let policy_reply = "Confirmation required:\n  navigation: example.com\n  Run: agent-browser confirm \n  Or:  agent-browser deny \n";
        assert_eq!(browser_action_outcome(true, policy_reply), BrowserActionOutcome::ConfirmationPending);
        assert!(!browser_action_completed(
            true,
            r#"{"id":"c1","success":true,"data":{"confirmation_required":true}}"#,
        ));
        assert!(!browser_action_completed(
            true,
            r#"{"id":"c1","success":true,"data":{"result":{"data":{"confirmation_required":true}}}}"#,
        ));
        assert!(!browser_action_completed(true, r#"{"success":false,"data":{"error":"denied"}}"#));
        assert!(!browser_action_completed(true, r#"{"success":true,"data":{"confirmation_required":true}}"#));
        assert!(browser_action_completed(true, r#"{"success":true,"data":{"url":"about:blank"}}"#));
        assert!(browser_action_completed(true, "✓ Confirmation required: a page title\n  https://example.com\n"));
        assert!(browser_action_completed(true, "✓ Page title\n  https://example.com/Confirmation required:\n"));
    }

    #[test]
    fn confirmation_details_and_replay_result_must_be_structured() {
        let pending = r#"{"success":true,"data":{"confirmation_required":true,"confirmation_id":"c_123","description":"Open example.com"}}"#;
        assert_eq!(browser_confirmation_details(pending), Some(BrowserConfirmationDetails {
            id: Some("c_123".into()),
            description: "Open example.com".into(),
        }));
        assert_eq!(browser_confirmation_details(
            r#"{"success":true,"data":{"confirmation_required":true,"confirmation_id":"bad id","description":"Open example.com"}}"#,
        ).unwrap().id, None);
        assert_eq!(browser_confirmation_response(
            &serde_json::json!({"success":true,"data":{"confirmed":true,"result":{"success":true,"data":{"url":"about:blank"}}}}),
            true,
        ), Some(BrowserConfirmationResponse::Resolved));
        assert_eq!(browser_confirmation_response(
            &serde_json::json!({"success":true,"data":{"confirmed":true,"result":{"success":true,"data":{"closed":true}}}}),
            true,
        ), Some(BrowserConfirmationResponse::ResolvedClosed));
        assert_eq!(browser_confirmation_response(
            &serde_json::json!({"success":true,"data":{"confirmed":true,"result":{"success":false,"error":"navigation failed"}}}),
            true,
        ), Some(BrowserConfirmationResponse::ConsumedFailure("navigation failed".into())));
        assert_eq!(browser_confirmation_output(
            br#"{"success":true,"data":{"confirmed":true,"result":{"success":false,"error":"navigation failed"}}}"#,
            false,
            true,
        ), Ok(BrowserConfirmationResponse::ConsumedFailure("navigation failed".into())));
        assert_eq!(browser_confirmation_response(
            &serde_json::json!({"success":true,"data":{"confirmed":true,"result":{"success":true,"data":{"confirmation_required":true,"confirmation_id":"c_456","description":"Approve plugin action"}}}}),
            true,
        ), Some(BrowserConfirmationResponse::FollowUp(BrowserConfirmationDetails {
            id: Some("c_456".into()),
            description: "Approve plugin action".into(),
        })));
        assert_eq!(browser_confirmation_response(
            &serde_json::json!({"success":true,"data":{"confirmed":true,"result":{"success":true,"data":{"confirmation_required":true}}}}),
            true,
        ), Some(BrowserConfirmationResponse::FollowUp(BrowserConfirmationDetails {
            id: None,
            description: "Browser action requires confirmation".into(),
        })));
        assert_eq!(browser_confirmation_response(
            &serde_json::json!({"success":true,"data":{"denied":true}}),
            false,
        ), Some(BrowserConfirmationResponse::Resolved));
        assert_eq!(browser_confirmation_response(
            &serde_json::json!({"success":false,"error":"No pending confirmation"}),
            false,
        ), None);
    }

    #[tokio::test]
    async fn plain_snapshot_confirmation_keeps_an_actionable_host_prompt() {
        let manager = AgentBrowserManager::new();
        let session = format!("snapshot-confirm-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let stdout = "Confirmation required:\n  Approve snapshot\n  Run: agent-browser confirm snapshot_1\n  Or:  agent-browser deny snapshot_1\n";
        let result = Ok((BrowserAutomationResult {
            request_id: make_request_id(),
            browser_id: session.clone(),
            data: serde_json::json!({"tree": stdout}),
            message: None,
        }, BrowserActionOutcome::ConfirmationPending));
        manager.reconcile_action_result(&session, &session, "snapshot", &result).await;
        let pending = manager.pending_confirmation(&session).await.unwrap().unwrap();
        assert!(pending.id.as_deref().is_some_and(|id| id.starts_with("p_")));
        assert_eq!(pending.description, "Approve snapshot");
        assert_eq!(manager.sessions.lock().await.get(&session).unwrap()
            .pending_confirmation.as_ref().unwrap().upstream_id.as_deref(), Some("snapshot_1"));
    }

    #[cfg(unix)]
    #[test]
    fn empty_snapshot_dom_fallback_preserves_pending_eval_prompt() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("agent-browser");
        let calls = temp.path().join("calls");
        std::fs::write(&launcher, format!(
            "#!/bin/sh\nprintf '%s\\n' \"$1\" >> {}\ncase \"$1\" in\n  snapshot) printf '%s\\n' '(no interactive elements)' ;;\n  eval) printf '%s\\n' 'Confirmation required:' '  Approve DOM snapshot' '  Run: agent-browser confirm dom_1' '  Or:  agent-browser deny dom_1' ;;\n  *) exit 1 ;;\nesac\n",
            shell_quote(calls.to_str().unwrap()),
        )).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();

        let session = format!("snapshot-dom-{}", uuid::Uuid::new_v4().simple());
        let (result, outcome) = execute_agent_browser_action_with_binary(
            &session, "snapshot", serde_json::json!({}), 9223, None,
            launcher.to_str().unwrap().to_owned(),
        ).unwrap_or_else(|failure| panic!("{}", failure.message));
        assert_eq!(std::fs::read_to_string(calls).unwrap(), "snapshot\neval\n");
        assert_eq!(outcome, BrowserActionOutcome::ConfirmationPending);
        assert_eq!(browser_result_confirmation_details(&result), Some(BrowserConfirmationDetails {
            id: Some("dom_1".into()),
            description: "Approve DOM snapshot".into(),
        }));
    }

    #[tokio::test]
    async fn screenshot_policy_confirmation_keeps_an_actionable_host_prompt() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-confirm-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let stdout = "Confirmation required:\n  Approve screenshot\n  Run: agent-browser confirm screenshot_1\n  Or:  agent-browser deny screenshot_1\n";
        assert!(manager.reconcile_screenshot_confirmation(&session, &session, stdout, true)
            .await.unwrap().is_some());
        let pending = manager.pending_confirmation(&session).await.unwrap().unwrap();
        assert!(pending.id.as_deref().is_some_and(|id| id.starts_with("p_")));
        assert_eq!(pending.description, "Approve screenshot");
        let sessions = manager.sessions.lock().await;
        let stream = sessions.get(&session).unwrap();
        assert!(!stream.browser_ready && stream.confirmation_pending);
        assert_eq!(stream.pending_confirmation.as_ref().unwrap().upstream_id.as_deref(), Some("screenshot_1"));
    }

    #[tokio::test]
    async fn screenshot_caller_timeout_keeps_daemon_confirmation_blocked() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-timeout-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("capture_1".into()), description: "Approve screenshot".into(),
        }, Some(record.clone()));
        let host_id = pending.details.id.clone();
        let daemon_expiry = pending.expires_at;
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.browser_ready = false;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }

        // The initial capture used nearly all of the caller's 95-second
        // budget, but the daemon's 60-second confirmation has just begun.
        let started_at = Instant::now() - (SCREENSHOT_TOTAL_TIMEOUT - Duration::from_millis(300));
        let wait = manager.register_pending_screenshot(
            &session, "slow-capture".into(), started_at, Duration::from_millis(20),
        ).await.unwrap();
        assert!(manager.await_pending_screenshot(&session, wait, started_at).await.unwrap_err()
            .contains("Timed out waiting"));
        manager.clear_expired_confirmation(&session).await;
        let prompt = manager.pending_confirmation(&session).await.unwrap().unwrap();
        assert_eq!(prompt.id, host_id);
        let sessions = manager.sessions.lock().await;
        let entry = sessions.get(&session).unwrap();
        assert!(entry.confirmation_pending);
        assert_eq!(entry.pending_confirmation.as_ref().unwrap().expires_at, daemon_expiry);
        assert!(entry.pending_screenshot.is_none());
        drop(sessions);
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()), Some(&record));
        assert!(manager.spawn_locked(&session).await.unwrap_err().contains("outcome is uncertain"));

        let resolved = manager.respond_confirmation_locked_with(&session, host_id.as_deref().unwrap(), false,
            move |_, _, _, _, _| Ok((record, BrowserConfirmationResponse::Resolved)),
        ).await.unwrap();
        assert!(resolved.is_none());
        assert!(manager.confirmation_recovery_required.lock().unwrap().get(&session).is_none());
    }

    #[tokio::test]
    async fn slow_capture_advertises_only_its_safe_approval_window() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-public-expiry-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let record = test_browser_record(std::process::id(), process_start_time(std::process::id()).unwrap(),
            browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("capture_1".into()), description: "Approve screenshot".into(),
        }, Some(record));
        let internal_expiry = pending.expires_at;
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        let started_at = Instant::now() - (SCREENSHOT_TOTAL_TIMEOUT - Duration::from_secs(3));
        let _wait = manager.register_pending_screenshot(
            &session, "slow-capture".into(), started_at, Duration::from_secs(1),
        ).await.unwrap();
        let public = manager.pending_confirmation(&session).await.unwrap().unwrap();
        let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .unwrap().as_millis() as u64;
        assert!(public.expires_at_ms <= now_ms + 2_100,
            "approval must stop before replay consumes the remaining caller time");
        assert_eq!(manager.sessions.lock().await.get(&session).unwrap()
            .pending_confirmation.as_ref().unwrap().expires_at, internal_expiry);
    }

    #[tokio::test]
    async fn canceled_screenshot_caller_poll_expires_approval_but_keeps_deny() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-cancel-poll-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let record = test_browser_record(std::process::id(), process_start_time(std::process::id()).unwrap(),
            browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("capture_1".into()), description: "Approve screenshot".into(),
        }, Some(record.clone()));
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        let wait = manager.register_pending_screenshot(
            &session, "cancelled-capture".into(), Instant::now(), Duration::from_secs(1),
        ).await.unwrap();
        drop(wait.reply);
        let public = manager.pending_confirmation(&session).await.unwrap().unwrap();
        let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .unwrap().as_millis() as u64;
        assert!(public.expires_at_ms <= now_ms);
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        assert!(manager.sessions.lock().await.get(&session).unwrap().pending_screenshot.is_none());
        let id = public.id.unwrap();
        assert!(manager.respond_confirmation_locked_with(&session, &id, true,
            |_, _, _, _, _| unreachable!("cancelled capture cannot approve"),
        ).await.unwrap_err().contains("caller ended"));
        assert!(manager.respond_confirmation_locked_with(&session, &id, false,
            move |_, _, _, _, _| Ok((record, BrowserConfirmationResponse::Resolved)),
        ).await.unwrap().is_none());
        assert!(!manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
    }

    #[tokio::test]
    async fn screenshot_prompt_poll_expiry_keeps_daemon_blocked_before_caller_timeout() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-prompt-expiry-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("capture_1".into()), description: "Approve screenshot".into(),
        }, Some(record.clone()));
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.browser_ready = false;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        let started_at = Instant::now();
        let wait = manager.register_pending_screenshot(
            &session, "capture-before-prompt-expiry".into(), started_at, Duration::from_millis(20),
        ).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            sessions.get_mut(&session).unwrap().pending_confirmation.as_mut().unwrap().expires_at =
                Instant::now() - Duration::from_millis(1);
        }

        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
        assert!(wait.reply.await.unwrap().unwrap_err().contains("approval expired"));
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()), Some(&record));
        assert!(manager.get_screenshot_locked(&session, started_at).await.unwrap_err()
            .contains("outcome is uncertain"));
    }

    #[tokio::test]
    async fn late_screenshot_approval_never_dispatches_or_replays_on_second_click() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-late-approval-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("capture_1".into()), description: "Approve screenshot".into(),
        }, Some(record.clone()));
        let host_id = pending.details.id.clone().unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.browser_ready = false;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        let started_at = Instant::now() - (SCREENSHOT_TOTAL_TIMEOUT - Duration::from_millis(300));
        let wait = manager.register_pending_screenshot(
            &session, "late-approval".into(), started_at, Duration::from_millis(100),
        ).await.unwrap();
        tokio::time::sleep(Duration::from_millis(220)).await;
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let first_calls = calls.clone();
        let error = manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_, _, _, _, _| {
                first_calls.fetch_add(1, Ordering::SeqCst);
                unreachable!("late screenshot approval must not reach the daemon")
            },
        ).await.unwrap_err();
        assert!(error.contains("exceeded the request deadline"), "{error}");
        assert!(wait.reply.await.unwrap().unwrap_err().contains("exceeded the request deadline"));
        let second_calls = calls.clone();
        assert!(manager.respond_confirmation_locked_with(&session, &host_id, true,
            move |_, _, _, _, _| {
                second_calls.fetch_add(1, Ordering::SeqCst);
                unreachable!("second approval must not reach the daemon")
            },
        ).await.unwrap_err().contains("caller ended"));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id.as_deref(), Some(host_id.as_str()));
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()), Some(&record));

        assert!(manager.respond_confirmation_locked_with(&session, &host_id, false,
            move |_, _, _, _, _| Ok((record, BrowserConfirmationResponse::Resolved)),
        ).await.unwrap().is_none());
        assert!(manager.confirmation_recovery_required.lock().unwrap().get(&session).is_none());
    }

    #[tokio::test]
    async fn slow_screenshot_capture_without_replay_budget_keeps_daemon_confirmation_blocked() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-no-budget-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("capture_1".into()), description: "Approve screenshot".into(),
        }, Some(record.clone()));
        let host_id = pending.details.id.clone();
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.browser_ready = false;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }

        let started_at = Instant::now() - (SCREENSHOT_TOTAL_TIMEOUT - Duration::from_millis(50));
        assert!(manager.register_pending_screenshot(
            &session, "slow-capture".into(), started_at, screenshot_replay_budget(),
        ).await.unwrap_err().contains("exceeded the request deadline"));
        let public = manager.pending_confirmation(&session).await.unwrap().unwrap();
        assert_eq!(public.id, host_id);
        let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .unwrap().as_millis() as u64;
        assert!(public.expires_at_ms <= now_ms);
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()), Some(&record));
        assert!(manager.spawn_locked(&session).await.unwrap_err().contains("outcome is uncertain"));
    }

    #[tokio::test]
    async fn screenshot_follow_up_after_caller_budget_keeps_daemon_confirmation_blocked() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-follow-up-timeout-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("capture_1".into()), description: "Approve screenshot".into(),
        }, Some(record.clone()));
        let first_id = pending.details.id.clone().unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.browser_ready = false;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        let started_at = Instant::now() - (SCREENSHOT_TOTAL_TIMEOUT - Duration::from_millis(300));
        let wait = manager.register_pending_screenshot(
            &session, "follow-up-capture".into(), started_at, Duration::from_millis(20),
        ).await.unwrap();

        let next = manager.respond_confirmation_locked_with(&session, &first_id, true,
            move |_, _, _, _, _| {
                std::thread::sleep(Duration::from_millis(320));
                Ok((record.clone(), BrowserConfirmationResponse::FollowUp(
                    BrowserConfirmationDetails { id: Some("capture_2".into()), description: "Approve another step".into() },
                )))
            },
        ).await.unwrap().unwrap();
        assert_ne!(next.id.as_deref(), Some(first_id.as_str()));
        let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .unwrap().as_millis() as u64;
        assert!(next.expires_at_ms <= now_ms, "follow-up must be deny-only in the immediate response");
        assert!(wait.reply.await.unwrap().unwrap_err().contains("exceeded the request deadline"));
        let stored = manager.pending_confirmation(&session).await.unwrap().unwrap();
        assert_eq!(stored.id, next.id);
        assert_eq!(stored.expires_at_ms, next.expires_at_ms);
        assert!(manager.sessions.lock().await.get(&session).unwrap().confirmation_pending);
        assert!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()).is_some());
        assert!(manager.spawn_locked(&session).await.unwrap_err().contains("outcome is uncertain"));
        let next_id = next.id.unwrap();
        assert!(manager.respond_confirmation_locked_with(&session, &next_id, true,
            |_, _, _, _, _| unreachable!("deny-only follow-up cannot approve"),
        ).await.unwrap_err().contains("caller ended"));
        let record = manager.confirmation_recovery_required.lock().unwrap()
            .get(&session).unwrap().daemon.clone().unwrap();
        assert!(manager.respond_confirmation_locked_with(&session, &next_id, false,
            move |_, _, _, _, _| Ok((record, BrowserConfirmationResponse::Resolved)),
        ).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn screenshot_timeout_during_decision_keeps_follow_up_non_approvable() {
        let manager = AgentBrowserManager::new();
        let session = format!("screenshot-inflight-timeout-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("capture_1".into()), description: "Approve screenshot".into(),
        }, Some(record.clone()));
        let first_id = pending.details.id.clone().unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.browser_ready = false;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        let started_at = Instant::now() - (SCREENSHOT_TOTAL_TIMEOUT - Duration::from_millis(700));
        let wait = manager.register_pending_screenshot(
            &session, "inflight-capture".into(), started_at, Duration::from_millis(20),
        ).await.unwrap();
        let waiter = tokio::spawn({
            let manager = manager.clone();
            let session = session.clone();
            async move { manager.await_pending_screenshot(&session, wait, started_at).await }
        });
        let next = manager.respond_confirmation_locked_with(&session, &first_id, true,
            move |_, _, _, _, _| {
                std::thread::sleep(Duration::from_millis(800));
                Ok((record, BrowserConfirmationResponse::FollowUp(BrowserConfirmationDetails {
                    id: Some("capture_2".into()), description: "Approve another step".into(),
                })))
            },
        ).await.unwrap().unwrap();
        assert!(waiter.await.unwrap().unwrap_err().contains("Timed out waiting"));
        let next_id = next.id.unwrap();
        assert!(manager.respond_confirmation_locked_with(&session, &next_id, true,
            |_, _, _, _, _| unreachable!("expired screenshot follow-up must not reach the daemon"),
        ).await.unwrap_err().contains("caller ended"));
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
    }

    #[cfg(unix)]
    fn fake_screenshot_binary(temp: &std::path::Path, reply: &str) -> (PathBuf, PathBuf) {
        use std::os::unix::fs::PermissionsExt;

        let launcher = temp.join("agent-browser");
        let calls = temp.join("calls");
        std::fs::write(&launcher, format!(
            "#!/bin/sh\nprintf '%s\\n' \"$1\" >> {}\nprintf '%s\\n' {}\n",
            shell_quote(calls.to_str().unwrap()), shell_quote(reply),
        )).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700)).unwrap();
        (launcher, calls)
    }

    #[cfg(unix)]
    async fn wait_for_test_screenshot_prompt(manager: &AgentBrowserManager, session: &str) -> String {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(id) = manager.pending_confirmation(session).await.unwrap()
                    .and_then(|pending| pending.id) {
                    return id;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.expect("screenshot did not publish a host prompt")
    }

    #[cfg(unix)]
    async fn wait_for_test_screenshot_registration(manager: &AgentBrowserManager, session: &str) {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if manager.sessions.lock().await.get(session)
                    .is_some_and(|entry| entry.pending_screenshot.is_some()) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.expect("screenshot waiter was not registered after daemon publication");
    }

    #[cfg(unix)]
    async fn approve_test_screenshot(
        manager: &AgentBrowserManager, session: &str, prompt_id: &str,
        record: BrowserPidRecord, image: &std::path::Path,
    ) {
        let response = serde_json::json!({
            "success": true,
            "data": {"confirmed": true, "result": {"success": true, "data": {"path": image.to_string_lossy()}}},
        }).to_string();
        let manager = manager.clone();
        let browser_id = session.to_owned();
        let host_id = prompt_id.to_owned();
        run_detached_browser_lifecycle(browser_id.clone(), async move {
            manager.respond_confirmation_locked_with(&browser_id, &host_id, true,
                move |_, _, _, _, _| {
                    let decision = browser_confirmation_output(response.as_bytes(), true, true)
                        .map_err(BrowserConfirmationFailure::BeforeSend)?;
                    Ok((record, decision))
                },
            ).await
        }).await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn screenshot_capture_waits_for_approved_image_without_second_dispatch() {
        let temp = tempfile::tempdir().unwrap();
        let image = temp.path().join("capture.png");
        let png = b"\x89PNG\r\n\x1a\napproved";
        std::fs::write(&image, png).unwrap();
        let reply = "Confirmation required:\n  Approve screenshot\n  Run: agent-browser confirm capture_1\n  Or:  agent-browser deny capture_1";
        let (launcher, calls) = fake_screenshot_binary(temp.path(), reply);
        let manager = AgentBrowserManager::new();
        let session = format!("capture-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());
        let original = tokio::spawn({
            let manager = manager.clone();
            let session = session.clone();
            async move { manager.get_screenshot(&session).await }
        });
        let prompt_id = wait_for_test_screenshot_prompt(&manager, &session).await;
        assert!(manager.sessions.lock().await.get(&session).unwrap().pending_screenshot.is_none(),
            "the waiter should bind only after the late daemon record appears");
        manager.test_daemon_records.lock().unwrap().insert(session.clone(), record.clone());
        wait_for_test_screenshot_registration(&manager, &session).await;
        assert!(!original.is_finished());
        approve_test_screenshot(&manager, &session, &prompt_id, record, &image).await;
        assert_eq!(original.await.unwrap().unwrap(), format!("data:image/png;base64,{}", base64_encode(png)));
        assert_eq!(std::fs::read_to_string(calls).unwrap(), "screenshot\n");
        assert!(manager.sessions.lock().await.get(&session).unwrap().pending_screenshot.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn automation_screenshot_returns_approved_image_on_original_request() {
        let temp = tempfile::tempdir().unwrap();
        let image = temp.path().join("agent-capture.png");
        let png = b"\x89PNG\r\n\x1a\nagent";
        std::fs::write(&image, png).unwrap();
        let reply = "Confirmation required:\n  Approve agent screenshot\n  Run: agent-browser confirm agent_capture_1\n  Or:  agent-browser deny agent_capture_1";
        let (launcher, calls) = fake_screenshot_binary(temp.path(), reply);
        let manager = AgentBrowserManager::new();
        let session = format!("agent-capture-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        *manager.test_browser_binary.lock().unwrap() = Some(launcher.to_string_lossy().into_owned());
        let original = tokio::spawn({
            let manager = manager.clone();
            let session = session.clone();
            async move { manager.run_command(&session, "screenshot", serde_json::json!({})).await }
        });
        let prompt_id = wait_for_test_screenshot_prompt(&manager, &session).await;
        manager.test_daemon_records.lock().unwrap().insert(session.clone(), record.clone());
        wait_for_test_screenshot_registration(&manager, &session).await;
        assert!(!original.is_finished());
        approve_test_screenshot(&manager, &session, &prompt_id, record, &image).await;
        let completed = original.await.unwrap().unwrap();
        assert_eq!(completed.data["raw"], format!("data:image/png;base64,{}", base64_encode(png)));
        assert_eq!(std::fs::read_to_string(calls).unwrap(), "screenshot\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn screenshot_capture_without_approval_keeps_png_result() {
        let temp = tempfile::tempdir().unwrap();
        let image = temp.path().join("ordinary.png");
        let png = b"\x89PNG\r\n\x1a\nordinary";
        std::fs::write(&image, png).unwrap();
        let (launcher, calls) = fake_screenshot_binary(
            temp.path(), &format!("Screenshot saved to {}", image.display()),
        );
        let session = format!("ordinary-capture-{}", uuid::Uuid::new_v4().simple());
        let (stdout, success) = capture_screenshot_with_binary(
            &session, 9223, launcher.to_str().unwrap(),
        ).unwrap();
        assert!(success);
        let content = screenshot_content_bounded(stdout).await.unwrap();
        assert_eq!(content, format!("data:image/png;base64,{}", base64_encode(png)));
        assert_eq!(std::fs::read_to_string(calls).unwrap(), "screenshot\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn non_screenshot_confirmation_does_not_read_a_returned_fifo_path() {
        use std::os::unix::ffi::OsStrExt;

        let temp = tempfile::tempdir().unwrap();
        let fifo = temp.path().join("blocked.png");
        let name = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        let response = serde_json::json!({
            "success": true,
            "data": {"confirmed": true, "result": {"success": true, "data": {"path": fifo.to_string_lossy()}}},
        }).to_string();
        assert!(matches!(browser_confirmation_output(response.as_bytes(), true, true),
            Ok(BrowserConfirmationResponse::ResolvedPath(_))));

        let manager = AgentBrowserManager::new();
        let session = format!("other-confirm-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let pending = PendingBrowserConfirmation::new(
            BrowserConfirmationDetails { id: Some("other_1".into()), description: "Approve other action".into() },
            Some(record.clone()),
        );
        let prompt_id = pending.details.id.clone().unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        let decision = browser_confirmation_output(response.as_bytes(), true, true).unwrap();
        tokio::time::timeout(Duration::from_secs(2), manager.respond_confirmation_locked_with(
            &session, &prompt_id, true, move |_, _, _, _, _| Ok((record, decision)),
        )).await.expect("non-screenshot confirmation tried to read a FIFO").unwrap();
        assert!(read_confirmed_screenshot(fifo.to_str().unwrap()).is_err());
        assert!(tokio::time::timeout(Duration::from_secs(2), screenshot_content_bounded(
            format!("Screenshot saved to {}", fifo.display()),
        )).await.expect("ordinary capture tried to read a FIFO").is_err());
    }

    #[tokio::test]
    async fn pending_confirmation_blocks_screenshot_direct_input_and_spawn() {
        let (manager, session, _record, host_id) = preset_pending_fixture().await;
        assert!(manager.get_screenshot_locked(&session, Instant::now()).await.unwrap_err().contains("confirmation is pending"));
        assert!(manager.run_direct_input_action(&session, "click_at", serde_json::json!({"x": 1, "y": 1}))
            .await.unwrap_err().contains("confirmation is pending"));
        assert!(manager.run_direct_input_action(&session, "click_os", serde_json::json!({"x": 1, "y": 1}))
            .await.unwrap_err().contains("confirmation is pending"));
        assert!(manager.spawn_locked(&session).await.unwrap_err().contains("confirmation is pending"));
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id.as_deref(), Some(host_id.as_str()));
    }

    #[tokio::test]
    async fn successful_screenshot_path_still_returns_base64_image() {
        let temp = tempfile::tempdir().unwrap();
        let image = temp.path().join("capture.png");
        let png = b"\x89PNG\r\n\x1a\nexample";
        std::fs::write(&image, png).unwrap();
        let output = format!("\x1b[32mScreenshot saved to {}\x1b[0m\n", image.display());
        assert_eq!(screenshot_content_bounded(output.clone()).await.unwrap(),
            format!("data:image/png;base64,{}", base64_encode(png)));
        std::fs::remove_file(&image).unwrap();
        assert!(screenshot_content_bounded(output).await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn automation_confirmation_keeps_its_daemon_for_pane_retry() {
        let session = format!("browser-confirm-action-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, _record) = browser_identity_fixture(&session, browser_owner_token());
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        let policy_reply = "Confirmation required:\n  navigation: example.com\n  Run: agent-browser confirm \n  Or:  agent-browser deny \n";
        let result = Ok((BrowserAutomationResult {
            request_id: "pending-open".into(),
            browser_id: session.clone(),
            data: serde_json::json!({"result": policy_reply}),
            message: None,
        }, browser_action_outcome(true, policy_reply)));

        manager.reconcile_action_result(&session, &session, "open", &result).await;
        let sessions = manager.sessions.lock().await;
        let tracked = sessions.get(&session).unwrap();
        assert!(tracked.running);
        assert!(!tracked.browser_ready);
        assert!(tracked.confirmation_pending);
        assert_eq!(tracked.pid, Some(daemon.id()));
        drop(sessions);

        let retry = manager.reconcile_existing_stream_attachment(
            &session, &session, BrowserAttachment::Unattached,
        ).await;
        assert!(retry.unwrap_err().contains("confirmation is pending"));
        assert!(manager.sessions.lock().await.get(&session).unwrap().confirmation_pending);

        // A temporary failure to read this daemon's PID must not let spawn
        // send another open and overwrite the pending request.
        std::fs::remove_file(&daemon_pid_path).unwrap();
        let uncertain = manager.spawn(&session).await.unwrap_err();
        assert!(uncertain.contains("confirmation is pending"));
        assert!(manager.sessions.lock().await.get(&session).unwrap().confirmation_pending);
        assert!(daemon.try_wait().unwrap().is_none());
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();

        let spawn = manager.spawn(&session).await;
        assert!(spawn.unwrap_err().contains("confirmation is pending"));
        assert!(daemon.try_wait().unwrap().is_none());
        let tracked = manager.sessions.lock().await;
        assert!(tracked.get(&session).unwrap().confirmation_pending);
        assert_eq!(tracked.get(&session).unwrap().pid, Some(daemon.id()));
        drop(tracked);

        daemon.kill().unwrap();
        daemon.wait().unwrap();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failed_confirmation_decision_keeps_pending_request() {
        let session = format!("browser-confirm-failure-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, record) = browser_identity_fixture(&session, browser_owner_token());
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.running = true;
            entry.confirmation_pending = true;
            entry.pid = Some(daemon.id());
            entry.pending_confirmation = Some(PendingBrowserConfirmation::new(
                BrowserConfirmationDetails {
                    id: Some("pending123".into()),
                    description: "Open example.com".into(),
                },
                Some(record),
            ));
        }

        std::fs::remove_file(&daemon_pid_path).unwrap();
        let host_id = manager.pending_confirmation(&session).await.unwrap().unwrap().id.unwrap();
        assert_ne!(host_id, "pending123");
        let error = manager.respond_confirmation(&session, &host_id, true).await.unwrap_err();
        assert!(error.contains("Could not verify the pending browser daemon"), "{error}");
        let sessions = manager.sessions.lock().await;
        let entry = sessions.get(&session).unwrap();
        assert!(entry.confirmation_pending);
        assert_eq!(entry.pending_confirmation.as_ref().unwrap().details.id.as_deref(), Some(host_id.as_str()));
        assert!(!entry.pending_confirmation.as_ref().unwrap().decision_in_flight);
        drop(sessions);

        daemon.kill().unwrap();
        daemon.wait().unwrap();
        clear_session_pid(&session);
    }

    #[tokio::test]
    async fn pending_confirmation_expiry_blocks_the_first_follow_on_command() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-confirm-id-{}", uuid::Uuid::new_v4().simple());
        manager.allocate_port(&session).await.unwrap();
        let record = BrowserPidRecord {
            pid: std::process::id(),
            start_time: 1,
            token: browser_owner_token().into(),
            owner_pid: std::process::id(),
            owner_start_time: 1,
            native_start: true,
        };
        let pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("c_123".into()),
            description: "Open example.com".into(),
        }, Some(record));
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.running = true;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        let host_id = manager.pending_confirmation(&session).await.unwrap().unwrap().id.unwrap();
        assert_ne!(host_id, "c_123");
        let error = manager.respond_confirmation_locked(&session, "other", true).await.unwrap_err();
        assert!(error.contains("no longer matches"));
        assert!(manager.sessions.lock().await.get(&session).unwrap().confirmation_pending);
        {
            let mut sessions = manager.sessions.lock().await;
            sessions.get_mut(&session).unwrap().pending_confirmation.as_mut().unwrap().expires_at = Instant::now() - Duration::from_millis(1);
        }
        assert!(manager.spawn_locked(&session).await.unwrap_err().contains("outcome is uncertain"));
        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
        assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        let sessions = manager.sessions.lock().await;
        let entry = sessions.get(&session).unwrap();
        assert!(!entry.confirmation_pending);
        assert!(entry.pending_confirmation.is_none());
    }

    #[tokio::test]
    async fn prompt_poll_expiry_and_command_admission_share_one_state() {
        for _ in 0.. 16 {
            let manager = AgentBrowserManager::new();
            let session = format!("browser-confirm-race-{}", uuid::Uuid::new_v4().simple());
            manager.allocate_port(&session).await.unwrap();
            let mut pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
                id: Some("expired".into()), description: "Approve action".into(),
            }, None);
            pending.expires_at = Instant::now() - Duration::from_millis(1);
            {
                let mut sessions = manager.sessions.lock().await;
                let entry = sessions.get_mut(&session).unwrap();
                entry.confirmation_pending = true;
                entry.pending_confirmation = Some(pending);
            }
            let sessions = manager.sessions.lock().await;
            let command_manager = manager.clone();
            let command_session = session.clone();
            let command = tokio::spawn(async move {
                command_manager.require_no_pending_confirmation(&command_session).await
            });
            let poll_manager = manager.clone();
            let poll_session = session.clone();
            let poll = tokio::spawn(async move { poll_manager.pending_confirmation(&poll_session).await });
            tokio::task::yield_now().await;
            drop(sessions);
            assert!(command.await.unwrap().unwrap_err().contains("outcome is uncertain"));
            assert!(poll.await.unwrap().unwrap().is_none());
            assert!(manager.confirmation_recovery_required.lock().unwrap().contains_key(&session));
        }
    }

    #[tokio::test]
    async fn expired_confirmation_decision_pins_recovery_without_dispatch() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-expired-decision-{}", uuid::Uuid::new_v4().simple());
        manager.allow_test_stream_session(&session, 9223).await;
        let identity = current_process_stream_identity(9223);
        let record = test_browser_record(identity.pid, identity.start_time, browser_owner_token().to_owned());
        let mut pending = PendingBrowserConfirmation::new(BrowserConfirmationDetails {
            id: Some("expired_1".into()), description: "Approve action".into(),
        }, Some(record.clone()));
        let host_id = pending.details.id.clone().unwrap();
        pending.expires_at = Instant::now() - Duration::from_millis(1);
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.browser_ready = false;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(pending);
        }
        assert!(manager.respond_confirmation_locked_with(&session, &host_id, true,
            |_, _, _, _, _| unreachable!("expired approval must not reach the daemon"),
        ).await.unwrap_err().contains("no pending confirmation"));
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap().get(&session)
            .and_then(|guard| guard.daemon.as_ref()), Some(&record));
        assert!(manager.sessions.lock().await.get(&session).unwrap().pending_confirmation.is_none());
    }

    #[tokio::test]
    async fn follow_up_confirmation_replaces_spent_id_and_keeps_bridge_closed() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-follow-up-{}", uuid::Uuid::new_v4().simple());
        manager.allocate_port(&session).await.unwrap();
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let record = BrowserPidRecord {
            pid,
            start_time,
            token: browser_owner_token().into(),
            owner_pid: pid,
            owner_start_time: start_time,
            native_start: true,
        };
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.running = true;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(PendingBrowserConfirmation::new(
                BrowserConfirmationDetails { id: Some("c_reused".into()), description: "Approve navigation".into() },
                Some(record.clone()),
            ));
        }
        let first_host_id = manager.pending_confirmation(&session).await.unwrap().unwrap().id.unwrap();
        assert_ne!(first_host_id, "c_reused");
        let response = serde_json::json!({
            "success": true,
            "data": {"confirmed": true, "result": {"success": true, "data": {
                "confirmation_required": true,
                "confirmation_id": "c_reused",
                "description": "Approve plugin action"
            }}}
        });
        let decision = browser_confirmation_response(&response, true).unwrap();
        let next = {
            let mut sessions = manager.sessions.lock().await;
            AgentBrowserManager::finish_confirmation_decision(sessions.get_mut(&session).unwrap(), &session, record.clone(), decision).unwrap().unwrap()
        };
        assert_ne!(next.id.as_deref(), Some(first_host_id.as_str()));
        assert_ne!(next.id.as_deref(), Some("c_reused"));
        assert_eq!(next.description, "Approve plugin action");
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id, next.id);
        assert_eq!(manager.sessions.lock().await.get(&session).unwrap().pending_confirmation.as_ref().unwrap().upstream_id.as_deref(), Some("c_reused"));
        assert!(manager.verified_stream_identity(&session).await.is_err());
        assert!(manager.respond_confirmation_locked(&session, &first_host_id, true).await.unwrap_err().contains("no longer matches"));

        {
            let mut sessions = manager.sessions.lock().await;
            assert!(AgentBrowserManager::finish_confirmation_decision(
                sessions.get_mut(&session).unwrap(), &session, record, BrowserConfirmationResponse::Resolved,
            ).unwrap().is_none());
        }
        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn in_flight_decision_survives_expiry_poll_and_publishes_follow_up() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-in-flight-confirm-{}", uuid::Uuid::new_v4().simple());
        manager.allocate_port(&session).await.unwrap();
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let record = BrowserPidRecord {
            pid,
            start_time,
            token: browser_owner_token().into(),
            owner_pid: pid,
            owner_start_time: start_time,
            native_start: true,
        };
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.running = true;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(PendingBrowserConfirmation::new(
                BrowserConfirmationDetails { id: Some("c_reused".into()), description: "Approve navigation".into() },
                Some(record.clone()),
            ));
        }
        let first_id = manager.pending_confirmation(&session).await.unwrap().unwrap().id.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let pending = sessions.get_mut(&session).unwrap().pending_confirmation.as_mut().unwrap();
            let (started, upstream_id) = pending.begin_decision(&first_id).unwrap();
            assert_eq!(upstream_id, "c_reused");
            assert!(started.decision_in_flight);
            pending.expires_at = Instant::now() - Duration::from_millis(1);
        }
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id.as_deref(), Some(first_id.as_str()));
        let next = {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.pending_confirmation.as_mut().unwrap().decision_in_flight = false;
            AgentBrowserManager::finish_confirmation_decision(entry, &session, record,
                BrowserConfirmationResponse::FollowUp(BrowserConfirmationDetails {
                    id: Some("c_reused".into()), description: "Approve plugin action".into(),
                })).unwrap().unwrap()
        };
        assert_ne!(next.id.as_deref(), Some(first_id.as_str()));
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id, next.id);
        assert!(manager.respond_confirmation_locked(&session, &first_id, true).await.unwrap_err().contains("no longer matches"));
    }

    #[tokio::test]
    async fn consumed_confirmation_failure_retires_prompt_and_keeps_stream_unready() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-consumed-confirm-{}", uuid::Uuid::new_v4().simple());
        manager.allocate_port(&session).await.unwrap();
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let record = BrowserPidRecord {
            pid,
            start_time,
            token: browser_owner_token().into(),
            owner_pid: pid,
            owner_start_time: start_time,
            native_start: true,
        };
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.running = true;
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(PendingBrowserConfirmation::new(
                BrowserConfirmationDetails { id: Some("same_upstream_id".into()), description: "Approve navigation".into() },
                Some(record.clone()),
            ));
        }
        let response = br#"{"success":true,"data":{"confirmed":true,"result":{"success":false,"error":"navigation failed"}}}"#;
        let decision = browser_confirmation_output(response, false, true).unwrap();
        let error = {
            let mut sessions = manager.sessions.lock().await;
            AgentBrowserManager::finish_confirmation_decision(sessions.get_mut(&session).unwrap(), &session, record, decision).unwrap_err()
        };
        assert!(error.contains("navigation failed"));
        assert!(manager.pending_confirmation(&session).await.unwrap().is_none());
        let sessions = manager.sessions.lock().await;
        let entry = sessions.get(&session).unwrap();
        assert!(entry.running);
        assert!(!entry.browser_ready);
        assert!(!entry.confirmation_pending);
        drop(sessions);
        assert!(manager.verified_stream_identity(&session).await.is_err());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stream_attachment_requires_a_connected_status_from_its_listener() {
        use futures_util::SinkExt;

        for (connected, expected) in [
            (false, BrowserAttachment::Unattached),
            (true, BrowserAttachment::Attached),
        ] {
            let listener = Arc::new(tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap());
            let port = listener.local_addr().unwrap().port();
            let server_listener = listener.clone();
            let server = tokio::spawn(async move {
                let (stream, _) = server_listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                socket.send(tokio_tungstenite::tungstenite::Message::Text(
                    format!(r#"{{"type":"status","connected":{connected}}}"#).into(),
                )).await.unwrap();
            });
            assert_eq!(browser_stream_attached_to_daemon("test", port, std::process::id(), 1).await, expected);
            server.await.unwrap();
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            tokio::time::sleep(Duration::from_millis(900)).await;
            let _ = socket.send(tokio_tungstenite::tungstenite::Message::Text(
                r#"{"type":"status","connected":true}"#.into(),
            )).await;
        });
        assert_eq!(
            browser_stream_attached_to_daemon("test", port, std::process::id(), 1).await,
            BrowserAttachment::Inconclusive,
        );
        server.abort();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            socket.send(tokio_tungstenite::tungstenite::Message::Text(
                r#"{"type":"frame","connected":false}"#.into(),
            )).await.unwrap();
        });
        assert_eq!(
            browser_stream_attached_to_daemon("test", port, std::process::id(), 1).await,
            BrowserAttachment::Inconclusive,
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn inconclusive_attachment_preserves_a_ready_stream_for_retry() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-status-delay-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(std::process::id());
        }

        let error = manager.reconcile_existing_stream_attachment(
            &session,
            &session,
            BrowserAttachment::Inconclusive,
        ).await.unwrap_err();
        assert!(error.contains("Could not verify browser attachment"));
        let sessions = manager.sessions.lock().await;
        let stream = sessions.get(&session).unwrap();
        assert_eq!(stream.port, port);
        assert!(stream.running);
        assert!(stream.browser_ready);
        assert_eq!(stream.pid, Some(std::process::id()));
    }

    #[tokio::test]
    async fn inconclusive_listener_lookup_preserves_a_ready_stream_for_retry() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-listener-lookup-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(std::process::id());
        }

        let error = manager.reconcile_existing_stream_listener(
            &session, &session, port, None,
        ).await.unwrap_err();
        assert!(error.contains("Could not verify stream listener ownership"));
        assert!(manager.reconcile_existing_stream_listener(
            &session, &session, port, Some(true),
        ).await.is_ok());
        let sessions = manager.sessions.lock().await;
        let stream = sessions.get(&session).unwrap();
        assert_eq!(stream.port, port);
        assert!(stream.running);
        assert!(stream.browser_ready);
        assert_eq!(stream.pid, Some(std::process::id()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn missing_stream_listener_preserves_pending_control_confirmation() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-pending-listener-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        manager.allow_test_stream_session(&session, port).await;
        let control_dir = run_dir_for_session(&session).unwrap();
        let (_temp, mut daemon, record) = browser_identity_fixture_with_attempt_and_dir(
            &session, browser_owner_token(), None, Some(&control_dir),
        );
        let daemon_pid_path = control_dir.join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        write_session_pid(&session, &record).unwrap();
        let socket_path = control_dir.join(format!("{session}.sock"));
        let control = std::os::unix::net::UnixListener::bind(&socket_path).unwrap();
        assert_eq!(probe_browser_control_endpoint(&session, &control_dir), BrowserControlEndpointProbe::Reachable);
        manager.note_stream_open_confirmation_pending(&session, true, Some(record.clone()),
            Some(BrowserConfirmationDetails {
                id: Some("capture_1".into()), description: "Approve screenshot".into(),
            })).await;
        let wait = manager.register_pending_screenshot(
            &session, "pending-listener".into(), Instant::now(), Duration::from_secs(1),
        ).await.unwrap();
        let prompt = manager.pending_confirmation(&session).await.unwrap().unwrap();

        // Even a direct stale-allocation request must not discard a parked
        // action or its original screenshot caller.
        manager.clear_stale_running_stream_allocation(&session, port).await;
        assert_eq!(manager.get_port(&session).await, Some(port));
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id, prompt.id);
        assert!(manager.sessions.lock().await.get(&session).unwrap().pending_screenshot.is_some());
        let error = manager.reconcile_existing_stream_listener(
            &session, &session, port, Some(false),
        ).await.unwrap_err();
        assert!(error.contains("confirmation is pending"), "{error}");
        assert!(manager.start_stream_locked(&session).await.unwrap_err().contains("confirmation is pending"));
        assert!(manager.run_command_locked_with_outcome(&session, "open",
            serde_json::json!({"url": "https://example.com"}), None, None,
        ).await.unwrap_err().contains("confirmation is pending"));
        assert!(daemon.try_wait().unwrap().is_none());
        assert_eq!(manager.get_port(&session).await, Some(port));
        assert_eq!(manager.pending_confirmation(&session).await.unwrap().unwrap().id, prompt.id);
        assert!(manager.sessions.lock().await.get(&session).unwrap().pending_screenshot.is_some());

        drop(wait.reply);
        drop(control);
        daemon.kill().unwrap();
        daemon.wait().unwrap();
        std::fs::remove_file(socket_path).unwrap();
        std::fs::remove_file(daemon_pid_path).unwrap();
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn departed_control_daemon_pins_pending_before_stream_retirement() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-pending-departed-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        let record = test_browser_record(u32::MAX, 1, browser_owner_token().to_owned());
        {
            let mut sessions = manager.sessions.lock().await;
            let entry = sessions.get_mut(&session).unwrap();
            entry.running = true;
            entry.pid = Some(record.pid);
            entry.pid_start_time = Some(record.start_time);
            entry.confirmation_pending = true;
            entry.pending_confirmation = Some(PendingBrowserConfirmation::new(
                BrowserConfirmationDetails { id: Some("held".into()), description: "Approve action".into() },
                Some(record.clone()),
            ));
        }
        assert!(manager.reconcile_existing_stream_process(
            &session, &session, port, record.pid, None, Some(false),
        ).await.unwrap_err().contains("daemon exited"));
        assert_eq!(manager.get_port(&session).await, None);
        assert_eq!(manager.confirmation_recovery_required.lock().unwrap()
            .get(&session).and_then(|guard| guard.daemon.as_ref()), Some(&record));
        assert!(manager.require_no_pending_confirmation(&session).await.unwrap_err()
            .contains("outcome is uncertain"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn inconclusive_process_lookup_preserves_a_ready_stream_for_retry() {
        let session = format!("browser-process-lookup-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, record) = browser_identity_fixture(&session, browser_owner_token());
        let manager = AgentBrowserManager::new();
        let port = manager.allocate_port(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(daemon.id());
        }

        for ownership in [Some(true), None] {
            let error = manager.reconcile_existing_stream_process(
                &session, &session, port, daemon.id(), None, ownership,
            ).await.err().unwrap();
            assert!(error.contains("Could not verify"));
            let sessions = manager.sessions.lock().await;
            let stream = sessions.get(&session).unwrap();
            assert_eq!(stream.port, port);
            assert!(stream.running);
            assert!(stream.browser_ready);
            assert_eq!(stream.pid, Some(daemon.id()));
        }

        let verified = manager.reconcile_existing_stream_process(
            &session, &session, port, daemon.id(), Some(record), Some(true),
        ).await.unwrap();
        assert_eq!(verified.pid, daemon.id());
        assert!(manager.reconcile_existing_stream_attachment(
            &session, &session, BrowserAttachment::Attached,
        ).await.unwrap());

        daemon.kill().unwrap();
        daemon.wait().unwrap();
    }

    #[tokio::test]
    async fn first_pending_action_without_a_pid_keeps_its_stream_allocation() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-first-pending-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        manager.note_action_start(&session, "open").await;
        let result = Ok((BrowserAutomationResult {
            request_id: "first-pending".into(),
            browser_id: session.clone(),
            data: serde_json::json!({"confirmation_required": true}),
            message: None,
        }, BrowserActionOutcome::ConfirmationPending));
        manager.reconcile_action_result(&session, &session, "open", &result).await;

        let tracked = manager.sessions.lock().await;
        let entry = tracked.get(&session).unwrap();
        assert_eq!(entry.port, port);
        assert!(entry.running && entry.confirmation_pending);
        assert!(!entry.browser_ready);
        assert_eq!(entry.pid, None);
        assert_eq!(entry.pending_confirmation.as_ref().unwrap().details.id, None);
        drop(tracked);

        let retry = manager.start_stream_locked(&session).await.unwrap_err();
        assert!(retry.contains("confirmation is pending"), "{retry}");
        assert_eq!(manager.get_port(&session).await, Some(port));

        #[cfg(unix)]
        {
            let (_temp, mut daemon, _) = browser_identity_fixture(&session, browser_owner_token());
            let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
            std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
            let pane_retry = manager.start_stream_locked(&session).await.unwrap_err();
            assert!(pane_retry.contains("confirmation is pending"), "{pane_retry}");
            assert_eq!(manager.sessions.lock().await.get(&session).unwrap().pid, Some(daemon.id()));
            let retry = manager.spawn(&session).await.unwrap_err();
            assert!(retry.contains("confirmation is pending"), "{retry}");
            assert!(daemon.try_wait().unwrap().is_none());
            let sessions = manager.sessions.lock().await;
            let entry = sessions.get(&session).unwrap();
            assert!(entry.confirmation_pending);
            assert_eq!(entry.pending_confirmation.as_ref().unwrap().daemon.as_ref().unwrap().pid, daemon.id());
            drop(sessions);
            let _ = daemon.kill();
            let _ = daemon.wait();
            let _ = std::fs::remove_file(daemon_pid_path);
            clear_session_pid(&session);
        }
        {
            let mut sessions = manager.sessions.lock().await;
            sessions.get_mut(&session).unwrap().pending_confirmation.as_mut().unwrap().expires_at = Instant::now() - Duration::from_secs(1);
        }
        manager.clear_expired_confirmation(&session).await;
        assert!(!manager.sessions.lock().await.get(&session).unwrap().confirmation_pending);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn transient_daemon_pid_lookup_preserves_a_ready_browser() {
        let session = format!("browser-ready-lookup-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut daemon, record) = browser_identity_fixture(&session, browser_owner_token());
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        let manager = AgentBrowserManager::new();
        let port = manager.allocate_port(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(record.pid);
            stream.pid_start_time = Some(record.start_time);
        }

        std::fs::remove_file(&daemon_pid_path).unwrap();
        let uncertain = manager.refresh_running_session(&session, &session, BrowserActionOutcome::Failed, None).await.unwrap_err();
        assert!(uncertain.contains("Could not verify browser daemon"), "{uncertain}");
        let tracked = manager.sessions.lock().await;
        let stream = tracked.get(&session).unwrap();
        assert_eq!(stream.port, port);
        assert!(stream.running && stream.browser_ready);
        assert_eq!(stream.pid_start_time, Some(record.start_time));
        drop(tracked);

        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        manager.spawn(&session).await.unwrap();
        assert!(daemon.try_wait().unwrap().is_none());
        assert!(manager.sessions.lock().await.get(&session).unwrap().browser_ready);
        let _ = daemon.kill();
        let _ = daemon.wait();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exited_daemon_releases_its_occupied_stream_port() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-dead-port-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
        let mut daemon = std::process::Command::new("sh")
            .args(["-c", "true"])
            .spawn().unwrap();
        let dead_pid = daemon.id();
        daemon.wait().unwrap();
        assert!(process_exit_confirmed(dead_pid));
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(dead_pid);
        }

        let error = manager.reconcile_existing_stream_process(
            &session, &session, port, dead_pid, None, None,
        ).await.err().unwrap();
        assert!(error.contains("daemon exited"));
        assert!(manager.get_port(&session).await.is_none());
        assert_ne!(manager.allocate_port(&session).await.unwrap(), port);
        drop(listener);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn recycled_pid_releases_stale_stream_without_touching_the_new_process() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-reused-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let old = BrowserPidRecord {
            pid,
            start_time: different_native_start_in_same_second(start_time),
            token: browser_owner_token().to_owned(),
            owner_pid: pid,
            owner_start_time: start_time,
            native_start: true,
        };
        let dir = run_dir_for_session(&session).unwrap();
        let daemon_pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, pid.to_string()).unwrap();
        write_session_pid(&session, &old).unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(pid);
            stream.pid_start_time = Some(old.start_time);
        }

        let error = manager.reconcile_existing_stream_process(
            &session, &session, port, pid, None, None,
        ).await.err().unwrap();
        assert!(error.contains("daemon was replaced"), "{error}");
        assert!(manager.get_port(&session).await.is_none());
        assert!(!daemon_pid_path.exists());
        assert!(!session_pid_path(&session).unwrap().exists());
        assert!(listener.local_addr().is_ok());
        assert_eq!(process_start_time(pid), Some(start_time));
        assert_ne!(manager.allocate_port(&session).await.unwrap(), port);
        drop(listener);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn recycled_pid_files_are_kept_for_a_live_endpoint_or_changed_owner() {
        let session = format!("reused-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let old = BrowserPidRecord {
            pid,
            start_time: different_native_start_in_same_second(start_time),
            token: browser_owner_token().to_owned(),
            owner_pid: pid,
            owner_start_time: start_time,
            native_start: true,
        };
        let daemon_pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, pid.to_string()).unwrap();
        write_session_pid(&session, &old).unwrap();
        let socket_path = dir.join(format!("{session}.sock"));
        let endpoint = std::os::unix::net::UnixListener::bind(&socket_path).unwrap();
        assert!(!cleanup_reused_browser_lock_files_in(&dir, &session, &old));
        assert!(daemon_pid_path.exists());
        drop(endpoint);
        std::fs::remove_file(socket_path).unwrap();

        let mut changed = old.clone();
        changed.token = uuid::Uuid::new_v4().simple().to_string();
        write_session_pid(&session, &changed).unwrap();
        assert!(!cleanup_reused_browser_lock_files_in(&dir, &session, &old));
        assert!(!cleanup_reused_browser_lock_files_in(&dir, &session, &changed));
        assert!(read_browser_pid_record(&session_pid_path(&session).unwrap()).as_ref() == Some(&changed));
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(windows)]
    #[test]
    fn recycled_pid_with_a_foreign_listener_allows_next_start() {
        use std::io::Write;

        for recorded_port in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let (session, listener) = (0..32).find_map(|_| {
                let session = format!("reused-start-{}", uuid::Uuid::new_v4().simple());
                let port = if recorded_port { 0 } else { browser_control_fallback_port(&session) };
                std::net::TcpListener::bind(("127.0.0.1", port))
                    .ok().map(|listener| (session, listener))
            }).expect("a free browser control port");
            let current = temp.path().join(BROWSER_DAEMON_DIR);
            prepare_browser_directory(&current, true).unwrap();
            let pid = std::process::id();
            let start = process_start_time(pid).unwrap();
            let old = test_browser_record(
                pid, start.saturating_add(1), browser_owner_token().to_owned(),
            );
            let record_path = session_pid_path_in(temp.path(), &session).unwrap();
            write_browser_pid_record(&record_path, &old).unwrap();
            let pid_path = current.join(format!("{session}.pid"));
            std::fs::write(&pid_path, pid.to_string()).unwrap();
            let port_path = current.join(format!("{session}.port"));
            if recorded_port {
                let mut file = clack_private_fs::create_new_file(&port_path).unwrap();
                write!(file, "{}", listener.local_addr().unwrap().port()).unwrap();
                file.sync_all().unwrap();
            }

            assert!(require_owned_browser_session_in(&session, &current).is_ok(),
                "PID reuse must not pin a foreign {} listener", if recorded_port { "recorded" } else { "hash" });
            assert!(!pid_path.exists());
            assert!(!port_path.exists());
            assert!(!record_path.exists());
            assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
            assert_eq!(process_start_time(pid), Some(start));
        }
    }

    #[cfg(windows)]
    #[test]
    fn orphaned_port_with_a_foreign_listener_allows_next_start() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let session = format!("orphaned-port-{}", uuid::Uuid::new_v4().simple());
        let current = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let old = test_browser_record(u32::MAX, 1, browser_owner_token().to_owned());
        let record_path = session_pid_path_in(temp.path(), &session).unwrap();
        write_browser_pid_record(&record_path, &old).unwrap();
        let port_path = current.join(format!("{session}.port"));
        let mut file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(file, "{}", listener.local_addr().unwrap().port()).unwrap();
        file.sync_all().unwrap();
        drop(file);
        for ext in ["engine", "stream"] {
            std::fs::write(current.join(format!("{session}.{ext}")), b"old").unwrap();
        }
        assert!(browser_control_endpoint_ready_in_namespace(&session, &current));

        assert!(require_owned_browser_session_in(&session, &current).is_ok());
        for ext in ["port", "engine", "stream"] {
            assert!(!current.join(format!("{session}.{ext}")).exists());
        }
        assert_eq!(read_browser_pid_record(&record_path), Some(old));
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
        assert!(require_owned_browser_session_in(&session, &current).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn orphaned_port_keeps_files_while_recorded_process_is_live() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let session = format!("live-orphaned-port-{}", uuid::Uuid::new_v4().simple());
        let current = temp.path().join(BROWSER_DAEMON_DIR);
        prepare_browser_directory(&current, true).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let pid = std::process::id();
        let start = process_start_time(pid).unwrap();
        let live = test_browser_record(pid, start, browser_owner_token().to_owned());
        let record_path = session_pid_path_in(temp.path(), &session).unwrap();
        write_browser_pid_record(&record_path, &live).unwrap();
        let port_path = current.join(format!("{session}.port"));
        let mut file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(file, "{}", listener.local_addr().unwrap().port()).unwrap();
        file.sync_all().unwrap();
        drop(file);

        assert!(!reused_browser_listener_is_unrelated(&live, &session, Some(Some(pid))));
        assert!(require_owned_browser_session_in(&session, &current).is_err());
        assert!(port_path.exists());
        assert_eq!(read_browser_pid_record(&record_path), Some(live));
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn recycled_pid_with_a_foreign_control_port_releases_tracked_stream() {
        use std::io::Write;

        let session = format!("reused-tracked-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let pid = std::process::id();
        let start = process_start_time(pid).unwrap();
        let old = test_browser_record(pid, start.saturating_add(1), browser_owner_token().to_owned());
        let pid_path = dir.join(format!("{session}.pid"));
        let port_path = dir.join(format!("{session}.port"));
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        let mut port_file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(port_file, "{}", listener.local_addr().unwrap().port()).unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);
        write_session_pid(&session, &old).unwrap();

        let manager = AgentBrowserManager::new();
        let stream_port = manager.allocate_port(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(pid);
            stream.pid_start_time = Some(old.start_time);
        }
        let error = manager.reconcile_existing_stream_process(
            &session, &session, stream_port, pid, None, None,
        ).await.unwrap_err();
        assert!(error.contains("daemon was replaced"), "{error}");
        assert!(manager.get_port(&session).await.is_none());
        assert!(!pid_path.exists());
        assert!(!port_path.exists());
        assert!(!session_pid_path(&session).unwrap().exists());
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
        assert_eq!(process_start_time(pid), Some(start));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn departed_tracked_pid_ignores_a_foreign_control_listener() {
        use std::io::Write;

        let session = format!("departed-tracked-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let pid = std::process::id();
        let start = process_start_time(pid).unwrap();
        let old = test_browser_record(pid, start.saturating_add(1), browser_owner_token().to_owned());
        let pid_path = dir.join(format!("{session}.pid"));
        let port_path = dir.join(format!("{session}.port"));
        std::fs::write(&pid_path, pid.to_string()).unwrap();
        let mut port_file = clack_private_fs::create_new_file(&port_path).unwrap();
        write!(port_file, "{}", listener.local_addr().unwrap().port()).unwrap();
        port_file.sync_all().unwrap();
        drop(port_file);
        write_session_pid(&session, &old).unwrap();

        let manager = AgentBrowserManager::new();
        let stream_port = manager.allocate_port(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(pid);
            stream.pid_start_time = Some(old.start_time);
        }
        assert!(!manager.refresh_running_session(&session, &session, BrowserActionOutcome::Failed, None).await.unwrap());
        let tracked = manager.sessions.lock().await;
        let stream = tracked.get(&session).unwrap();
        assert_eq!(stream.port, stream_port);
        assert!(!stream.running && !stream.browser_ready);
        assert_eq!(stream.pid, None);
        drop(tracked);
        assert!(std::net::TcpStream::connect(listener.local_addr().unwrap()).is_ok());
        assert_eq!(read_browser_pid_record(&session_pid_path(&session).unwrap()), Some(old));
        std::fs::remove_file(pid_path).unwrap();
        std::fs::remove_file(port_path).unwrap();
        clear_session_pid(&session);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn recycled_pid_lock_does_not_block_a_new_browser_session() {
        let session = format!("reused-start-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let old = BrowserPidRecord {
            pid,
            start_time: different_native_start_in_same_second(start_time),
            token: browser_owner_token().to_owned(),
            owner_pid: pid,
            owner_start_time: start_time,
            native_start: true,
        };
        let daemon_pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, pid.to_string()).unwrap();
        write_session_pid(&session, &old).unwrap();

        assert!(require_owned_browser_session_in(&session, &dir).is_ok());
        assert!(!daemon_pid_path.exists());
        assert!(!session_pid_path(&session).unwrap().exists());
        assert_eq!(process_start_time(pid), Some(start_time));
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn historical_record_with_recycled_pid_does_not_hide_current_daemon_record() {
        let session = format!("reused-dual-record-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let old = BrowserPidRecord {
            pid,
            start_time: different_native_start_in_same_second(start_time),
            token: browser_owner_token().to_owned(),
            owner_pid: pid,
            owner_start_time: start_time,
            native_start: true,
        };
        let mut historical = old.clone();
        historical.start_time = old.start_time.saturating_sub(1);
        if historical.start_time == 0 || historical.start_time == start_time {
            historical.start_time = old.start_time.saturating_add(2);
        }
        let daemon_pid_path = dir.join(format!("{session}.pid"));
        let legacy_record_path = legacy_session_pid_path_in(
            browser_record_root_from_daemon_dir(&dir), &session,
        ).unwrap();
        std::fs::write(&daemon_pid_path, pid.to_string()).unwrap();
        write_session_pid(&session, &old).unwrap();
        write_browser_pid_record(&legacy_record_path, &historical).unwrap();

        assert!(require_owned_browser_session_in(&session, &dir).is_ok());
        assert!(!daemon_pid_path.exists());
        assert!(!session_pid_path(&session).unwrap().exists());
        assert_eq!(read_browser_pid_record(&legacy_record_path), Some(historical));
        std::fs::remove_file(legacy_record_path).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn another_browser_session_reusing_pid_allows_target_retry() {
        use std::os::unix::net::UnixListener;

        let other_session = format!("other-browser-{}", uuid::Uuid::new_v4().simple());
        let other_dir = run_dir_for_session(&other_session).unwrap();
        let other_token = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut other, live) = browser_identity_fixture_with_attempt_and_dir(
            &other_session, &other_token, None, Some(&other_dir),
        );
        let other_socket = other_dir.join(format!("{other_session}.sock"));
        let listener = UnixListener::bind(&other_socket).unwrap();

        for retry in ["startup", "pane"] {
            let session = format!("reused-other-{retry}-{}", uuid::Uuid::new_v4().simple());
            let dir = run_dir_for_session(&session).unwrap();
            let pid_path = dir.join(format!("{session}.pid"));
            let stale = test_browser_record(
                live.pid,
                different_native_start_in_same_second(live.start_time),
                browser_owner_token().to_owned(),
            );
            std::fs::write(&pid_path, live.pid.to_string()).unwrap();
            write_session_pid(&session, &stale).unwrap();
            assert_eq!(browser_listener_is_other_session(live.pid, &session), Some(true));
            assert_eq!(browser_listener_is_other_session(live.pid, &other_session), Some(false));

            if retry == "startup" {
                assert!(require_owned_browser_session_in(&session, &dir).is_ok());
            } else {
                let manager = AgentBrowserManager::new();
                manager.allocate_port(&session).await.unwrap();
                assert!(!manager.note_action_start(&session, "open").await);
                manager.settle_provisional_session(&session, &session, None).await;
                assert!(manager.sessions.lock().await.get(&session).is_none());
            }
            assert!(!pid_path.exists(), "{retry} retained a stale target PID");
            assert!(!session_pid_path(&session).unwrap().exists());
            assert!(other.try_wait().unwrap().is_none(), "another browser session was stopped");
            assert!(other_socket.exists(), "another session's control socket was removed");
        }

        drop(listener);
        std::fs::remove_file(other_socket).unwrap();
        other.kill().unwrap();
        other.wait().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn same_or_unverified_browser_session_cannot_release_reused_pid() {
        let session = format!("same-browser-{}", uuid::Uuid::new_v4().simple());
        let dir = run_dir_for_session(&session).unwrap();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut same, live) = browser_identity_fixture_with_attempt_and_dir(
            &session, &token, None, Some(&dir),
        );
        let stale = test_browser_record(
            live.pid,
            different_native_start_in_same_second(live.start_time),
            browser_owner_token().to_owned(),
        );
        let pid_path = dir.join(format!("{session}.pid"));
        std::fs::write(&pid_path, live.pid.to_string()).unwrap();
        write_session_pid(&session, &stale).unwrap();
        assert_eq!(browser_listener_is_other_session(live.pid, &session), Some(false));
        assert!(require_owned_browser_session_in(&session, &dir).is_err());
        assert_eq!(read_daemon_pid_file(&pid_path), Some(live.pid));
        assert_eq!(read_browser_pid_record(&session_pid_path(&session).unwrap()), Some(stale));
        same.kill().unwrap();
        same.wait().unwrap();
        std::fs::remove_file(pid_path).unwrap();
        clear_session_pid(&session);

        let other = format!("unverified-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut unverified, _) = browser_identity_fixture(&other, &token);
        assert_eq!(browser_listener_is_other_session(unverified.id(), &session), None,
            "a browser without a control directory is not verified as another session");
        unverified.kill().unwrap();
        unverified.wait().unwrap();
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn recycled_pid_cleanup_keeps_legacy_record_name() {
        let dir = tempfile::tempdir().unwrap();
        let session = "reused-legacy-record";
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let old = BrowserPidRecord {
            pid,
            start_time: different_native_start_in_same_second(start_time),
            token: browser_owner_token().to_owned(),
            owner_pid: pid,
            owner_start_time: start_time,
            native_start: true,
        };
        let daemon_pid = dir.path().join(format!("{session}.pid"));
        let legacy = legacy_session_pid_path_in(dir.path(), session).unwrap();
        std::fs::write(&daemon_pid, pid.to_string()).unwrap();
        write_browser_pid_record(&legacy, &old).unwrap();

        assert!(cleanup_reused_browser_lock_files_in(dir.path(), session, &old));
        assert!(!daemon_pid.exists());
        assert_eq!(read_browser_pid_record(&legacy), Some(old));
        assert_eq!(process_start_time(pid), Some(start_time));
    }

    #[tokio::test]
    async fn pending_stream_confirmation_survives_a_retry() {
        let manager = AgentBrowserManager::new();
        let session = format!("browser-confirm-{}", uuid::Uuid::new_v4().simple());
        let port = manager.allocate_port(&session).await.unwrap();
        let pid = std::process::id();
        let record = BrowserPidRecord {
            pid,
            start_time: process_start_time(pid).unwrap(),
            token: browser_owner_token().to_owned(),
            owner_pid: pid,
            owner_start_time: process_start_time(pid).unwrap(),
            native_start: true,
        };
        manager.note_stream_open_confirmation_pending(&session, true, Some(record.clone()), Some(
            BrowserConfirmationDetails { id: Some("c_first".into()), description: "Approve navigation".into() },
        )).await;
        let host_id = manager.pending_confirmation(&session).await.unwrap().unwrap().id.unwrap();
        assert_ne!(host_id, "c_first");

        let error = manager.reconcile_existing_stream_attachment(
            &session,
            &session,
            BrowserAttachment::Unattached,
        ).await.unwrap_err();
        assert!(error.contains("confirmation is pending"));
        let sessions = manager.sessions.lock().await;
        let stream = sessions.get(&session).unwrap();
        assert_eq!(stream.port, port);
        assert!(stream.running);
        assert!(stream.confirmation_pending);
        assert_eq!(stream.pid, Some(std::process::id()));
        assert_eq!(stream.pid_start_time, Some(record.start_time));
        drop(sessions);

        let error = manager.reconcile_existing_stream_attachment(
            &session,
            &session,
            BrowserAttachment::Attached,
        ).await.unwrap_err();
        assert!(error.contains("confirmation is pending"));
        assert!(manager.verified_stream_identity(&session).await.is_err());
        let sessions = manager.sessions.lock().await;
        let stream = sessions.get(&session).unwrap();
        assert!(!stream.browser_ready);
        assert!(stream.confirmation_pending);
        assert_eq!(stream.pending_confirmation.as_ref().unwrap().details.id.as_deref(), Some(host_id.as_str()));
        drop(sessions);

        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            assert!(AgentBrowserManager::finish_confirmation_decision(
                stream, &session, record, BrowserConfirmationResponse::Resolved,
            ).unwrap().is_none());
        }
        assert!(manager.reconcile_existing_stream_attachment(
            &session, &session, BrowserAttachment::Attached,
        ).await.unwrap());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn successful_command_refreshes_a_replacement_daemon_pid() {
        let session = format!("browser-replacement-{}", uuid::Uuid::new_v4().simple());
        let (_old_temp, mut old, old_record) = browser_identity_fixture(&session, browser_owner_token());
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, old.id().to_string()).unwrap();
        let manager = AgentBrowserManager::new();
        manager.allocate_port(&session).await.unwrap();
        {
            let mut sessions = manager.sessions.lock().await;
            let stream = sessions.get_mut(&session).unwrap();
            stream.running = true;
            stream.browser_ready = true;
            stream.pid = Some(old.id());
            stream.pid_start_time = Some(old_record.start_time);
            stream.stream_generation = 1;
        }
        old.kill().unwrap();
        old.wait().unwrap();
        let (_new_temp, mut replacement, new_record) = browser_identity_fixture(&session, browser_owner_token());
        std::fs::write(&daemon_pid_path, replacement.id().to_string()).unwrap();

        let result = Ok((BrowserAutomationResult {
            request_id: "replacement-open".into(),
            browser_id: session.clone(),
            data: serde_json::json!({"result": "opened"}),
            message: None,
        }, BrowserActionOutcome::Completed));
        manager.reconcile_action_result(&session, &session, "open", &result).await;
        let sessions = manager.sessions.lock().await;
        let tracked = sessions.get(&session).unwrap();
        assert!(stream_can_reuse_browser(tracked));
        assert_eq!(tracked.pid, Some(replacement.id()));
        assert_eq!(tracked.pid_start_time, Some(new_record.start_time));
        assert_ne!(tracked.stream_generation, 1);
        drop(sessions);

        let _ = replacement.kill();
        let _ = replacement.wait();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn post_open_wrong_listener_rolls_back_its_daemon() {
        let session = format!("browser-wrong-port-{}", uuid::Uuid::new_v4().simple());
        let attempt = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut daemon, _record) = browser_identity_fixture_with_attempt(
            &session, browser_owner_token(), Some(&attempt),
        );
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        // Another process wins the selected port after the bind check. The
        // sidecar can still report a successful open on a fallback port.
        let other_listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = other_listener.local_addr().unwrap().port();
        let result = verify_unix_stream_after_open(&session, port, None, &attempt);
        assert!(result.as_ref().is_err_and(|error| error.contains("not owned")));
        let started = Instant::now();
        while daemon.try_wait().unwrap().is_none() && started.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(25));
        }
        let stopped = daemon.try_wait().unwrap().is_some();
        if !stopped {
            let _ = daemon.kill();
            let _ = daemon.wait();
        }
        assert!(stopped, "failed stream verification left its daemon alive");
        assert!(other_listener.local_addr().is_ok(), "rollback stopped the unrelated listener");
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[test]
    fn failed_stream_attempt_is_ineligible_for_browser_commands() {
        let session = format!("browser-failed-quarantine-{}", uuid::Uuid::new_v4().simple());
        let attempt = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut daemon, _record) = browser_identity_fixture_with_attempt(
            &session, browser_owner_token(), Some(&attempt),
        );
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        mark_failed_stream_attempt(&session, &attempt);
        assert!(require_owned_browser_session_for_cleanup(&session).is_ok());
        assert!(require_owned_browser_session(&session)
            .is_err_and(|error| error.contains("failed stream launch")));

        let _ = daemon.kill();
        let _ = daemon.wait();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    /// A live browser process with an unreadable environment makes every
    /// marker scan inconclusive, so tests that expect a retirement must not
    /// overlap the test that starts such a process.
    #[cfg(unix)]
    static MARKER_SCAN_FIXTURES: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(unix)]
    #[test]
    fn close_retires_settled_failed_stream_markers() {
        let _scan = MARKER_SCAN_FIXTURES.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let session = format!("browser-settled-quarantine-{}", uuid::Uuid::new_v4().simple());
        let never_launched = uuid::Uuid::new_v4().simple().to_string();
        let live = uuid::Uuid::new_v4().simple().to_string();
        // A launcher-like process that does not look like a daemon keeps its
        // marker; an attempt with no process left is settled.
        let mut launcher = std::process::Command::new("sleep")
            .arg("30")
            .env("CODEMUX_BROWSER_OWNER", browser_owner_token())
            .env("CODEMUX_BROWSER_SESSION", &session)
            .env("CODEMUX_BROWSER_OPEN_ATTEMPT", &live)
            .spawn()
            .unwrap();
        let started = Instant::now();
        while processes_with_open_attempts(&session, &HashSet::from([live.clone()])).is_empty()
            && started.elapsed() < Duration::from_secs(3)
        {
            std::thread::sleep(Duration::from_millis(25));
        }
        mark_failed_stream_attempt(&session, &never_launched);
        mark_failed_stream_attempt(&session, &live);

        assert!(stop_failed_stream_daemons_on_close(&session));
        let remaining = failed_stream_attempts().lock().unwrap().get(&session).cloned();
        let _ = launcher.kill();
        let _ = launcher.wait();
        assert_eq!(remaining, Some(HashSet::from([live.clone()])));

        assert!(stop_failed_stream_daemons_on_close(&session));
        assert!(failed_stream_attempts().lock().unwrap().get(&session).is_none());
    }

    /// sysinfo reports an unreadable environment as empty. A live launcher
    /// whose environment cannot be read must keep its quarantine marker.
    #[cfg(target_os = "linux")]
    #[test]
    fn close_keeps_failed_stream_marker_when_process_environment_is_unreadable() {
        let _scan = MARKER_SCAN_FIXTURES.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let session = format!("browser-unreadable-env-{}", uuid::Uuid::new_v4().simple());
        let attempt = uuid::Uuid::new_v4().simple().to_string();
        // A non-dumpable process's /proc environ is owned by root, so this
        // user's inspection of the launcher fails while it keeps running. The
        // link gives it the launcher's process name.
        let temp = tempfile::tempdir().unwrap();
        let python = temp.path().join("agent-browser");
        std::os::unix::fs::symlink(which::which("python3").unwrap(), &python).unwrap();
        let mut launcher = std::process::Command::new(&python)
            .args(["-c", "import ctypes, sys, time\nctypes.CDLL(None).prctl(4, 0, 0, 0, 0)\nprint('ready', flush=True)\ntime.sleep(30)"])
            .env("CODEMUX_BROWSER_OWNER", browser_owner_token())
            .env("CODEMUX_BROWSER_SESSION", &session)
            .env("CODEMUX_BROWSER_OPEN_ATTEMPT", &attempt)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = String::new();
        std::io::BufRead::read_line(
            &mut std::io::BufReader::new(launcher.stdout.take().unwrap()), &mut ready,
        ).unwrap();
        assert_eq!(ready.trim(), "ready");
        assert!(std::fs::read(format!("/proc/{}/environ", launcher.id())).is_err(),
            "fixture environment stayed readable");
        mark_failed_stream_attempt(&session, &attempt);

        assert!(stop_failed_stream_daemons_on_close(&session));
        let remaining = failed_stream_attempts().lock().unwrap().get(&session).cloned();
        let _ = launcher.kill();
        let _ = launcher.wait();
        assert_eq!(remaining, Some(HashSet::from([attempt])), "an inconclusive scan retired the marker");

        assert!(stop_failed_stream_daemons_on_close(&session));
        assert!(failed_stream_attempts().lock().unwrap().get(&session).is_none());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn pane_close_retries_unconfirmed_failed_stream_daemon() {
        let session = format!("browser-close-failed-{}", uuid::Uuid::new_v4().simple());
        let attempt = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut daemon, _record) = browser_identity_fixture_with_attempt(
            &session, browser_owner_token(), Some(&attempt),
        );
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        let manager = AgentBrowserManager::new();
        let port = manager.allocate_port(&session).await.unwrap();
        manager.clear_failed_stream_allocation(&session, port).await;
        assert!(manager.get_port(&session).await.is_none());
        // Rollback could not confirm exit, so only the launch marker remains
        // after its occupied port allocation was released.
        mark_failed_stream_attempt(&session, &attempt);

        manager.close(&session).await.unwrap();
        let started = Instant::now();
        while daemon.try_wait().unwrap().is_none() && started.elapsed() < Duration::from_secs(3) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let stopped = daemon.try_wait().unwrap().is_some();
        if !stopped {
            let _ = daemon.kill();
            let _ = daemon.wait();
        }
        assert!(stopped, "pane close did not retry the failed daemon cleanup");
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn timed_out_command_tracks_daemon_after_late_pid_publication() {
        let session = format!("browser-late-pid-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut child, record) = browser_identity_fixture(&session, browser_owner_token());
        let daemon_pid_path = run_dir_for_session(&session)
            .unwrap()
            .join(format!("{session}.pid"));
        let tracked_path = session_pid_path(&session).unwrap();
        let pid = child.id();
        let path_for_writer = daemon_pid_path.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            std::fs::write(path_for_writer, pid.to_string()).unwrap();
        });

        let mut timed_out = std::process::Command::new("sh");
        timed_out.args(["-c", "sleep 30"]);
        assert!(output_capture_and_track_browser_daemon(timed_out, Duration::from_millis(100), &session).is_err());
        assert!(!tracked_path.exists(), "daemon was already tracked before its PID was published");
        writer.join().unwrap();

        let started = Instant::now();
        while read_browser_pid_record(&tracked_path).is_none() && started.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(read_browser_pid_record(&tracked_path).map(|record| record.pid), Some(record.pid));

        kill_verified_browser_pid(&record, &session);
        let started = Instant::now();
        while child.try_wait().unwrap().is_none() && started.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(25));
        }
        if child.try_wait().unwrap().is_none() {
            let _ = child.kill();
            let _ = child.wait();
            panic!("late-published daemon survived cleanup");
        }
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn failed_stream_open_stops_its_daemon_after_late_pid_publication() {
        let session = format!("browser-late-open-{}", uuid::Uuid::new_v4().simple());
        let attempt = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut daemon, _record) = browser_identity_fixture_with_attempt(
            &session,
            browser_owner_token(),
            Some(&attempt),
        );
        let daemon_pid_path = run_dir_for_session(&session)
            .unwrap()
            .join(format!("{session}.pid"));
        let pid = daemon.id();
        let path_for_writer = daemon_pid_path.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            std::fs::write(path_for_writer, pid.to_string()).unwrap();
        });

        // This is the failed start_stream branch: rollback initially sees no
        // PID, then the detached daemon publishes it after the CLI is gone.
        assert!(!daemon_pid_path.exists());
        rollback_failed_unix_stream_open(&session, None, &attempt);
        writer.join().unwrap();
        let started = Instant::now();
        let stopped = loop {
            if daemon.try_wait().unwrap().is_some() {
                break true;
            }
            if started.elapsed() >= Duration::from_secs(3) {
                break false;
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        if !stopped {
            let _ = daemon.kill();
            let _ = daemon.wait();
        }
        assert!(stopped, "failed stream open left a late-published daemon running");
        assert!(read_browser_pid_record(&session_pid_path(&session).unwrap()).is_none());
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn failed_stream_rollback_blocks_queued_work_until_late_daemon_is_gone() {
        let session = format!("browser-queued-late-open-{}", uuid::Uuid::new_v4().simple());
        let attempt = uuid::Uuid::new_v4().simple().to_string();
        let daemon_attempt = attempt.clone();
        let rollback_session = session.clone();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let rollback = tokio::spawn(run_detached_browser_lifecycle(session.clone(), async move {
            let _ = started_tx.send(());
            tokio::task::spawn_blocking(move || {
                rollback_failed_unix_stream_open(&rollback_session, None, &attempt);
            }).await.map_err(|error| error.to_string())?;
            Ok(())
        }));
        started_rx.await.unwrap();

        let (queued_tx, mut queued_rx) = tokio::sync::oneshot::channel();
        let queued_session = session.clone();
        let queued = tokio::spawn(run_detached_browser_lifecycle(session.clone(), async move {
            let still_owned = read_agent_browser_daemon_pid(&queued_session)
                .and_then(|pid| owned_browser_pid(&queued_session, pid))
                .is_some();
            let _ = queued_tx.send(still_owned);
            Ok(())
        }));
        assert!(
            tokio::time::timeout(Duration::from_millis(100), &mut queued_rx).await.is_err(),
            "queued command entered while rollback could still stop its daemon"
        );

        // The daemon appears after the failed launcher has started rollback.
        // The waiting command must not run until this exact attempt is dead.
        let (_temp, mut daemon, _record) = browser_identity_fixture_with_attempt(
            &session, browser_owner_token(), Some(&daemon_attempt),
        );
        let daemon_pid_path = run_dir_for_session(&session).unwrap().join(format!("{session}.pid"));
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        tokio::time::timeout(Duration::from_secs(7), rollback).await.unwrap().unwrap().unwrap();
        queued.await.unwrap().unwrap();
        assert!(!queued_rx.await.unwrap(), "queued command entered while the failed daemon was still owned");
        let started = Instant::now();
        while daemon.try_wait().unwrap().is_none() && started.elapsed() < Duration::from_secs(3) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let stopped = daemon.try_wait().unwrap().is_some();
        if !stopped {
            let _ = daemon.kill();
            let _ = daemon.wait();
        }
        assert!(stopped, "queued work could reuse the failed daemon");
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn failed_stream_open_stops_daemon_without_a_pid_file() {
        let session = format!("browser-no-pid-open-{}", uuid::Uuid::new_v4().simple());
        let attempt = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut daemon, _record) = browser_identity_fixture_with_attempt(
            &session,
            browser_owner_token(),
            Some(&attempt),
        );
        assert!(read_agent_browser_daemon_pid(&session).is_none());

        rollback_failed_unix_stream_open(&session, None, &attempt);
        let started = Instant::now();
        let stopped = loop {
            if daemon.try_wait().unwrap().is_some() {
                break true;
            }
            if started.elapsed() >= Duration::from_secs(3) {
                break false;
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        if !stopped {
            let _ = daemon.kill();
            let _ = daemon.wait();
        }
        assert!(stopped, "failed stream open left a daemon without a PID file");
        clear_session_pid(&session);
    }

    #[cfg(unix)]
    #[test]
    fn failed_stream_rollback_does_not_stop_a_new_attempt() {
        let session = format!("browser-new-open-{}", uuid::Uuid::new_v4().simple());
        let failed_attempt = uuid::Uuid::new_v4().simple().to_string();
        let new_attempt = uuid::Uuid::new_v4().simple().to_string();
        let (_temp, mut daemon, _record) = browser_identity_fixture_with_attempt(
            &session,
            browser_owner_token(),
            Some(&new_attempt),
        );
        let daemon_pid_path = run_dir_for_session(&session)
            .unwrap()
            .join(format!("{session}.pid"));
        rollback_failed_unix_stream_open(&session, None, &failed_attempt);
        std::fs::write(&daemon_pid_path, daemon.id().to_string()).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert!(daemon.try_wait().unwrap().is_none(), "failed attempt stopped a newer daemon");

        let _ = daemon.kill();
        let _ = daemon.wait();
        let _ = std::fs::remove_file(daemon_pid_path);
        clear_session_pid(&session);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn app_exit_finds_owned_daemon_without_a_pid_file() {
        let session = format!("browser-untracked-{}", uuid::Uuid::new_v4().simple());
        let (_temp, mut child, _record) = browser_identity_fixture(&session, browser_owner_token());
        assert!(read_agent_browser_daemon_pid(&session).is_none());

        kill_untracked_browser_daemons(Some(&session));
        let started = Instant::now();
        let stopped = loop {
            if child.try_wait().unwrap().is_some() {
                break true;
            }
            if started.elapsed() >= Duration::from_secs(3) {
                break false;
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        if !stopped {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert!(stopped, "app exit missed a daemon before PID publication");
    }

    #[cfg(unix)]
    #[test]
    fn browser_shutdown_preserves_unrelated_process_named_in_pid_file() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new(which::which("sleep").unwrap())
            .arg("30")
            .spawn()
            .unwrap();
        let session = "unrelated-process-test";
        let path = session_pid_path_in(temp.path(), session).unwrap();
        std::fs::write(&path, format!("{} 1 {}\n", child.id(), browser_owner_token())).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();

        kill_owned_browser_daemons_in(temp.path());
        assert!(child.try_wait().unwrap().is_none(), "unrelated process must remain alive");

        child.kill().unwrap();
        child.wait().unwrap();
    }

    // ── Periodic orphan sweep helper (issue #126) ─────────────────────
    //
    // `orphaned_ws_sessions` is the pure decision function behind the
    // background sweep in lib.rs. These tests pin its contract without
    // needing the async manager, a real daemon, or app state.

    #[test]
    fn orphaned_ws_sessions_returns_ws_session_with_no_live_workspace() {
        let tracked = vec!["ws-abc123".to_string()];
        let live: std::collections::HashSet<String> = std::collections::HashSet::new();
        assert_eq!(orphaned_ws_sessions(&tracked, &live), vec!["ws-abc123".to_string()]);
    }

    #[test]
    fn orphaned_ws_sessions_skips_ws_session_with_live_workspace() {
        let tracked = vec!["ws-abc123".to_string()];
        let live: std::collections::HashSet<String> =
            ["ws-abc123".to_string()].into_iter().collect();
        assert!(orphaned_ws_sessions(&tracked, &live).is_empty());
    }

    #[test]
    fn orphaned_ws_sessions_never_sweeps_browser_pane_or_default_sessions() {
        let tracked = vec!["browser-42".to_string(), "default".to_string()];
        // Neither name is in the live set, but neither is a `ws-*` name, so
        // both must survive — user browser panes and the default session
        // are never workspace-scoped and are never candidates for the
        // orphan sweep.
        let live: std::collections::HashSet<String> = std::collections::HashSet::new();
        assert!(orphaned_ws_sessions(&tracked, &live).is_empty());
    }

    #[test]
    fn orphaned_ws_sessions_handles_a_mixed_tracked_set() {
        let tracked = vec![
            "ws-live".to_string(),
            "ws-orphan".to_string(),
            "browser-7".to_string(),
            "default".to_string(),
        ];
        let live: std::collections::HashSet<String> =
            ["ws-live".to_string()].into_iter().collect();
        assert_eq!(orphaned_ws_sessions(&tracked, &live), vec!["ws-orphan".to_string()]);
    }
}
