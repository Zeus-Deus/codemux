use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const IGNORED_PORTS: &[u16] = &[22, 80, 443, 5432, 3306, 6379, 27017];

/// Process names that are considered Windows system services and should
/// be filtered out of port detection.
///
/// This list is the Windows equivalent of Linux's natural `/proc/*/fd/`
/// permission filter. On Linux, `linux_detect_listening_ports` walks
/// `/proc/*/fd/` symlinks to resolve socket inodes to PIDs — and a
/// non-root process can only read its own user's fd dirs, so sockets
/// owned by root/systemd/etc. are silently dropped at the inode→PID
/// resolution step. The Windows path uses `netstat -ano` which lists
/// EVERY listening socket regardless of owner, so without an explicit
/// filter the UI would show 16+ system ports (135 RPC, 139 NetBIOS,
/// 445 SMB, etc.) that Linux Codemux never shows.
///
/// Filtering by process name (not by port number) matches the user's
/// stated preference and is robust against process-relocation: if a
/// system service moves to a different port in a future Windows
/// version, the filter still catches it as long as the process name
/// is stable. Most of the ports a typical Windows host listens on are
/// owned by `System` (PID 4) or `svchost.exe` — both covered here.
///
/// **Comparison is case-insensitive** because Windows process names
/// canonically end in `.exe` but can be reported by tasklist with
/// varying casing depending on locale and Windows version.
///
/// **What is NOT in this list (and why):**
/// - User-runnable dev tools (`node.exe`, `python.exe`, etc.) — never
///   filter user processes
/// - Browser processes (`chrome.exe`, `firefox.exe`, `msedge.exe`) —
///   user might be running a browser-attached dev workflow
/// - Database servers (`postgres.exe`, `mysqld.exe`, `redis-server.exe`)
///   — already covered by the port-level `IGNORED_PORTS` filter
/// - IDE language servers (`rust-analyzer.exe`, `pylsp.exe`) — user
///   might want to see their listen ports
///
/// `#[allow(dead_code)]` because the only runtime caller is inside
/// `#[cfg(windows)] mod windows_impl`. On non-Windows non-test builds
/// the constant compiles but is unreferenced — keeping it cross-platform
/// compilable lets the parser_tests module exercise it on Linux CI
/// without a `#[cfg(windows)]` test gate that would silently skip
/// regressions until they reach a Windows runner.
#[allow(dead_code)]
const WINDOWS_SYSTEM_PROCESS_NAMES: &[&str] = &[
    "System",
    "Idle",
    "System Idle Process",
    "smss.exe",
    "csrss.exe",
    "wininit.exe",
    "winlogon.exe",
    "services.exe",
    "lsass.exe",               // Local Security Authority
    "lsm.exe",
    "svchost.exe",
    "dwm.exe",
    "fontdrvhost.exe",
    "spoolsv.exe",
    "SearchIndexer.exe",
    "SearchProtocolHost.exe",
    "SearchFilterHost.exe",
    "MsMpEng.exe",
    "NisSrv.exe",
    "SecurityHealthService.exe", // Windows Security
    "TrustedInstaller.exe",
    "WmiPrvSE.exe",
    "dllhost.exe",
    "taskhostw.exe",
    "RuntimeBroker.exe",
    "ApplicationFrameHost.exe",
];

/// Returns true if the given process name matches a known Windows
/// system process. Case-insensitive ASCII comparison.
///
/// Cross-platform pure function: no Windows-specific syscalls or types,
/// so the test suite can validate it on Linux CI before it reaches a
/// Windows runner. Only called from the Windows-specific
/// `detect_listening_ports` path; Linux's own port detection uses
/// `/proc/*/fd/` permissions to filter system processes implicitly,
/// so this helper isn't invoked there.
///
/// See `WINDOWS_SYSTEM_PROCESS_NAMES` for the rationale on which names
/// are included and which are intentionally absent.
///
/// `#[allow(dead_code)]` for the same reason as the constant above:
/// the runtime caller is `#[cfg(windows)]`-gated but Linux test builds
/// reference the function via `parser_tests`, so we keep it
/// unconditionally compiled and just suppress the dead-code warning
/// on non-Windows non-test builds.
#[allow(dead_code)]
fn is_windows_system_process(process_name: &str) -> bool {
    WINDOWS_SYSTEM_PROCESS_NAMES
        .iter()
        .any(|sys| sys.eq_ignore_ascii_case(process_name))
}

