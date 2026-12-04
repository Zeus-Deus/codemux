//! Cross-provider runtime health reporting.
//!
//! Every chat provider is backed by a local CLI/runtime that can be
//! missing, broken, or unauthenticated — and until now the chat UI only
//! learned about that indirectly (a wedged "Working…" spinner, or a
//! stall notice many minutes later). This module gives each provider a
//! uniform, probe-backed health snapshot the frontend can render as a
//! status banner *before* the user burns time on a dead session.
//!
//! The probes themselves already existed per provider (install/auth
//! checks used at session start); this module only maps their outcomes
//! onto one wire shape. Mapping functions are pure and unit-tested;
//! the async entry points just run the probes and delegate.

use serde::{Deserialize, Serialize};

use super::errors::ProviderError;
use super::types::ProviderKind;
use crate::agent_provider::antigravity;
use crate::agent_provider::claude;
use crate::agent_provider::codex;
use crate::agent_provider::grok;
use crate::agent_provider::opencode;
use std::time::Duration;

/// Coarse severity for a provider health snapshot.
///
/// `Warning` renders as an amber advisory (probe inconclusive), `Error`
/// as a red banner (provider cannot run a session as-is).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderHealthStatus {
    Ready,
    Warning,
    Error,
}

/// Probe-backed snapshot of one provider's local runtime.
///
/// Consumed verbatim by the frontend (`src/tauri/types.ts` mirrors the
/// field names) — add fields, do not rename.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderHealthReport {
    pub provider: ProviderKind,
    pub status: ProviderHealthStatus,
    /// False when the CLI/runtime binary could not be found at all.
    pub installed: bool,
    /// Human-readable explanation when not `Ready`; `None` when `Ready`.
    pub message: Option<String>,
    /// CLI version when a probe surfaced one. Best-effort.
    pub version: Option<String>,
    /// Set only when the CLI is installed but signed out: the command that
    /// signs it in. Its presence is what tells the UI to offer "Sign in"
    /// and to hold a first send instead of creating a workspace for it.
    #[serde(default)]
    pub login_command: Option<String>,
    /// How this CLI is authenticated, when the probe knows.
    #[serde(default)]
    pub auth_label: Option<String>,
}

/// The interactive command that signs `provider`'s CLI in. `None` when the
/// provider has no single login command (Hermes profiles own their auth).
pub fn provider_login_command(provider: ProviderKind) -> Option<&'static str> {
    match provider {
        ProviderKind::Claude => Some("claude auth login"),
        ProviderKind::Codex => Some("codex login"),
        ProviderKind::Cursor => Some("cursor-agent login"),
        ProviderKind::Grok => Some("grok login --device-auth"),
        ProviderKind::Antigravity => Some("agy acp --login"),
        ProviderKind::OpenCode => Some("opencode auth login"),
        ProviderKind::Hermes | ProviderKind::Acp => None,
    }
}

/// The official install command for the agents a first run offers to set
/// up. It is typed into a terminal and left for the user to run, never run
/// for them. `None` for agents installed some other way.
pub fn provider_install_command(provider: ProviderKind) -> Option<&'static str> {
    match provider {
        #[cfg(windows)]
        ProviderKind::Claude => Some("irm https://claude.ai/install.ps1 | iex"),
        #[cfg(not(windows))]
        ProviderKind::Claude => Some("curl -fsSL https://claude.ai/install.sh | bash"),
        ProviderKind::Codex => Some("npm install -g @openai/codex"),
        #[cfg(windows)]
        ProviderKind::OpenCode => Some("npm install -g opencode-ai"),
        #[cfg(not(windows))]
        ProviderKind::OpenCode => Some("curl -fsSL https://opencode.ai/install | bash"),
        ProviderKind::Cursor
        | ProviderKind::Grok
        | ProviderKind::Antigravity
        | ProviderKind::Hermes
        | ProviderKind::Acp => None,
    }
}

impl ProviderHealthReport {
    fn ready(provider: ProviderKind, version: Option<String>) -> Self {
        Self {
            provider,
            status: ProviderHealthStatus::Ready,
            installed: true,
            message: None,
            version,
            login_command: None,
            auth_label: None,
        }
    }

    fn error(provider: ProviderKind, installed: bool, message: String) -> Self {
        Self {
            provider,
            status: ProviderHealthStatus::Error,
            installed,
            message: Some(message),
            version: None,
            login_command: None,
            auth_label: None,
        }
    }

