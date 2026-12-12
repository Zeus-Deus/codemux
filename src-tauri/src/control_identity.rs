//! Who is calling over the control socket: client names, requested access
//! and whether the process runs under an agent Codemux started.
//!
//! Everything a client says about itself is self-asserted. A name attributes
//! and an access level narrows; neither isolates same-user processes from
//! each other.

use crate::agent_control::{Access, CallerView, ClientName, ControlAccess, ControlCaller, ControlError, ErrorCode};
use crate::owner_auth::OwnerGrant;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::OsString;
use std::sync::OnceLock;

/// Authenticate the OS account on the other end of a local Unix socket.
/// The socket path and a client's claimed identity carry no such proof.
#[cfg(unix)]
pub(crate) fn local_peer_credentials(
    stream: &tokio::net::UnixStream,
) -> std::io::Result<tokio::net::unix::UCred> {
    let peer = stream.peer_cred()?;
    // SAFETY: geteuid takes no arguments and returns the current effective UID.
    if peer.uid() != unsafe { libc::geteuid() } {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Codemux Unix socket requires a peer running as the same user",
        ));
    }
    Ok(peer)
}

/// Present (any value, even empty) on every process Codemux starts for an
/// agent, and inherited by everything that process starts.
pub const AGENT_PROCESS_ENV: &str = "CODEMUX_AGENT_PROCESS";

/// Set by `.mcp.json` entries older Codemux builds wrote into workspace
/// folders. Nothing sets it any more; a `codemux mcp` that still sees it
/// without [`AGENT_PROCESS_ENV`] was started from such a stale file and
/// serves nothing (see `mcp_server`). Kept in the scrub lists so it never
/// passes from an old process into a new terminal.
pub const LEGACY_PROVIDER_ORIGIN_ENV: &str = "CODEMUX_MCP_PROVIDER_ORIGIN";

/// Env that carries an agent's identity. An app or `codemux serve` instance
/// drops it at startup and no user terminal ever inherits it.
pub const AGENT_IDENTITY_ENV_VARS: [&str; 4] = [
    AGENT_PROCESS_ENV,
    crate::mcp::gateway::BRIDGE_URL_ENV,
    crate::mcp::gateway::BRIDGE_TOKEN_ENV,
    LEGACY_PROVIDER_ORIGIN_ENV,
];

/// A client's own defaults for `--client` and `--access`. They describe the
/// process that reads them, so an app or `codemux serve` instance drops them
/// at startup: what its launcher exported must not name or narrow the in-app
/// chats' `codemux mcp` or the terminals it starts.
pub const CLIENT_DEFAULT_ENV_VARS: [&str; 2] = [crate::cli::args::CLIENT_ENV, crate::cli::args::ACCESS_ENV];

/// What a requesting process says about itself on the control socket.
///
/// No `deny_unknown_fields`: a newer CLI may add fields an older app ignores.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ControlClient {
    /// Stable client label (`--client`, or MCP `clientInfo.name`). Becomes `local:<slug>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Requested ceiling. It can only narrow what the socket would otherwise grant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<ControlAccess>,
    /// Present when the process runs under an agent that Codemux started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentProcess>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentProcess {
    /// What started it (`1` for provider runtimes, `opencode`, `automation`,
    /// `resolver`, `mcp`, ...). Diagnostic only, never used to authorize; at
    /// most 32 bytes.
    pub kind: String,
}

impl AgentProcess {
    const MAX_KIND: usize = 32;

    fn from_marker(value: &str) -> Self {
        let mut end = value.len().min(Self::MAX_KIND);
        while !value.is_char_boundary(end) {
            end -= 1;
        }
        let kind = if value.is_empty() { "agent" } else { &value[..end] };
        Self { kind: kind.to_owned() }
    }
}

// One process has one control identity: the CLI and `codemux mcp` set it once
// and every socket call from the process picks it up.
static CLIENT_NAME: OnceLock<String> = OnceLock::new();
static CLIENT_ACCESS: OnceLock<ControlAccess> = OnceLock::new();

/// Names this process's client. The first usable name wins, so `--client`
/// (set at startup) beats a later MCP `clientInfo.name`. Returns whether this
/// call set it.
pub fn set_client_name(raw: &str) -> bool {
    adopt_name(&CLIENT_NAME, raw)
}

/// [`set_client_name`]'s rule for any slot, so tests keep a private one.
pub(crate) fn adopt_name(slot: &OnceLock<String>, raw: &str) -> bool {
    let raw = raw.trim();
    // A name with nothing left of its slug ("---", "") would resolve to the
    // owner on the server, so it does not claim the slot either.
    ClientName::parse(raw).is_some() && slot.set(raw.to_owned()).is_ok()
}

/// Narrows this process's access. The first call wins.
pub fn set_client_access(access: ControlAccess) {
    let _ = CLIENT_ACCESS.set(access);
}

/// The access this process asked for, if it narrowed itself.
pub(crate) fn client_access() -> Option<ControlAccess> {
    CLIENT_ACCESS.get().copied()
}

impl ControlClient {
    /// This process's claim, or `None` when it has nothing to say. The server
    /// still decides whether the peer has owner authority.
    pub fn current() -> Option<Self> {
        Self::from_parts(|key| std::env::var_os(key), CLIENT_NAME.get().map(String::as_str), CLIENT_ACCESS.get().copied())
    }

    /// Pure core of [`current`](Self::current): `var` stands in for the
    /// process env, so tests never read it.
    pub(crate) fn from_parts(
        var: impl Fn(&str) -> Option<OsString>,
        name: Option<&str>,
        access: Option<ControlAccess>,
    ) -> Option<Self> {
        // Presence fails closed: an empty marker still marks an agent.
        let agent = var(AGENT_PROCESS_ENV).map(|value| AgentProcess::from_marker(&value.to_string_lossy()));
        let client = Self { name: name.map(str::to_owned), access, agent };
        (client != Self::default()).then_some(client)
    }

    /// Whether this client asks for less than full access. Such a client must
    /// not talk to a server that would ignore the request (`server_too_old`).
    /// An agent marker sent to an older app keeps that app's behaviour; an
    /// old server cannot be fixed from the client.
    pub(crate) fn narrows(&self) -> bool {
        self.agent.is_none() && matches!(self.access, Some(ControlAccess::ReadOnly | ControlAccess::Supervised))
    }
}

/// Drops an agent identity this process inherited, a launcher's client
/// defaults, and Codemux's Claude Code plugin from an inherited
/// `CLAUDE_CODE_PLUGIN_DIRS`. An app or `codemux serve` started from an
/// agent's, a bot's or a Codemux terminal's shell would otherwise hand them
/// to every terminal, chat sidecar and in-app MCP server it starts. Never
/// call it on CLI paths: they must send the identity.
pub fn scrub_inherited_agent_identity() {
    for key in inherited_identity_vars() {
        if std::env::var_os(key).is_some() {
            // Same pattern and placement as the renderer env scrub: it runs
            // first thing at startup, before other threads read the env.
            unsafe { std::env::remove_var(key) };
        }
    }
    crate::claude_plugin::scrub_inherited_plugin_dirs();
}

/// What [`scrub_inherited_agent_identity`] drops.
fn inherited_identity_vars() -> impl Iterator<Item = &'static str> {
    AGENT_IDENTITY_ENV_VARS.into_iter().chain(CLIENT_DEFAULT_ENV_VARS)
}

// ---------------------------------------------------------------------------
// Agent process ancestry
// ---------------------------------------------------------------------------

/// Records a process Codemux just started for an agent (a provider runtime,
/// OpenCode's server, an automation run, the conflict resolver). The socket
/// then treats it and every descendant as an agent process, even when an MCP
/// client cleared the env marker on the way.
///
/// Any new code that starts a model with tools outside `JsonRpcChild` must
/// call this and set [`AGENT_PROCESS_ENV`].
pub(crate) fn register_agent_process(pid: u32) {
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    ancestry::register(pid);
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let _ = pid;
}

/// Records this app's own `codemux-self` MCP child, which relays in-app
/// chats' Codemux tools to the socket after the registry applied each chat's
/// ceiling (`native_relay_allowed`). Only that exact process is a relay; its
/// descendants stay ordinary agent processes. Call it for nothing else: a
/// relay may run Machine-class commands at its own access.
pub(crate) fn register_relay_process(pid: u32) {
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    relay::register(pid);
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let _ = pid;
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod relay {
    use std::collections::BTreeMap;
    use std::sync::{Mutex, PoisonError};

    /// Registered relays: pid to start time, so a reused pid is not one.
    static RELAYS: Mutex<BTreeMap<u32, u64>> = Mutex::new(BTreeMap::new());

    pub(super) fn register(pid: u32) {
        let Some(start) = super::ancestry::start(pid) else { return };
        let mut relays = RELAYS.lock().unwrap_or_else(PoisonError::into_inner);
        // A relay is restarted, not multiplied: drop the ones that exited.
        relays.retain(|pid, start| super::ancestry::start(*pid) == Some(*start));
        relays.insert(pid, start);
    }

    pub(super) fn is(pid: u32) -> bool {
        let registered = RELAYS.lock().unwrap_or_else(PoisonError::into_inner).get(&pid).copied();
        registered.is_some_and(|start| super::ancestry::start(pid) == Some(start))
    }

    #[cfg(test)]
    pub(super) fn insert(pid: u32, start: u64) {
        RELAYS.lock().unwrap_or_else(PoisonError::into_inner).insert(pid, start);
    }
}

/// What a socket peer's live process ancestry says about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PeerAncestry {
    /// This app's registered `codemux-self` relay process itself.
    Relay,
    /// A registered agent process or one of its descendants.
    Agent,
    /// A live Git, gh or glab ancestor carries the agent marker (or hides its
    /// environment): a repository hook or helper that may have cleared its
    /// own marker. Never the owner; the marker cannot grant writes either.
    SourceControlMarked,
    /// The whole chain to this app, init or the system process was walked and
    /// nothing marks it.
    NotAgent,
    /// The chain could not be walked completely: no or a foreign pid, an
    /// exited or reused ancestor, or excessive depth.
    Unattested,
}