fn is_codemux_internal_port(port: u16) -> bool {
    port >= 9222
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PortInfo {
    pub port: u16,
    pub pid: u32,
    pub process_name: String,
    pub workspace_id: Option<String>,
    pub label: Option<String>,
    /// Where this port was discovered. `None` for the OS-level scan
    /// (`/proc` on Linux, `netstat` on Windows); `Some("docker")` for a
    /// published container port surfaced via the Docker CLI. The frontend
    /// uses this to render container ports under a dedicated "Docker" group.
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct StaticPortsConfig {
    ports: Vec<StaticPortEntry>,
}

#[derive(Debug, Clone, Deserialize)]
struct StaticPortEntry {
    port: u16,
    label: String,
}

#[derive(Default)]
pub struct PortScanCache {
    static_ports: HashMap<PathBuf, StaticPortsCacheEntry>,
    docker: DockerOutputCache,
}

struct StaticPortsCacheEntry {
    contents: Vec<u8>,
    config: Option<StaticPortsConfig>,
}

const DOCKER_REFRESH_INTERVAL: Duration = Duration::from_secs(15);
const DOCKER_COMMAND_TIMEOUT: Duration = Duration::from_secs(5);

const DOCKER_MAX_CONSECUTIVE_FAILURES: u32 = 2;

#[derive(Default)]
struct DockerOutputCache {
    last_attempt: Option<Instant>,
    last_success: Option<String>,
    consecutive_failures: u32,
}

impl DockerOutputCache {
    fn output_at(
        &mut self,
        now: Instant,
        refresh: impl FnOnce() -> Option<String>,
    ) -> Option<String> {
        let due = self
            .last_attempt
            .map(|last| now.saturating_duration_since(last) >= DOCKER_REFRESH_INTERVAL)
            .unwrap_or(true);
        if due {
            self.last_attempt = Some(now);
            match refresh() {
                Some(output) => {
                    self.last_success = Some(output);
                    self.consecutive_failures = 0;
                }
                None => {
                    self.consecutive_failures =
                        self.consecutive_failures.saturating_add(1);
                    if self.consecutive_failures >= DOCKER_MAX_CONSECUTIVE_FAILURES {
                        self.last_success = None;
                    }
                }
            }
        }
        self.last_success.clone()
    }
}

/// Detect all listening TCP ports owned by the current user.
///
/// - Linux: parses `/proc/net/tcp` + `/proc/net/tcp6` for LISTEN-state sockets
///   and resolves owning PIDs via `/proc/*/fd/` symlinks.
/// - Windows: shells out to `netstat -ano` and parses LISTENING rows + PID.
///   Process names are resolved with a single `tasklist /NH /FO csv` call per
///   scan so we don't spawn one process per detected port.
/// - Other platforms: returns an empty list.
pub fn detect_listening_ports() -> Vec<PortInfo> {
    #[cfg(target_os = "linux")]
    {
        linux_detect_listening_ports()
    }
    #[cfg(windows)]
    {
        windows_impl::detect_listening_ports()
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
fn linux_detect_listening_ports() -> Vec<PortInfo> {
    let listening = parse_proc_net_tcp();
    if listening.is_empty() {
        return Vec::new();
    }

    let inode_to_port: HashMap<u64, u16> = listening.into_iter().collect();
    resolve_pids_for_inodes(&inode_to_port)
}

#[cfg(target_os = "linux")]
fn parse_proc_net_tcp() -> Vec<(u64, u16)> {
    let mut results = Vec::new();
    for path in &["/proc/net/tcp", "/proc/net/tcp6"] {
        if let Ok(contents) = fs::read_to_string(path) {
            for line in contents.lines().skip(1) {
                if let Some(entry) = parse_tcp_line(line) {
                    if !IGNORED_PORTS.contains(&entry.1) && !is_codemux_internal_port(entry.1) {
                        results.push(entry);
                    }
                }
            }
        }
    }
    results
}

#[cfg(target_os = "linux")]
fn parse_tcp_line(line: &str) -> Option<(u64, u16)> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.len() < 10 {
        return None;
    }

    let state = fields[3];
    if state != "0A" {
        return None;
    }

    let local_addr = fields[1];
    let port_hex = local_addr.split(':').nth(1)?;
    let port = u16::from_str_radix(port_hex, 16).ok()?;

    let inode = fields[9].parse::<u64>().ok()?;
    if inode == 0 {
        return None;
    }

    Some((inode, port))
}

#[cfg(target_os = "linux")]
fn resolve_pids_for_inodes(inode_to_port: &HashMap<u64, u16>) -> Vec<PortInfo> {
    let mut results = Vec::new();
    let mut seen_ports = std::collections::HashSet::new();

    let Ok(proc_dir) = fs::read_dir("/proc") else {
        return results;
    };

    for entry in proc_dir.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();

        let pid: u32 = match name_str.parse() {
            Ok(p) => p,
            Err(_) => continue,
        };

        let fd_dir = format!("/proc/{}/fd", pid);
        let Ok(fds) = fs::read_dir(&fd_dir) else {
            continue;
        };

        for fd_entry in fds.flatten() {
            let Ok(link) = fs::read_link(fd_entry.path()) else {
                continue;
            };
            let link_str = link.to_string_lossy();

            if let Some(inode_str) = link_str.strip_prefix("socket:[").and_then(|s| s.strip_suffix(']')) {
                if let Ok(inode) = inode_str.parse::<u64>() {
                    if let Some(&port) = inode_to_port.get(&inode) {
                        if seen_ports.insert(port) {
                            let process_name = read_process_name(pid);
                            results.push(PortInfo {
                                port,
                                pid,
                                process_name,
                                workspace_id: None,
                                label: None,
                                source: None,
                            });
                        }
                    }
                }
            }
        }
    }

    results.sort_by_key(|p| p.port);
    results
}

#[cfg(target_os = "linux")]
fn read_process_name(pid: u32) -> String {
    fs::read_to_string(format!("/proc/{}/comm", pid))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "unknown".into())
}

/// Read the parent PID for the given pid.
///
/// - Linux: parses `/proc/{pid}/stat`.
/// - Windows: best-effort via `wmic process get ProcessId,ParentProcessId`.
///   Returns `None` if the lookup fails — ancestor attribution is a
///   nice-to-have, not a correctness requirement.
fn read_ppid(pid: u32) -> Option<u32> {
    #[cfg(target_os = "linux")]
    {
        linux_read_ppid(pid)
    }
    #[cfg(windows)]
    {
        windows_impl::read_ppid(pid)
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = pid;
        None
    }
}

#[cfg(target_os = "linux")]
fn linux_read_ppid(pid: u32) -> Option<u32> {
    let stat = fs::read_to_string(format!("/proc/{}/stat", pid)).ok()?;
    let after_comm = stat.rfind(')')? + 2;
    let remainder = stat.get(after_comm..)?;
    let fields: Vec<&str> = remainder.split_whitespace().collect();
    fields.get(1)?.parse().ok()
}

#[allow(dead_code)]
///
/// netstat layout (localized headers are skipped because we match on the
/// literal "LISTENING" state):
///
/// ```text
///   Proto  Local Address     Foreign Address   State        PID
///   TCP    0.0.0.0:135       0.0.0.0:0         LISTENING    1024
///   TCP    [::]:135          [::]:0            LISTENING    1024
/// ```
///
/// IPv4 and IPv6 addresses both end with `:<port>`, so the last `:` is the
/// split point. Filters applied:
///   - non-`TCP` rows → skipped (UDP, headers, blank lines)
///   - non-`LISTENING` state → skipped (ESTABLISHED, TIME_WAIT, etc.)
///   - port in `IGNORED_PORTS` or Codemux-internal range → skipped
///   - duplicates (same port on IPv4 + IPv6) → first wins
///   - unparseable port or PID → skipped (not an error)
fn parse_netstat_output(
    stdout: &str,
    process_names: &HashMap<u32, String>,
) -> Vec<PortInfo> {
    let mut results: Vec<PortInfo> = Vec::new();
    let mut seen_ports: std::collections::HashSet<u16> = std::collections::HashSet::new();

    for line in stdout.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 5 {
            continue;
        }
        if fields[0] != "TCP" {
            continue;
        }
        if fields[3] != "LISTENING" {
            continue;
        }

        let local_addr = fields[1];
        let Some(port_str) = local_addr.rsplit(':').next() else {
            continue;
        };
        let Ok(port) = port_str.parse::<u16>() else {
            continue;
        };
        if IGNORED_PORTS.contains(&port) || is_codemux_internal_port(port) {
            continue;
        }
        if !seen_ports.insert(port) {
            continue;
        }

        let Ok(pid) = fields[4].parse::<u32>() else {
            continue;
        };

        let process_name = process_names
            .get(&pid)
            .cloned()
            .unwrap_or_else(|| "unknown".into());

        results.push(PortInfo {
            port,
            pid,
            process_name,
            workspace_id: None,
            label: None,
            source: None,
        });
    }

    results.sort_by_key(|p| p.port);
    results
}