    /// Installed but signed out: an error that carries the login command.
    fn signed_out(provider: ProviderKind, version: Option<String>, message: String) -> Self {
        Self {
            version,
            login_command: provider_login_command(provider).map(str::to_owned),
            ..Self::error(provider, true, message)
        }
    }

    fn warning(provider: ProviderKind, version: Option<String>, message: String) -> Self {
        Self {
            provider,
            status: ProviderHealthStatus::Warning,
            installed: true,
            message: Some(message),
            version,
            login_command: None,
            auth_label: None,
        }
    }
}

/// Probe the health of `provider`'s local runtime. Never errors — a
/// failed probe IS the answer, folded into the report.
pub async fn check_provider_health(provider: ProviderKind) -> ProviderHealthReport {
    match provider {
        ProviderKind::Claude => check_claude_health().await,
        ProviderKind::Codex => check_codex_health().await,
        ProviderKind::Cursor => check_cursor_health().await,
        ProviderKind::Grok => check_grok_health().await,
        ProviderKind::Antigravity => check_antigravity_health().await,
        ProviderKind::Hermes => ProviderHealthReport::warning(ProviderKind::Hermes, None, "Select an existing Hermes profile to probe its official ACP runtime. Configure credentials and ACP dependencies in Hermes.".into()),
        ProviderKind::Acp => ProviderHealthReport::warning(ProviderKind::Acp, None, "Select a custom ACP agent. Test its configured executable in Agent settings; there is no family-wide runtime to probe.".into()),
        ProviderKind::OpenCode => check_opencode_health().await,
    }
}

// ── Claude ──────────────────────────────────────────────────────────

async fn check_claude_health() -> ProviderHealthReport {
    // The Rust side never shells the `claude` binary directly (ToS
    // boundary); both probes go through the bundled sidecar.
    let sidecar = match claude::sidecar_path::resolve_sidecar_path() {
        Ok(path) => path,
        Err(err) => {
            return ProviderHealthReport::error(
                ProviderKind::Claude,
                false,
                format!("Claude integration is unavailable: {err}"),
            )
        }
    };
    let installed = claude::auth::probe_installed(&sidecar, None).await;
    let installed = match installed {
        Ok(result) => result,
        Err(err) => return claude_probe_failure_report(&err),
    };
    if !installed.installed {
        return ProviderHealthReport::error(
            ProviderKind::Claude,
            false,
            "Claude Code CLI (`claude`) is not installed or not on PATH.".into(),
        );
    }
    let auth = claude::auth::probe_authenticated(&sidecar, None).await;
    let report = claude_report_from_auth(auth, installed.version);
    if installed.unresponsive {
        return claude_unresponsive_report(report);
    }
    report
}

/// `claude --version` timed out or failed on a binary that exists. A
/// conclusive auth answer still wins; an inconclusive one says what was
/// actually observed instead of claiming the CLI is missing. Pure;
/// unit-tested.
fn claude_unresponsive_report(auth_report: ProviderHealthReport) -> ProviderHealthReport {
    if auth_report.status != ProviderHealthStatus::Warning {
        return auth_report;
    }
    ProviderHealthReport::warning(
        ProviderKind::Claude,
        None,
        "Claude Code CLI (`claude`) did not respond to a version check. Sessions may still work."
            .into(),
    )
}

/// Map a failed install probe (the sidecar itself would not run) onto a
/// report. Pure; unit-tested.
fn claude_probe_failure_report(err: &ProviderError) -> ProviderHealthReport {
    match err {
        ProviderError::NotInstalled { hint, .. } => ProviderHealthReport::error(
            ProviderKind::Claude,
            false,
            format!("Claude integration is unavailable: {hint}"),
        ),
        other => ProviderHealthReport::error(
            ProviderKind::Claude,
            true,
            format!("Claude Agent runtime is installed but failed to run. ({other})"),
        ),
    }
}

