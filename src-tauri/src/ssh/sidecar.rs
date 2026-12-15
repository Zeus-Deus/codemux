use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::agent_provider::types::RemoteSpawnTarget;
use crate::agent_provider::{ProviderError, ProviderKind};
use crate::json_rpc_child::RpcChildError;
use crate::ssh::exec::{run_remote, sh_path, sh_quote, stdio_spawn_config, StdioSpawn};

const REMOTE_CLAUDE_SIDECAR: &str = "~/.local/bin/codemux-claude-sidecar";

const REMOTE_CLAUDE_SIDECAR_STAMP: &str = "~/.local/bin/.codemux-claude-sidecar.stamp";

/// Launch the Claude runtime on a device; `$1` is the `claude` CLI as a
/// [`DeviceProgram`]. The SDK only spawns `claude` on the first turn, so
/// check for the CLI up front: a missing install then fails at start with
/// exit 127 instead of mid-conversation.
///
/// The runtime is started without arguments, so it is Claude only while no
/// `CODEMUX_SIDECAR_ROLE` ([`crate::bundled_sidecar::ROLE_ENV`]) reaches
/// it. The device's login profile and the chat's env overlay both run
/// before this script, so it drops the variable itself (POSIX `unset`; the
/// script always runs under `sh`).
const CLAUDE_LAUNCH_SCRIPT: &str = "unset CODEMUX_SIDECAR_ROLE; \
     command -v \"$1\" >/dev/null 2>&1 || \
     { echo 'claude: command not found' >&2; exit 127; }; \
     case $1 in */*) PATH=\"${1%/*}:$PATH\"; export PATH;; esac; \
     exec \"$HOME/.local/bin/codemux-claude-sidecar\"";

/// Run the absolute program in `$1` with its own folder first on PATH, so an
/// npm-installed CLI's `#!/usr/bin/env node` finds the `node` beside it.
const DEVICE_EXEC_SCRIPT: &str = "PATH=\"${1%/*}:$PATH\"; export PATH; exec \"$@\"";

const CHECK_BUDGET: Duration = Duration::from_secs(30);

fn verified_targets() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<bool>>>> {
    static TARGETS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<bool>>>>> =
        OnceLock::new();
    TARGETS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn target_slot(ssh_target: &str) -> Arc<tokio::sync::Mutex<bool>> {
    let mut targets = verified_targets().lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(targets.entry(ssh_target.to_string()).or_default())
}

fn left_alone() -> &'static Mutex<HashSet<String>> {
    static LEFT_ALONE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    LEFT_ALONE.get_or_init(Default::default)
}

fn is_left_alone(ssh_target: &str) -> bool {
    left_alone()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(ssh_target)
}

pub async fn ensure_claude_sidecar(ssh_target: &str) -> Result<(), String> {
    let slot = target_slot(ssh_target);
    let mut verified = slot.lock().await;
    if *verified {
        return Ok(());
    }
    install_claude_sidecar_if_needed(ssh_target).await?;
    *verified = true;
    Ok(())
}

pub fn forget_claude_sidecar(ssh_target: &str) {
    let mut targets = verified_targets().lock().unwrap_or_else(|e| e.into_inner());
    targets.remove(ssh_target);
}

#[derive(Debug, PartialEq, Eq)]
pub enum RuntimeRefresh {
    Current,
    Refreshed,
    LeftAlone,
}