#[allow(dead_code)]
///
/// CSV rows look like:
/// ```text
/// "svchost.exe","1024","Services","0","12,345 K"
/// ```
///
/// We only care about the first two fields (name, pid). The parser is
/// deliberately minimal — no real CSV library — because tasklist's output
/// format is fixed and well-documented. Malformed lines (wrong quote
/// count, non-numeric pid) are silently skipped so a garbage process
/// entry can't crash port detection.
fn parse_tasklist_csv(stdout: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(3, ',');
        let Some(name_field) = parts.next() else {
            continue;
        };
        let Some(pid_field) = parts.next() else {
            continue;
        };
        let name = name_field.trim().trim_matches('"').to_string();
        let pid_str = pid_field.trim().trim_matches('"');
        if let Ok(pid) = pid_str.parse::<u32>() {
            if !name.is_empty() {
                map.insert(pid, name);
            }
        }
    }
    map
}

#[cfg(windows)]
mod windows_impl {
    use super::{
        is_codemux_internal_port, is_windows_system_process, parse_netstat_output,
        parse_tasklist_csv, PortInfo, IGNORED_PORTS,
    };
    use std::collections::HashMap;
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    /// CREATE_NO_WINDOW — suppresses the console flash when a GUI Tauri app
    /// shells out to `netstat.exe` or `tasklist.exe`. `ports::scan_ports_with_cache`
    /// runs every 3 seconds, so a visible console would be extremely
    /// disruptive. Value from Win32 ProcessCreationFlags.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn silent_command(program: &str) -> Command {
        let mut cmd = Command::new(program);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    /// Detect all listening TCP ports on Windows.
    ///
    /// Thin I/O wrapper: shells out to `netstat` and `tasklist` with
    /// `CREATE_NO_WINDOW` (suppresses the console flash that would
    /// otherwise appear every 3 seconds under `scan_ports_with_cache`), then
    /// delegates all parsing to the top-level `parse_netstat_output`
    /// function — which is cross-platform and unit-tested on Linux CI.
    ///
    /// After parsing, applies a Windows-specific system-process filter:
    /// drops ports owned by `System`, `svchost.exe`, `lsass.exe`, and
    /// other core Windows services. This matches Linux behavior, where
    /// `/proc/*/fd/` permissions implicitly filter system-owned sockets
    /// at the inode→PID resolution step. Without this filter the UI
    /// shows 16+ system ports (135 RPC, 139 NetBIOS, 445 SMB, etc.)
    /// that have no developer relevance.
    ///
    /// Filter is post-parse rather than inside `parse_netstat_output`
    /// so the parser stays a pure cross-platform string function and
    /// the Windows-specific behavior lives in Windows-specific code.
    pub fn detect_listening_ports() -> Vec<PortInfo> {
        let netstat = match silent_command("netstat").args(["-ano"]).output() {
            Ok(o) if o.status.success() => o,
            _ => return Vec::new(),
        };
        let stdout = String::from_utf8_lossy(&netstat.stdout);
        let process_names = load_process_names();
        let mut ports = parse_netstat_output(&stdout, &process_names);
        // Drop ports owned by Windows system processes. See
        // `is_windows_system_process` for the list and rationale.
        ports.retain(|p| !is_windows_system_process(&p.process_name));
        ports
    }

    fn load_process_names() -> HashMap<u32, String> {
        let output = match silent_command("tasklist")
            .args(["/NH", "/FO", "csv"])
            .output()
        {
            Ok(o) if o.status.success() => o,
            _ => return HashMap::new(),
        };
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_tasklist_csv(&stdout)
    }

    /// Best-effort parent-PID lookup via `wmic`. Returns `None` if wmic is
    /// missing (newer Windows 11 images) or the process has exited — callers
    /// use the PPID walk only for workspace attribution, which gracefully
    /// degrades to "unassigned" when unresolved.
    pub fn read_ppid(pid: u32) -> Option<u32> {
        let output = silent_command("wmic")
            .args([
                "process",
                "where",
                &format!("ProcessId={pid}"),
                "get",
                "ParentProcessId",
                "/value",
            ])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            if let Some(rest) = line.trim().strip_prefix("ParentProcessId=") {
                return rest.trim().parse::<u32>().ok();
            }
        }
        None
    }

}

fn find_ancestor_pid(pid: u32, ancestors: &HashMap<u32, String>) -> Option<u32> {
    let mut current = pid;
    let mut visited = std::collections::HashSet::new();

    loop {
        if ancestors.contains_key(&current) {
            return Some(current);
        }
        if current <= 1 || !visited.insert(current) {
            return None;
        }
        current = read_ppid(current)?;
    }
}

pub fn resolve_workspace_associations(
    ports: &mut Vec<PortInfo>,
    session_pids: &HashMap<String, u32>,
    session_workspaces: &HashMap<String, String>,
) {
    let pid_to_workspace: HashMap<u32, String> = session_pids
        .iter()
        .filter_map(|(session_id, &pid)| {
            session_workspaces
                .get(session_id)
                .map(|ws_id| (pid, ws_id.clone()))
        })
        .collect();

    if pid_to_workspace.is_empty() {
        return;
    }

    for port in ports.iter_mut() {
        if let Some(ancestor_pid) = find_ancestor_pid(port.pid, &pid_to_workspace) {
            port.workspace_id = pid_to_workspace.get(&ancestor_pid).cloned();
        }
    }
}

fn materialize_static_ports(config: StaticPortsConfig, workspace_id: &str) -> Vec<PortInfo> {
    config
        .ports
        .into_iter()
        .map(|entry| PortInfo {
            port: entry.port,
            pid: 0,
            process_name: String::new(),
            workspace_id: Some(workspace_id.to_string()),
            label: Some(entry.label),
            source: None,
        })
        .collect()
}

fn load_static_ports_cached(
    cache: &mut PortScanCache,
    workspace_cwd: &str,
    workspace_id: &str,
) -> Option<Vec<PortInfo>> {
    let config_path = Path::new(workspace_cwd).join(".codemux").join("ports.json");
    let contents = match fs::read(&config_path) {
        Ok(contents) => contents,
        Err(_) => {
            cache.static_ports.remove(&config_path);
            return None;
        }
    };

    if let Some(entry) = cache.static_ports.get(&config_path) {
        if entry.contents == contents {
            return entry
                .config
                .clone()
                .map(|config| materialize_static_ports(config, workspace_id));
        }
    }

    let config = serde_json::from_slice(&contents).ok();
    cache.static_ports.insert(
        config_path,
        StaticPortsCacheEntry {
            contents,
            config: config.clone(),
        },
    );
    config.map(|config| materialize_static_ports(config, workspace_id))
}