impl PeerAncestry {
    /// Whether owner proof may lift this peer to owner access. Identified
    /// agent processes never get it, whatever they send.
    fn may_prove(self) -> bool {
        matches!(self, Self::NotAgent | Self::Unattested)
    }
}

/// Whether `pid` is a registered agent process or descends from one.
#[cfg(test)]
pub(crate) fn is_agent_descendant(pid: u32) -> bool {
    peer_ancestry(pid) == PeerAncestry::Agent
}

/// Classifies a socket peer by its live ancestry (blocking: reads the OS
/// process table).
pub(crate) fn peer_ancestry(pid: u32) -> PeerAncestry {
    // A relay is also a registered agent root, so it is checked first.
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    { if relay::is(pid) { PeerAncestry::Relay } else { ancestry::status(pid) } }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    { let _ = pid; PeerAncestry::Unattested }
}

/// Git, gh and glab can run repository-controlled hooks or helpers. Their
/// launch helpers add the agent marker, but `Command::output()` hides their
/// pid from registration. The marker on a live ancestor can rule out owner
/// access; it is self-asserted and cannot grant agent write access.
fn source_control_process(name: &str) -> bool {
    matches!(name.trim().to_ascii_lowercase().as_str(), "git" | "git.exe" | "gh" | "gh.exe" | "glab" | "glab.exe")
}

fn agent_env_entry(entry: &str) -> bool {
    entry.split_once('=').is_some_and(|(key, _)| key.eq_ignore_ascii_case(AGENT_PROCESS_ENV))
}

#[cfg(target_os = "linux")]
mod ancestry {
    use super::PeerAncestry;
    use std::collections::BTreeMap;
    use std::sync::{Mutex, PoisonError};

    /// A soft bound. Past it, a registration first prunes dead entries; it
    /// never drops or refuses a live one, because that would fail open.
    pub(super) const PRUNE_AT: usize = 4096;
    /// Deeper process trees than this are not walked.
    const MAX_HOPS: usize = 64;

    /// Registered agent processes: pid to start time. The start time keeps a
    /// reused pid from inheriting the mark.
    static ROOTS: Mutex<BTreeMap<u32, u64>> = Mutex::new(BTreeMap::new());

    /// `(parent pid, start time in clock ticks)` from `/proc/<pid>/stat`.
    pub(super) fn stat(pid: u32) -> Option<(u32, u64)> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // The command name (field 2) may contain spaces and parentheses, so
        // fields are counted after its closing ')': state (3), ppid (4), ...,
        // starttime (22).
        let fields: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
        Some((fields.get(1)?.parse().ok()?, fields.get(19)?.parse().ok()?))
    }

    /// A live process's start time.
    pub(super) fn start(pid: u32) -> Option<u64> {
        stat(pid).map(|(_, start)| start)
    }

    pub(super) fn register(pid: u32) {
        // A process that is already gone has no descendants left to mark.
        if let Some((_, start)) = stat(pid) {
            insert(pid, start);
        }
    }

    pub(super) fn insert(pid: u32, start: u64) {
        let mut roots = ROOTS.lock().unwrap_or_else(PoisonError::into_inner);
        if roots.len() >= PRUNE_AT {
            roots.retain(|pid, start| stat(*pid).is_some_and(|(_, live)| live == *start));
        }
        roots.insert(pid, start);
    }

    pub(super) fn status(pid: u32) -> PeerAncestry {
        if pid == 0 { return PeerAncestry::Unattested; }
        // Walk up to init or to this app (whose own children are not agents
        // unless registered), reading /proc outside the lock. A broken walk
        // still checks the part it read, so a marked Git ancestor or a
        // registered root below the break is not missed.
        let own = std::process::id();
        let mut chain = Vec::new();
        let mut complete = true;
        let mut pid = pid;
        while chain.len() < MAX_HOPS && pid > 1 && pid != own {
            let Some((parent, start)) = stat(pid) else { complete = false; break };
            chain.push((pid, start));
            if parent == 0 { complete = false; break; }
            pid = parent;
        }
        if chain.len() == MAX_HOPS && pid > 1 && pid != own { complete = false; }
        let roots = ROOTS.lock().unwrap_or_else(PoisonError::into_inner);
        if chain.iter().any(|(pid, start)| roots.get(pid) == Some(start)) { return PeerAncestry::Agent; }
        drop(roots);
        for (pid, _) in chain {
            match source_control_marker(pid) {
                Some(true) => return PeerAncestry::SourceControlMarked,
                Some(false) => {}
                None => complete = false,
            }
        }
        if complete { PeerAncestry::NotAgent } else { PeerAncestry::Unattested }
    }

    /// `Some(true)` for a Git, gh or glab process with the agent marker or an
    /// unreadable environment; `None` when the process vanished.
    fn source_control_marker(pid: u32) -> Option<bool> {
        let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
        if !super::source_control_process(name.trim_end()) { return Some(false); }
        let Ok(environ) = std::fs::read(format!("/proc/{pid}/environ")) else { return Some(true) };
        if environ.is_empty() { return Some(true); }
        Some(environ.split(|byte| *byte == 0).any(|entry| super::agent_env_entry(&String::from_utf8_lossy(entry))))
    }

    #[cfg(test)]
    pub(super) fn len() -> usize {
        ROOTS.lock().unwrap_or_else(PoisonError::into_inner).len()
    }
}

#[cfg(any(target_os = "macos", windows))]
mod ancestry {
    use super::PeerAncestry;
    use std::collections::BTreeMap;
    use std::sync::{Mutex, PoisonError};
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    #[cfg(windows)]
    pub(super) fn process_start(_system: &System, pid: Pid) -> Option<u64> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::{
            Foundation::FILETIME,
            System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        };

        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid.as_u32()) };
        if handle.is_null() { return None; }
        // SAFETY: OpenProcess returned this owned, non-null process handle.
        let process = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut created = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut exited = created;
        let mut kernel = created;
        let mut user = created;
        if unsafe { GetProcessTimes(process.as_raw_handle(), &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
            return None;
        }
        let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        (ticks != 0).then_some(ticks)
    }

    #[cfg(target_os = "macos")]
    fn process_start(system: &System, pid: Pid) -> Option<u64> {
        system.process(pid).map(|process| process.start_time()).filter(|start| *start != 0)
    }

    const PRUNE_AT: usize = 4096;
    const MAX_HOPS: usize = 64;
    // Start time prevents a reused pid from inheriting a previous agent's
    // mark. Windows uses native 100 ns creation ticks; sysinfo supplies the
    // parent relation on both platforms and macOS start time.
    static ROOTS: Mutex<BTreeMap<u32, u64>> = Mutex::new(BTreeMap::new());

    fn snapshot() -> System {
        let mut system = System::new();
        system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        system
    }

    /// A live process's start time.
    pub(super) fn start(pid: u32) -> Option<u64> {
        let pid = Pid::from_u32(pid);
        let mut system = System::new();
        system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::nothing());
        process_start(&system, pid)
    }

    pub(super) fn register(pid: u32) {
        let system = snapshot();
        let Some(start) = process_start(&system, Pid::from_u32(pid)) else { return };
        let mut roots = ROOTS.lock().unwrap_or_else(PoisonError::into_inner);
        if roots.len() >= PRUNE_AT {
            roots.retain(|pid, start| {
                process_start(&system, Pid::from_u32(*pid)) == Some(*start)
            });
        }
        roots.insert(pid, start);
    }

    pub(super) fn status(pid: u32) -> PeerAncestry {
        if pid == 0 { return PeerAncestry::Unattested; }
        let mut system = snapshot();
        let own = std::process::id();
        let mut current = pid;
        let mut child_start = None;
        let mut marked_source_control = false;
        // A walk that ends early keeps what it already found below the break.
        let unattested = |marked: bool| if marked { PeerAncestry::SourceControlMarked } else { PeerAncestry::Unattested };
        for _ in 0..MAX_HOPS {
            // pid 1 is launchd on macOS; pid 4 is System on Windows.
            if current == own || current == 1 || (cfg!(windows) && current == 4) {
                return if marked_source_control { PeerAncestry::SourceControlMarked } else { PeerAncestry::NotAgent };
            }
            let pid = Pid::from_u32(current);
            let Some(process) = system.process(pid) else { return unattested(marked_source_control) };
            let Some(start) = process_start(&system, pid) else { return unattested(marked_source_control) };
            let Some(parent) = process.parent().map(|parent| parent.as_u32()) else { return unattested(marked_source_control) };
            let source_control = super::source_control_process(&process.name().to_string_lossy());
            // A live process in a parent's reused PID slot cannot be the
            // ancestor of a child that started before it.
            if child_start.is_some_and(|child| start > child) {
                return unattested(marked_source_control);
            }
            if ROOTS.lock().unwrap_or_else(PoisonError::into_inner).get(&current) == Some(&start) {
                return if process_start(&system, pid) == Some(start) { PeerAncestry::Agent } else { unattested(marked_source_control) };
            }
            if source_control {
                system.refresh_processes_specifics(
                    ProcessesToUpdate::Some(&[pid]),
                    false,
                    ProcessRefreshKind::nothing().with_environ(UpdateKind::Always),
                );
                let Some(process) = system.process(pid) else { return unattested(marked_source_control) };
                if process_start(&system, pid) != Some(start) { return unattested(marked_source_control); }
                marked_source_control |= process.environ().is_empty()
                    || process.environ().iter().any(|entry| super::agent_env_entry(&entry.to_string_lossy()));
            }
            if process_start(&system, pid) != Some(start) { return unattested(marked_source_control); }
            child_start = Some(start);
            current = parent;
        }
        // Excessive depth or an incomplete process snapshot is unattested.
        unattested(marked_source_control)
    }

    #[cfg(all(test, windows))]
    pub(super) fn test_start(pid: u32) -> Option<u64> {
        process_start(&snapshot(), Pid::from_u32(pid))
    }

    #[cfg(all(test, windows))]
    pub(super) fn test_insert(pid: u32, start: u64) {
        ROOTS.lock().unwrap_or_else(PoisonError::into_inner).insert(pid, start);
    }
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/// Declares each socket command's access class once. `CLASSIFIED` and the
/// lookup are built from the same list, so a command cannot be named in one
/// and missing from the other.
macro_rules! socket_commands {
    ($($access:ident => [$($name:literal),+ $(,)?]),+ $(,)?) => {
        /// Every control-socket command with a declared access class. A
        /// source-scan test checks that each `control.rs` dispatch arm is here.
        #[cfg(test)]
        pub(crate) const CLASSIFIED: &[&str] = &[$($($name),+),+];

        fn declared_access(command: &str) -> Option<Access> {
            match command {
                $($($name)|+ => Some(Access::$access),)+
                _ => None,
            }
        }
    };
}