/// Map an auth probe outcome onto a report. Pure; unit-tested.
fn claude_report_from_auth(
    auth: Result<claude::auth::AuthStatus, ProviderError>,
    version: Option<String>,
) -> ProviderHealthReport {
    match auth {
        Ok(claude::auth::AuthStatus::Authenticated { auth_label }) => ProviderHealthReport {
            auth_label,
            ..ProviderHealthReport::ready(ProviderKind::Claude, version)
        },
        // The probe's wording names a retired command; the report carries
        // the current one in `login_command`.
        Ok(claude::auth::AuthStatus::Unauthenticated { .. }) => ProviderHealthReport::signed_out(
            ProviderKind::Claude,
            version,
            "Claude Code isn't signed in.".into(),
        ),
        // Inconclusive output / probe failure after a confirmed install:
        // advisory only — sessions may still work (e.g. API-key auth the
        // probe can't see), so don't block with a red banner.
        Ok(claude::auth::AuthStatus::Unknown { raw, auth_label }) => ProviderHealthReport {
            auth_label,
            ..ProviderHealthReport::warning(
                ProviderKind::Claude,
                version,
                if raw.trim().is_empty() {
                    "Could not verify Claude authentication status.".into()
                } else {
                    raw
                },
            )
        },
        Err(err) => ProviderHealthReport::warning(
            ProviderKind::Claude,
            version,
            format!("Could not verify Claude authentication status. ({err})"),
        ),
    }
}

// ── Codex ───────────────────────────────────────────────────────────

async fn check_codex_health() -> ProviderHealthReport {
    let binary = match which::which("codex") {
        Ok(path) => path,
        Err(_) => {
            return ProviderHealthReport::error(
                ProviderKind::Codex,
                false,
                "Codex CLI (`codex`) is not installed or not on PATH.".into(),
            )
        }
    };
    check_codex_health_owned(&binary,&codex::chatgpt::owner()).await
}

pub(crate) async fn check_codex_health_owned(binary:&std::path::Path,owner:&std::sync::Arc<codex::chatgpt::Owner>)->ProviderHealthReport{
    let _lease=match owner.acquire_runtime(){Ok(lease)=>lease,Err(message)=>return ProviderHealthReport::warning(ProviderKind::Codex,None,message)};
    let grant=match owner.usable().await{Ok(grant)=>grant,Err(message)=>return ProviderHealthReport::error(ProviderKind::Codex,true,message)};
    let version=match codex::auth::probe_installed(binary).await{
        Ok(Some(version))=>Some(version),
        Ok(None)=>return codex_version_unavailable_report(),
        Err(err)=>return ProviderHealthReport::error(ProviderKind::Codex,true,format!("Codex CLI is installed but failed to run. ({err})")),
    };
    if grant.is_some(){return ProviderHealthReport::ready(ProviderKind::Codex,version)}
    codex_report_from_auth(codex::auth::probe_authenticated(binary).await,version)
}

/// `codex --version` exited non-zero on a binary that IS on PATH.
///
/// `codex::auth::probe_installed` deliberately returns `Ok(None)` here
/// rather than an error because some builds behave this way and still
/// run sessions fine. Reporting it as `Error` painted a red "cannot
/// run" banner over a working install, so it is a `Warning`: say what
/// the probe could not determine, and don't claim the CLI is broken.
/// Pure; unit-tested.
fn codex_version_unavailable_report() -> ProviderHealthReport {
    ProviderHealthReport::warning(
        ProviderKind::Codex,
        None,
        "Codex CLI did not report a version (`codex --version` failed). Sessions may still work."
            .into(),
    )
}

/// Map a Codex auth probe outcome onto a report. Pure; unit-tested.
fn codex_report_from_auth(
    auth: Result<codex::auth::AuthStatus, ProviderError>,
    version: Option<String>,
) -> ProviderHealthReport {
    match auth {
        Ok(codex::auth::AuthStatus::Authenticated { auth_label }) => ProviderHealthReport {
            auth_label,
            ..ProviderHealthReport::ready(ProviderKind::Codex, version)
        },
        Ok(codex::auth::AuthStatus::Unauthenticated { message }) => {
            ProviderHealthReport::signed_out(ProviderKind::Codex, version, message)
        }
        Err(err) => ProviderHealthReport::warning(
            ProviderKind::Codex,
            version,
            format!("Could not verify Codex authentication status. ({err})"),
        ),
    }
}

// ── Cursor ──────────────────────────────────────────────────────────

/// Run a probe to completion or `limit`. The child is killed if the deadline
/// passes: `timeout` only drops the `output()` future, which would otherwise
/// leave a hung CLI running after the probe has given up on it.
async fn probe_output(
    mut command: tokio::process::Command,
    limit: Duration,
) -> Result<std::io::Result<std::process::Output>, tokio::time::error::Elapsed> {
    command.kill_on_drop(true);
    tokio::time::timeout(limit, command.output()).await
}