const DOCKER_PS_FORMAT: &str = "{{.Names}}\\t{{.Label \"com.docker.compose.project.working_dir\"}}\\t{{.Label \"com.docker.compose.service\"}}\\t{{.Ports}}";

static DOCKER_CLI_STATE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Run `docker ps` with [`DOCKER_PS_FORMAT`]. Returns raw stdout, or `None`
/// if docker is unavailable or the command failed. Suppresses the console
/// window on Windows — this runs every 3s, so a flashing console would be
/// unacceptable — mirroring the `netstat`/`tasklist` shell-outs.
fn run_docker_ps() -> Option<String> {
    use std::sync::atomic::Ordering;

    if DOCKER_CLI_STATE.load(Ordering::Relaxed) == 2 {
        return None;
    }

    let mut cmd = std::process::Command::new("docker");
    cmd.args(["ps", "--no-trunc", "--format", DOCKER_PS_FORMAT]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW — no console flash on the 3s heartbeat.
        cmd.creation_flags(0x0800_0000);
    }

    match crate::git_provider::exec::run_timed(cmd, DOCKER_COMMAND_TIMEOUT) {
        Ok(output) if output.success => {
            DOCKER_CLI_STATE.store(1, Ordering::Relaxed);
            Some(output.stdout)
        }
        Ok(_) => None,
        Err(crate::git_provider::exec::TimedFailure::Spawn(e)) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                DOCKER_CLI_STATE.store(2, Ordering::Relaxed);
            }
            None
        }
        Err(crate::git_provider::exec::TimedFailure::Wait(_))
        | Err(crate::git_provider::exec::TimedFailure::Timeout)
        | Err(crate::git_provider::exec::TimedFailure::OutputTooLarge { .. }) => None,
    }
}

#[cfg(test)]
fn detect_docker_ports(workspace_paths: &HashMap<String, String>) -> Vec<PortInfo> {
    if workspace_paths.is_empty() {
        return Vec::new();
    }
    let Some(stdout) = run_docker_ps() else {
        return Vec::new();
    };
    parse_docker_ps_output(&stdout, workspace_paths)
}

fn detect_docker_ports_cached(
    cache: &mut DockerOutputCache,
    workspace_paths: &HashMap<String, String>,
) -> Vec<PortInfo> {
    if workspace_paths.is_empty() {
        return Vec::new();
    }
    let Some(stdout) = cache.output_at(Instant::now(), run_docker_ps) else {
        return Vec::new();
    };
    parse_docker_ps_output(&stdout, workspace_paths)
}

fn parse_docker_ps_output(
    stdout: &str,
    workspace_paths: &HashMap<String, String>,
) -> Vec<PortInfo> {
    let mut results: Vec<PortInfo> = Vec::new();
    let mut seen_ports: std::collections::HashSet<u16> = std::collections::HashSet::new();

    for line in stdout.lines() {
        let mut fields = line.splitn(4, '\t');
        let (Some(name), Some(working_dir), Some(service), Some(ports_str)) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            continue;
        };

        let name = name.trim();
        let working_dir = working_dir.trim().trim_end_matches('/');
        if working_dir.is_empty() {
            continue;
        }
        let Some(workspace_id) = workspace_paths.get(working_dir) else {
            continue;
        };
        let service = service.trim();

        for segment in ports_str.split(',') {
            let segment = segment.trim();
            let Some((host_side, _container_side)) = segment.split_once("->") else {
                continue;
            };
            if !segment.ends_with("/tcp") {
                continue;
            }
            let Some(port_str) = host_side.rsplit(':').next() else {
                continue;
            };
            let Ok(port) = port_str.parse::<u16>() else {
                continue;
            };
            if is_codemux_internal_port(port) {
                continue;
            }
            if !seen_ports.insert(port) {
                continue;
            }

            results.push(PortInfo {
                port,
                pid: 0,
                process_name: service.to_string(),
                workspace_id: Some(workspace_id.clone()),
                label: Some(name.to_string()),
                source: Some("docker".to_string()),
            });
        }
    }

    results.sort_by_key(|p| p.port);
    results
}

pub fn scan_ports_with_cache(
    cache: &mut PortScanCache,
    session_pids: &HashMap<String, u32>,
    session_workspaces: &HashMap<String, String>,
    workspace_cwds: &HashMap<String, String>,
    workspace_paths: &HashMap<String, String>,
) -> Vec<PortInfo> {
    let mut static_workspace_ids = std::collections::HashSet::new();
    let mut all_ports = Vec::new();
    let mut active_config_paths = std::collections::HashSet::new();

    for (ws_id, cwd) in workspace_cwds {
        active_config_paths.insert(Path::new(cwd).join(".codemux").join("ports.json"));
        if let Some(static_ports) = load_static_ports_cached(cache, cwd, ws_id) {
            static_workspace_ids.insert(ws_id.clone());
            all_ports.extend(static_ports);
        }
    }
    cache
        .static_ports
        .retain(|path, _| active_config_paths.contains(path));

    let mut detected = detect_listening_ports();
    resolve_workspace_associations(&mut detected, session_pids, session_workspaces);

    for port in detected {
        let dominated_by_static = port
            .workspace_id
            .as_ref()
            .map(|ws_id| static_workspace_ids.contains(ws_id))
            .unwrap_or(false);
        if !dominated_by_static {
            all_ports.push(port);
        }
    }

    let docker_ports = detect_docker_ports_cached(&mut cache.docker, workspace_paths);
    if !docker_ports.is_empty() {
        let mut existing: std::collections::HashSet<u16> =
            all_ports.iter().map(|p| p.port).collect();
        for dp in docker_ports {
            let dominated_by_static = dp
                .workspace_id
                .as_ref()
                .map(|ws_id| static_workspace_ids.contains(ws_id))
                .unwrap_or(false);
            if dominated_by_static {
                continue;
            }
            if existing.contains(&dp.port) {
                all_ports.retain(|p| p.port != dp.port);
            }
            existing.insert(dp.port);
            all_ports.push(dp);
        }
    }

    all_ports.sort_by_key(|p| p.port);
    all_ports
}

#[cfg(test)]
mod parser_tests {
    use super::{
        is_windows_system_process, parse_netstat_output, parse_tasklist_csv, PortInfo,
    };
    use std::collections::HashMap;

    const NETSTAT_FIXTURE: &str = "\
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       12345
  TCP    0.0.0.0:80             0.0.0.0:0              LISTENING       4
  TCP    0.0.0.0:3950           0.0.0.0:0              LISTENING       9999
  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       54321
  TCP    [::]:5173              [::]:0                 LISTENING       12345
  TCP    192.168.1.10:443       93.184.216.34:443      ESTABLISHED     67890
  UDP    0.0.0.0:5353           *:*                                    2468
";