socket_commands! {
    Read => [
        "status", "get_app_state", "conversation_read", "conversation_search",
        "agent_chat_scan_local_sessions", "get_presets", "read_terminal", "list_archived_workspaces",
        "monitor_status", "port_list", "get_project_memory", "generate_handoff", "index_status",
        "search_index", "list_github_issues", "get_github_issue", "automation_list", "automation_get",
        "automation_runs", "web_remote_status", "delegation_local_context", "delegation_host_info",
        "delegation_grants", "delegation_list", "delegation_read", "owner_lock_status",
        // Registry routes: the registry applies each tool's own access class.
        "tool_call", "tools_list",
    ],
    Write => [
        "agent_chat_import_local_sessions", "split_pane", "create_browser_pane", "open_url", "notify",
        "activate_workspace", "close_pane", "monitor_start", "monitor_stop", "browser_automation",
        "update_project_memory", "add_project_memory_entry", "rebuild_index", "link_workspace_issue",
        "reload_ui", "delegate_task", "delegation_cancel", "delegation_deliver",
    ],
    // Runs repository setup or teardown scripts, or removes files. Closing
    // and archiving run a worktree's teardown also when the worktree stays.
    Machine => [
        "create_workspace", "create_worktree_workspace", "unarchive_workspace", "rerun_setup", "close_workspace",
        "archive_workspace",
    ],
    // Changes who can reach or control Codemux, schedules unattended work,
    // answers on the person's behalf, or runs arbitrary input as the owner.
    Admin => [
        "apply_preset", "write_terminal", "automation_create", "automation_update",
        "automation_set_enabled", "automation_delete", "web_remote_pair", "web_remote_enable",
        "web_remote_set_relay", "web_remote_disable", "web_remote_connect", "web_remote_managed_shutdown", "agent_connector_status",
        "agent_connector_set_config", "agent_connector_approve", "agent_connector_deny",
        "agent_connector_revoke", "agent_connector_issue", "agent_connector_revoke_all",
        "delegation_authorize", "delegation_revoke", "delegation_respond",
        // Lets a repository's MCP server definitions run as the person.
        "mcp_project_approval",
        // Decides whether separate processes need the owner passphrase.
        "owner_lock_set", "owner_lock_clear",
    ],
}

/// The access a socket command needs. Unknown commands are `Admin`, so they
/// fail closed for everyone but the owner (who then gets "Unknown control
/// command").
pub fn command_access(command: &str, params: &Value) -> Access {
    // The bare tool aliases are registry tools; the registry gates them with
    // each tool's own class and the caller's access, as it does `tool_call`.
    if crate::agent_control::registry::is_socket_alias(command) {
        return Access::Read;
    }
    match command {
        "browser_automation" => browser_action_access(params.get("action").unwrap_or(&Value::Null)),
        "create_worktree_workspace" if launches_an_agent(params) => Access::Admin,
        _ => declared_access(command).unwrap_or(Access::Admin),
    }
}

/// The access a legacy stdio MCP tool needs, from the socket command it
/// becomes (or, for tools that run inside `codemux mcp`, from what they do).
/// `None` for names that are not legacy tools.
pub fn mcp_tool_access(tool: &str, arguments: &Value) -> Option<Access> {
    Some(match tool {
        "browser_snapshot" | "browser_accessibility_snapshot" | "browser_screenshot" | "browser_console_logs"
        | "browser_get_styles" | "browser_wait" | "browser_viewport_presets" | "workspace_list"
        | "workspace_info" | "pane_list" | "app_status" | "workspace_archive_list" | "automation_list"
        | "automation_get" | "automation_runs" | "conversation_read" | "conversation_search" | "git_status"
        | "git_diff" | "terminal_read" | "port_list" | "preset_list" | "issue_list" | "issue_get"
        | "html_render" | "delegation_targets" | "task_status" => Access::Read,
        "browser_navigate" | "browser_click" | "browser_fill" | "browser_click_at" | "browser_type_at"
        | "browser_scroll_at" | "browser_key_press" | "browser_drag" | "browser_click_os" | "browser_type_os"
        | "browser_evaluate" | "browser_viewport" | "workspace_open" | "pane_split_right" | "pane_split_down"
        | "pane_close" | "notify" | "git_stage" | "git_commit" | "git_push" | "issue_link_workspace"
        | "delegate_remote_task" | "task_cancel" => Access::Write,
        "worktree_create" if launches_an_agent(arguments) => Access::Admin,
        // These run repository setup or teardown scripts, as their socket commands do.
        "workspace_create" | "worktree_create" | "workspace_unarchive" | "workspace_close" | "workspace_archive" => {
            Access::Machine
        }
        "automation_create" | "automation_update" | "automation_delete" | "automation_pause"
        | "automation_resume" | "terminal_write" | "preset_apply" => Access::Admin,
        _ => return None,
    })
}

/// The stdio-side gate for a narrowed `codemux mcp`. It matters for the
/// tools that never reach the socket (local git, `html_render`); the socket
/// stays authoritative for everything else.
pub fn stdio_permits(tool: &str, arguments: &Value, access: ControlAccess) -> Result<(), ControlError> {
    match mcp_tool_access(tool, arguments) {
        Some(required) => narrowed(tool, required, access),
        None => Ok(()),
    }
}

/// `browser_automation` reads only for actions that inspect the page,
/// including the DOM snapshot that `browser_snapshot` runs as an `eval`.
fn browser_action_access(action: &Value) -> Access {
    // The handler's own default action is `open_url`.
    let kind = action.get("kind").and_then(Value::as_str).unwrap_or("open_url");
    let reads = matches!(
        kind,
        "snapshot" | "accessibility_snapshot" | "screenshot" | "viewport_status" | "console" | "console_logs" | "get_styles"
            | "wait" | "get_text" | "get_box"
    ) || (kind == "eval"
        && action.get("script").and_then(Value::as_str) == Some(crate::agent_browser::DOM_SNAPSHOT_SCRIPT));
    if reads {
        Access::Read
    } else {
        Access::Write
    }
}

/// A worktree that starts a preset CLI agent is `apply_preset` by another
/// name. `initial_prompt` only goes to that preset; without one the handler
/// drops it and nothing launches.
fn launches_an_agent(params: &Value) -> bool {
    params.get("agent_preset_id").is_some_and(|value| !value.is_null())
}

/// The gate for a caller whose only limit is the access it asked for.
fn narrowed(command: &str, required: Access, access: ControlAccess) -> Result<(), ControlError> {
    required.check(&CallerView::outside(access)).map_err(|_| {
        let needs = if required.minimum() == ControlAccess::FullAccess { "full access" } else { "write access" };
        let connection = if access == ControlAccess::ReadOnly { "read-only" } else { "supervised" };
        ControlError::new(ErrorCode::AccessDenied, format!("This connection is {connection}; `{command}` needs {needs}"))
    })
}

// ---------------------------------------------------------------------------
// Server side
// ---------------------------------------------------------------------------