async fn check_cursor_health() -> ProviderHealthReport {
    let binary = match which::which("cursor-agent") {
        Ok(path) => path,
        Err(_) => {
            return ProviderHealthReport::error(
                ProviderKind::Cursor,
                false,
                "Cursor Agent CLI (`cursor-agent`) is not installed or not on PATH.".into(),
            )
        }
    };
    let mut version_probe = tokio::process::Command::new(&binary);
    version_probe.arg("--version");
    let version = match probe_output(version_probe, Duration::from_secs(5)).await {
        Ok(Ok(output)) if output.status.success() => {
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            (!text.is_empty()).then_some(text)
        }
        Ok(Ok(_)) => None,
        Ok(Err(error)) => {
            return ProviderHealthReport::error(
                ProviderKind::Cursor,
                true,
                format!("Cursor Agent is installed but failed to run. ({error})"),
            )
        }
        Err(_) => {
            return ProviderHealthReport::warning(
                ProviderKind::Cursor,
                None,
                "Cursor Agent version probe timed out. Sessions may still work.".into(),
            )
        }
    };

    // `models` is an official, read-only command and exercises both the
    // installation and current login without opening an interactive flow.
    let mut models_probe = tokio::process::Command::new(&binary);
    models_probe.arg("models");
    match probe_output(models_probe, Duration::from_secs(10)).await {
        Ok(Ok(output)) if output.status.success() => {
            ProviderHealthReport::ready(ProviderKind::Cursor, version)
        }
        Ok(Ok(output)) => {
            let detail = format!(
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            if crate::agent_provider::cursor::capabilities::looks_unauthenticated(&detail) {
                ProviderHealthReport::signed_out(
                    ProviderKind::Cursor,
                    version,
                    "Cursor Agent is not authenticated. Run `cursor-agent login` and try again."
                        .into(),
                )
            } else {
                ProviderHealthReport::warning(
                    ProviderKind::Cursor,
                    version,
                    "Cursor Agent model probe failed; sessions may still work.".into(),
                )
            }
        }
        Ok(Err(error)) => ProviderHealthReport::error(
            ProviderKind::Cursor,
            true,
            format!("Cursor Agent is installed but failed to run. ({error})"),
        ),
        Err(_) => ProviderHealthReport::warning(
            ProviderKind::Cursor,
            version,
            "Cursor Agent authentication probe timed out. Sessions may still work.".into(),
        ),
    }
}

// ── Grok ────────────────────────────────────────────────────────────

async fn check_grok_health() -> ProviderHealthReport {
    let binary = match which::which("grok") {
        Ok(path) => path,
        Err(_) => {
            return ProviderHealthReport::error(
                ProviderKind::Grok,
                false,
                "Grok CLI (`grok`) is not installed or not on PATH.".into(),
            )
        }
    };
    grok_report_from_probe(grok::capabilities::probe_grok_health(&binary).await)
}

fn grok_report_from_probe(
    result: Result<grok::capabilities::GrokHealthProbe, grok::capabilities::HarvestError>,
) -> ProviderHealthReport {
    match result {
        Ok(probe) if probe.authenticated => {
            ProviderHealthReport::ready(ProviderKind::Grok, probe.version)
        }
        Ok(probe) => ProviderHealthReport::signed_out(
            ProviderKind::Grok,
            probe.version,
            "Grok CLI is not authenticated. Run `grok login --device-auth` or set `XAI_API_KEY`, then try again."
                .into(),
        ),
        Err(grok::capabilities::HarvestError::NotInstalled { hint }) => {
            ProviderHealthReport::error(ProviderKind::Grok, false, hint)
        }
        Err(grok::capabilities::HarvestError::NotAuthenticated { hint }) => {
            ProviderHealthReport::signed_out(
                ProviderKind::Grok,
                None,
                format!("Grok CLI is not authenticated. {hint}"),
            )
        }
        Err(grok::capabilities::HarvestError::HarvestFailed { message }) => {
            ProviderHealthReport::error(
                ProviderKind::Grok,
                true,
                format!(
                    "Grok CLI is installed but its ACP server failed to initialize. ({message})"
                ),
            )
        }
    }
}

// ── Antigravity ─────────────────────────────────────────────────────

async fn check_antigravity_health() -> ProviderHealthReport {
    let binary = match which::which("agy") {
        Ok(path) => path,
        Err(_) => {
            return ProviderHealthReport::error(
                ProviderKind::Antigravity,
                false,
                "Antigravity CLI (`agy`) is not installed or not on PATH.".into(),
            )
        }
    };
    antigravity_report_from_probe(antigravity::capabilities::probe_antigravity_health(&binary).await)
}

fn antigravity_report_from_probe(
    result: Result<
        antigravity::capabilities::AntigravityHealthProbe,
        antigravity::capabilities::HarvestError,
    >,
) -> ProviderHealthReport {
    use antigravity::capabilities::HarvestError;
    let signed_out = |version| {
        ProviderHealthReport::signed_out(
            ProviderKind::Antigravity,
            version,
            "Antigravity is not signed in. Run `agy acp --login` to sign in with Google, then try again."
                .into(),
        )
    };
    match result {
        Ok(probe) if probe.authenticated => {
            ProviderHealthReport::ready(ProviderKind::Antigravity, probe.version)
        }
        Ok(probe) => signed_out(probe.version),
        Err(HarvestError::NotAuthenticated { .. }) => signed_out(None),
        Err(HarvestError::NotInstalled { hint }) => {
            ProviderHealthReport::error(ProviderKind::Antigravity, false, hint)
        }
        Err(HarvestError::HarvestFailed { message }) => ProviderHealthReport::error(
            ProviderKind::Antigravity,
            true,
            format!("Antigravity CLI is installed but `agy acp` failed to start. ({message})"),
        ),
    }
}

// ── OpenCode ────────────────────────────────────────────────────────

async fn check_opencode_health() -> ProviderHealthReport {
    let availability = opencode::check_opencode_availability(None).await;
    opencode_report_from_availability(&availability)
}

/// Map an OpenCode availability probe onto a report. Pure; unit-tested.
fn opencode_report_from_availability(
    availability: &opencode::OpenCodeAvailability,
) -> ProviderHealthReport {
    if !availability.installed {
        return ProviderHealthReport::error(
            ProviderKind::OpenCode,
            false,
            "OpenCode CLI (`opencode`) is not installed or not on PATH.".into(),
        );
    }
    // Installed but `--version` failed: the server spawn will very
    // likely fail the same way, so surface it now.
    match &availability.version {
        None => ProviderHealthReport::error(
            ProviderKind::OpenCode,
            true,
            "OpenCode CLI is installed but failed to run.".into(),
        ),
        Some(version) => {
            ProviderHealthReport::ready(ProviderKind::OpenCode, Some(version.clone()))
        }
    }
}

#[cfg(test)]
mod tests {
    /// A probe that outlives its deadline is killed, not left running.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn timed_out_probe_is_killed() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let mut probe = tokio::process::Command::new("sh");
        probe.arg("-c").arg(format!("echo $$ > '{}'; exec sleep 30", pid_file.display()));
        let result = super::probe_output(probe, Duration::from_millis(500)).await;
        assert!(result.is_err(), "the probe should time out");
        let pid = std::fs::read_to_string(&pid_file).unwrap().trim().to_string();
        // Killed means gone or a zombie awaiting tokio's reaper.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let state = std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .ok()
                .and_then(|stat| stat.rsplit(')').next().and_then(|rest| rest.split_whitespace().next()).map(str::to_string));
            if matches!(state.as_deref(), None | Some("Z")) {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "probe {pid} still running: {state:?}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    use super::*;
    use crate::agent_provider::opencode::OpenCodeAvailability;
    #[cfg(unix)]
    #[tokio::test]
    async fn chatgpt_health_uses_managed_grant_and_never_falls_back_after_revocation(){
        let dir=tempfile::tempdir().unwrap();let binary=crate::agent_provider::codex::session::managed_tests::fixture_binary(dir.path());let owner=codex::chatgpt::Owner::testing(dir.path().join("chatgpt"));
        let report=check_codex_health_owned(&binary,&owner).await;assert_eq!(report.status,ProviderHealthStatus::Ready,"a usable managed ChatGPT grant must not require native Codex login");assert!(report.installed);assert!(!dir.path().join("auth-called").exists());
        owner.testing_revoke().await;let report=check_codex_health_owned(&binary,&owner).await;assert_eq!(report.status,ProviderHealthStatus::Error);assert!(!dir.path().join("auth-called").exists(),"a revoked plan grant cannot fall back to another CLI billing identity");
    }


    #[test]
    fn proxy_readiness_health_labels_and_probe_failures() {
        let report = claude_report_from_auth(
            Ok(claude::auth::AuthStatus::Authenticated {
                auth_label: Some("Custom endpoint · localhost:8080".into()),
            }),
            None,
        );
        assert_eq!(
            report.auth_label.as_deref(),
            Some("Custom endpoint · localhost:8080")
        );
        assert_eq!(report.status, ProviderHealthStatus::Ready);
        let legacy =
            serde_json::to_value(ProviderHealthReport::ready(ProviderKind::Claude, None)).unwrap();
        let mut legacy = legacy.as_object().unwrap().clone();
        legacy.remove("auth_label");
        let decoded: ProviderHealthReport =
            serde_json::from_value(serde_json::Value::Object(legacy)).unwrap();
        assert!(decoded.auth_label.is_none());
        for (account, requires, name, expected) in [
            (
                serde_json::json!({"type":"chatgpt","planType":"plus"}),
                true,
                None,
                Some("ChatGPT Plus"),
            ),
            (serde_json::json!(null), true, None, None),
            (
                serde_json::json!(null),
                false,
                Some("ai-gateway"),
                Some("Custom provider · ai-gateway"),
            ),
        ] {
            let response = serde_json::from_value(
                serde_json::json!({"account":account,"requiresOpenaiAuth":requires}),
            )
            .unwrap();
            let report = codex_report_from_auth(
                Ok(codex::auth::classify_account_read(&response, name)),
                None,
            );
            assert_eq!(report.auth_label.as_deref(), expected);
            assert_eq!(
                report.status,
                if expected.is_some() {
                    ProviderHealthStatus::Ready
                } else {
                    ProviderHealthStatus::Error
                }
            );
            assert_eq!(report.login_command.is_some(), expected.is_none());
        }
        let report = codex_report_from_auth(
            Err(ProviderError::RpcError {
                message: "probe failed".into(),
            }),
            None,
        );
        assert_eq!(report.status, ProviderHealthStatus::Warning);
        assert!(report.login_command.is_none());
    }

    #[tokio::test]
    async fn proxy_readiness_broken_codex_config_is_warning() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join("config.toml"), "invalid TOML").unwrap();
        let report = codex_report_from_auth(
            codex::auth::probe_authenticated_in_home(
                std::path::Path::new("unused-codex-binary"),
                Some(home.path()),
            )
            .await,
            None,
        );
        assert_eq!(report.status, ProviderHealthStatus::Warning);
        assert!(report.login_command.is_none());
        assert!(report
            .message
            .as_deref()
            .unwrap()
            .contains("could not parse"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn proxy_readiness_codex_config_rpc_failure_is_warning() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let binary = home.path().join("codex-fixture");
        std::fs::write(
            &binary,
            r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req:
        continue
    if req['method'] == 'config/read':
        response = {'error': {'code': -32600, 'message': 'invalid provider configuration'}}
    elif req['method'] == 'account/read':
        response = {'result': {'account': None, 'requiresOpenaiAuth': True}}
    else:
        response = {'result': {}}
    print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], **response}), flush=True)
"#,
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        let report = codex_report_from_auth(
            codex::auth::probe_authenticated_in_home(&binary, Some(home.path())).await,
            None,
        );
        assert_eq!(report.status, ProviderHealthStatus::Warning);
        assert!(report.login_command.is_none());
        assert!(report
            .message
            .as_deref()
            .unwrap()
            .contains("invalid provider configuration"));
    }

    #[test]
    fn proxy_readiness_claude_unverified_endpoint_keeps_label_and_message() {
        let message =
            "Custom endpoint · localhost:8080 is set, but Claude Code reports no credentials for it.";
        let report = claude_report_from_auth(
            Ok(claude::auth::AuthStatus::Unknown {
                raw: message.into(),
                auth_label: Some("Custom endpoint · localhost:8080".into()),
            }),
            None,
        );
        assert_eq!(report.status, ProviderHealthStatus::Warning);
        assert_eq!(
            report.auth_label.as_deref(),
            Some("Custom endpoint · localhost:8080")
        );
        assert_eq!(report.message.as_deref(), Some(message));
        assert!(report.login_command.is_none());
    }

    /// Read-only smoke probe; no model requests and no credential refresh.
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires the installed Codex CLI and user's configured homes"]
    async fn proxy_readiness_live_codex_health() {
        let binary = which::which("codex").unwrap();
        let user_home = dirs::home_dir().unwrap().join(".codex");
        let empty = tempfile::tempdir().unwrap();
        let proxy = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(
            user_home.join("config.toml"),
            proxy.path().join("config.toml"),
        )
        .unwrap();
        let native = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(user_home.join("auth.json"), native.path().join("auth.json"))
            .unwrap();
        let custom = tempfile::tempdir().unwrap();
        let broken = tempfile::tempdir().unwrap();
        std::fs::write(broken.path().join("config.toml"), "invalid TOML").unwrap();
        std::fs::write(
            custom.path().join("config.toml"),
            r#"
model_provider = "proxy"
[model_providers.proxy]
name = "Env gateway"
base_url = "http://localhost:8080/v1"
wire_api = "responses"
env_key = "CODEMUX_PROXY_READINESS_TEST_KEY"
"#,
        )
        .unwrap();
        for (name, home, status, label) in [
            ("empty", empty.path(), ProviderHealthStatus::Error, None),
            ("broken config", broken.path(), ProviderHealthStatus::Warning, None),
            (
                "proxy-only ai-gateway",
                proxy.path(),
                ProviderHealthStatus::Ready,
                Some("Custom provider · ai-gateway"),
            ),
            (
                "env_key without auth.json",
                custom.path(),
                ProviderHealthStatus::Ready,
                Some("Custom provider · Env gateway"),
            ),
            (
                "real home",
                user_home.as_path(),
                ProviderHealthStatus::Ready,
                None,
            ),
            (
                "auth-only native provider",
                native.path(),
                ProviderHealthStatus::Ready,
                Some("ChatGPT Pro"),
            ),
        ] {
            let report = codex_report_from_auth(
                codex::auth::probe_authenticated_in_home(&binary, Some(home)).await,
                None,
            );
            println!(
                "{name}: status={:?}, label={:?}, login_command={:?}",
                report.status, report.auth_label, report.login_command
            );
            assert_eq!(report.status, status, "{name}");
            if status == ProviderHealthStatus::Warning {
                assert!(report.login_command.is_none());
            }
            if let Some(label) = label {
                assert_eq!(report.auth_label.as_deref(), Some(label));
            }
            if name == "real home" {
                assert!(report.auth_label.is_some());
            }
        }
    }

    #[test]
    fn claude_sidecar_missing_maps_to_not_installed_error() {
        let report = claude_probe_failure_report(&ProviderError::NotInstalled {
            provider: ProviderKind::Claude,
            hint: "sidecar binary not found".into(),
        });
        assert_eq!(report.status, ProviderHealthStatus::Error);
        assert!(!report.installed);
        assert!(report.message.as_deref().unwrap().contains("unavailable"));
    }

    #[test]
    fn claude_sidecar_broken_maps_to_installed_but_failed() {
        let report = claude_probe_failure_report(&ProviderError::ProcessError {
            message: "failed to spawn claude-agent sidecar for probe".into(),
            source: Some("Permission denied".into()),
        });
        assert_eq!(report.status, ProviderHealthStatus::Error);
        assert!(report.installed);
        assert!(report
            .message
            .as_deref()
            .unwrap()
            .contains("installed but failed to run"));
    }

    #[test]
    fn claude_unauthenticated_maps_to_signed_out_error() {
        let report = claude_report_from_auth(
            Ok(claude::auth::AuthStatus::Unauthenticated {
                message: "Run `claude login`.".into(),
            }),
            Some("2.1.0".into()),
        );
        assert_eq!(report.status, ProviderHealthStatus::Error);
        assert!(report.installed);
        assert_eq!(report.message.as_deref(), Some("Claude Code isn't signed in."));
        assert_eq!(report.login_command.as_deref(), Some("claude auth login"));
        assert_eq!(report.version.as_deref(), Some("2.1.0"));
    }

    #[test]
    fn claude_unresponsive_cli_with_inconclusive_auth_is_a_warning_not_missing() {
        let auth = claude_report_from_auth(
            Err(ProviderError::Timeout {
                operation: "probe-authenticated".into(),
                elapsed_ms: 10_000,
            }),
            None,
        );
        let report = claude_unresponsive_report(auth);
        assert_eq!(report.status, ProviderHealthStatus::Warning);
        assert!(report.installed);
        let message = report.message.as_deref().unwrap();
        assert!(message.contains("did not respond"));
        assert!(!message.contains("not installed"));
    }

    #[test]
    fn claude_unresponsive_cli_keeps_a_conclusive_auth_answer() {
        let signed_out = claude_unresponsive_report(claude_report_from_auth(
            Ok(claude::auth::AuthStatus::Unauthenticated { message: String::new() }),
            None,
        ));
        assert_eq!(signed_out.status, ProviderHealthStatus::Error);
        assert!(signed_out.login_command.is_some());
        let ready = claude_unresponsive_report(claude_report_from_auth(
            Ok(claude::auth::AuthStatus::Authenticated { auth_label: None }),
            None,
        ));
        assert_eq!(ready.status, ProviderHealthStatus::Ready);
    }

    #[test]
    fn first_run_agents_have_an_install_command() {
        for provider in [ProviderKind::Claude, ProviderKind::Codex, ProviderKind::OpenCode] {
            assert!(provider_install_command(provider).is_some(), "{provider:?}");
        }
        assert!(provider_install_command(ProviderKind::Hermes).is_none());
    }

    #[test]
    fn only_signed_out_reports_carry_a_login_command() {
        let missing = claude_probe_failure_report(&ProviderError::NotInstalled {
            provider: ProviderKind::Claude,
            hint: "sidecar binary not found".into(),
        });
        assert!(missing.login_command.is_none());
        let ready = claude_report_from_auth(Ok(claude::auth::AuthStatus::Authenticated { auth_label: None }), None);
        assert!(ready.login_command.is_none());
        assert!(provider_login_command(ProviderKind::Hermes).is_none());
    }

    #[test]
    fn claude_auth_probe_failure_is_only_a_warning() {
        let report = claude_report_from_auth(
            Err(ProviderError::Timeout {
                operation: "probe-authenticated".into(),
                elapsed_ms: 10_000,
            }),
            None,
        );
        assert_eq!(report.status, ProviderHealthStatus::Warning);
        assert!(report.installed);
    }

    #[test]
    fn claude_authenticated_is_ready_with_no_message() {
        let report =
            claude_report_from_auth(Ok(claude::auth::AuthStatus::Authenticated { auth_label: None }), Some("2.1.0".into()));
        assert_eq!(report.status, ProviderHealthStatus::Ready);
        assert!(report.message.is_none());
    }

    #[test]
    fn codex_unauthenticated_maps_to_error() {
        let report = codex_report_from_auth(
            Ok(codex::auth::AuthStatus::Unauthenticated {
                message: "Run `codex login`.".into(),
            }),
            Some("1.2.3".into()),
        );
        assert_eq!(report.status, ProviderHealthStatus::Error);
        assert_eq!(report.message.as_deref(), Some("Run `codex login`."));
        assert_eq!(report.login_command.as_deref(), Some("codex login"));
    }

    #[test]
    fn codex_unreadable_version_is_only_a_warning() {
        // `--version` exiting non-zero is documented-benign for some
        // Codex builds; it must not paint a red "cannot run" banner.
        let report = codex_version_unavailable_report();
        assert_eq!(report.status, ProviderHealthStatus::Warning);
        assert!(report.installed);
        assert!(report.message.as_deref().unwrap().contains("version"));
    }

    #[test]
    fn grok_cached_or_api_key_auth_probe_maps_to_ready() {
        let report = grok_report_from_probe(Ok(grok::capabilities::GrokHealthProbe {
            authenticated: true,
            version: Some("1.0.4".into()),
        }));
        assert_eq!(report.status, ProviderHealthStatus::Ready);
        assert_eq!(report.version.as_deref(), Some("1.0.4"));
    }

    #[test]
    fn grok_browser_only_auth_maps_to_actionable_error() {
        let report = grok_report_from_probe(Ok(grok::capabilities::GrokHealthProbe {
            authenticated: false,
            version: Some("1.0.4".into()),
        }));
        assert_eq!(report.status, ProviderHealthStatus::Error);
        assert!(report.installed);
        let message = report.message.as_deref().unwrap();
        assert!(message.contains("device-auth"));
        assert!(message.contains("XAI_API_KEY"));
    }

    #[test]
    fn grok_acp_auth_rejection_stays_classified_as_not_authenticated() {
        let report =
            grok_report_from_probe(Err(grok::capabilities::HarvestError::NotAuthenticated {
                hint: "Run `grok login --device-auth`.".into(),
            }));
        assert_eq!(report.status, ProviderHealthStatus::Error);
        assert!(report.installed);
        let message = report.message.as_deref().unwrap();
        assert!(message.contains("not authenticated"));
        assert!(message.contains("device-auth"));
    }

    #[test]
    fn opencode_missing_binary_maps_to_not_installed() {
        let report = opencode_report_from_availability(&OpenCodeAvailability::not_installed());
        assert_eq!(report.status, ProviderHealthStatus::Error);
        assert!(!report.installed);
    }

    #[test]
    fn opencode_unrunnable_binary_maps_to_installed_but_failed() {
        let availability = OpenCodeAvailability {
            installed: true,
            binary_path: None,
            version: None,
            server_running: false,
            server_url: None,
        };
        let report = opencode_report_from_availability(&availability);
        assert_eq!(report.status, ProviderHealthStatus::Error);
        assert!(report.installed);
    }
}