    fn empty_process_names() -> HashMap<u32, String> {
        HashMap::new()
    }

    #[test]
    fn test_parse_netstat_output_happy_path() {
        let process_names = empty_process_names();
        let ports = parse_netstat_output(NETSTAT_FIXTURE, &process_names);

        let got_ports: Vec<u16> = ports.iter().map(|p| p.port).collect();
        assert_eq!(
            got_ports,
            vec![3950, 5173, 8080],
            "unexpected ports: {got_ports:?}"
        );

        let pid_for = |port: u16| ports.iter().find(|p| p.port == port).map(|p| p.pid);
        assert_eq!(pid_for(5173), Some(12345));
        assert_eq!(pid_for(8080), Some(54321));

        for port in &ports {
            assert_eq!(port.process_name, "unknown");
        }
    }

    #[test]
    fn test_parse_netstat_output_uses_process_names() {
        let mut process_names = HashMap::new();
        process_names.insert(12345, "node.exe".to_string());

        let ports = parse_netstat_output(NETSTAT_FIXTURE, &process_names);
        let port_5173 = ports.iter().find(|p| p.port == 5173).expect("5173");
        let port_8080 = ports.iter().find(|p| p.port == 8080).expect("8080");

        assert_eq!(port_5173.process_name, "node.exe");
        assert_eq!(
            port_8080.process_name, "unknown",
            "unmapped pids must fall back to 'unknown'"
        );
    }

    #[test]
    fn test_parse_netstat_output_ipv6_entry_works_when_ipv4_absent() {
        let fixture = "\
  Proto  Local Address    Foreign Address    State        PID
  TCP    [::]:7890        [::]:0             LISTENING    777
";
        let ports = parse_netstat_output(fixture, &empty_process_names());
        assert_eq!(ports.len(), 1);
        assert_eq!(ports[0].port, 7890);
        assert_eq!(ports[0].pid, 777);
    }

    #[test]
    fn test_parse_netstat_empty_output() {
        let ports = parse_netstat_output("", &empty_process_names());
        assert!(
            ports.is_empty(),
            "empty input must produce empty vec, got {ports:?}"
        );

        let ports = parse_netstat_output("   \n\n\t\n", &empty_process_names());
        assert!(ports.is_empty());
    }

    #[test]
    fn test_parse_netstat_malformed_lines_are_skipped() {
        let fixture = "\
not-a-header
TCP
TCP without-port LISTENING
TCP 0.0.0.0: 0.0.0.0:0 LISTENING notapid
TCP 0.0.0.0:abc 0.0.0.0:0 LISTENING 1234
TCP 0.0.0.0:9000 0.0.0.0:0 LISTENING 1234
";
        let ports = parse_netstat_output(fixture, &empty_process_names());
        assert_eq!(ports.len(), 1);
        assert_eq!(ports[0].port, 9000);
        assert_eq!(ports[0].pid, 1234);
    }

    #[test]
    fn test_parse_netstat_dedups_ipv4_ipv6_pair() {
        let fixture = "\
  TCP    0.0.0.0:4500   0.0.0.0:0  LISTENING  111
  TCP    [::]:4500      [::]:0     LISTENING  222
";
        let ports = parse_netstat_output(fixture, &empty_process_names());
        assert_eq!(ports.len(), 1);
        assert_eq!(ports[0].port, 4500);
        assert_eq!(
            ports[0].pid, 111,
            "first row wins on dedup — should be the IPv4 entry"
        );
    }

    #[test]
    fn test_parse_netstat_results_sorted_by_port() {
        let fixture = "\
  TCP    0.0.0.0:9000   0.0.0.0:0  LISTENING  1
  TCP    0.0.0.0:5000   0.0.0.0:0  LISTENING  2
  TCP    0.0.0.0:7000   0.0.0.0:0  LISTENING  3
";
        let ports = parse_netstat_output(fixture, &empty_process_names());
        let got: Vec<u16> = ports.iter().map(|p| p.port).collect();
        assert_eq!(got, vec![5000, 7000, 9000]);
    }

    #[test]
    fn test_parse_netstat_filters_ignored_and_codemux_internal_ports() {
        let fixture = "\
  TCP    0.0.0.0:22     0.0.0.0:0  LISTENING  11
  TCP    0.0.0.0:80     0.0.0.0:0  LISTENING  22
  TCP    0.0.0.0:443    0.0.0.0:0  LISTENING  33
  TCP    0.0.0.0:5432   0.0.0.0:0  LISTENING  44
  TCP    0.0.0.0:3950   0.0.0.0:0  LISTENING  55
  TCP    0.0.0.0:4100   0.0.0.0:0  LISTENING  66
  TCP    0.0.0.0:9222   0.0.0.0:0  LISTENING  77
  TCP    0.0.0.0:9500   0.0.0.0:0  LISTENING  88
  TCP    0.0.0.0:8080   0.0.0.0:0  LISTENING  99
";
        let ports = parse_netstat_output(fixture, &empty_process_names());
        let got: Vec<u16> = ports.iter().map(|p| p.port).collect();
        assert_eq!(got, vec![3950, 4100, 8080]);
    }

    #[test]
    fn test_parse_netstat_never_panics() {
        let _ = parse_netstat_output("\x00\x01\x02", &empty_process_names());
        let _ = parse_netstat_output("TCP", &empty_process_names());
        let _ = parse_netstat_output("TCP\tTCP\tTCP\tTCP\tTCP", &empty_process_names());
        let _ = parse_netstat_output(
            "  TCP    0.0.0.0:99999  0.0.0.0:0  LISTENING  1234\n",
            &empty_process_names(),
        );
        let _ = parse_netstat_output(
            "  TCP    0.0.0.0:9000  0.0.0.0:0  LISTENING  999999999999999\n",
            &empty_process_names(),
        );
    }

    #[test]
    fn test_parse_tasklist_csv_happy_path() {
        let fixture = r#""svchost.exe","1024","Services","0","12,345 K"
"node.exe","5678","Console","1","45,678 K"
"chrome.exe","9999","Console","1","123,456 K"
"#;
        let map = parse_tasklist_csv(fixture);
        assert_eq!(map.get(&1024), Some(&"svchost.exe".to_string()));
        assert_eq!(map.get(&5678), Some(&"node.exe".to_string()));
        assert_eq!(map.get(&9999), Some(&"chrome.exe".to_string()));
        assert_eq!(map.len(), 3);
    }

    #[test]
    fn test_parse_tasklist_csv_skips_malformed_rows() {
        let fixture = r#""only-one-field"
"name","not-a-number","rest"
"","1234","rest"
"valid.exe","4321","rest"
"#;
        let map = parse_tasklist_csv(fixture);
        assert_eq!(map.len(), 1);
        assert_eq!(map.get(&4321), Some(&"valid.exe".to_string()));
        assert!(parse_tasklist_csv("").is_empty());
        assert!(parse_tasklist_csv("\n\n\t\n").is_empty());
    }