pub async fn refresh_claude_sidecar(ssh_target: &str) -> Result<RuntimeRefresh, String> {
    if is_left_alone(ssh_target) {
        return Ok(RuntimeRefresh::LeftAlone);
    }
    let slot = target_slot(ssh_target);
    let Ok(mut verified) = slot.try_lock() else {
        return Ok(RuntimeRefresh::LeftAlone);
    };
    if *verified {
        return Ok(RuntimeRefresh::Current);
    }
    let Ok(local) = local_runtime().await else {
        return Ok(RuntimeRefresh::LeftAlone);
    };
    let state = check_device(ssh_target).await?;
    match background_refresh(
        &state,
        &local.stamp,
        crate::agent_provider::claude::sidecar_path::target_triple(),
    ) {
        BackgroundRefresh::Current => {
            *verified = true;
            Ok(RuntimeRefresh::Current)
        }
        BackgroundRefresh::Skip => {
            left_alone()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(ssh_target.to_string());
            Ok(RuntimeRefresh::LeftAlone)
        }
        BackgroundRefresh::Replace => {
            install_runtime(ssh_target, &local, &state).await?;
            *verified = true;
            Ok(RuntimeRefresh::Refreshed)
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum BackgroundRefresh {
    Current,
    Replace,
    Skip,
}

fn background_refresh(
    state: &RemoteSidecarState,
    stamp: &str,
    local_triple: &str,
) -> BackgroundRefresh {
    if state.is_current(stamp) {
        return BackgroundRefresh::Current;
    }
    if state.stamp.is_empty()
        || crate::ssh::bootstrap::target_for_uname(&state.uname) != Some(local_triple)
    {
        return BackgroundRefresh::Skip;
    }
    match (stamp_version(&state.stamp), stamp_version(stamp)) {
        (Some(device), Some(ours)) if device > ours => BackgroundRefresh::Skip,
        _ => BackgroundRefresh::Replace,
    }
}

fn stamp_version(stamp: &str) -> Option<semver::Version> {
    let (version, len) = stamp.rsplit_once('-')?;
    len.parse::<u64>().ok()?;
    semver::Version::parse(version).ok()
}

async fn install_claude_sidecar_if_needed(ssh_target: &str) -> Result<(), String> {
    let local = local_runtime().await?;
    let state = check_device(ssh_target).await?;
    if state.is_current(&local.stamp) {
        return Ok(());
    }
    install_runtime(ssh_target, &local, &state).await
}

struct LocalRuntime {
    path: PathBuf,
    len: u64,
    stamp: String,
}

async fn local_runtime() -> Result<LocalRuntime, String> {
    let path = crate::agent_provider::claude::sidecar_path::resolve_sidecar_path()
        .map_err(|_| "This build doesn't include the Claude runtime".to_string())?;
    let len = tokio::fs::metadata(&path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    if len < crate::ssh::bootstrap::MIN_PLAUSIBLE_REMOTE_BINARY_BYTES {
        return Err("This build doesn't include the Claude runtime".into());
    }
    Ok(LocalRuntime {
        path,
        len,
        stamp: stamp_for(env!("CARGO_PKG_VERSION"), len),
    })
}

async fn check_device(ssh_target: &str) -> Result<RemoteSidecarState, String> {
    let out = run_remote(ssh_target, &check_script(), CHECK_BUDGET)
        .await
        .map_err(|e| format!("Couldn't reach the device over SSH: {e}"))?;
    Ok(parse_check(&out))
}

async fn install_runtime(
    ssh_target: &str,
    local: &LocalRuntime,
    state: &RemoteSidecarState,
) -> Result<(), String> {
    let local_triple = crate::agent_provider::claude::sidecar_path::target_triple();
    if crate::ssh::bootstrap::target_for_uname(&state.uname) != Some(local_triple) {
        return Err(format!(
            "Claude can only run on devices with the same OS and CPU type as this computer ({local_triple})"
        ));
    }

    eprintln!(
        "[codemux::ssh::sidecar] installing the Claude runtime on {ssh_target} ({} bytes)",
        local.len
    );
    crate::ssh::bootstrap::ssh_upload_executable(
        ssh_target,
        REMOTE_CLAUDE_SIDECAR,
        &local.path,
        crate::ssh::bootstrap::UPLOAD_DEADLINE,
    )
    .await
    .map_err(|e| format!("Couldn't install the Claude runtime on the device: {e}"))?;
    let write_stamp = format!(
        "printf '%s\\n' {} > {}",
        sh_quote(&local.stamp),
        sh_path(REMOTE_CLAUDE_SIDECAR_STAMP)
    );
    run_remote(ssh_target, &write_stamp, CHECK_BUDGET)
        .await
        .map_err(|e| format!("Couldn't install the Claude runtime on the device: {e}"))?;
    Ok(())
}

fn stamp_for(version: &str, len: u64) -> String {
    format!("{version}-{len}")
}

fn check_script() -> String {
    format!(
        "printf 'UNAME:%s\\n' \"$(uname -sm)\"; \
         printf 'STAMP:%s\\n' \"$(cat {stamp} 2>/dev/null)\"; \
         if [ -x {bin} ]; then echo 'BIN:yes'; else echo 'BIN:no'; fi",
        stamp = sh_path(REMOTE_CLAUDE_SIDECAR_STAMP),
        bin = sh_path(REMOTE_CLAUDE_SIDECAR),
    )
}

#[derive(Debug, Default, PartialEq)]
struct RemoteSidecarState {
    uname: String,
    stamp: String,
    installed: bool,
}

impl RemoteSidecarState {
    fn is_current(&self, stamp: &str) -> bool {
        self.installed && self.stamp == stamp
    }
}

fn parse_check(stdout: &str) -> RemoteSidecarState {
    let mut state = RemoteSidecarState::default();
    for line in stdout.lines().map(str::trim) {
        if let Some(uname) = line.strip_prefix("UNAME:") {
            state.uname = uname.trim().to_string();
        } else if let Some(stamp) = line.strip_prefix("STAMP:") {
            state.stamp = stamp.trim().to_string();
        } else if let Some(bin) = line.strip_prefix("BIN:") {
            state.installed = bin == "yes";
        }
    }
    state
}

#[derive(Debug, Clone, PartialEq)]
pub struct DeviceProgram(String);

impl DeviceProgram {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

pub async fn device_program(
    remote: &RemoteSpawnTarget,
    program: &Path,
) -> Result<DeviceProgram, ProviderError> {
    let name = program
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| ProviderError::ValidationError {
            message: format!("can't run {} on another device", program.display()),
        })?;
    let resolved = crate::ssh::exec::resolve_remote_program(&remote.ssh_target, name).await;
    Ok(DeviceProgram(resolved.unwrap_or_else(|| name.to_string())))
}

pub fn claude_spawn_config(
    remote: &RemoteSpawnTarget,
    claude: &DeviceProgram,
    env: &HashMap<String, String>,
    cwd: &Path,
    default_timeout: Duration,
) -> Result<StdioSpawn, ProviderError> {
    spawn_on_device(
        remote,
        "sh",
        &[
            "-c".into(),
            CLAUDE_LAUNCH_SCRIPT.into(),
            "sh".into(),
            claude.0.clone(),
        ],
        env,
        cwd,
        default_timeout,
    )
}

pub fn device_spawn_config(
    remote: &RemoteSpawnTarget,
    program: &DeviceProgram,
    args: &[String],
    env: &HashMap<String, String>,
    cwd: &Path,
    default_timeout: Duration,
) -> Result<StdioSpawn, ProviderError> {
    if !program.0.contains('/') {
        return spawn_on_device(remote, &program.0, args, env, cwd, default_timeout);
    }
    let mut wrapped = vec![
        "-c".to_string(),
        DEVICE_EXEC_SCRIPT.to_string(),
        "sh".to_string(),
        program.0.clone(),
    ];
    wrapped.extend_from_slice(args);
    spawn_on_device(remote, "sh", &wrapped, env, cwd, default_timeout)
}

fn spawn_on_device(
    remote: &RemoteSpawnTarget,
    program: &str,
    args: &[String],
    env: &HashMap<String, String>,
    cwd: &Path,
    default_timeout: Duration,
) -> Result<StdioSpawn, ProviderError> {
    let cwd = cwd.to_str().ok_or_else(|| ProviderError::ValidationError {
        message: format!("{} isn't a valid folder on the device", cwd.display()),
    })?;
    let mut env = env.clone();
    env.entry(crate::control_identity::AGENT_PROCESS_ENV.to_string())
        .or_insert_with(|| "1".to_string());
    stdio_spawn_config(
        &remote.ssh_target,
        program,
        args,
        &env,
        Some(cwd),
        default_timeout,
    )
    .map_err(|message| ProviderError::ValidationError { message })
}

pub async fn spawn_on_device_checked(
    spawn: StdioSpawn,
) -> Result<crate::json_rpc_child::JsonRpcChild, ProviderError> {
    let config = spawn
        .checked()
        .await
        .map_err(|message| ProviderError::ProcessError {
            message,
            source: None,
        })?;
    crate::json_rpc_child::JsonRpcChild::spawn(config)
        .await
        .map_err(ssh_spawn_error)
}

pub fn ssh_spawn_error(error: RpcChildError) -> ProviderError {
    match error {
        RpcChildError::SpawnFailed(ref io) if io.kind() == std::io::ErrorKind::NotFound => {
            ProviderError::ProcessError {
                message: "ssh isn't installed on this computer".into(),
                source: None,
            }
        }
        other => ProviderError::ProcessError {
            message: "Couldn't start ssh".into(),
            source: Some(other.to_string()),
        },
    }
}

#[derive(Debug, PartialEq)]
enum DeviceStartFailure {
    Unreachable { detail: Option<String> },
    CommandNotFound { stderr: String },
    MissingFolder { detail: Option<String> },
}

fn startup_exit(error: &RpcChildError) -> Option<(Option<i32>, String)> {
    match error {
        RpcChildError::ChildExited { code, stderr_tail } => Some((*code, stderr_tail.clone())),
        RpcChildError::RpcError(rpc) => {
            let rest = rpc.message.strip_prefix("child process exited (code=")?;
            let (code, stderr) = rest.split_once("); stderr: ")?;
            let code = code
                .strip_prefix("Some(")
                .and_then(|c| c.strip_suffix(')'))
                .and_then(|c| c.parse().ok());
            Some((code, stderr.to_string()))
        }
        _ => None,
    }
}

fn last_line(stderr: &str) -> Option<String> {
    stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .last()
        .map(str::to_string)
}

fn device_start_failure(error: &RpcChildError) -> Option<DeviceStartFailure> {
    if let RpcChildError::IoError(io) = error {
        if io.kind() == std::io::ErrorKind::BrokenPipe {
            return Some(DeviceStartFailure::Unreachable { detail: None });
        }
    }
    let (code, stderr) = startup_exit(error)?;
    match code {
        Some(255) => Some(DeviceStartFailure::Unreachable {
            detail: last_line(&stderr),
        }),
        Some(127) => Some(DeviceStartFailure::CommandNotFound { stderr }),
        _ if stderr.contains("command not found") => {
            Some(DeviceStartFailure::CommandNotFound { stderr })
        }
        Some(1 | 2) if stderr.contains("cd: ") => Some(DeviceStartFailure::MissingFolder {
            detail: last_line(&stderr),
        }),
        _ => None,
    }
}

fn unreachable_error(remote: &RemoteSpawnTarget, detail: Option<String>) -> ProviderError {
    ProviderError::ProcessError {
        message: format!("Couldn't reach {} over SSH", remote.host_name),
        source: detail,
    }
}

pub fn device_start_error(
    error: &RpcChildError,
    provider: ProviderKind,
    remote: &RemoteSpawnTarget,
    install_hint: String,
) -> Option<ProviderError> {
    let failure = device_start_failure(error)?;
    if matches!(
        failure,
        DeviceStartFailure::Unreachable { .. } | DeviceStartFailure::CommandNotFound { .. }
    ) {
        crate::ssh::exec::forget_remote_programs(&remote.ssh_target);
    }
    Some(match failure {
        DeviceStartFailure::Unreachable { detail } => unreachable_error(remote, detail),
        DeviceStartFailure::CommandNotFound { .. } => ProviderError::NotInstalled {
            provider,
            hint: install_hint,
        },
        DeviceStartFailure::MissingFolder { detail } => ProviderError::ProcessError {
            message: format!("This thread's folder doesn't exist on {}", remote.host_name),
            source: detail,
        },
    })
}

pub fn claude_start_error(
    error: &RpcChildError,
    remote: &RemoteSpawnTarget,
) -> Option<ProviderError> {
    if let Some(DeviceStartFailure::CommandNotFound { stderr }) = device_start_failure(error) {
        if stderr.contains("codemux-claude-sidecar") {
            forget_claude_sidecar(&remote.ssh_target);
            return Some(ProviderError::ProcessError {
                message: format!(
                    "Codemux's Claude runtime is missing on {}. Try again to reinstall it.",
                    remote.host_name
                ),
                source: None,
            });
        }
    }
    device_start_error(
        error,
        ProviderKind::Claude,
        remote,
        format!(
            "Install Claude Code on {} so `claude` is on your PATH there, then sign in (run `claude` once)",
            remote.host_name
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json_rpc_child::{JsonRpcChild, RpcError, SpawnConfig};

    fn device() -> RemoteSpawnTarget {
        RemoteSpawnTarget {
            host_id: 3,
            ssh_target: "deus@ai-node".into(),
            host_name: "ai-node".into(),
        }
    }

    fn exited(code: i32, stderr: &str) -> RpcChildError {
        RpcChildError::ChildExited {
            code: Some(code),
            stderr_tail: stderr.into(),
        }
    }

    #[test]
    fn parses_check_output_after_a_banner() {
        let out = "Welcome to ai-node\nUNAME:Linux x86_64\nSTAMP:0.23.1-104857600\nBIN:yes\n";
        let state = parse_check(out);
        assert_eq!(state.uname, "Linux x86_64");
        assert!(state.is_current(&stamp_for("0.23.1", 104_857_600)));
        assert!(!state.is_current(&stamp_for("0.23.2", 104_857_600)));
        assert!(!state.is_current(&stamp_for("0.23.1", 1)));
    }

    fn device_runtime(stamp: &str, installed: bool) -> RemoteSidecarState {
        RemoteSidecarState {
            uname: "Linux x86_64".into(),
            stamp: stamp.into(),
            installed,
        }
    }

    #[test]
    fn background_refresh_replaces_only_an_older_builds_runtime() {
        let ours = stamp_for("0.23.1", 100);
        let triple = "x86_64-unknown-linux-gnu";
        let decide = |state: &RemoteSidecarState| background_refresh(state, &ours, triple);

        assert_eq!(
            decide(&device_runtime(&ours, true)),
            BackgroundRefresh::Current
        );
        assert_eq!(
            decide(&device_runtime("0.22.0-90", true)),
            BackgroundRefresh::Replace
        );
        assert_eq!(
            decide(&device_runtime("0.23.1-99", true)),
            BackgroundRefresh::Replace,
            "same version, different build"
        );
        assert_eq!(
            decide(&device_runtime("0.22.0-90", false)),
            BackgroundRefresh::Replace,
            "it had one before, so it gets it back"
        );
        assert_eq!(
            decide(&device_runtime("", false)),
            BackgroundRefresh::Skip,
            "never upload to a device that never had it"
        );
        assert_eq!(
            decide(&device_runtime("", true)),
            BackgroundRefresh::Skip,
            "not one Codemux installed"
        );
        assert_eq!(
            decide(&device_runtime("0.24.0-120", true)),
            BackgroundRefresh::Skip,
            "never downgrade a newer desktop's runtime"
        );
        assert_eq!(
            decide(&device_runtime("garbage", true)),
            BackgroundRefresh::Replace
        );
        let mac = RemoteSidecarState {
            uname: "Darwin arm64".into(),
            ..device_runtime("0.22.0-90", true)
        };
        assert_eq!(
            decide(&mac),
            BackgroundRefresh::Skip,
            "another OS or CPU type"
        );
    }

    #[test]
    fn stamp_version_reads_pre_releases() {
        assert_eq!(
            stamp_version("0.23.1-dev-5"),
            Some(semver::Version::parse("0.23.1-dev").unwrap())
        );
        assert_eq!(stamp_version("0.23.1"), None, "no length");
        assert_eq!(stamp_version(""), None);
    }

    #[tokio::test]
    async fn refresh_skips_a_device_a_thread_start_is_installing() {
        let target = "refresh-busy@ai-node";
        let slot = target_slot(target);
        let _installing = slot.lock().await;
        assert_eq!(
            refresh_claude_sidecar(target).await,
            Ok(RuntimeRefresh::LeftAlone)
        );
    }

    #[tokio::test]
    async fn refresh_is_free_once_verified_or_left_alone() {
        let verified = "refresh-verified@ai-node";
        *target_slot(verified).lock().await = true;
        assert_eq!(
            refresh_claude_sidecar(verified).await,
            Ok(RuntimeRefresh::Current)
        );

        let skipped = "refresh-skipped@ai-node";
        left_alone().lock().unwrap().insert(skipped.to_string());
        assert_eq!(
            refresh_claude_sidecar(skipped).await,
            Ok(RuntimeRefresh::LeftAlone)
        );
    }

    #[test]
    fn missing_runtime_is_never_current() {
        let state = parse_check("UNAME:Linux x86_64\nSTAMP:0.23.1-5\nBIN:no\n");
        assert!(!state.is_current("0.23.1-5"));
        assert!(!parse_check("").is_current(""));
    }

    #[test]
    fn check_script_reads_stamp_and_binary_under_home() {
        let script = check_script();
        assert!(script.contains("uname -sm"));
        assert!(script.contains("\"$HOME\"/'.local/bin/.codemux-claude-sidecar.stamp'"));
        assert!(script.contains("[ -x \"$HOME\"/'.local/bin/codemux-claude-sidecar' ]"));
    }

    #[test]
    fn claude_spawn_checks_for_the_cli_before_the_runtime() {
        let cfg = claude_spawn_config(
            &device(),
            &DeviceProgram("claude".into()),
            &HashMap::from([("CODEMUX".to_string(), "1".to_string())]),
            Path::new("/home/deus/.codemux/worktrees/repo/feat"),
            Duration::from_secs(20),
        )
        .unwrap();
        assert_eq!(cfg.program, std::path::PathBuf::from("ssh"));
        let script = cfg.args.last().unwrap();
        assert!(script.contains("command -v"));
        assert!(script.contains("codemux-claude-sidecar"));
        assert!(script.contains("/home/deus/.codemux/worktrees/repo/feat"));
    }

    fn run_launch(script: &str, args: &[&str]) -> std::process::Output {
        std::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            .arg("sh")
            .args(args)
            .env("HOME", "/nonexistent-codemux-home")
            .output()
            .unwrap()
    }

    fn device_home_with_a_role() -> (tempfile::TempDir, String) {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".local/bin")).unwrap();
        std::fs::write(
            home.path().join(".profile"),
            "CODEMUX_SIDECAR_ROLE=plugin-host; export CODEMUX_SIDECAR_ROLE\n",
        )
        .unwrap();
        let cfg = claude_spawn_config(
            &device(),
            &DeviceProgram("/bin/sh".into()),
            &HashMap::from([(
                crate::bundled_sidecar::ROLE_ENV.to_string(),
                "plugin-host".to_string(),
            )]),
            home.path(),
            Duration::from_secs(20),
        )
        .unwrap();
        (home, cfg.args.last().unwrap().clone())
    }

    #[cfg(unix)]
    #[test]
    fn claude_launch_drops_a_sidecar_role_after_the_overlay() {
        use std::os::unix::fs::PermissionsExt;
        let (home, script) = device_home_with_a_role();
        let overlay = script.find("CODEMUX_SIDECAR_ROLE=plugin-host").expect("overlay");
        let unset = script.find("unset CODEMUX_SIDECAR_ROLE;").expect("unset");
        assert!(overlay < unset, "{script}");
        let runtime = home.path().join(".local/bin/codemux-claude-sidecar");
        std::fs::write(&runtime, "#!/bin/sh\nprintf 'role=%s\\n' \"${CODEMUX_SIDECAR_ROLE-none}\"\n").unwrap();
        std::fs::set_permissions(&runtime, std::fs::Permissions::from_mode(0o755)).unwrap();
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(&script)
            .env("HOME", home.path())
            .env(crate::bundled_sidecar::ROLE_ENV, "plugin-host")
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "role=none\n", "{}", String::from_utf8_lossy(&out.stderr));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bundled_binary_launched_on_a_device_with_a_role_answers_claude_ping() {
        let binary = crate::bundled_sidecar::dev_binaries_dir().join(crate::bundled_sidecar::binary_name());
        if !binary.is_file() {
            eprintln!("[ssh::sidecar] {} not built; run scripts/build-sidecars.sh", binary.display());
            return;
        }
        let (home, script) = device_home_with_a_role();
        std::os::unix::fs::symlink(&binary, home.path().join(".local/bin/codemux-claude-sidecar")).unwrap();
        let child = JsonRpcChild::spawn(crate::json_rpc_child::SpawnConfig {
            program: "sh".into(),
            args: vec!["-c".into(), script],
            env: HashMap::from([
                ("HOME".to_string(), home.path().display().to_string()),
                (crate::bundled_sidecar::ROLE_ENV.to_string(), "plugin-host".to_string()),
            ]),
            cwd: None,
            default_timeout: Duration::from_secs(20),
        })
        .await
        .unwrap();
        let reply = child.request("ping", serde_json::json!({"via": "ssh-launch"})).await.unwrap();
        assert_eq!(reply["pong"], true, "{reply}");
        assert_eq!(reply["echo"]["via"], "ssh-launch", "{reply}");
        child.shutdown().await.unwrap();
    }

    #[test]
    fn claude_launch_fails_with_127_when_the_cli_is_missing() {
        for claude in ["codemux-no-such-claude", "/nonexistent/bin/claude"] {
            let out = run_launch(CLAUDE_LAUNCH_SCRIPT, &[claude]);
            assert_eq!(out.status.code(), Some(127), "{claude}");
            assert!(String::from_utf8_lossy(&out.stderr).contains("claude: command not found"));
        }
        let out = run_launch(CLAUDE_LAUNCH_SCRIPT, &["/bin/sh"]);
        assert!(String::from_utf8_lossy(&out.stderr).contains("codemux-claude-sidecar"));
    }

    #[test]
    fn device_spawn_runs_a_bare_name_as_before() {
        let cfg = device_spawn_config(
            &device(),
            &DeviceProgram("codex".into()),
            &["app-server".into()],
            &HashMap::new(),
            Path::new("/srv/repo"),
            Duration::from_secs(20),
        )
        .unwrap();
        let script = cfg.args.last().unwrap();
        assert!(
            script.contains(r"'\''codex'\'' '\''app-server'\''"),
            "{script}"
        );
        assert!(!script.contains("${1%/*}"), "{script}");
    }

    #[test]
    fn device_spawn_puts_a_resolved_cli_folder_first_on_path() {
        let cfg = device_spawn_config(
            &device(),
            &DeviceProgram("/home/deus/.nvm/versions/node/v22/bin/codex".into()),
            &["app-server".into()],
            &HashMap::new(),
            Path::new("/srv/repo"),
            Duration::from_secs(20),
        )
        .unwrap();
        let script = cfg.args.last().unwrap();
        assert!(
            script.contains("/home/deus/.nvm/versions/node/v22/bin/codex"),
            "{script}"
        );
        assert!(script.contains("app-server"), "{script}");

        let out = run_launch(
            DEVICE_EXEC_SCRIPT,
            &["/bin/sh", "-c", "printf %s \"$PATH\""],
        );
        assert!(String::from_utf8_lossy(&out.stdout).starts_with("/bin:"));
        let out = run_launch(
            DEVICE_EXEC_SCRIPT,
            &["/nonexistent/bin/codex", "app-server"],
        );
        assert_eq!(out.status.code(), Some(127));
    }

    fn device_script(cfg: &SpawnConfig) -> &str {
        assert_eq!(cfg.program, std::path::PathBuf::from("ssh"));
        assert!(cfg.env.is_empty(), "nothing rides on the local ssh client");
        cfg.args.last().unwrap()
    }

    fn run_device_script(script: &str, home: &Path) -> std::process::Output {
        std::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            .env_clear()
            .env("HOME", home)
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap()
    }

    #[test]
    fn device_spawns_mark_the_agent_process_on_the_device() {
        let marker = crate::control_identity::AGENT_PROCESS_ENV;
        let home = tempfile::TempDir::new().unwrap();
        let cwd = home.path().to_path_buf();
        let printenv = format!("printf %s \"${marker}\"");
        for program in ["sh", "/bin/sh"] {
            let cfg = device_spawn_config(
                &device(),
                &DeviceProgram(program.into()),
                &["-c".into(), printenv.clone()],
                &HashMap::from([("CODEMUX_WORKSPACE_ID".to_string(), "ws".to_string())]),
                &cwd,
                Duration::from_secs(20),
            )
            .unwrap();
            let out = run_device_script(device_script(&cfg), home.path());
            assert!(
                out.status.success(),
                "{program}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert_eq!(String::from_utf8_lossy(&out.stdout), "1", "{program}");
        }

        let cfg = device_spawn_config(
            &device(),
            &DeviceProgram("sh".into()),
            &["-c".into(), printenv],
            &HashMap::from([(marker.to_string(), "acp".to_string())]),
            &cwd,
            Duration::from_secs(20),
        )
        .unwrap();
        let out = run_device_script(device_script(&cfg), home.path());
        assert_eq!(String::from_utf8_lossy(&out.stdout), "acp");

        let cfg = claude_spawn_config(
            &device(),
            &DeviceProgram("claude".into()),
            &HashMap::new(),
            &cwd,
            Duration::from_secs(20),
        )
        .unwrap();
        assert!(
            device_script(&cfg).contains(&format!("{marker}=1")),
            "{}",
            device_script(&cfg)
        );
    }

    #[tokio::test]
    async fn device_program_never_sends_a_local_path() {
        let remote = RemoteSpawnTarget {
            ssh_target: "program-test@ai-node".into(),
            ..device()
        };
        let program = device_program(&remote, Path::new("/usr/local/bin/my tool"))
            .await
            .unwrap();
        assert_eq!(program.as_str(), "my tool");
    }

    #[test]
    fn device_start_error_classifies_startup_exits() {
        let start_error = |code, stderr: &str, provider, hint: &str| {
            device_start_error(&exited(code, stderr), provider, &device(), hint.into())
        };
        assert!(matches!(
            start_error(127, "sh: 1: exec: codex: not found", ProviderKind::Codex, "Install Codex on ai-node"),
            Some(ProviderError::NotInstalled { provider: ProviderKind::Codex, ref hint }) if hint == "Install Codex on ai-node"
        ));
        match start_error(255, "\nssh: connect to host ai-node port 22: Connection refused\n", ProviderKind::Codex, "") {
            Some(ProviderError::ProcessError { message, source }) => {
                assert_eq!(message, "Couldn't reach ai-node over SSH");
                assert_eq!(
                    source.as_deref(),
                    Some("ssh: connect to host ai-node port 22: Connection refused")
                );
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(
            start_error(2, "sh: 1: cd: can't cd to /srv/gone", ProviderKind::Cursor, ""),
            Some(ProviderError::ProcessError { ref message, .. }) if message.contains("folder")
        ));
        assert!(start_error(1, "panic: boom", ProviderKind::Codex, "").is_none());
        let timeout = RpcChildError::Timeout {
            method: "initialize".into(),
            elapsed: Duration::from_secs(20),
        };
        assert!(
            device_start_error(&timeout, ProviderKind::Codex, &device(), String::new()).is_none()
        );
    }

    #[tokio::test]
    async fn a_missing_cli_is_looked_up_again_on_the_next_start() {
        use crate::ssh::exec::{cache_remote_program, is_remote_program_cached};
        let remote = RemoteSpawnTarget {
            ssh_target: "relookup-test@ai-node".into(),
            ..device()
        };
        cache_remote_program(&remote.ssh_target, "codex", Some("/old/bin/codex"));
        assert_eq!(
            device_program(&remote, Path::new("codex"))
                .await
                .unwrap()
                .as_str(),
            "/old/bin/codex"
        );
        assert!(matches!(
            device_start_error(
                &exited(127, "sh: 1: exec: /old/bin/codex: not found"),
                ProviderKind::Codex,
                &remote,
                "hint".into(),
            ),
            Some(ProviderError::NotInstalled { .. })
        ));
        assert!(!is_remote_program_cached(&remote.ssh_target, "codex"));

        cache_remote_program(&remote.ssh_target, "codex", Some("/old/bin/codex"));
        let _ = device_start_error(
            &exited(2, "sh: 1: cd: can't cd to /srv/gone"),
            ProviderKind::Codex,
            &remote,
            String::new(),
        );
        assert!(is_remote_program_cached(&remote.ssh_target, "codex"));
    }

    #[test]
    fn reads_exit_details_from_an_in_flight_request_error() {
        let err = RpcChildError::RpcError(RpcError {
            code: -32000,
            message: "child process exited (code=Some(127)); stderr: claude: command not found"
                .into(),
            data: None,
        });
        assert_eq!(
            startup_exit(&err),
            Some((Some(127), "claude: command not found".to_string()))
        );
        assert!(matches!(
            claude_start_error(&err, &device()),
            Some(ProviderError::NotInstalled {
                provider: ProviderKind::Claude,
                ..
            })
        ));
    }

    #[test]
    fn missing_claude_runtime_is_forgotten_for_reinstall() {
        let remote = RemoteSpawnTarget {
            ssh_target: "forget-test@ai-node".into(),
            ..device()
        };
        let _ = target_slot(&remote.ssh_target);
        let err = claude_start_error(
            &exited(
                127,
                "sh: 1: exec: /home/deus/.local/bin/codemux-claude-sidecar: not found",
            ),
            &remote,
        )
        .unwrap();
        assert!(
            matches!(err, ProviderError::ProcessError { ref message, .. } if message.contains("runtime is missing"))
        );
        assert!(!verified_targets()
            .lock()
            .unwrap()
            .contains_key(&remote.ssh_target));
    }

    #[test]
    fn missing_local_ssh_says_so() {
        let err = ssh_spawn_error(RpcChildError::SpawnFailed(std::io::Error::from(
            std::io::ErrorKind::NotFound,
        )));
        assert!(
            matches!(err, ProviderError::ProcessError { ref message, .. } if message == "ssh isn't installed on this computer")
        );
    }

    #[tokio::test]
    async fn real_child_exit_maps_to_not_installed() {
        let child = JsonRpcChild::spawn(SpawnConfig {
            program: "sh".into(),
            args: vec![
                "-c".into(),
                "sleep 0.3; echo 'sh: 1: exec: cursor-agent: not found' >&2; exit 127".into(),
            ],
            env: HashMap::new(),
            cwd: None,
            default_timeout: Duration::from_secs(10),
        })
        .await
        .unwrap();
        let err = child
            .request("initialize", serde_json::json!({}))
            .await
            .unwrap_err();
        let mapped = device_start_error(
            &err,
            ProviderKind::Cursor,
            &device(),
            "Install Cursor Agent on ai-node".into(),
        );
        assert!(
            matches!(mapped, Some(ProviderError::NotInstalled { .. })),
            "{err:?} mapped to {mapped:?}"
        );
    }
}