/// One socket request's caller, as far as the socket can establish it.
#[derive(Debug, Clone)]
pub(crate) enum SocketCaller {
    /// The owner (principal `local`) or a named local client (`local:<slug>`):
    /// this app process, a peer with owner proof, or — with the owner lock
    /// off — a same-user peer not identified as an agent.
    Local(ControlCaller),
    /// The owner lock is on and this external peer sent no owner proof. It
    /// can read; anything more needs the passphrase.
    OwnerLocked,
    /// An external peer that proof cannot help: a hook or helper under a
    /// marked Git, gh or glab, or a self-declared agent while the lock is on.
    /// It can read through the socket but cannot assume an owner principal.
    Unverified,
    /// An agent process: registered ancestry or, with the lock off, the
    /// agent marker. Never `CallerKind::Agent`: the socket cannot know the
    /// chat's ceiling, so it rank-compares the process's own `access`.
    Agent {
        kind: String,
        access: ControlAccess,
        /// Whether Machine-class commands are open to it at its own access:
        /// only this app's `codemux-self` relay, which applied the chat's
        /// ceiling before relaying, and a peer outside every registered
        /// agent tree that only declares the marker (Claude Code in a
        /// person's terminal). A process in a registered agent's tree
        /// belongs to a chat or run whose ceiling the socket does not know,
        /// so it never gets Machine, whatever access it asks for.
        machine: bool,
    },
}

impl SocketCaller {
    /// What a request with no client resolves to. Socket requests always
    /// resolve their caller; tests run commands as the owner with this.
    #[cfg(test)]
    pub(crate) fn owner() -> Self {
        Self::Local(ControlCaller::trusted())
    }

    /// The gate every socket command passes before its handler runs.
    pub(crate) fn permits(&self, command: &str, required: Access) -> Result<(), ControlError> {
        match self {
            // The owner's gate (`Access::check` with `CallerKind::Owner`): an
            // unnamed or named local caller is limited only by the access it
            // asked for.
            Self::Local(caller) => narrowed(command, required, caller.access),
            Self::Agent { .. } if required == Access::Admin => Err(ControlError::new(
                ErrorCode::AdminRefused,
                format!(
                    "`{command}` changes who can reach or control Codemux, or what runs without you. \
                     Agent processes cannot run it; ask the person to run it in their own terminal or in Settings."
                ),
            )),
            Self::OwnerLocked if required != Access::Read => Err(owner_proof_required(command)),
            Self::Unverified if required == Access::Admin => Err(ControlError::new(
                ErrorCode::AdminRefused,
                format!("`{command}` needs the owner's access, which this process cannot have; use Settings in Codemux"),
            )),
            Self::Unverified if required != Access::Read => Err(ControlError::new(
                ErrorCode::AccessDenied,
                "This process runs under a marked Git, gh or glab command or claims to be an agent, so it can only read.",
            )),
            Self::Agent { machine: false, .. } if required == Access::Machine => Err(ControlError::new(
                ErrorCode::AccessDenied,
                format!(
                    "`{command}` changes workspaces on this machine outside any chat's sandbox. \
                     Agent processes cannot run it directly; a full-access chat can use its own Codemux tools, \
                     or ask the person."
                ),
            )),
            // Machine-class legacy commands reach full-access chats through
            // the codemux-self relay, which checked the chat's ceiling.
            Self::Agent { access, .. } => narrowed(command, required, *access),
            Self::OwnerLocked | Self::Unverified => narrowed(command, required, ControlAccess::ReadOnly),
        }
    }
}

/// The refusal that tells the `codemux` CLI to ask for the passphrase.
pub(crate) fn owner_proof_required(command: &str) -> ControlError {
    ControlError::new(
        ErrorCode::OwnerProofRequired,
        format!(
            "The owner lock is on: `{command}` needs the owner passphrase. Run it from an interactive \
             terminal, where `codemux` asks for it; scripts and pipes cannot supply it."
        ),
    )
}

/// Whether the running server's owner lock is on, and what the request proved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OwnerCheck {
    /// No passphrase is set: same-user peers not identified as agents are the owner.
    Unlocked,
    /// The lock is on and this request carried the correct passphrase.
    Proven,
    /// The lock is on and this request carried no usable proof.
    Unproven,
}

/// Resolves who sent a socket request (blocking: reads the process table and
/// may run argon2), with the [`OwnerGrant`] its owner access rests on. A
/// proof is checked only for a peer it could help, so an identified agent
/// cannot spend the owner's failed-attempt budget. A wrong or throttled
/// proof refuses the request outright. The lock state is read once, under
/// the same guard that checks the proof.
pub(crate) fn resolve_socket_request(
    client: Option<ControlClient>,
    peer_pid: Option<u32>,
    proof: Option<crate::owner_auth::OwnerProof>,
) -> Result<(SocketCaller, OwnerGrant), ControlError> {
    let ancestry = peer_pid.map_or(PeerAncestry::Unattested, peer_ancestry);
    let marked = client.as_ref().is_some_and(|client| client.agent.is_some());
    let may_prove = ancestry.may_prove() && !marked;
    let authorized = crate::owner_auth::authorize(proof.as_ref().filter(|_| may_prove))?;
    let owner = match authorized.grant {
        OwnerGrant::Unlocked(_) => OwnerCheck::Unlocked,
        OwnerGrant::Proven(_) => OwnerCheck::Proven,
        OwnerGrant::App | OwnerGrant::None => OwnerCheck::Unproven,
    };
    let caller = classify(client, peer_pid, ancestry, owner);
    let grant = match &caller {
        SocketCaller::Local(_) if peer_pid == Some(std::process::id()) => OwnerGrant::App,
        SocketCaller::Local(_) => authorized.grant,
        _ => OwnerGrant::None,
    };
    Ok((caller, grant))
}

/// [`resolve_socket_request`] for a known lock state.
#[cfg(test)]
pub(crate) fn resolve_socket_caller(client: Option<ControlClient>, peer_pid: Option<u32>, owner: OwnerCheck) -> SocketCaller {
    let ancestry = peer_pid.map_or(PeerAncestry::Unattested, peer_ancestry);
    classify(client, peer_pid, ancestry, owner)
}