    #[test]
    fn test_is_windows_system_process_matches_only_system_owners() {
        // PID 4 "System" owns 139 NetBIOS and 445 SMB; svchost.exe owns 135
        // RPC and the dynamic RPC ports from the user report; lsass and
        // Defender bind RPC/inspection ports; Windows Search binds ports for
        // content extraction. Tasklist casing varies by locale and version.
        for name in [
            "System", "Idle", "System Idle Process", "svchost.exe", "lsass.exe",
            "MsMpEng.exe", "NisSrv.exe", "SecurityHealthService.exe",
            "SearchIndexer.exe", "SearchProtocolHost.exe", "SearchFilterHost.exe",
            "SVCHOST.EXE", "svchost.EXE", "SvcHost.Exe", "SYSTEM", "system",
        ] {
            assert!(is_windows_system_process(name), "{name} should be filtered");
        }
        for name in [
            "node.exe", "python.exe", "python3.exe", "ruby.exe", "rustc.exe",
            "cargo.exe", "go.exe", "java.exe", "dotnet.exe", "php.exe", "deno.exe",
            "bun.exe", "chrome.exe", "firefox.exe", "msedge.exe", "brave.exe",
            "postgres.exe", "mysqld.exe", "redis-server.exe", "mongod.exe",
            "rust-analyzer.exe", "pylsp.exe", "typescript-language-server.exe",
            "clangd.exe", "", "unknown",
        ] {
            assert!(!is_windows_system_process(name), "{name:?} must stay visible");
        }
    }

    fn apply_windows_system_filter(ports: Vec<PortInfo>) -> Vec<PortInfo> {
        ports
            .into_iter()
            .filter(|p| !is_windows_system_process(&p.process_name))
            .collect()
    }

    #[test]
    fn test_windows_system_filter_removes_user_reported_system_ports() {
        // Reproduces the user-reported scenario: a netstat-style port
        // list (parsed) containing a mix of system ports (135, 139,
        // 445, 1042, 1043, 5040) and one legitimate dev server (5173).
        // After applying the filter only the dev server should remain.
        //
        // The PIDs and process names mirror what tasklist produces on
        // a real Windows box — System (PID 4) for SMB/NetBIOS, svchost
        // for RPC and Delivery Optimization. The test simulates the
        // post-parse filter step from `windows_impl::detect_listening_ports`.
        let input = vec![
            PortInfo {
                port: 135,
                pid: 1024,
                process_name: "svchost.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 139,
                pid: 4,
                process_name: "System".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 445,
                pid: 4,
                process_name: "System".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 1042,
                pid: 1024,
                process_name: "svchost.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 1043,
                pid: 1024,
                process_name: "svchost.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 5040,
                pid: 1024,
                process_name: "svchost.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 5173,
                pid: 12345,
                process_name: "node.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
        ];

        let filtered = apply_windows_system_filter(input);

        assert_eq!(
            filtered.len(),
            1,
            "expected only the node.exe dev server to survive, got: {filtered:?}"
        );
        assert_eq!(filtered[0].port, 5173);
        assert_eq!(filtered[0].process_name, "node.exe");
    }

    #[test]
    fn test_windows_system_filter_preserves_user_processes() {
        let input = vec![
            PortInfo {
                port: 3000,
                pid: 100,
                process_name: "node.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 8000,
                pid: 200,
                process_name: "python.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 9229,
                pid: 300,
                process_name: "chrome.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
            PortInfo {
                port: 8080,
                pid: 400,
                process_name: "java.exe".into(),
                workspace_id: None,
                label: None,
                source: None,
            },
        ];

        let filtered = apply_windows_system_filter(input.clone());
        assert_eq!(
            filtered, input,
            "filter must preserve all user processes verbatim"
        );
    }

    #[test]
    fn test_windows_system_filter_preserves_unknown_process_names() {
        let input = vec![PortInfo {
            port: 7777,
            pid: 999,
            process_name: "unknown".into(),
            workspace_id: None,
            label: None,
            source: None,
        }];

        let filtered = apply_windows_system_filter(input.clone());
        assert_eq!(filtered, input, "unknown processes must survive the filter");
    }

    /// End-to-end-ish test of the full Windows pipeline:
    /// netstat fixture → parse_netstat_output → system filter.
    /// Mirrors what `windows_impl::detect_listening_ports` does, except
    /// with a string fixture instead of a real netstat call.
    #[test]
    fn test_full_windows_pipeline_filters_system_and_keeps_user_ports() {
        let fixture = "\
  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1024
  TCP    0.0.0.0:139            0.0.0.0:0              LISTENING       4
  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4
  TCP    0.0.0.0:1042           0.0.0.0:0              LISTENING       1024
  TCP    0.0.0.0:5040           0.0.0.0:0              LISTENING       1024
  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       12345
";
        let mut process_names = HashMap::new();
        process_names.insert(4, "System".to_string());
        process_names.insert(1024, "svchost.exe".to_string());
        process_names.insert(12345, "node.exe".to_string());

        let parsed = parse_netstat_output(fixture, &process_names);
        let parsed_ports: Vec<u16> = parsed.iter().map(|p| p.port).collect();
        assert!(parsed_ports.contains(&5173), "5173 must be parsed");
        assert!(parsed_ports.contains(&135), "135 must be parsed (filter is post-parse)");
        assert!(parsed_ports.contains(&139), "139 must be parsed (filter is post-parse)");
        assert!(parsed_ports.contains(&445), "445 must be parsed (filter is post-parse)");

        let filtered = apply_windows_system_filter(parsed);
        let filtered_ports: Vec<u16> = filtered.iter().map(|p| p.port).collect();
        assert_eq!(
            filtered_ports,
            vec![5173],
            "after the system-process filter only the node.exe dev server should remain"
        );
    }
}

#[cfg(test)]
mod docker_parser_tests {
    use super::parse_docker_ps_output;
    use std::collections::HashMap;

    const WT: &str = "/home/u/.codemux/worktrees/proj/feature-x";
    const WS_ID: &str = "ws-feature-x";

    fn worktree_map() -> HashMap<String, String> {
        let mut m = HashMap::new();
        m.insert(WT.to_string(), WS_ID.to_string());
        m
    }

    fn line(name: &str, working_dir: &str, service: &str, ports: &str) -> String {
        format!("{name}\t{working_dir}\t{service}\t{ports}")
    }

    #[test]
    fn published_port_for_matching_worktree_is_detected() {
        let stdout = line(
            "proj-web-1",
            WT,
            "web",
            "0.0.0.0:8099->8000/tcp, [::]:8099->8000/tcp",
        );
        let ports = parse_docker_ps_output(&stdout, &worktree_map());

        assert_eq!(ports.len(), 1, "IPv4+IPv6 double-publish must dedupe to one");
        let p = &ports[0];
        assert_eq!(p.port, 8099);
        assert_eq!(p.label.as_deref(), Some("proj-web-1"), "label = container name");
        assert_eq!(p.process_name, "web", "process_name = compose service");
        assert_eq!(p.workspace_id.as_deref(), Some(WS_ID));
        assert_eq!(p.source.as_deref(), Some("docker"));
        assert_eq!(p.pid, 0, "Docker ports carry no OS pid");
    }

    #[test]
    fn unpublished_udp_and_foreign_containers_are_ignored() {
        for (stdout, map, why) in [
            (line("proj-db-1", WT, "db", "5432/tcp, 8000/tcp"), worktree_map(), "no host binding"),
            (line("proj-dns-1", WT, "dns", "0.0.0.0:5353->53/udp"), worktree_map(), "UDP"),
            (line("random-redis-1", "/opt/other/stack", "redis", "0.0.0.0:6400->6379/tcp"), worktree_map(), "outside worktrees"),
            (line("proj-web-1", WT, "web", "0.0.0.0:8099->8000/tcp"), HashMap::new(), "no open workspaces"),
        ] {
            assert!(parse_docker_ps_output(&stdout, &map).is_empty(), "{why}");
        }
    }

    #[test]
    fn codemux_internal_ports_are_skipped() {
        let stdout = line(
            "proj-svc-1",
            WT,
            "svc",
            "127.0.0.1:4000->80/tcp, 127.0.0.1:9300->80/tcp, 127.0.0.1:8090->80/tcp",
        );
        let ports = parse_docker_ps_output(&stdout, &worktree_map());
        let nums: Vec<u16> = ports.iter().map(|p| p.port).collect();
        assert_eq!(nums, vec![4000, 8090]);
    }

    #[test]
    fn multiple_services_in_one_project_each_appear() {
        let stdout = format!(
            "{}\n{}\n{}",
            line("proj-web-1", WT, "web", "127.0.0.1:7000->7000/tcp"),
            line("proj-api-1", WT, "api", "127.0.0.1:8080->8080/tcp"),
            line("proj-cache-1", WT, "cache", "6379/tcp"),
        );
        let ports = parse_docker_ps_output(&stdout, &worktree_map());
        let nums: Vec<u16> = ports.iter().map(|p| p.port).collect();
        assert_eq!(nums, vec![7000, 8080], "results are sorted by port");
        let services: Vec<&str> = ports.iter().map(|p| p.process_name.as_str()).collect();
        assert_eq!(services, vec!["web", "api"]);
    }

    #[test]
    fn trailing_slash_in_working_dir_still_matches() {
        let with_slash = format!("{WT}/");
        let stdout = line("proj-web-1", &with_slash, "web", "0.0.0.0:9090->80/tcp");
        let ports = parse_docker_ps_output(&stdout, &worktree_map());
        assert_eq!(ports.len(), 1);
        assert_eq!(ports[0].port, 9090);
    }

    #[test]
    fn blank_and_malformed_lines_are_skipped() {
        let stdout = format!(
            "\n{}\nshort-line-no-tabs\n{}",
            line("proj-web-1", WT, "web", "0.0.0.0:8099->8000/tcp"),
            "name-only\tdir-only",
        );
        let ports = parse_docker_ps_output(&stdout, &worktree_map());
        assert_eq!(ports.len(), 1);
        assert_eq!(ports[0].port, 8099);
    }

    #[test]
    fn chat_children_do_not_take_their_parents_compose_ports() {
        use crate::state::AppStateStore;
        let store = AppStateStore::default();
        let parent = store.create_empty_workspace_at_path(WT.into()).0;
        store.set_workspace_worktree(&parent, WT.to_string(), "Parent".into());
        let children: Vec<String> = ["Child A", "Child B"]
            .into_iter()
            .map(|title| {
                let id = AppStateStore::reserve_workspace_id();
                store.create_chat_child_workspace(&id, &parent, WT, title).unwrap();
                id.0
            })
            .collect();
        let stdout = line("proj-web-1", WT, "web", "0.0.0.0:8099->8000/tcp");
        for _ in 0..2 {
            let ports = parse_docker_ps_output(&stdout, &store.all_workspace_paths());
            assert_eq!(ports[0].workspace_id.as_deref(), Some(parent.as_str()));
        }
        store.close_workspace(&parent).unwrap();
        for _ in 0..2 {
            let ports = parse_docker_ps_output(&stdout, &store.all_workspace_paths());
            assert_eq!(ports[0].workspace_id.as_deref(), Some(children[0].as_str()));
        }
    }
}

#[cfg(test)]
mod cache_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn static_config_reloads_when_its_contents_change() {
        let temp = tempfile::TempDir::new().unwrap();
        let config_dir = temp.path().join(".codemux");
        fs::create_dir_all(&config_dir).unwrap();
        let config_path = config_dir.join("ports.json");
        fs::write(&config_path, r#"{"ports":[{"port":3000,"label":"web"}]}"#).unwrap();

        let mut cache = PortScanCache::default();
        let cwd = temp.path().to_string_lossy();
        let first = load_static_ports_cached(&mut cache, &cwd, "ws").unwrap();
        assert_eq!(first[0].port, 3000);

        fs::write(
            &config_path,
            r#"{"ports":[{"port":3001,"label":"web-longer"}]}"#,
        )
        .unwrap();
        let second = load_static_ports_cached(&mut cache, &cwd, "ws").unwrap();
        assert_eq!(second[0].port, 3001);

        fs::remove_file(config_path).unwrap();
        assert!(load_static_ports_cached(&mut cache, &cwd, "ws").is_none());
        assert!(cache.static_ports.is_empty());
    }

    #[test]
    fn static_config_reloads_same_length_rewrite_with_unchanged_mtime() {
        let temp = tempfile::TempDir::new().unwrap();
        let config_dir = temp.path().join(".codemux");
        fs::create_dir_all(&config_dir).unwrap();
        let config_path = config_dir.join("ports.json");
        let original = br#"{"ports":[{"port":3000,"label":"web"}]}"#;
        let rewritten = br#"{"ports":[{"port":3001,"label":"web"}]}"#;
        assert_eq!(original.len(), rewritten.len());
        fs::write(&config_path, original).unwrap();

        let original_modified = fs::metadata(&config_path).unwrap().modified().unwrap();
        let mut cache = PortScanCache::default();
        let cwd = temp.path().to_string_lossy();
        let first = load_static_ports_cached(&mut cache, &cwd, "ws").unwrap();
        assert_eq!(first[0].port, 3000);

        fs::write(&config_path, rewritten).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&config_path)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(original_modified))
            .unwrap();

        let rewritten_metadata = fs::metadata(&config_path).unwrap();
        assert_eq!(rewritten_metadata.len(), original.len() as u64);
        assert_eq!(rewritten_metadata.modified().unwrap(), original_modified);

        let second = load_static_ports_cached(&mut cache, &cwd, "ws").unwrap();
        assert_eq!(second[0].port, 3001);
    }