/// The registered relay and registered agent ancestry win over any claim,
/// then a marked Git ancestor.
/// This app process is the owner. Any other peer is the owner only with the
/// lock off, or with the lock on and a valid proof; then an agent marker or
/// a name can still only narrow it.
fn classify(client: Option<ControlClient>, peer_pid: Option<u32>, ancestry: PeerAncestry, owner: OwnerCheck) -> SocketCaller {
    let client = client.unwrap_or_default();
    let access = client.access.unwrap_or(ControlAccess::FullAccess);
    // The kind is only logged; bound what an arbitrary client may send.
    let marker = client.agent.map(|agent| AgentProcess::from_marker(&agent.kind).kind);
    match ancestry {
        PeerAncestry::Relay => {
            return SocketCaller::Agent { kind: marker.unwrap_or_else(|| "codemux-self".to_owned()), access, machine: true };
        }
        PeerAncestry::Agent => {
            return SocketCaller::Agent { kind: marker.unwrap_or_else(|| "process-tree".to_owned()), access, machine: false };
        }
        // A marked hook can outlive Git and lose its live ancestry; while the
        // ancestor lives, it is never the owner and the marker cannot grant
        // writes, with or without the lock.
        PeerAncestry::SourceControlMarked => return SocketCaller::Unverified,
        PeerAncestry::NotAgent | PeerAncestry::Unattested => {}
    }
    let from_app = peer_pid == Some(std::process::id());
    if !from_app && owner == OwnerCheck::Unproven {
        // A self-declared agent is not offered the passphrase prompt.
        return if marker.is_some() { SocketCaller::Unverified } else { SocketCaller::OwnerLocked };
    }
    if let Some(kind) = marker {
        return SocketCaller::Agent { kind, access, machine: true };
    }
    let name = client.name.as_deref().and_then(ClientName::parse);
    SocketCaller::Local(ControlCaller::local(name.as_ref(), access))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use ControlAccess::{FullAccess, ReadOnly, Supervised};

    fn no_env(_: &str) -> Option<OsString> {
        None
    }

    fn env(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<OsString> {
        move |key| pairs.iter().find(|(k, _)| *k == key).map(|(_, v)| OsString::from(v))
    }

    #[test]
    fn control_client_from_parts_names_and_narrows() {
        assert_eq!(ControlClient::from_parts(no_env, None, None), None, "the owner sends nothing");
        let named = ControlClient::from_parts(no_env, Some("Hermes Agent"), None).unwrap();
        assert_eq!((named.name.as_deref(), named.access, named.agent.as_ref()), (Some("Hermes Agent"), None, None));
        assert!(!named.narrows());
        let narrowed = ControlClient::from_parts(no_env, None, Some(Supervised)).unwrap();
        assert!(narrowed.narrows());
        assert!(ControlClient::from_parts(no_env, None, Some(ReadOnly)).unwrap().narrows());
        assert!(!ControlClient::from_parts(no_env, None, Some(FullAccess)).unwrap().narrows());
    }

    #[test]
    fn control_client_from_parts_marks_agents() {
        let marked = ControlClient::from_parts(env(&[(AGENT_PROCESS_ENV, "")]), None, None).unwrap();
        assert_eq!(marked.agent, Some(AgentProcess { kind: "agent".into() }), "presence alone marks an agent");
        let terminal = ControlClient::from_parts(env(&[(AGENT_PROCESS_ENV, "terminal")]), None, None).unwrap();
        assert_eq!(terminal.agent, Some(AgentProcess { kind: "terminal".into() }));
        // The legacy marker is no proof of a current agent session: a stale
        // file's `codemux mcp` refuses every call before it reaches the app.
        assert_eq!(ControlClient::from_parts(env(&[(LEGACY_PROVIDER_ORIGIN_ENV, "1")]), None, None), None);
        let both = ControlClient::from_parts(
            env(&[(AGENT_PROCESS_ENV, "opencode"), (LEGACY_PROVIDER_ORIGIN_ENV, "1")]),
            Some("hermes"),
            Some(Supervised),
        )
        .unwrap();
        assert_eq!(both.agent, Some(AgentProcess { kind: "opencode".into() }));
        assert!(!both.narrows(), "an agent never trips the old-server probe");
        let long = ControlClient::from_parts(env(&[(AGENT_PROCESS_ENV, "é123456789012345678901234567890123")]), None, None);
        assert_eq!(long.unwrap().agent.unwrap().kind.len(), 32, "the kind is bounded on a char boundary");
        let gateway = ControlClient::from_parts(env(&[(crate::mcp::gateway::BRIDGE_TOKEN_ENV, "t")]), None, None);
        assert_eq!(gateway, None, "the gateway credential is not a marker; it is scrubbed from terminals");
        assert_eq!(
            serde_json::to_value(&both).unwrap(),
            json!({"name": "hermes", "access": "supervised", "agent": {"kind": "opencode"}})
        );
    }

    #[test]
    fn agent_identity_env_vars_cover_every_marker() {
        assert_eq!(
            AGENT_IDENTITY_ENV_VARS,
            ["CODEMUX_AGENT_PROCESS", "CODEMUX_MCP_GATEWAY_URL", "CODEMUX_MCP_GATEWAY_TOKEN", "CODEMUX_MCP_PROVIDER_ORIGIN"]
        );
    }

    #[test]
    fn the_app_and_serve_drop_a_launchers_client_defaults() {
        let dropped: Vec<&str> = inherited_identity_vars().collect();
        for key in AGENT_IDENTITY_ENV_VARS.into_iter().chain(["CODEMUX_CLIENT", "CODEMUX_ACCESS"]) {
            assert!(dropped.contains(&key), "{key} would reach the terminals and in-app MCP servers");
        }
    }

    /// The GUI and `codemux serve` drop an inherited identity before anything
    /// else runs. `pty_shell_is_the_owner` stays green while either this scrub
    /// or the PTY strip holds, so each one is pinned on its own.
    #[test]
    fn app_and_serve_scrub_an_inherited_identity_first() {
        for (file, source, signature) in [
            ("lib.rs", include_str!("lib.rs"), "\npub fn run() {"),
            (
                "web_remote/serve.rs",
                include_str!("web_remote/serve.rs"),
                "\npub fn run_serve(opts: ServeOptions) -> Result<(), String> {",
            ),
        ] {
            let start = source.find(signature).unwrap_or_else(|| panic!("{file}: `{}` not found", signature.trim()));
            let first = source[start + signature.len()..]
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty() && !line.starts_with("//"))
                .unwrap();
            assert!(
                first.ends_with("control_identity::scrub_inherited_agent_identity();"),
                "{file}: the first statement must be the scrub, found `{first}`"
            );
        }
    }

    #[test]
    fn first_usable_client_name_wins() {
        let slot = OnceLock::new();
        assert!(!adopt_name(&slot, "  "), "blank names never claim the slot");
        assert!(!adopt_name(&slot, "---"), "a name with an empty slug never claims the slot");
        assert!(adopt_name(&slot, " hermes "), "the --client flag is set first");
        assert!(!adopt_name(&slot, "Claude Code"), "MCP clientInfo arrives later and loses");
        assert_eq!(slot.get().map(String::as_str), Some("hermes"));
    }

    #[test]
    fn every_socket_command_is_classified() {
        let source = include_str!("control.rs");
        let start = source.find("fn dispatch_request_as").expect("dispatch_request_as exists");
        let end = start + source[start..].find("_ => Err(format!(\"Unknown control command").expect("unknown arm exists");
        let mut arms = Vec::new();
        for line in source[start..end].lines() {
            let Some(rest) = line.strip_prefix("        \"") else { continue };
            let pattern = &rest[..rest.find("=>").unwrap_or(rest.len())];
            let pattern = format!("\"{pattern}");
            for literal in pattern.split('|') {
                let literal = literal.trim();
                assert!(literal.starts_with('"') && literal.ends_with('"'), "unexpected arm pattern {literal:?}");
                arms.push(literal.trim_matches('"').to_owned());
            }
        }
        assert!(arms.len() > 60, "the scan found the dispatch arms ({})", arms.len());
        let unclassified: Vec<_> = arms.iter().filter(|arm| !CLASSIFIED.contains(&arm.as_str())).collect();
        assert!(unclassified.is_empty(), "socket commands without an access class: {unclassified:?}");
        let mut unique = CLASSIFIED.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), CLASSIFIED.len(), "a command is classified twice");
    }

    #[test]
    fn every_legacy_mcp_tool_is_classified() {
        let missing: Vec<_> = crate::mcp_server::LEGACY_TOOL_NAMES
            .iter()
            .filter(|tool| mcp_tool_access(tool, &json!({})).is_none())
            .collect();
        assert!(missing.is_empty(), "legacy tools without an access class: {missing:?}");
        assert_eq!(mcp_tool_access("thread_launch", &json!({})), None, "registry tools are gated by the registry");
        for (tool, access) in [
            ("terminal_write", Access::Admin), ("preset_apply", Access::Admin), ("automation_pause", Access::Admin),
            ("workspace_create", Access::Machine), ("workspace_unarchive", Access::Machine),
            ("git_push", Access::Write), ("git_status", Access::Read), ("workspace_info", Access::Read),
        ] {
            assert_eq!(mcp_tool_access(tool, &json!({})), Some(access), "{tool}");
        }
        assert_eq!(mcp_tool_access("workspace_close", &json!({})), Some(Access::Machine));
        assert_eq!(mcp_tool_access("workspace_close", &json!({"delete_worktree": true})), Some(Access::Machine));
        assert_eq!(mcp_tool_access("workspace_archive", &json!({})), Some(Access::Machine));
        assert_eq!(mcp_tool_access("worktree_create", &json!({"agent_preset_id": "claude"})), Some(Access::Admin));
        assert_eq!(mcp_tool_access("worktree_create", &json!({"initial_prompt": "go"})), Some(Access::Machine));
    }

    #[test]
    fn admin_commands_match_the_brief() {
        for command in [
            "agent_connector_status", "agent_connector_set_config", "agent_connector_approve",
            "agent_connector_deny", "agent_connector_revoke", "agent_connector_issue",
            "agent_connector_revoke_all", "web_remote_enable", "web_remote_pair", "web_remote_set_relay",
            "web_remote_disable", "automation_create", "automation_update", "automation_set_enabled",
            "automation_delete", "write_terminal", "apply_preset", "delegation_authorize",
            "delegation_revoke", "delegation_respond", "nope",
        ] {
            assert_eq!(command_access(command, &json!({})), Access::Admin, "{command}");
        }
        for (command, access) in [
            ("status", Access::Read), ("web_remote_status", Access::Read), ("tool_call", Access::Read),
            ("tools_list", Access::Read), ("thread_list", Access::Read), ("thread_launch", Access::Read),
            ("notify", Access::Write), ("create_workspace", Access::Machine), ("rerun_setup", Access::Machine),
            ("unarchive_workspace", Access::Machine), ("close_workspace", Access::Machine),
            ("archive_workspace", Access::Machine),
        ] {
            assert_eq!(command_access(command, &json!({})), access, "{command}");
        }
        assert_eq!(command_access("close_workspace", &json!({"force_delete": true})), Access::Machine);
        assert_eq!(command_access("close_workspace", &json!({"delete_worktree": false})), Access::Machine);
    }

    /// Closing and archiving run the worktree's teardown scripts, which run
    /// any command as the person, also when the worktree stays on disk.
    #[test]
    fn closing_or_archiving_needs_full_access_on_both_routes() {
        let arguments = json!({ "workspace_id": "w" });
        for (tool, command) in [("workspace_close", "close_workspace"), ("workspace_archive", "archive_workspace")] {
            assert_eq!(mcp_tool_access(tool, &arguments), Some(Access::Machine), "{tool}");
            assert_eq!(command_access(command, &arguments), Access::Machine, "{command}");
            let refused = stdio_permits(tool, &arguments, Supervised).unwrap_err();
            assert_eq!(refused.code, ErrorCode::AccessDenied, "{tool}");
            assert!(refused.message.ends_with("needs full access"), "{tool}: {}", refused.message);
            assert!(stdio_permits(tool, &arguments, FullAccess).is_ok(), "{tool}");
        }
    }

    #[test]
    fn browser_automation_class_follows_the_action() {
        let access = |action: Value| command_access("browser_automation", &json!({ "action": action }));
        for kind in ["snapshot", "screenshot", "viewport_status", "console", "get_styles", "wait"] {
            assert_eq!(access(json!({ "kind": kind })), Access::Read, "{kind}");
        }
        let dom = json!({ "kind": "eval", "script": crate::agent_browser::DOM_SNAPSHOT_SCRIPT });
        assert_eq!(access(dom), Access::Read, "browser_snapshot's DOM eval reads");
        assert_eq!(access(json!({ "kind": "eval", "script": "document.body.remove()" })), Access::Write);
        assert_eq!(access(json!({ "kind": "open", "url": "about:blank" })), Access::Write);
        assert_eq!(access(json!({ "kind": "click_os" })), Access::Write);
        assert_eq!(access(json!({})), Access::Write, "a missing kind is the handler's default open_url");
        assert_eq!(command_access("browser_automation", &json!({})), Access::Write);
    }

    #[test]
    fn worktree_with_a_preset_is_admin() {
        let access = |params: Value| command_access("create_worktree_workspace", &params);
        assert_eq!(access(json!({ "repo_path": "/r", "branch": "b", "agent_preset_id": "claude" })), Access::Admin);
        assert_eq!(
            access(json!({ "repo_path": "/r", "branch": "b", "agent_preset_id": "claude", "initial_prompt": "fix it" })),
            Access::Admin
        );
        assert_eq!(
            access(json!({ "repo_path": "/r", "branch": "b", "initial_prompt": "fix it" })),
            Access::Machine,
            "without a preset the prompt is dropped, so nothing launches"
        );
        assert_eq!(access(json!({ "repo_path": "/r", "branch": "b" })), Access::Machine);
        assert_eq!(
            access(json!({ "repo_path": "/r", "branch": "b", "agent_preset_id": null, "initial_prompt": null })),
            Access::Machine,
            "null is absent"
        );
    }

    #[test]
    fn socket_caller_permission_matrix() {
        let named = ClientName::parse("hermes").unwrap();
        let owner = SocketCaller::owner();
        let supervised = SocketCaller::Local(ControlCaller::local(Some(&named), Supervised));
        let read_only = SocketCaller::Local(ControlCaller::local(Some(&named), ReadOnly));
        let agent = SocketCaller::Agent { kind: "1".into(), access: FullAccess, machine: false };
        let relay = SocketCaller::Agent { kind: "1".into(), access: FullAccess, machine: true };
        let supervised_agent = SocketCaller::Agent { kind: "1".into(), access: Supervised, machine: false };
        let supervised_relay = SocketCaller::Agent { kind: "1".into(), access: Supervised, machine: true };
        let read_only_agent = SocketCaller::Agent { kind: "1".into(), access: ReadOnly, machine: true };
        let unverified = SocketCaller::Unverified;
        let locked = SocketCaller::OwnerLocked;
        // (caller, the classes it may run: Read, Write, StartsThreads, Machine, Admin)
        let table: [(&SocketCaller, [bool; 5]); 10] = [
            (&owner, [true, true, true, true, true]),
            (&supervised, [true, true, true, false, false]),
            (&read_only, [true, false, false, false, false]),
            (&agent, [true, true, true, false, false]),
            (&relay, [true, true, true, true, false]),
            (&supervised_agent, [true, true, true, false, false]),
            (&supervised_relay, [true, true, true, false, false]),
            (&read_only_agent, [true, false, false, false, false]),
            (&unverified, [true, false, false, false, false]),
            (&locked, [true, false, false, false, false]),
        ];
        let classes = [Access::Read, Access::Write, Access::StartsThreads, Access::Machine, Access::Admin];
        for (caller, allowed) in table {
            for (class, allowed) in classes.iter().zip(allowed) {
                let result = caller.permits("cmd", *class);
                assert_eq!(result.is_ok(), allowed, "{caller:?} {class:?}");
                if let Err(error) = result {
                    let expected = if matches!(caller, SocketCaller::OwnerLocked) {
                        ErrorCode::OwnerProofRequired
                    } else if matches!(caller, SocketCaller::Agent { .. } | SocketCaller::Unverified) && *class == Access::Admin {
                        ErrorCode::AdminRefused
                    } else {
                        ErrorCode::AccessDenied
                    };
                    assert_eq!(error.code, expected, "{caller:?} {class:?}");
                }
            }
        }
        let refused = read_only.permits("notify", Access::Write).unwrap_err();
        assert_eq!(refused.to_string(), "access_denied: This connection is read-only; `notify` needs write access");
        let refused = supervised.permits("create_workspace", Access::Machine).unwrap_err();
        assert_eq!(refused.to_string(), "access_denied: This connection is supervised; `create_workspace` needs full access");
        let refused = agent.permits("agent_connector_approve", Access::Admin).unwrap_err();
        assert!(refused.to_string().starts_with("admin_refused: `agent_connector_approve` changes who can reach"), "{refused}");
        let refused = agent.permits("rerun_setup", Access::Machine).unwrap_err();
        assert!(refused.to_string().starts_with("access_denied: `rerun_setup` changes workspaces on this machine"), "{refused}");
        let refused = locked.permits("web_remote_pair", Access::Admin).unwrap_err();
        assert!(refused.message.contains("owner passphrase") && refused.message.contains("interactive"), "{refused}");
    }

    fn local_caller(caller: SocketCaller) -> ControlCaller {
        match caller {
            SocketCaller::Local(caller) => caller,
            other => panic!("expected a local caller, got {other:?}"),
        }
    }

    fn client(name: Option<&str>, access: Option<ControlAccess>, agent: Option<&str>) -> Option<ControlClient> {
        Some(ControlClient { name: name.map(Into::into), access, agent: agent.map(|kind| AgentProcess { kind: kind.into() }) })
    }

    use OwnerCheck::{Proven, Unlocked, Unproven};

    #[test]
    fn socket_clients_resolve_to_local_principals() {
        // This app process is the owner whatever the lock says.
        let own_pid = Some(std::process::id());
        for lock in [Unlocked, Unproven] {
            let owner = local_caller(resolve_socket_caller(None, own_pid, lock));
            assert_eq!(owner.principal, "local");
            assert_eq!(owner.access, FullAccess);
            let narrowed = local_caller(resolve_socket_caller(client(None, Some(ReadOnly), None), own_pid, lock));
            assert_eq!((narrowed.principal.as_str(), narrowed.access), ("local", ReadOnly));
            let named = local_caller(resolve_socket_caller(client(Some("Hermes Agent"), Some(Supervised), None), own_pid, lock));
            assert_eq!(named.principal, "local:hermes-agent");
            assert_eq!(named.label.as_deref(), Some("Hermes Agent"));
            assert_eq!(named.access, Supervised);
            let junk = local_caller(resolve_socket_caller(client(Some("---"), None, None), own_pid, lock));
            assert_eq!(junk.principal, "local", "an unusable name is the owner");
        }
        assert_eq!(peer_ancestry(std::process::id()), PeerAncestry::NotAgent, "the app itself is not an agent");
    }

    #[test]
    fn unattested_peer_is_the_owner_only_while_unlocked_or_proven() {
        for peer_pid in [None, Some(0), Some(u32::MAX)] {
            // Lock off: as before the lock existed, an unidentified same-user
            // peer is the owner.
            let caller = resolve_socket_caller(client(Some("owner"), Some(FullAccess), None), peer_pid, Unlocked);
            assert!(caller.permits("notify", Access::Write).is_ok(), "{caller:?}");
            assert!(caller.permits("web_remote_enable", Access::Admin).is_ok(), "{caller:?}");

            let caller = resolve_socket_caller(client(Some("owner"), Some(FullAccess), None), peer_pid, Unproven);
            assert!(matches!(&caller, SocketCaller::OwnerLocked), "{caller:?}");
            assert!(caller.permits("status", Access::Read).is_ok());
            assert_eq!(caller.permits("notify", Access::Write).unwrap_err().code, ErrorCode::OwnerProofRequired);
            assert_eq!(caller.permits("web_remote_enable", Access::Admin).unwrap_err().code, ErrorCode::OwnerProofRequired);

            let caller = resolve_socket_caller(None, peer_pid, Proven);
            assert!(caller.permits("web_remote_enable", Access::Admin).is_ok(), "{caller:?}");
        }
    }

    #[test]
    fn identified_agents_never_get_admin_whatever_the_lock() {
        // A marked Git ancestor: read-only in every mode, proof or not.
        for owner in [Unlocked, Unproven, Proven] {
            let caller = classify(client(Some("owner"), Some(FullAccess), None), Some(u32::MAX), PeerAncestry::SourceControlMarked, owner);
            assert!(matches!(&caller, SocketCaller::Unverified), "{owner:?}: {caller:?}");
            assert_eq!(caller.permits("notify", Access::Write).unwrap_err().code, ErrorCode::AccessDenied);
            assert_eq!(caller.permits("owner_lock_set", Access::Admin).unwrap_err().code, ErrorCode::AdminRefused);
            // A registered agent tree keeps its own level but never Admin.
            let caller = classify(None, Some(u32::MAX), PeerAncestry::Agent, owner);
            assert!(matches!(&caller, SocketCaller::Agent { kind, .. } if kind == "process-tree"), "{caller:?}");
            assert!(caller.permits("notify", Access::Write).is_ok());
            for admin in ["owner_lock_set", "owner_lock_clear", "web_remote_pair", "agent_connector_set_config"] {
                assert_eq!(caller.permits(admin, command_access(admin, &json!({}))).unwrap_err().code, ErrorCode::AdminRefused, "{admin}");
            }
        }
    }

    #[test]
    fn agent_trees_never_get_machine_whatever_access_they_ask_for() {
        let machine = ["create_workspace", "create_worktree_workspace", "unarchive_workspace", "rerun_setup", "close_workspace", "archive_workspace"];
        for owner in [Unlocked, Unproven, Proven] {
            for asked in [None, Some(FullAccess), Some(Supervised)] {
                for marker in [None, Some("1")] {
                    let caller = classify(client(None, asked, marker), Some(u32::MAX), PeerAncestry::Agent, owner);
                    assert!(matches!(&caller, SocketCaller::Agent { machine: false, .. }), "{caller:?}");
                    for command in machine {
                        assert_eq!(command_access(command, &json!({})), Access::Machine, "{command}");
                        assert_eq!(caller.permits(command, Access::Machine).unwrap_err().code, ErrorCode::AccessDenied, "{command}");
                    }
                    // The relay keeps them at its own access.
                    let relay = classify(client(None, asked, marker), Some(u32::MAX), PeerAncestry::Relay, owner);
                    assert!(matches!(&relay, SocketCaller::Agent { machine: true, .. }), "{relay:?}");
                    assert_eq!(relay.permits("rerun_setup", Access::Machine).is_ok(), asked != Some(Supervised), "{relay:?}");
                    assert_eq!(relay.permits("owner_lock_set", Access::Admin).unwrap_err().code, ErrorCode::AdminRefused);
                }
            }
        }
        let relay = classify(None, Some(u32::MAX), PeerAncestry::Relay, Unproven);
        assert!(matches!(&relay, SocketCaller::Agent { kind, .. } if kind == "codemux-self"), "{relay:?}");
        assert!(!PeerAncestry::Relay.may_prove(), "the relay is never offered owner proof");
    }

    #[test]
    fn owner_lock_commands_are_admin_and_status_is_a_read() {
        assert_eq!(command_access("owner_lock_set", &json!({})), Access::Admin);
        assert_eq!(command_access("owner_lock_clear", &json!({})), Access::Admin);
        assert_eq!(command_access("owner_lock_status", &json!({})), Access::Read);
    }

    #[test]
    fn source_control_marker_names_are_exact() {
        for name in ["git", "git.exe", "gh", "GH.EXE", "glab", "glab.exe"] {
            assert!(source_control_process(name), "{name}");
        }
        for name in ["git-upload-pack", "legit", "ssh", "git.exe.bak"] {
            assert!(!source_control_process(name), "{name}");
        }
        assert!(agent_env_entry("CODEMUX_AGENT_PROCESS="));
        assert!(agent_env_entry("codemux_agent_process=git-hook"));
        assert!(!agent_env_entry("CODEMUX_AGENT_PROCESS_EXTRA=1"));
    }

    #[test]
    fn agent_markers_win_over_names() {
        let own_pid = Some(std::process::id());
        for lock in [Unlocked, Unproven] {
            let marked = resolve_socket_caller(client(Some("hermes"), Some(Supervised), Some("opencode")), own_pid, lock);
            assert!(matches!(&marked, SocketCaller::Agent { kind, access: Supervised, machine: true } if kind == "opencode"), "{marked:?}");
            let default_access = resolve_socket_caller(client(None, None, Some("1")), own_pid, lock);
            assert!(matches!(default_access, SocketCaller::Agent { access: FullAccess, .. }));
        }
        // An external marked peer: an agent with the lock off; with it on the
        // self-declared marker cannot write and is not offered the prompt.
        let external = resolve_socket_caller(client(None, Some(FullAccess), Some("1")), None, Unlocked);
        assert!(matches!(external, SocketCaller::Agent { .. }), "{external:?}");
        let external = resolve_socket_caller(client(None, Some(FullAccess), Some("1")), None, Unproven);
        assert!(matches!(external, SocketCaller::Unverified), "{external:?}");
    }

    #[test]
    fn stdio_gate_refuses_local_git_writes_to_read_only_clients() {
        let refused = stdio_permits("git_commit", &json!({ "message": "x" }), ReadOnly).unwrap_err();
        assert_eq!(refused.code, ErrorCode::AccessDenied);
        assert!(stdio_permits("git_status", &json!({}), ReadOnly).is_ok());
        assert!(stdio_permits("git_commit", &json!({}), Supervised).is_ok());
        assert_eq!(stdio_permits("terminal_write", &json!({}), Supervised).unwrap_err().code, ErrorCode::AccessDenied);
        assert!(stdio_permits("thread_launch", &json!({}), ReadOnly).is_ok(), "the socket gates registry tools");
    }

    #[cfg(target_os = "linux")]
    mod ancestry_tests {
        use super::super::*;
        use std::io::BufRead;
        use std::process::{Child, Command, Stdio};

        /// Stops a test-started process by its pid.
        struct Started(Child);
        impl Drop for Started {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        fn sleeper() -> Started {
            Started(Command::new("sleep").arg("30").spawn().unwrap())
        }

        #[test]
        fn external_unmarked_peer_needs_proof_only_with_the_lock_on() {
            let peer = sleeper();
            assert_eq!(peer_ancestry(peer.0.id()), PeerAncestry::NotAgent);
            let claimed_owner = || super::client(Some("owner"), Some(ControlAccess::FullAccess), None);
            let caller = resolve_socket_caller(claimed_owner(), Some(peer.0.id()), OwnerCheck::Unlocked);
            assert!(caller.permits("web_remote_enable", Access::Admin).is_ok(), "lock off: {caller:?}");
            let caller = resolve_socket_caller(claimed_owner(), Some(peer.0.id()), OwnerCheck::Unproven);
            assert!(matches!(&caller, SocketCaller::OwnerLocked), "lock on: {caller:?}");
            assert!(caller.permits("status", Access::Read).is_ok());
            assert!(caller.permits("notify", Access::Write).is_err());
            assert!(caller.permits("create_workspace", Access::Machine).is_err());
            assert!(caller.permits("web_remote_enable", Access::Admin).is_err());
            let caller = resolve_socket_caller(claimed_owner(), Some(peer.0.id()), OwnerCheck::Proven);
            assert!(caller.permits("web_remote_enable", Access::Admin).is_ok(), "proven: {caller:?}");
        }

        #[test]
        fn forged_git_marker_cannot_grant_socket_write_access() {
            let dir = tempfile::tempdir().unwrap();
            let git = dir.path().join("git");
            std::os::unix::fs::symlink(which::which("bash").unwrap(), &git).unwrap();
            let marked = Started(Command::new(&git)
                .args(["-c", "while :; do sleep 1; done"])
                .env(AGENT_PROCESS_ENV, "claimed-agent")
                .spawn().unwrap());
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::fs::read_to_string(format!("/proc/{}/comm", marked.0.id()))
                .unwrap_or_default().trim_end() != "git"
            {
                assert!(std::time::Instant::now() < deadline, "marked Git fixture never started");
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            assert_eq!(peer_ancestry(marked.0.id()), PeerAncestry::SourceControlMarked);
            for owner in [OwnerCheck::Unlocked, OwnerCheck::Unproven, OwnerCheck::Proven] {
                let caller = resolve_socket_caller(None, Some(marked.0.id()), owner);
                assert!(matches!(&caller, SocketCaller::Unverified), "forged Git marker granted socket authority: {caller:?}");
                assert!(caller.permits("notify", Access::Write).is_err());
                assert!(caller.permits("create_workspace", Access::Machine).is_err());
            }
        }

        #[test]
        fn agent_descendant_is_detected_through_proc_ancestry() {
            let mut shell = Started(
                Command::new("sh")
                    .args(["-c", "sleep 30 & echo $!; wait"])
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
            );
            let mut line = String::new();
            std::io::BufReader::new(shell.0.stdout.take().unwrap()).read_line(&mut line).unwrap();
            let sleep_pid: u32 = line.trim().parse().unwrap();
            assert!(!is_agent_descendant(sleep_pid), "nothing is registered for this tree yet");
            register_agent_process(shell.0.id());
            assert!(is_agent_descendant(shell.0.id()), "the registered process itself");
            assert!(is_agent_descendant(sleep_pid), "its child");
            for owner in [OwnerCheck::Unlocked, OwnerCheck::Unproven, OwnerCheck::Proven] {
                let unmarked = resolve_socket_caller(None, Some(sleep_pid), owner);
                assert!(matches!(&unmarked, SocketCaller::Agent { kind, access: ControlAccess::FullAccess, machine: false } if kind == "process-tree"));
                assert_eq!(unmarked.permits("web_remote_pair", Access::Admin).unwrap_err().code, ErrorCode::AdminRefused);
                assert_eq!(unmarked.permits("rerun_setup", Access::Machine).unwrap_err().code, ErrorCode::AccessDenied);
            }
            assert!(!is_agent_descendant(std::process::id()), "the app is never its own agent");
            assert!(!is_agent_descendant(1));
            // The grandchild was started by this test; stop it by pid.
            unsafe { libc::kill(sleep_pid as i32, libc::SIGTERM) };
        }

        #[test]
        fn only_the_registered_relay_process_itself_is_a_relay() {
            let mut shell = Started(
                Command::new("sh")
                    .args(["-c", "sleep 30 & echo $!; wait"])
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
            );
            let mut line = String::new();
            std::io::BufReader::new(shell.0.stdout.take().unwrap()).read_line(&mut line).unwrap();
            let child_pid: u32 = line.trim().parse().unwrap();
            // As the registry's spawn does: every child is an agent root, the
            // built-in server is also a relay.
            register_agent_process(shell.0.id());
            register_relay_process(shell.0.id());
            assert_eq!(peer_ancestry(shell.0.id()), PeerAncestry::Relay);
            assert_eq!(peer_ancestry(child_pid), PeerAncestry::Agent, "a relay's descendants are agent processes");
            let relay = resolve_socket_caller(None, Some(shell.0.id()), OwnerCheck::Unproven);
            assert!(relay.permits("rerun_setup", Access::Machine).is_ok(), "{relay:?}");
            let child = resolve_socket_caller(None, Some(child_pid), OwnerCheck::Unlocked);
            assert_eq!(child.permits("rerun_setup", Access::Machine).unwrap_err().code, ErrorCode::AccessDenied);
            // A reused pid is not the relay that was registered.
            let other = sleeper();
            relay::insert(other.0.id(), ancestry::start(other.0.id()).unwrap() + 1);
            assert_ne!(peer_ancestry(other.0.id()), PeerAncestry::Relay);
            assert_eq!(peer_ancestry(sleeper().0.id()), PeerAncestry::NotAgent, "nothing else is a relay");
            unsafe { libc::kill(child_pid as i32, libc::SIGTERM) };
        }

        #[test]
        fn peer_pid_reuse_is_not_an_agent() {
            let unregistered = sleeper();
            assert!(!is_agent_descendant(unregistered.0.id()));
            let reused = sleeper();
            let (_, start) = ancestry::stat(reused.0.id()).unwrap();
            // An earlier process with this pid, which started at another time.
            ancestry::insert(reused.0.id(), start + 1);
            assert!(!is_agent_descendant(reused.0.id()), "a reused pid does not inherit the mark");
            register_agent_process(reused.0.id());
            assert!(is_agent_descendant(reused.0.id()), "registering the live process replaces the stale entry");
        }

        #[test]
        fn registrations_past_the_bound_keep_live_processes() {
            let live = sleeper();
            register_agent_process(live.0.id());
            // Dead entries: pids above the kernel's pid_max never exist.
            for pid in 0..ancestry::PRUNE_AT as u32 {
                ancestry::insert(u32::MAX - pid, 1);
            }
            let fresh = sleeper();
            register_agent_process(fresh.0.id());
            assert!(ancestry::len() < ancestry::PRUNE_AT, "the dead entries were pruned");
            assert!(is_agent_descendant(live.0.id()), "a live registration is never dropped");
            assert!(is_agent_descendant(fresh.0.id()));
        }

        #[test]
        fn proc_stat_parses_names_with_parentheses() {
            let (parent, start) = ancestry::stat(std::process::id()).unwrap();
            assert!(parent > 0 && start > 0);
            // The kernel names a process after the path it was started from.
            let dir = tempfile::tempdir().unwrap();
            let odd = dir.path().join("odd ) name (");
            std::os::unix::fs::symlink(which::which("sleep").unwrap(), &odd).unwrap();
            let tricky = Started(Command::new(&odd).arg("30").spawn().unwrap());
            let comm = format!("/proc/{}/comm", tricky.0.id());
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::fs::read_to_string(&comm).unwrap_or_default().trim_end() != "odd ) name (" {
                assert!(std::time::Instant::now() < deadline, "the process never took its odd name");
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            let (parent, _) = ancestry::stat(tricky.0.id()).unwrap();
            assert_eq!(parent, std::process::id());
        }
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn registered_process_with_cleared_marker_remains_an_agent() {
        use std::process::Command;
        #[cfg(target_os = "macos")]
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        #[cfg(windows)]
        let mut child = Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 > NUL"])
            .spawn()
            .unwrap();
        register_agent_process(child.id());
        for owner in [Unlocked, Unproven, Proven] {
            let caller = resolve_socket_caller(client(Some("owner"), Some(FullAccess), None), Some(child.id()), owner);
            assert!(matches!(caller, SocketCaller::Agent { kind, access: FullAccess, machine: false } if kind == "process-tree"));
        }
        let _ = child.kill();
        let _ = child.wait();
    }

    #[cfg(windows)]
    #[test]
    fn registered_parent_above_marked_git_remains_an_agent() {
        use std::process::{Child, Command, Stdio};
        use std::time::{Duration, Instant};

        struct Started { root: Child, peer: Option<(u32, u64)> }
        impl Drop for Started {
            fn drop(&mut self) {
                if let Some((pid, start)) = self.peer {
                    if ancestry::test_start(pid) == Some(start) {
                        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/F"]).output();
                    }
                }
                let _ = self.root.kill();
                let _ = self.root.wait();
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let git = dir.path().join("git.exe");
        let system = std::env::var_os("SystemRoot").expect("Windows system root");
        std::fs::copy(std::path::PathBuf::from(system).join("System32/ping.exe"), &git).unwrap();
        let pid_file = dir.path().join("git.pid");
        let root = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "$child = Start-Process -FilePath $env:CODEMUX_TEST_GIT_EXE -ArgumentList '-n','30','127.0.0.1' -PassThru -WindowStyle Hidden; [System.IO.File]::WriteAllText($env:CODEMUX_TEST_PID_PATH, [string]$child.Id); Wait-Process -Id $child.Id"])
            .env("CODEMUX_TEST_GIT_EXE", &git)
            .env("CODEMUX_TEST_PID_PATH", &pid_file)
            .env(AGENT_PROCESS_ENV, "registered-root")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn().unwrap();
        let mut started = Started { root, peer: None };
        register_agent_process(started.root.id());
        let deadline = Instant::now() + Duration::from_secs(10);
        let peer_pid = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse::<u32>() { break pid; }
            }
            assert!(Instant::now() < deadline, "registered root never started its marked Git child");
            std::thread::sleep(Duration::from_millis(10));
        };
        started.peer = Some((peer_pid, ancestry::test_start(peer_pid).expect("Git child remains alive")));
        assert_eq!(peer_ancestry(peer_pid), PeerAncestry::Agent, "the registered root above Git wins");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn external_unregistered_process_needs_proof_only_with_the_lock_on() {
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let caller = resolve_socket_caller(client(Some("owner"), Some(FullAccess), None), Some(child.id()), Unlocked);
        assert!(caller.permits("notify", Access::Write).is_ok(), "lock off: {caller:?}");
        let caller = resolve_socket_caller(client(Some("owner"), Some(FullAccess), None), Some(child.id()), Unproven);
        assert!(matches!(&caller, SocketCaller::OwnerLocked), "unregistered external peer claimed owner access: {caller:?}");
        assert!(caller.permits("notify", Access::Write).is_err());
        assert!(caller.permits("create_workspace", Access::Machine).is_err());
        let _ = child.kill();
        let _ = child.wait();
    }

    #[cfg(windows)]
    #[test]
    fn windows_same_second_pid_reuse_cannot_inherit_agent_access() {
        use std::process::{Command, Stdio};

        let mut child = Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .spawn().unwrap();
        let start = ancestry::test_start(child.id()).expect("native Windows process start");
        let forged = if start % 10_000_000 == 0 { start + 1 } else { start - 1 };
        assert_eq!(start / 10_000_000, forged / 10_000_000);
        ancestry::test_insert(child.id(), forged);
        assert_ne!(peer_ancestry(child.id()), PeerAncestry::Agent, "a reused PID cannot inherit the mark");
        let caller = resolve_socket_caller(client(Some("owner"), Some(FullAccess), Some("agent")), Some(child.id()), Unproven);
        assert!(matches!(caller, SocketCaller::Unverified));
        register_agent_process(child.id());
        assert_eq!(peer_ancestry(child.id()), PeerAncestry::Agent);
        let caller = resolve_socket_caller(None, Some(child.id()), Proven);
        assert!(caller.permits("notify", Access::Write).is_ok());
        assert_eq!(caller.permits("web_remote_enable", Access::Admin).unwrap_err().code, ErrorCode::AdminRefused);
        let _ = child.kill();
        let _ = child.wait();
    }

    #[cfg(windows)]
    #[test]
    fn windows_peer_after_launcher_exit_is_the_owner_only_unlocked_or_proven() {
        use std::process::{Command, Stdio};

        struct Started { pid: u32, start: u64 }
        impl Drop for Started {
            fn drop(&mut self) {
                if ancestry::test_start(self.pid) == Some(self.start) {
                    let _ = Command::new("taskkill")
                        .args(["/PID", &self.pid.to_string(), "/F"])
                        .output();
                }
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let pid_path = temp.path().join("peer-pid");
        let status = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "$child = Start-Process -FilePath ping.exe -ArgumentList '-n','30','127.0.0.1' -PassThru -WindowStyle Hidden; [System.IO.File]::WriteAllText($env:CODEMUX_TEST_PID_PATH, [string]$child.Id)"])
            .env("CODEMUX_TEST_PID_PATH", &pid_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status().unwrap();
        assert!(status.success(), "launcher failed");
        let pid: u32 = std::fs::read_to_string(pid_path).unwrap().trim().parse().unwrap();
        let peer = Started { pid, start: ancestry::test_start(pid).expect("launched peer remains alive") };
        // The launcher is gone, so the ancestry cannot be walked to the top.
        assert_ne!(peer_ancestry(peer.pid), PeerAncestry::Agent);
        let caller = resolve_socket_caller(client(Some("owner"), Some(FullAccess), None), Some(peer.pid), Unproven);
        assert!(matches!(caller, SocketCaller::OwnerLocked));
        assert!(caller.permits("status", Access::Read).is_ok());
        assert_eq!(caller.permits("notify", Access::Write).unwrap_err().code, ErrorCode::OwnerProofRequired);
        assert_eq!(caller.permits("web_remote_enable", Access::Admin).unwrap_err().code, ErrorCode::OwnerProofRequired);
        for owner in [Unlocked, Proven] {
            let caller = resolve_socket_caller(client(Some("owner"), Some(FullAccess), None), Some(peer.pid), owner);
            assert!(caller.permits("notify", Access::Write).is_ok(), "{owner:?}: {caller:?}");
            assert!(caller.permits("web_remote_enable", Access::Admin).is_ok(), "{owner:?}: {caller:?}");
        }
    }
}