    #[test]
    fn docker_output_refreshes_slowly_and_keeps_last_success_on_failure() {
        let mut cache = DockerOutputCache::default();
        let calls = AtomicUsize::new(0);
        let start = Instant::now();

        let first = cache.output_at(start, || {
            calls.fetch_add(1, Ordering::Relaxed);
            Some("first".to_string())
        });
        assert_eq!(first.as_deref(), Some("first"));

        let cached = cache.output_at(start + Duration::from_secs(3), || {
            calls.fetch_add(1, Ordering::Relaxed);
            Some("too-early".to_string())
        });
        assert_eq!(cached.as_deref(), Some("first"));
        assert_eq!(calls.load(Ordering::Relaxed), 1);

        let retained = cache.output_at(start + DOCKER_REFRESH_INTERVAL, || {
            calls.fetch_add(1, Ordering::Relaxed);
            None
        });
        assert_eq!(retained.as_deref(), Some("first"));
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn docker_output_clears_after_repeated_failures_when_daemon_stops() {
        let mut cache = DockerOutputCache::default();
        let start = Instant::now();

        let first = cache.output_at(start, || Some("running".to_string()));
        assert_eq!(first.as_deref(), Some("running"));

        let after_one_failure = cache.output_at(start + DOCKER_REFRESH_INTERVAL, || None);
        assert_eq!(after_one_failure.as_deref(), Some("running"));

        let after_two_failures = cache.output_at(start + 2 * DOCKER_REFRESH_INTERVAL, || None);
        assert_eq!(after_two_failures, None);

        let still_down = cache.output_at(start + 3 * DOCKER_REFRESH_INTERVAL, || None);
        assert_eq!(still_down, None);
    }

    #[test]
    fn docker_output_single_transient_failure_does_not_clear() {
        let mut cache = DockerOutputCache::default();
        let start = Instant::now();

        cache.output_at(start, || Some("running".to_string()));

        let after_blip = cache.output_at(start + DOCKER_REFRESH_INTERVAL, || None);
        assert_eq!(after_blip.as_deref(), Some("running"));

        let recovered = cache.output_at(start + 2 * DOCKER_REFRESH_INTERVAL, || {
            Some("running".to_string())
        });
        assert_eq!(recovered.as_deref(), Some("running"));

        let after_second_blip = cache.output_at(start + 3 * DOCKER_REFRESH_INTERVAL, || None);
        assert_eq!(after_second_blip.as_deref(), Some("running"));
    }

    #[test]
    fn docker_output_returns_when_daemon_recovers() {
        let mut cache = DockerOutputCache::default();
        let start = Instant::now();

        cache.output_at(start, || Some("old".to_string()));
        cache.output_at(start + DOCKER_REFRESH_INTERVAL, || None);
        let cleared = cache.output_at(start + 2 * DOCKER_REFRESH_INTERVAL, || None);
        assert_eq!(cleared, None);

        let recovered =
            cache.output_at(start + 3 * DOCKER_REFRESH_INTERVAL, || Some("new".to_string()));
        assert_eq!(recovered.as_deref(), Some("new"));
    }
}

// ── Live Docker integration test (requires a running Docker daemon) ──────────
//
// `#[ignore]`d so `cargo test` and CI stay hermetic (no docker dependency).
// Unlike the pure-parser tests above, this drives the *real* `detect_docker_ports`
// path — an actual `docker ps` spawn with `DOCKER_PS_FORMAT`, then parse + the
// worktree-scope filter. Run it manually against a labeled container whose
// compose `working_dir` you pass via env:
//
//   docker run -d --name demo \
//     --label com.docker.compose.project.working_dir="$PWD" \
//     --label com.docker.compose.service=web -p 8099:8000 \
//     python:3.12-slim python -m http.server 8000
//   CODEMUX_DOCKER_TEST_WD="$PWD" CODEMUX_DOCKER_TEST_PORT=8099 \
//     cargo test --manifest-path src-tauri/Cargo.toml --lib \
//     docker_live_tests -- --ignored --nocapture
#[cfg(test)]
mod docker_live_tests {
    use super::detect_docker_ports;
    use std::collections::HashMap;

    #[test]
    #[ignore = "requires a running Docker daemon and a labeled test container"]
    fn detects_live_published_port_for_worktree() {
        let wd = std::env::var("CODEMUX_DOCKER_TEST_WD")
            .expect("set CODEMUX_DOCKER_TEST_WD to the container's compose working_dir");
        let expected_port: u16 = std::env::var("CODEMUX_DOCKER_TEST_PORT")
            .expect("set CODEMUX_DOCKER_TEST_PORT")
            .parse()
            .expect("CODEMUX_DOCKER_TEST_PORT must be a u16");

        let mut paths = HashMap::new();
        paths.insert(
            wd.trim_end_matches('/').to_string(),
            "ws-live-test".to_string(),
        );

        let ports = detect_docker_ports(&paths);
        eprintln!("detect_docker_ports({wd}) -> {ports:#?}");

        let hit = ports
            .iter()
            .find(|p| p.port == expected_port)
            .unwrap_or_else(|| panic!("port {expected_port} not detected; got {ports:?}"));
        assert_eq!(hit.source.as_deref(), Some("docker"));
        assert_eq!(hit.workspace_id.as_deref(), Some("ws-live-test"));
        assert!(
            hit.label.as_deref().is_some_and(|l| !l.is_empty()),
            "label should be the container name"
        );
    }

    #[test]
    #[ignore = "requires a running Docker daemon and a labeled test container"]
    fn excludes_live_container_outside_worktrees() {
        let expected_port: u16 = std::env::var("CODEMUX_DOCKER_TEST_PORT")
            .expect("set CODEMUX_DOCKER_TEST_PORT")
            .parse()
            .expect("CODEMUX_DOCKER_TEST_PORT must be a u16");

        let mut paths = HashMap::new();
        paths.insert("/nonexistent/worktree".to_string(), "ws-other".to_string());

        let ports = detect_docker_ports(&paths);
        assert!(
            !ports.iter().any(|p| p.port == expected_port),
            "container outside the workspace path set must be filtered out; got {ports:?}"
        );
    }
}
