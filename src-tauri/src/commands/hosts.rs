//! Tauri commands for the Hosts feature (Settings → Hosts).
//!
//! These wrap the `DatabaseStore` CRUD with the right error shape for
//! the frontend. Sync push is fire-and-forget after each mutation:
//! every successful write triggers a background `hosts_sync::push` so
//! the user's other devices see the change within seconds. If sync
//! fails (offline, server down), the row stays marked `dirty` locally
//! and `hosts_sync::pull` will retry on next foreground.
//!
//! SSH credentials are NEVER part of any payload here. The frontend
//! only sends `name` + `ssh_target`; auth is the OS's job
//! (`~/.ssh/config`, agent, keys).

mod ssh_config;

use crate::database::{DatabaseStore, HostRecord};
use crate::hosts_status::{HostStatusStore, HostStatusView};
use serde::{Deserialize, Serialize};
use tauri::{Manager, State};

#[derive(Debug, Serialize, Deserialize)]
pub struct HostView {
    pub id: i64,
    pub server_id: Option<String>,
    pub name: String,
    pub ssh_target: String,
    pub created_at: String,
    pub updated_at: String,
    pub dirty: bool,
}

impl From<HostRecord> for HostView {
    fn from(r: HostRecord) -> Self {
        Self {
            id: r.id,
            server_id: r.server_id,
            name: r.name,
            ssh_target: r.ssh_target,
            created_at: r.created_at,
            updated_at: r.updated_at,
            dirty: r.dirty,
        }
    }
}

#[tauri::command]
pub fn hosts_list(db: State<'_, DatabaseStore>) -> Vec<HostView> {
    db.list_hosts().into_iter().map(Into::into).collect()
}

/// Reject an SSH target `ssh` could read as an option or as more than
/// one argument. The check lives in the Unix-only `ssh::exec`; Windows
/// reaches no devices yet but still syncs the device list, so it applies
/// the same rule rather than accept a target other devices drop.
pub(crate) fn validate_ssh_target(target: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        crate::ssh::exec::validate_ssh_target(target)
    }
    #[cfg(not(unix))]
    {
        if target.is_empty() {
            return Err("SSH target is empty".into());
        }
        if target.starts_with('-') {
            return Err("SSH target can't start with '-'".into());
        }
        if target.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("SSH target can't contain spaces or control characters".into());
        }
        Ok(())
    }
}

/// Trim and check what the user typed for a device. Shared by add and
/// edit so both enforce the same rules.
fn validate_host_fields(name: &str, ssh_target: &str) -> Result<(String, String), String> {
    let name = name.trim();
    let ssh_target = ssh_target.trim();
    if name.is_empty() {
        return Err("Device name can't be empty".into());
    }
    if name.len() > 200 {
        return Err("Device name is too long (max 200 characters)".into());
    }
    if ssh_target.len() > 500 {
        return Err("SSH target is too long (max 500 characters)".into());
    }
    validate_ssh_target(ssh_target)?;
    Ok((name.to_string(), ssh_target.to_string()))
}

#[tauri::command]
pub fn hosts_add<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    db: State<'_, DatabaseStore>,
    name: String,
    ssh_target: String,
) -> Result<HostView, String> {
    let (name, ssh_target) = validate_host_fields(&name, &ssh_target)?;
    let record = db.insert_host(&name, &ssh_target)?;
    // Probe right away so the new device's dot doesn't wait for a poll.
    #[cfg(unix)]
    tauri::async_runtime::spawn(crate::hosts_inventory::refresh_host(app.clone(), record.id));
    schedule_background_sync(app);
    Ok(record.into())
}

#[tauri::command]
pub fn hosts_update<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    db: State<'_, DatabaseStore>,
    id: i64,
    name: String,
    ssh_target: String,
) -> Result<HostView, String> {
    let (name, ssh_target) = validate_host_fields(&name, &ssh_target)?;
    let record = db.update_host(id, &name, &ssh_target)?;
    // A new target makes the current status stale.
    #[cfg(unix)]
    tauri::async_runtime::spawn(crate::hosts_inventory::refresh_host(app.clone(), record.id));
    schedule_background_sync(app);
    Ok(record.into())
}

#[tauri::command]
pub fn hosts_delete<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    db: State<'_, DatabaseStore>,
    status: State<'_, HostStatusStore>,
    id: i64,
) -> Result<(), String> {
    db.delete_host(id)?;
    status.remove(id);
    schedule_background_sync(app);
    Ok(())
}

/// One status row per configured host, in `hosts_list` order. Hosts not
/// probed yet this session come back `probed: false` with whatever
/// `last_seen_at` / `disk_bytes` the row remembers, so the Devices page
/// can render every card from this one call.
#[tauri::command]
pub fn hosts_status_list(
    db: State<'_, DatabaseStore>,
    status: State<'_, HostStatusStore>,
) -> Vec<HostStatusView> {
    status.views_for(&db.list_hosts())
}

/// This machine's name ("ai-node"), shown as the local device in the
/// device picker.
#[tauri::command]
pub fn get_local_device_name() -> String {
    crate::web_remote::registration::device_name()
}

/// Host aliases from `~/.ssh/config` and the files it includes, offered
/// as suggestions when adding a device. Wildcard patterns and names that
/// aren't usable SSH targets are left out; no config means no
/// suggestions.
#[tauri::command]
pub async fn hosts_ssh_config_hosts() -> Vec<String> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    tokio::task::spawn_blocking(move || {
        ssh_config::config_hosts(&home)
            .into_iter()
            .filter(|alias| validate_ssh_target(alias).is_ok())
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// Assign (or clear) the host a workspace runs on. Used by the
/// workspace header badge + the future "Push to host" action. Passes
/// the host_id straight through to the in-memory `AppState`; the
/// snapshot persists via the normal save path.
#[tauri::command]
pub fn set_workspace_host<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    app_state: tauri::State<'_, crate::state::AppStateStore>,
    workspace_id: String,
    host_id: Option<i64>,
) -> Result<(), String> {
    app_state.set_workspace_host_id(&workspace_id, host_id)?;
    crate::state::emit_app_state(&app);
    Ok(())
}

/// Turn the host-side `git`/`gh` probe output into a human note for the
/// connection-test message. Pure — unit-tested.
///
/// This is the automations preflight: an automation that triages PRs or
/// issues needs the host to have `git` and an authenticated `gh`, so the
/// "Test connection" result flags it up at setup time rather than at the
/// first 9am run.
fn interpret_github_probe(stdout: &str) -> String {
    let git_ok = stdout.contains("GIT_OK");
    let gh_ok = stdout.contains("GH_OK");
    if !git_ok {
        " · ⚠ git not found — automations on this device need git installed"
            .to_string()
    } else if !gh_ok {
        " · ⚠ gh not signed in — run `gh auth login` on this device for \
         PR/issue automations"
            .to_string()
    } else {
        " · GitHub access ready".to_string()
    }
}

/// SSH to the host and probe `git` + `gh` in one round-trip. Returns a
/// note to append to the connection-test message, or an empty string if
/// the probe itself could not run.
#[cfg(unix)]
async fn probe_host_github(ssh_target: &str) -> String {
    // The trailing `true` keeps a signed-out `gh` from reading as an ssh
    // failure, which would drop the git finding too.
    let output = crate::ssh::exec::run_remote(
        ssh_target,
        "git --version >/dev/null 2>&1 && echo GIT_OK; \
         gh auth status >/dev/null 2>&1 && echo GH_OK; true",
        std::time::Duration::from_secs(15),
    )
    .await;
    match output {
        Ok(stdout) => interpret_github_probe(&stdout),
        Err(_) => String::new(),
    }
}

/// Test whether the configured SSH target is reachable, and whether
/// `codemux-remote` is already installed there.
///
/// Three observable outcomes for the UI (maps directly to
/// `HostTestResult`):
/// - reachable + installed → green light, ready to push
/// - reachable + missing binary → trigger the bootstrap-install
///   consent modal
/// - unreachable → display the SSH error verbatim so the user can
///   debug their `~/.ssh/config` / network / key access
///
/// Every test also updates the device's live status and tells the UI,
/// so status dots match the result without waiting for the poller.
///
/// Unix-only — the underlying `ssh::probe` module is `#[cfg(unix)]`.
/// On Windows we return a clear "not yet implemented" message; the
/// rest of the UI degrades gracefully because the daemon path is
/// also disabled on Windows.
#[tauri::command]
pub async fn hosts_test_connection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    db: State<'_, DatabaseStore>,
    id: i64,
) -> Result<HostTestResult, String> {
    // Look up the host record by local id so the frontend doesn't
    // have to round-trip the ssh_target.
    let host = db
        .list_hosts()
        .into_iter()
        .find(|h| h.id == id)
        .ok_or_else(|| format!("Device not found: {id}"))?;

    #[cfg(unix)]
    {
        use crate::ssh::probe::{probe_host, ProbeOptions, ProbeOutcome};
        let outcome = probe_host(ProbeOptions::new(&host.ssh_target)).await;
        crate::hosts_inventory::record_observation(
            &app,
            host.id,
            &crate::hosts_inventory::probe_observation(&outcome),
        );
        Ok(match outcome {
            ProbeOutcome::Reachable {
                codemux_remote_version: Some(version),
                uname,
                ..
            } => {
                // Automations preflight — flag a host that can't reach
                // GitHub before an automation silently fails at run time.
                let github_note = probe_host_github(&host.ssh_target).await;

                // Version-aware upgrade detection: if the host's
                // codemux-remote is older than the one bundled with
                // this Codemux, surface it as `needs_install: true`
                // so the UI shows the Install button (which then
                // re-uploads + restarts via the same path as a fresh
                // install). Without this, an upgraded Codemux would
                // silently keep using stale codemux-remote on every
                // host the user never explicitly pushed to.
                // A newer helper (from a newer desktop sharing the
                // device) is never downgraded.
                let our_version = env!("CARGO_PKG_VERSION");
                let upgrade_available = crate::hosts_upgrade::is_older(&version, our_version);
                let uname_suffix = uname.as_ref().map(|u| format!(" ({u})")).unwrap_or_default();
                if upgrade_available {
                    HostTestResult {
                        ok: true,
                        message: format!(
                            "codemux-remote v{version} on the device, v{our_version} bundled — \
                             Install to upgrade{uname_suffix}{github_note}"
                        ),
                        needs_install: true,
                        uname,
                    }
                } else {
                    HostTestResult {
                        ok: true,
                        message: format!(
                            "Connected. codemux-remote v{version} is installed{uname_suffix}{github_note}"
                        ),
                        needs_install: false,
                        uname: None,
                    }
                }
            }
            ProbeOutcome::Reachable {
                codemux_remote_version: None,
                uname,
                binary_present_but_broken,
            } => {
                let uname_suffix = uname
                    .as_ref()
                    .map(|u| format!(" ({u})"))
                    .unwrap_or_default();
                // `needs_install: true` drives the same Install button
                // in either case — the button re-uploads over whatever
                // is there. But the message distinguishes a genuinely
                // absent binary from a present-but-corrupted one (issue
                // #133) so the user understands they're repairing, not
                // installing fresh — and that repair is safe for a
                // running daemon (the new file is swapped in without a
                // restart).
                let message = if binary_present_but_broken {
                    format!(
                        "Reachable, but codemux-remote is present and not working \
                         (binary may be corrupted or truncated){uname_suffix}. \
                         Install to repair — this replaces the file without touching \
                         a running daemon."
                    )
                } else {
                    format!("Reachable, but codemux-remote isn't installed yet{uname_suffix}")
                };
                HostTestResult {
                    ok: false,
                    message,
                    needs_install: true,
                    uname,
                }
            }
            ProbeOutcome::Unreachable { reason } => HostTestResult {
                ok: false,
                message: device_connection_error(reason),
                needs_install: false,
                uname: None,
            },
        })
    }
    #[cfg(not(unix))]
    {
        let _ = (app, host);
        Ok(HostTestResult {
            ok: false,
            message: "SSH transport is Unix-only for now. Windows support \
                      is tracked alongside the wider Windows cloud-push port."
                .into(),
            needs_install: false,
            uname: None,
        })
    }
}

#[cfg(unix)]
fn is_host_key_error(reason: &str) -> bool {
    reason.contains("Host key verification failed")
        || reason.contains("REMOTE HOST IDENTIFICATION HAS CHANGED")
}

#[cfg(unix)]
fn device_connection_error(reason: String) -> String {
    if is_host_key_error(&reason) {
        format!(
            "SSH could not verify this device's host key. Confirm its fingerprint with the \
             device administrator, then add the matching key to your SSH known_hosts and retry.\n{reason}"
        )
    } else {
        reason
    }
}

#[derive(Debug, Serialize)]
pub struct HostTestResult {
    pub ok: bool,
    pub message: String,
    /// True when the probe succeeded but `codemux-remote` isn't
    /// installed. The UI uses this to switch from "show test result"
    /// to "offer the bootstrap-install modal."
    #[serde(default)]
    pub needs_install: bool,
    /// Reported `uname -sm` from the probe. Forwarded to the
    /// bootstrap-install flow so we don't have to re-probe.
    #[serde(default)]
    pub uname: Option<String>,
}

/// Bootstrap-install `codemux-remote` on a host that the probe says
/// is reachable but missing the binary. Driven by the consent modal:
/// the frontend asks the user to confirm before invoking.
///
/// Unix-only — the underlying `ssh::bootstrap` module is
/// `#[cfg(unix)]`. On Windows we return an error message.
#[tauri::command]
pub async fn hosts_bootstrap_install<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    db: State<'_, DatabaseStore>,
    id: i64,
    uname: String,
) -> Result<HostBootstrapResult, String> {
    let host = db
        .list_hosts()
        .into_iter()
        .find(|h| h.id == id)
        .ok_or_else(|| format!("Host not found: {id}"))?;

    #[cfg(unix)]
    {
        use crate::ssh::bootstrap::{
            bootstrap_remote, BootstrapOptions, BootstrapResult,
        };
        // Waits out a background upgrade of this device: two uploads at
        // once would share its temp file.
        let _device = crate::hosts_upgrade::claim_device(&host.ssh_target).await;
        let outcome = bootstrap_remote(
            BootstrapOptions::new(&host.ssh_target, uname.trim())
                .with_app(&app),
        )
        .await;
        Ok(match outcome {
            BootstrapResult::Installed { reported_version } => {
                // Best-effort: also provision the automation scheduler
                // so the host can run automations. A failure here does
                // NOT fail the install — push-workspace works without
                // it, and not every host runs systemd. Skipped silently
                // when the user is signed out or the host has not yet
                // synced (no server id to identify it by).
                let scheduler_note = match (
                    crate::auth::load_token(&db).map(|(token, _)| token),
                    host.server_id.clone(),
                ) {
                    (Some(token), Some(server_id)) => {
                        match crate::ssh::bootstrap::provision_scheduler(
                            &host.ssh_target,
                            "~/.local/bin/codemux-remote",
                            &token,
                            &server_id,
                            std::time::Duration::from_secs(30),
                        )
                        .await
                        {
                            Ok(()) => " · automation scheduler enabled".to_string(),
                            Err(error) => {
                                eprintln!(
                                    "[codemux::hosts] scheduler provisioning failed: {error}"
                                );
                                " · (automation scheduler not enabled — see logs)"
                                    .to_string()
                            }
                        }
                    }
                    _ => String::new(),
                };

                // Enable and start the headless `serve` daemon without
                // restarting an already-running service or its terminals.
                // Unlike the scheduler this needs no auth token or server
                // id — it's a per-host local control plane. After this
                // returns successfully, an MCP-capable agent on the host
                // that the user points at `codemux-remote mcp` can use it.
                // Same best-effort contract: a failure logs and is
                // surfaced in the result message, doesn't fail bootstrap.
                let serve_note = match crate::ssh::bootstrap::ensure_serve_running(
                    &host.ssh_target,
                    "~/.local/bin/codemux-remote",
                    std::time::Duration::from_secs(30),
                )
                .await
                {
                    Ok(()) => " · MCP control plane enabled".to_string(),
                    Err(error) => {
                        eprintln!(
                            "[codemux::hosts] serve provisioning failed: {error}"
                        );
                        " · (MCP control plane not enabled — see logs)".to_string()
                    }
                };

                mark_host_ready(&app, host.id);
                HostBootstrapResult {
                    ok: true,
                    message: format!(
                        "codemux-remote v{reported_version} installed on {}{scheduler_note}{serve_note}",
                        host.name
                    ),
                }
            }
            BootstrapResult::BinaryNotBundled { wanted_target } => {
                HostBootstrapResult {
                    ok: false,
                    message: format!(
                        "Codemux build doesn't include codemux-remote for {wanted_target}. \
                         This is a packaging issue — please report it.",
                    ),
                }
            }
            BootstrapResult::UploadFailed { reason } => HostBootstrapResult {
                ok: false,
                message: format!("Upload failed: {reason}"),
            },
            BootstrapResult::PostInstallProbeFailed { reason } => {
                HostBootstrapResult {
                    ok: false,
                    message: format!(
                        "Installed but failed to verify: {reason}. Try testing the \
                         connection again."
                    ),
                }
            }
        })
    }
    #[cfg(not(unix))]
    {
        let _ = (host, uname);
        Ok(HostBootstrapResult {
            ok: false,
            message: "SSH transport is Unix-only for now.".into(),
        })
    }
}

#[derive(Debug, Serialize)]
pub struct HostBootstrapResult {
    pub ok: bool,
    pub message: String,
}

#[cfg(unix)]
pub(crate) struct RemoteReinstallOutcome {
    version: String,
    serve_enabled: bool,
}

/// After a successful install the device is ready: show it online now,
/// then read its facts and workspaces in the background.
#[cfg(unix)]
fn mark_host_ready<R: tauri::Runtime>(app: &tauri::AppHandle<R>, host_id: i64) {
    crate::hosts_inventory::record_observation(
        app,
        host_id,
        &crate::hosts_status::Observation::Alive,
    );
    tauri::async_runtime::spawn(crate::hosts_inventory::refresh_host(app.clone(), host_id));
}

/// Force-reinstall `codemux-remote` on a host regardless of the version
/// already installed there. Running terminal daemons keep serving their
/// sessions and use the new binary when they next start.
///
/// This is the dev-workflow escape hatch behind the "Reinstall agent on
/// host" button in Settings → Hosts. Rebuilding `codemux-remote` from a
/// branch keeps the version string the same, so checking the installed
/// version cannot tell it apart from the previous build. This command always
/// re-uploads the freshly built bits while preserving live terminal sessions.
///
/// Unix-only — the SSH bootstrap path is `#[cfg(unix)]`. On Windows we
/// return a clear "not implemented" message.
#[tauri::command]
pub async fn hosts_reinstall_remote<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    db: State<'_, DatabaseStore>,
    id: i64,
) -> Result<HostBootstrapResult, String> {
    let host = db
        .list_hosts()
        .into_iter()
        .find(|h| h.id == id)
        .ok_or_else(|| format!("Host not found: {id}"))?;

    #[cfg(unix)]
    {
        Ok(match force_reinstall_remote_binary(&app, &host).await {
            Ok(outcome) => {
                mark_host_ready(&app, host.id);
                let serve_note = if outcome.serve_enabled {
                    "Stopped headless services are started; running ones use the new binary after restart."
                } else {
                    "The headless service could not be enabled; see logs."
                };
                HostBootstrapResult {
                    ok: true,
                    message: format!(
                        "codemux-remote v{} reinstalled on {}. Active terminal daemons \
                         keep running and use the new binary when they restart. {serve_note}",
                        outcome.version,
                        host.name
                    ),
                }
            }
            Err(reason) => HostBootstrapResult {
                ok: false,
                message: format!("Reinstall failed: {reason}"),
            },
        })
    }
    #[cfg(not(unix))]
    {
        let _ = (&app, host);
        Ok(HostBootstrapResult {
            ok: false,
            message: "SSH transport is Unix-only for now.".into(),
        })
    }
}

/// Push a workspace to a remote host.
///
/// Atomic contract: `host_id` is set on the workspace ONLY when the
/// rsync succeeds. The frontend can therefore call this as a single
/// command without doing an optimistic-set-then-rollback dance,
/// which used to cause a brief icon flicker on failure.
///
/// Three-step under the hood:
///   1. rsync the worktree to the conventional remote path
///      (`~/.codemux/worktrees/<sanitized-project>/<sanitized-branch>`)
///      so agents inside see the same filesystem layout they would
///      locally.
///   2. On success, stamp `workspace.host_id = host_id`.
///   3. On failure, host_id stays at its previous value (typically
///      None) and the outcome carries the captured rsync stderr.
///
/// Running PTY sessions are NOT migrated across the network — they
/// terminate cleanly, the user reopens panes on the remote, and
/// adapter-aware agents (Claude Code, Codex) auto-resume via the
/// existing scrollback adapter mechanism.
#[tauri::command]
pub async fn workspace_push_to_host<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    db: tauri::State<'_, DatabaseStore>,
    workspace_id: String,
    // The host to push to. The frontend passes host_id directly
    // (instead of pre-setting it on the workspace) so a failed push
    // doesn't leave the workspace in a half-remote state.
    host_id: i64,
) -> Result<crate::commands::hosts::WorkspacePushOutcome, String> {
    #[cfg(unix)]
    let migration = crate::commands::agent_chat::begin_workspace_migration(&workspace_id).await;

    let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
    let snapshot = app_state.snapshot();
    let ws = snapshot
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id)
        .ok_or_else(|| format!("Workspace not found: {workspace_id}"))?;
    let host = db
        .list_hosts()
        .into_iter()
        .find(|h| h.id == host_id)
        .ok_or_else(|| format!("Host {host_id} no longer exists locally"))?;

    let local_worktree = match ws.worktree_path.as_ref() {
        Some(p) => std::path::PathBuf::from(p),
        None => std::path::PathBuf::from(&ws.cwd),
    };
    if local_worktree.as_os_str().is_empty() {
        return Err("Workspace has no local path to push.".into());
    }

    let project_name = ws
        .project_root
        .as_deref()
        .and_then(|p| std::path::Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "workspace".to_string());
    let branch = ws
        .git_branch
        .clone()
        .unwrap_or_else(|| "main".to_string());
    // A repo ROOT (kind "main", no worktree_path) pushes to
    // ~/.codemux/projects/<repo> on the host — OUTSIDE the worktrees
    // tree — so it isn't materialised as a divergent worktree-style
    // copy. Worktrees keep the conventional worktrees layout.
    let is_root = ws.worktree_path.is_none() && ws.workspace_kind.as_deref() == Some("main");

    #[cfg(unix)]
    {
        // Reject a target that rsync would reinterpret before contacting the
        // host or interrupting any local chat sessions.
        if let Err(reason) = crate::ssh::push::rsync_ssh_target(&host.ssh_target) {
            return Ok(WorkspacePushOutcome {
                ok: false,
                message: format!("rsync failed: {reason}"),
                remote_path: None,
                rsync_summary: None,
            });
        }

        // Key the host landing path on project_uid so two different repos
        // sharing a basename don't clobber each other on the host. The exact
        // landing path is recorded (origin_path), so pull-back resolves it
        // directly regardless of the uid suffix.
        let puid = ws.project_uid.as_deref();
        let remote_path = if is_root {
            crate::workspace_paths::conventional_remote_root_path_keyed(puid, &project_name)
        } else {
            crate::ssh::conventional_remote_path_keyed(puid, &project_name, &branch)
        };
        let remote_path_str = remote_path.to_string_lossy().to_string();
        let opts = crate::ssh::PushOptions::new(
            &host.ssh_target,
            &local_worktree,
            &remote_path_str,
        );
        // Chat sessions don't follow the workspace on their own: stop them
        // before the copy so none keeps editing these files, and hold new
        // ones off until the workspace runs on the host with its
        // conversations there. The next send then starts each one where the
        // workspace runs (the host once this succeeds), resuming its
        // conversation. Every outcome releases the gate.
        let target_matches = || {
            db.list_hosts().into_iter().any(|current| {
                current.id == host_id && current.ssh_target == host.ssh_target
            })
        };
        let prepare_error = |error| {
            device_connection_error(format!("Could not prepare {}: {error}", host.name))
        };
        let helper = verify_workspace_push_helper(&host.ssh_target)
            .await
            .map_err(prepare_error)?;
        let daemon_running =
            crate::ssh::tunnel::verify_workspace_daemon(&host.ssh_target, &workspace_id)
                .await
                .map_err(prepare_error)?;
        if !daemon_running {
            helper.check_prepared_spawn().map_err(prepare_error)?;
            // Version metadata cannot tell whether sshd allows forwarding.
            crate::ssh::tunnel::verify_installed_workspace_daemon(&host.ssh_target)
                .await
                .map_err(prepare_error)?;
        }
        if !target_matches() {
            return Err("The saved SSH target changed before the copy.".into());
        }
        crate::commands::agent_chat::stop_workspace_chat_sessions(&app, &workspace_id).await;
        if !target_matches() {
            return Err("The saved SSH target changed before the copy.".into());
        }
        let result = crate::ssh::push_workspace(opts).await;
        let outcome = match result {
            crate::ssh::PushResult::Pushed { rsync_summary, .. } => {
                // Atomicity guarantee — see fn doc. Stamp host_id
                // ONLY after rsync confirms success.
                let assignment = if target_matches() {
                    app_state.set_workspace_host_id(&workspace_id, Some(host_id))
                } else {
                    Err("the saved SSH target changed during the copy".into())
                };
                if let Err(error) = assignment {
                    return Ok(WorkspacePushOutcome {
                        ok: false,
                        message: format!(
                            "Workspace copied to {}. Host assignment failed with {error}.",
                            host.name
                        ),
                        remote_path: Some(remote_path_str),
                        rsync_summary: Some(rsync_summary),
                    });
                }
                // Seal the prior terminal handles at the placement commit.
                // Guarded cleanup retains the route that owns each old shell.
                let closing = terminate_workspace_sessions(&app, &workspace_id);
                crate::terminal::emit_migrating_for_workspace(
                    &app, &workspace_id, &format!("Switching to {}…", host.name),
                );
                let mut tunnel_error = crate::ssh::registry::replace_workspace_tunnel(
                    &app, &workspace_id, host_id, &host.ssh_target,
                    drain_terminal_closes(closing),
                ).await.err();

                sync_workspace_history(
                    &app,
                    &workspace_id,
                    &host.ssh_target,
                    std::path::Path::new(&ws.cwd),
                    &remote_path_str,
                    HistoryDirection::Push,
                ).await;

                // Close any pre-existing sessions on this workspace's
                // remote daemon BEFORE respawning. The daemon process
                // outlives the Codemux app — a session_id from a
                // previous (possibly buggy) push run is still alive on
                // the daemon, and the spawn path's reattach logic will
                // happily attach to it, inheriting its old cwd. For
                // example: an earlier push that left a bash in
                // `/home/deus` because of a cwd bug stays in
                // `/home/deus` forever, and every subsequent push that
                // hits the same session id ends up there too.
                //
                // Each workspace gets its own per-workspace tunnel +
                // its own codemux-remote pty-daemon process (different
                // socket per workspace), so closing every session on
                // this daemon only affects this workspace.
                //
                // Filter defensively by workspace_id anyway in case
                // that invariant ever changes.
                if tunnel_error.is_none() {
                    match crate::ssh::client_for_workspace(
                        &app,
                        &workspace_id,
                        Some(host_id),
                    )
                    .await
                    {
                        Ok(remote_client) => match remote_client.list().await {
                            Ok(remote_sessions) => {
                                let mut closed = 0usize;
                                for s in remote_sessions {
                                    if !s.workspace_id.is_empty()
                                        && s.workspace_id != workspace_id
                                    {
                                        continue;
                                    }
                                    if let Err(e) =
                                        remote_client.close(s.session_id.clone()).await
                                    {
                                        eprintln!(
                                            "[hosts] failed to close stale remote session \
                                             {} on push: {e}",
                                            s.session_id
                                        );
                                    } else {
                                        closed += 1;
                                    }
                                }
                                eprintln!(
                                    "[hosts] closed {closed} stale remote session(s) for \
                                     workspace {workspace_id} before respawn"
                                );
                            }
                            Err(e) => eprintln!(
                                "[hosts] failed to list remote sessions before respawn: {e}"
                            ),
                        },
                        Err(error) => {
                            tunnel_error = Some(error.to_string());
                        }
                    }
                }

                // Restart panes after the remote history and daemon are ready.
                drop(migration);
                crate::terminal::spawn_missing_ptys_for_workspace(
                    app.clone(),
                    &workspace_id,
                );
                WorkspacePushOutcome {
                    ok: true,
                    message: match tunnel_error {
                        Some(error) => format!(
                            "Workspace copied to {}. Terminal connection failed with {error}.",
                            host.name
                        ),
                        None => format!("Pushed to {}", host.name),
                    },
                    remote_path: Some(remote_path_str.clone()),
                    rsync_summary: Some(rsync_summary),
                }
            }
            crate::ssh::PushResult::RsyncFailed { reason } => WorkspacePushOutcome {
                ok: false,
                message: device_connection_error(format!("rsync failed: {reason}")),
                remote_path: None,
                rsync_summary: None,
            },
            crate::ssh::PushResult::HostUnreachable { reason } => {
                WorkspacePushOutcome {
                    ok: false,
                    message: device_connection_error(format!("Host unreachable: {reason}")),
                    remote_path: None,
                    rsync_summary: None,
                }
            }
            crate::ssh::PushResult::LocalNotFound { path } => WorkspacePushOutcome {
                ok: false,
                message: format!("Local worktree not found at {path}"),
                remote_path: None,
                rsync_summary: None,
            },
        };
        crate::state::emit_app_state(&app);
        Ok(outcome)
    }
    #[cfg(not(unix))]
    {
        let _ = (local_worktree, project_name, branch, host, is_root);
        Ok(WorkspacePushOutcome {
            ok: false,
            message: "SSH transport is Unix-only for now.".into(),
            remote_path: None,
            rsync_summary: None,
        })
    }
}

/// Pull a workspace back from its current host to local. Mirrors the
/// push flow: rsync remote → local, clear `host_id`. The user reopens
/// panes locally and adapter-aware agents auto-resume.
#[tauri::command]
pub async fn workspace_pull_back<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    _db: tauri::State<'_, DatabaseStore>,
    workspace_id: String,
) -> Result<WorkspacePullOutcome, String> {
    workspace_pull_back_impl(app, workspace_id).await
}

/// Internal entry point for the pull-back machinery. Extracted from
/// the `#[tauri::command]` wrapper so other Rust code paths (notably
/// the cross-device adoption flow in
/// `commands::workspaces_sync::workspaces_adopt_synced`) can drive
/// the same rsync + tunnel-teardown + session-respawn pipeline
/// without going back out through the Tauri IPC layer.
///
/// Takes only `app` and looks up both `DatabaseStore` and
/// `AppStateStore` internally — this avoids the `tauri::State<'_>`
/// lifetime trap where the guard cannot cross an `.await`.
///
/// Semantics: requires the local workspace to already exist with
/// `host_id` set; rsyncs the remote worktree to the local
/// `worktree_path` (or `cwd` fallback); clears `host_id` on success;
/// tears down the SSH tunnel; respawns each pane's PTY locally.
pub async fn workspace_pull_back_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    workspace_id: String,
) -> Result<WorkspacePullOutcome, String> {
    // Acquire the migration gate before capturing the host and source path.
    // A transfer queued behind another move must use the committed placement.
    #[cfg(unix)]
    let migration =
        crate::commands::agent_chat::begin_workspace_migration(&workspace_id).await;

    // Resolve State guards in a tight pre-await scope and capture
    // owned values so the State guards drop before any `.await`
    // (they are not Send).
    let (host, ws_clone, origin_path) = {
        let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
        let db: tauri::State<'_, DatabaseStore> = app.state();
        let snapshot = app_state.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("Workspace not found: {workspace_id}"))?
            .clone();
        let host_id = ws
            .host_id
            .ok_or_else(|| "Workspace is already local.".to_string())?;
        let host = db
            .list_hosts()
            .into_iter()
            .find(|h| h.id == host_id)
            .ok_or_else(|| format!("Host {host_id} no longer exists locally"))?;
        // The authoritative remote source path. For a workspace an agent
        // CREATED on the host, this is its real on-host path (e.g.
        // `/home/deus/projects/passpage`) — which is NOT the
        // `~/.codemux/worktrees/<project>/<branch>` convention the desktop
        // uses for workspaces it PUSHED. Pulling from the wrong (assumed)
        // path is exactly what produced empty worktrees. Falls back to the
        // convention when the sync row has no recorded origin path (the
        // pushed-workspace case, where the two coincide).
        let origin_path = db
            .list_workspaces_sync_for_sync()
            .into_iter()
            .find(|r| r.workspace_id.as_deref() == Some(workspace_id.as_str()))
            .and_then(|r| r.origin_path);
        (host, ws, origin_path)
    };
    let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
    // Rename for compatibility with the original function body below
    // (which references `ws` and `host`).
    let ws = &ws_clone;

    let local_worktree = match ws.worktree_path.as_ref() {
        Some(p) => std::path::PathBuf::from(p),
        None => std::path::PathBuf::from(&ws.cwd),
    };
    let project_name = ws
        .project_root
        .as_deref()
        .and_then(|p| std::path::Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "workspace".to_string());
    let branch = ws
        .git_branch
        .clone()
        .unwrap_or_else(|| "main".to_string());

    #[cfg(unix)]
    {
        // Source path resolution. Prefer the workspace's REAL recorded
        // path on the host (`origin_path`, set by the inventory poller
        // from the daemon registry). Otherwise reconstruct the
        // conventional path: a repo ROOT lives under `projects/`
        // (repo-unit sync), a worktree/legacy workspace under the
        // `worktrees/` tree. For a root with no recorded origin we try
        // `projects/` first and FALL BACK to the legacy `worktrees/`
        // path, so roots pushed before the repo-unit change still pull.
        let is_root =
            ws.worktree_path.is_none() && ws.workspace_kind.as_deref() == Some("main");
        let mut candidate_sources: Vec<String> = Vec::new();
        if let Some(op) = origin_path.clone() {
            // The recorded on-disk path is authoritative — try it first.
            candidate_sources.push(op);
        }
        // Fallbacks (used when origin_path is absent — legacy rows). Try the
        // uid-keyed path first (where new pushes land), then the legacy
        // basename path so workspaces pushed before the re-key still pull.
        let puid = ws.project_uid.as_deref();
        if is_root {
            candidate_sources.push(
                crate::workspace_paths::conventional_remote_root_path_keyed(puid, &project_name)
                    .to_string_lossy()
                    .to_string(),
            );
            candidate_sources.push(
                crate::workspace_paths::conventional_remote_root_path(&project_name)
                    .to_string_lossy()
                    .to_string(),
            );
            candidate_sources.push(
                crate::ssh::conventional_remote_path(&project_name, &branch)
                    .to_string_lossy()
                    .to_string(),
            );
        } else {
            candidate_sources.push(
                crate::ssh::conventional_remote_path_keyed(puid, &project_name, &branch)
                    .to_string_lossy()
                    .to_string(),
            );
            candidate_sources.push(
                crate::ssh::conventional_remote_path(&project_name, &branch)
                    .to_string_lossy()
                    .to_string(),
            );
        }
        // De-dup while preserving order (uid-keyed == basename when no uid).
        candidate_sources.dedup();

        // Validate the sources under the migration gate, before contacting
        // the host or stopping chats. A registered path that rsync cannot
        // transfer must leave the existing conversation running on the host.
        if let Err(reason) = crate::ssh::push::rsync_ssh_target(&host.ssh_target)
            .and_then(|_| validate_pull_sources(&mut candidate_sources))
        {
            return Ok(WorkspacePullOutcome {
                ok: false,
                message: format!("rsync failed: {reason}"),
                rsync_summary: None,
            });
        }

        // Resolve the source under the migration gate before interrupting
        // active chats. Only a missing directory allows trying a fallback.
        let mut preparation = None;
        for src in &candidate_sources {
            let opts = crate::ssh::PullOptions::new(&host.ssh_target, src, &local_worktree);
            let verified = opts.verify_source().await;
            let keep_trying = matches!(&verified, Err(crate::ssh::PullResult::RemoteNotFound { .. }));
            preparation = Some((verified, src));
            if !keep_trying {
                break;
            }
        }
        let (verified, pulled_src) = preparation.expect("at least one pull source candidate");
        let result = match verified {
            Ok(verified) => {
                // A device can be edited while SSH runs or its chats shut down.
                let target_matches = || {
                    app.state::<DatabaseStore>().list_hosts().iter().any(|current| {
                        current.id == host.id && current.ssh_target == host.ssh_target
                    })
                };
                if !target_matches() {
                    return Err("The saved SSH source changed before the copy.".into());
                }
                crate::commands::agent_chat::stop_workspace_chat_sessions(&app, &workspace_id).await;
                if !target_matches() {
                    return Err("The saved SSH source changed before the copy.".into());
                }
                verified.transfer().await
            }
            Err(result) => result,
        };
        let outcome = match result {
            crate::ssh::PullResult::Pulled { rsync_summary, .. } => {
                sync_workspace_history(
                    &app,
                    &workspace_id,
                    &host.ssh_target,
                    std::path::Path::new(&ws.cwd),
                    pulled_src,
                    HistoryDirection::Pull,
                ).await;

                // On success: clear host_id so the workspace is local
                // again and the next pane spawn uses the local
                // pty-daemon.
                app_state.set_workspace_host_id(&workspace_id, None)?;
                let closing = terminate_workspace_sessions(&app, &workspace_id);
                crate::ssh::registry::shutdown_supervisor_after(
                    &workspace_id, drain_terminal_closes(closing),
                ).await;
                // Mirror of the push overlay: "Returning to this device…" while
                // the remote PTYs are torn down and the local replacements come
                // up. Same auto-dismiss on Ready / first output.
                crate::terminal::emit_migrating_for_workspace(
                    &app,
                    &workspace_id,
                    "Returning to this device…",
                );
                drop(migration);
                crate::terminal::spawn_missing_ptys_for_workspace(
                    app.clone(),
                    &workspace_id,
                );
                WorkspacePullOutcome {
                    ok: true,
                    message: format!("Workspace pulled back from {}", host.name),
                    rsync_summary: Some(rsync_summary),
                }
            }
            crate::ssh::PullResult::RsyncFailed { reason } => {
                WorkspacePullOutcome {
                    ok: false,
                    message: device_connection_error(format!("rsync failed: {reason}")),
                    rsync_summary: None,
                }
            }
            crate::ssh::PullResult::HostUnreachable { reason } => {
                WorkspacePullOutcome {
                    ok: false,
                    message: device_connection_error(format!("Host unreachable: {reason}")),
                    rsync_summary: None,
                }
            }
            crate::ssh::PullResult::RemoteNotFound { path } => {
                WorkspacePullOutcome {
                    ok: false,
                    message: format!(
                        "Remote worktree not found at {path}. The host may have \
                         been wiped or the workspace was never pushed."
                    ),
                    rsync_summary: None,
                }
            }
        };
        crate::state::emit_app_state(&app);
        Ok(outcome)
    }
    #[cfg(not(unix))]
    {
        let _ = (local_worktree, project_name, branch, host, origin_path);
        Ok(WorkspacePullOutcome {
            ok: false,
            message: "SSH transport is Unix-only for now.".into(),
            rsync_summary: None,
        })
    }
}

#[cfg(unix)]
fn validate_pull_sources(sources: &mut Vec<String>) -> Result<(), String> {
    let first = sources.first().expect("at least one pull source candidate");
    if !crate::ssh::push::is_transfer_safe_remote_path(first) {
        return Err(crate::ssh::push::unsafe_remote_path_reason(first));
    }
    // Invalid fallbacks cannot be transferred. Keep a valid authoritative
    // source usable even when a legacy fallback contains unsupported text.
    sources.retain(|source| crate::ssh::push::is_transfer_safe_remote_path(source));
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct WorkspacePushOutcome {
    pub ok: bool,
    pub message: String,
    pub remote_path: Option<String>,
    pub rsync_summary: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct WorkspacePullOutcome {
    pub ok: bool,
    pub message: String,
    pub rsync_summary: Option<String>,
}

/// Fire-and-forget background sync attempt. Reads the cached auth token
/// off-thread so the Tauri command returns immediately; if sync fails
/// the row stays `dirty` and the next foreground pull will retry. Never
/// errors back to the frontend — the local write already succeeded and
/// that's the user's mental model ("I added a host"). Sync failure is
/// a soft, recoverable condition we surface elsewhere (Settings →
/// Account → "Last synced N minutes ago").
fn schedule_background_sync<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = crate::hosts_sync::try_sync_with_app(&app).await {
            eprintln!("[codemux::hosts] background sync failed: {error}");
        }
    });
}

#[cfg(unix)]
#[derive(Clone, Copy)]
enum HistoryDirection {
    Push,
    Pull,
}

// The deadline covers both providers and the home-directory probe. A large
// history transfer may time out, but should never keep terminal hydration
// behind the workspace migration gate indefinitely.
#[cfg(unix)]
const WORKSPACE_HISTORY_BUDGET: std::time::Duration = std::time::Duration::from_secs(60);

#[cfg(unix)]
async fn sync_workspace_history<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    workspace_id: &str,
    ssh_target: &str,
    local_cwd: &std::path::Path,
    remote_path: &str,
    direction: HistoryDirection,
) {
    if local_cwd.as_os_str().is_empty() {
        return;
    }
    use crate::ssh::history_process::{output, ssh_command, within_deadline};
    let result = within_deadline(WORKSPACE_HISTORY_BUDGET, async {
        let mut command = ssh_command(ssh_target).await?;
        command.arg("echo $HOME");
        let probe = output(&mut command, None)
            .await
            .map_err(|error| format!("SSH home probe failed: {error}"))?;
        if !probe.status.success() {
            return Err(format!("SSH home probe exited with {}", probe.status));
        }
        let home = String::from_utf8_lossy(&probe.stdout);
        let home = home.trim();
        if home.is_empty() {
            return Err("SSH home probe returned an empty path".into());
        }
        // Use the actual path selected by the workspace transfer.
        let remote_cwd = resolve_remote_cwd(home, remote_path);
        let claude = match direction {
            HistoryDirection::Push => sync_claude_projects(ssh_target, local_cwd, &remote_cwd).await,
            HistoryDirection::Pull => pull_claude_projects(ssh_target, &remote_cwd, local_cwd).await,
        };
        if let Err(error) = claude {
            eprintln!("[hosts] Claude history sync failed: {error}");
        }
        match direction {
            HistoryDirection::Push => crate::ssh::sync_opencode_session(ssh_target, local_cwd, &remote_cwd).await,
            HistoryDirection::Pull => crate::ssh::pull_opencode_session(ssh_target, &remote_cwd, local_cwd).await,
        }
    }).await;
    match result {
        Ok(Some(session_id)) => record_opencode_session_capture(app, workspace_id, &session_id),
        Ok(None) => {}
        Err(error) => eprintln!("[hosts] Continuing workspace move after history sync: {error}"),
    }
}

/// Resolve a remote workspace path — which may be `~/`-relative (the
/// conventional / uid-keyed landing) or already absolute (a daemon-recorded
/// `origin_path`) — into an absolute path under the remote `$HOME`.
///
/// The Claude session-history directory name is derived from the workspace's
/// ABSOLUTE cwd (`claude_project_dir_name`), so the JSONL sync must encode the
/// path the workspace ACTUALLY lives at on the host. Recomputing the bare
/// basename here was the bug: a uid-keyed pushed workspace lives at
/// `~/.codemux/worktrees/<name>-<uid>/<branch>`, so a basename-derived encoded
/// dir never matched and history silently failed to sync. `~/`-prefixed paths
/// expand against `remote_home`; already-absolute paths pass through unchanged.
#[cfg(unix)]
fn resolve_remote_cwd(remote_home: &str, remote_path: &str) -> std::path::PathBuf {
    match remote_path.strip_prefix("~/") {
        Some(rel) => std::path::PathBuf::from(remote_home).join(rel),
        None => std::path::PathBuf::from(remote_path),
    }
}

/// Sync the laptop's per-workspace Claude session JSONLs to the
/// matching encoded directory on the remote host, so a fresh
/// `claude --resume <uuid>` invocation on the remote finds the
/// conversation history we built up locally.
///
/// Returns Ok(()) on success OR on benign "nothing to sync" (no
/// local sessions for this workspace). Returns Err on actual
/// rsync/SSH failure. Caller decides whether to propagate or
/// warn-and-continue — for now we warn-and-continue because the
/// agent will still launch (just without continuity), which is a
/// strictly better outcome than blocking the push.
#[cfg(unix)]
async fn sync_claude_projects(
    ssh_target: &str,
    local_cwd: &std::path::Path,
    remote_cwd: &std::path::Path,
) -> Result<(), String> {
    use crate::ssh::exec::rsync_transport;
    use crate::ssh::history_process::{output, ssh_command};

    // Step 1: figure out the laptop-side source dir. If no Claude
    // session has ever been started in this workspace, the dir
    // doesn't exist — nothing to sync, success.
    let local_home = std::env::var("HOME")
        .map_err(|_| "HOME env var not set on laptop".to_string())?;
    let local_dir_name = crate::ssh::claude_project_dir_name(local_cwd);
    let local_source = std::path::PathBuf::from(&local_home)
        .join(".claude")
        .join("projects")
        .join(&local_dir_name);
    if !tokio::fs::try_exists(&local_source).await.map_err(|error| {
        format!("inspect local Claude history: {error}")
    })? {
        eprintln!(
            "[hosts] no local Claude session history for this workspace \
             ({}); skipping JSONL sync",
            local_source.display()
        );
        return Ok(());
    }

    // Step 2: compute the remote-side destination dir name. The
    // encoded path uses the REMOTE's absolute cwd (with remote
    // $HOME), not the laptop's.
    let remote_dir_name = crate::ssh::claude_project_dir_name(remote_cwd);
    // Use `~/.claude/projects/<encoded>/` on the remote — rsync
    // tilde-expands via the remote shell.
    let remote_dest = format!("{ssh_target}:~/.claude/projects/{remote_dir_name}/");

    // Step 3: ensure the remote dest dir exists. rsync creates the
    // LAST path component but not parents; mkdir -p covers the
    // ~/.claude/projects/<encoded>/ chain in one shot.
    let mut command = ssh_command(ssh_target).await?;
    command.arg(format!(
        "mkdir -p ~/.claude/projects/{}",
        shell_word_quote(&remote_dir_name)
    ));
    let mkdir = output(&mut command, None)
        .await
        .map_err(|error| format!("ssh mkdir: {error}"))?
        .status;
    if !mkdir.success() {
        return Err(format!("mkdir on remote failed (status: {mkdir})"));
    }

    // Step 4: rsync the JSONLs. Use trailing slash on source so
    // contents (not the dir itself) land at the destination. No
    // --delete because the remote may have OTHER sessions started
    // there that we don't want to wipe.
    let source_with_slash = format!("{}/", local_source.display());
    let mut command = crate::execution::host_command_tokio("rsync");
    command.args(["-a", "--no-owner", "--no-group", "-e"])
        .arg(rsync_transport())
        .arg("--")
        .arg(&source_with_slash)
        .arg(&remote_dest);
    let rsync = output(&mut command, None)
        .await
        .map_err(|error| format!("rsync: {error}"))?
        .status;
    if !rsync.success() {
        return Err(format!("rsync failed (status: {rsync})"));
    }
    eprintln!(
        "[hosts] synced Claude session JSONLs: {} → {}",
        local_source.display(),
        remote_dest
    );
    Ok(())
}

/// Minimal shell-quote for the encoded dir name. Encoded paths
/// contain only `[A-Za-z0-9_-]` so this is mostly defensive; we
/// just escape single quotes the standard way and wrap in single
/// quotes. Also used by terminal::daemon_backed for the agent-
/// binary preflight check.
pub(crate) fn shell_word_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Symmetric to `sync_claude_projects` but pulls remote → local.
/// Called from the pull-back flow so any conversation that
/// continued on the remote comes back with the workspace files.
///
/// SAFETY (the explicit thing the user asked us to be careful about):
/// - Scoped to ONE specific encoded directory (this workspace's),
///   never the whole `~/.claude/projects/` tree
/// - NO `--delete` flag — we don't want to nuke local-only files
///   (older sessions, local-only experiments). The union of local
///   and remote files exists after pull
/// - Rsync's default per-file mtime/size comparison picks the
///   newer copy when both sides have the same UUID (the remote
///   one is newer because that's where the continuation happened)
///
/// Errors are non-fatal — the agent will still launch locally,
/// just without the remote-side continuation.
#[cfg(unix)]
async fn pull_claude_projects(
    ssh_target: &str,
    remote_cwd: &std::path::Path,
    local_cwd: &std::path::Path,
) -> Result<(), String> {
    use crate::ssh::exec::rsync_transport;
    use crate::ssh::history_process::{output, ssh_command};

    let local_home = std::env::var("HOME")
        .map_err(|_| "HOME env var not set on laptop".to_string())?;
    let local_dir_name = crate::ssh::claude_project_dir_name(local_cwd);
    let local_dest = std::path::PathBuf::from(&local_home)
        .join(".claude")
        .join("projects")
        .join(&local_dir_name);
    // mkdir the local destination if it doesn't exist (first time
    // pulling a workspace whose Claude sessions never ran locally).
    tokio::fs::create_dir_all(&local_dest)
        .await
        .map_err(|error| format!("create local dest: {error}"))?;

    let remote_dir_name = crate::ssh::claude_project_dir_name(remote_cwd);
    // Check the remote dir exists first — if not, nothing to pull.
    let mut command = ssh_command(ssh_target).await?;
    command.arg(format!(
        "test -d ~/.claude/projects/{} && echo EXISTS || echo MISSING",
        shell_word_quote(&remote_dir_name)
    ));
    let probe = output(&mut command, None)
        .await
        .map_err(|error| format!("ssh history probe: {error}"))?;
    if !probe.status.success() {
        return Err(format!("ssh history probe exited with {}", probe.status));
    }
    let probe_out = String::from_utf8_lossy(&probe.stdout).trim().to_string();
    if probe_out != "EXISTS" {
        eprintln!(
            "[hosts] no remote Claude session history at \
             ~/.claude/projects/{remote_dir_name}/ on {ssh_target}; \
             skipping pull-back of JSONLs"
        );
        return Ok(());
    }

    let remote_source = format!(
        "{ssh_target}:~/.claude/projects/{remote_dir_name}/"
    );
    let local_dest_with_slash = format!("{}/", local_dest.display());
    let mut command = crate::execution::host_command_tokio("rsync");
    command.args(["-a", "--no-owner", "--no-group", "-e"])
        .arg(rsync_transport())
        .arg("--")
        .arg(&remote_source)
        .arg(&local_dest_with_slash);
    let rsync = output(&mut command, None)
        .await
        .map_err(|error| format!("rsync: {error}"))?
        .status;
    if !rsync.success() {
        return Err(format!("rsync failed (status: {rsync})"));
    }
    eprintln!(
        "[hosts] pulled Claude session JSONLs back: {} → {}",
        remote_source,
        local_dest.display()
    );
    Ok(())
}

#[cfg(unix)]
#[derive(Debug, serde::Deserialize)]
struct PushHelperVersion {
    version: String,
    protocol_version: u32,
    guarded_shells: Option<bool>,
    prepared_spawn: Option<bool>,
}

#[cfg(unix)]
impl PushHelperVersion {
    fn verify_protocol(&self) -> Result<(), String> {
        let expected = crate::pty_daemon::PROTOCOL_VERSION;
        if self.protocol_version == expected {
            Ok(())
        } else {
            Err(format!(
                "codemux-remote {} uses PTY protocol {}, but this desktop requires {}. Set up the device again before moving the workspace.",
                self.version, self.protocol_version, expected
            ))
        }
    }

    /// An explicit false rejects the helper before starting a cold probe.
    fn check_prepared_spawn(&self) -> Result<(), String> {
        match (self.guarded_shells, self.prepared_spawn) {
            (Some(false), _) | (_, Some(false)) => Err(format!(
                "codemux-remote {} does not support prepared terminal spawns. Set up the device again before moving the workspace.",
                self.version
            )),
            _ => Ok(()),
        }
    }
}

#[cfg(unix)]
async fn verify_workspace_push_helper(ssh_target: &str) -> Result<PushHelperVersion, String> {
    // Device setup installs or repairs the helper. Workspace moves inspect
    // it without replacing the executable or restarting live daemons.
    let output = crate::ssh::exec::run_remote(
        ssh_target,
        r#"helper="$HOME/.local/bin/codemux-remote"
if [ ! -e "$helper" ] && [ ! -L "$helper" ]; then
    printf 'CMX_PUSH_HELPER: missing\n'
elif version=$("$helper" version 2>/dev/null); then
    printf 'CMX_PUSH_HELPER: %s\n' "$version"
else
    printf 'CMX_PUSH_HELPER: failed\n'
fi"#,
        std::time::Duration::from_secs(20),
    )
    .await
    .map_err(|error| format!("version probe: {error}"))?;
    let payload = output
        .lines()
        .rev()
        .find_map(|line| line.strip_prefix("CMX_PUSH_HELPER: "))
        .ok_or("The SSH version probe did not report the device helper's status")?;
    let helper: PushHelperVersion = match payload {
        "missing" => Err("codemux-remote is missing. Set up the device before moving the workspace."),
        "failed" => Err("codemux-remote failed to report its version. Check the device setup before moving the workspace."),
        _ => serde_json::from_str(payload).map_err(|_| {
            "codemux-remote returned an unreadable version. Check the device setup before moving the workspace."
        }),
    }?;
    helper.verify_protocol()?;
    Ok(helper)
}

/// Prepare the helper CLI for creating a workspace directly on a device.
/// Installing a replacement leaves the device's workspace PTY daemons running.
#[cfg(unix)]
pub(crate) async fn ensure_remote_binary_current<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    host: &crate::database::HostRecord,
) -> Result<(), String> {
    // Step 1: probe the installed binary's version.
    let stdout = crate::ssh::exec::run_remote(
        &host.ssh_target,
        "$HOME/.local/bin/codemux-remote --version 2>/dev/null || echo MISSING",
        std::time::Duration::from_secs(20),
    )
    .await
    .map_err(|e| format!("version probe: {e}"))?;
    // `codemux-remote --version` prints `codemux-remote X.Y.Z` to stdout,
    // possibly after a login banner.
    let remote_version = stdout.lines().find_map(|line| {
        line.trim()
            .strip_prefix("codemux-remote ")
            .map(|v| v.trim().to_string())
    });
    let our_version = env!("CARGO_PKG_VERSION");
    match remote_version.as_deref() {
        // Current, or newer from a newer desktop sharing the device: it has
        // everything this build uses, and replacing it would downgrade it.
        Some(version) if !crate::hosts_upgrade::is_older(version, our_version) => {
            return Ok(());
        }
        // Older: the gentle upgrade swaps the binary without killing the
        // device's terminals and restarts `serve` only when it is idle.
        Some(version) => {
            eprintln!(
                "[hosts] {} has codemux-remote {version}, upgrading to {our_version}",
                host.name
            );
            return match crate::hosts_upgrade::upgrade_host(app, host).await? {
                crate::hosts_upgrade::UpgradeOutcome::NotAttempted { reason } => Err(reason),
                _ => Ok(()),
            };
        }
        None => {}
    }
    eprintln!(
        "[hosts] {} has no working codemux-remote, installing {our_version}",
        host.name
    );

    let _device = crate::hosts_upgrade::claim_device(&host.ssh_target).await;
    install_remote_helper(app, host).await.map(|_| ())
}

/// Install the matching bundled helper while the caller holds the device claim.
#[cfg(unix)]
async fn install_remote_helper<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    host: &crate::database::HostRecord,
) -> Result<String, String> {
    use crate::ssh::bootstrap::{bootstrap_remote, BootstrapOptions, BootstrapResult};
    use std::time::Duration;

    let uname_output =
        crate::ssh::exec::run_remote(&host.ssh_target, "uname -s -m", Duration::from_secs(20))
            .await
            .map_err(|e| format!("uname probe: {e}"))?;
    let uname = uname_output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .last()
        .ok_or("uname probe returned empty string")?;

    match bootstrap_remote(BootstrapOptions::new(&host.ssh_target, uname).with_app(app)).await {
        BootstrapResult::Installed { reported_version } => {
            eprintln!(
                "[hosts] bootstrapped {} → codemux-remote {reported_version}",
                host.name
            );
            Ok(reported_version)
        }
        BootstrapResult::BinaryNotBundled { wanted_target } => Err(format!(
            "this Codemux build doesn't include a codemux-remote for {wanted_target}"
        )),
        BootstrapResult::UploadFailed { reason } => Err(format!("upload: {reason}")),
        BootstrapResult::PostInstallProbeFailed { reason } => Err(format!("verify: {reason}")),
    }
}

/// Force a freshly built `codemux-remote` onto a host, *without* the
/// version-skip check in `ensure_remote_binary_current`.
///
/// This is the dev-workflow primitive behind the "Reinstall agent on
/// host" button. Rebuilding `codemux-remote` from a branch keeps the
/// version string the same, so only a forced reinstall gets freshly built
/// bits onto the host during development.
///
/// Steps: atomically upload and verify the bundled binary → enable and
/// start the headless `serve` daemon if stopped. Running services and PTY
/// daemons keep their sessions and use the new binary when restarted.
#[cfg(unix)]
async fn force_reinstall_remote_binary<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    host: &crate::database::HostRecord,
) -> Result<RemoteReinstallOutcome, String> {
    use std::time::Duration;

    let _device = crate::hosts_upgrade::claim_device(&host.ssh_target).await;
    // The upload replaces the path atomically. A running daemon keeps its
    // old executable inode and live PTYs; a new daemon uses the new file.
    let reported_version = install_remote_helper(app, host).await?;

    // `enable --now` starts a stopped service, including a missing unit
    // repaired by this install, but never restarts an active one. A failure
    // is best-effort because the binary on disk is already current.
    let serve_enabled = match crate::ssh::bootstrap::ensure_serve_running(
        &host.ssh_target,
        "~/.local/bin/codemux-remote",
        Duration::from_secs(30),
    )
    .await
    {
        Ok(()) => true,
        Err(error) => {
            eprintln!(
                "[hosts] enabling serve on {} after reinstall failed (continuing): {error}",
                host.name
            );
            false
        }
    };

    Ok(RemoteReinstallOutcome { version: reported_version, serve_enabled })
}

/// Stash the synced OpenCode session id into the adapter captures of the
/// workspace's OpenCode terminal panes, keyed `opencode_session_id`. The
/// daemon-backed respawn (`terminal::daemon_backed`) reads it from the
/// in-memory snapshot to synthesize `opencode --session <id>`, so the
/// relaunch continues the exact conversation we just synced — the OpenCode
/// analogue of Claude's hook-captured `claude_session_id`.
///
/// Set only on panes whose original command is `opencode` so a sibling
/// shell/agent pane never inherits a stray capture. No-op when the
/// workspace or its sessions can't be resolved.
#[cfg(unix)]
fn record_opencode_session_capture<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    workspace_id: &str,
    oc_session_id: &str,
) {
    let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
    let snapshot = app_state.snapshot();
    let Some(ws) = snapshot
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id)
    else {
        return;
    };
    for sid in crate::state::collect_terminal_sessions(&ws.surfaces) {
        let is_opencode = snapshot.terminal_sessions.iter().any(|t| {
            t.session_id.0 == sid
                && t.original_command
                    .as_deref()
                    .map(|c| c.trim_start().starts_with("opencode"))
                    .unwrap_or(false)
        });
        if is_opencode {
            app_state.set_terminal_adapter_capture(
                &sid,
                "opencode_session_id",
                oc_session_id,
            );
        }
    }
}

/// Terminate every PTY session belonging to the given workspace.
///
/// Called from both push (so existing local sessions stop and the
/// frontend respawns them, this time routed through the tunnel)
/// and pull (symmetric — terminate remote-routed sessions so they
/// respawn locally). The frontend's terminal-cache GC detects the
/// session dying and re-mounts the pane, which goes through
/// `spawn_pty_for_session` → routing chooses the right daemon
/// based on the workspace's current host_id.
///
/// Walks the workspace's pane tree via the existing helper and
/// invokes `terminate_pty_session` on every collected session id.
/// For persistent (daemon-backed) sessions, the terminate path
/// already routes the kill through the daemon — see
/// `terminal::terminate_pty_session`.
#[cfg(unix)]
fn terminate_workspace_sessions<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    workspace_id: &str,
) -> Vec<tauri::async_runtime::JoinHandle<()>> {
    let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
    let pty_state: tauri::State<'_, crate::terminal::PtyState> = app.state();
    let snapshot = app_state.snapshot();
    let session_ids: Vec<String> = snapshot
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id)
        .map(|w| crate::state::collect_terminal_sessions(&w.surfaces))
        .unwrap_or_default();
    session_ids.into_iter().filter_map(|sid| {
        // Use the keep-channel variant so the frontend's xterm output
        // channel survives the kill-and-respawn. Otherwise the user
        // has to tab-switch away and back to see the respawned PTY's
        // output (claude UI, shell prompt, etc.) — the regular
        // terminate clears the output_channel and a fresh spawn gets
        // a fresh runtime with no channel, so all post-respawn output
        // buffers in pending_output until something forces a re-attach.
        crate::terminal::terminate_pty_session_keep_channel(
            app,
            &pty_state.sessions,
            &sid,
        )
    }).collect()
}

#[cfg(unix)]
async fn drain_terminal_closes(tasks: Vec<tauri::async_runtime::JoinHandle<()>>) {
    let _ = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        futures_util::future::join_all(tasks),
    ).await;
}

#[cfg(all(test, unix))]
#[path = "hosts_push_tests.rs"]
mod hosts_push_tests;

#[cfg(test)]
mod tests {
    use super::{interpret_github_probe, validate_host_fields};

    #[cfg(unix)]
    #[test]
    fn pull_source_validation_rejects_unsupported_registry_path() {
        let mut sources = vec![
            "/srv/project with space".to_string(),
            "~/.codemux/worktrees/proj/main".to_string(),
        ];
        let error = super::validate_pull_sources(&mut sources).unwrap_err();
        assert!(error.contains("/srv/project with space"), "{error}");
        let mut with_bad_fallback = vec!["/srv/project".into(), "/srv/old project".into()];
        assert!(super::validate_pull_sources(&mut with_bad_fallback).is_ok());
        assert_eq!(with_bad_fallback, vec!["/srv/project"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn push_checks_the_installed_helper_without_reinstalling_it() {
        if crate::test_isolation::isolated(
            "commands::hosts::tests::push_checks_the_installed_helper_without_reinstalling_it",
        ) {
            return;
        }
        use std::os::unix::fs::PermissionsExt;

        let fixture = tempfile::tempdir().unwrap();
        let ssh = fixture.path().join("ssh");
        let log = fixture.path().join("ssh-log");
        let protocol = crate::pty_daemon::PROTOCOL_VERSION;
        std::fs::write(
            &ssh,
            r#"#!/bin/sh
# The checked SSH route reads the effective config first.
[ "$1" != -G ] || exit 0
case " $* " in
    *" StrictHostKeyChecking=yes "*" ControlPath=none "*) ;;
    *) exit 255 ;;
esac
while [ "$1" != -- ]; do shift; done
shift
target=$1
shift
case "$1" in
    *CMX_PUSH_HELPER*) printf '%s\n' "$target" >> "$CODEMUX_PUSH_TEST_LOG" ;;
    *) printf 'unexpected command\n' >> "$CODEMUX_PUSH_TEST_LOG"; exit 1 ;;
esac
HOME="$CODEMUX_PUSH_TEST_HOME/$target" exec sh -c "$1"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();
        for (target, command) in [
            ("older", format!("printf '%s\\n' '{{\"version\":\"0.26.0\",\"protocol_version\":{protocol},\"guarded_shells\":true,\"prepared_spawn\":true}}'")),
            ("unadvertised", format!("printf '%s\\n' '{{\"version\":\"0.26.0\",\"protocol_version\":{protocol}}}'")),
            ("unsupported", format!("printf '%s\\n' '{{\"version\":\"0.26.0\",\"protocol_version\":{protocol},\"prepared_spawn\":false}}'")),
            ("incompatible", "printf '%s\\n' '{\"version\":\"0.26.0\",\"protocol_version\":0}'".into()),
            ("malformed", "printf '%s\\n' 'not a version'".into()),
            ("failed", "exit 3".into()),
        ] {
            let bin = fixture.path().join(target).join(".local/bin");
            std::fs::create_dir_all(&bin).unwrap();
            let helper = bin.join("codemux-remote");
            std::fs::write(&helper, format!("#!/bin/sh\n{command}\n")).unwrap();
            std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = std::env::join_paths(
            std::iter::once(fixture.path().to_owned())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        // This test runs alone in the isolated child.
        std::env::set_var("PATH", path);
        std::env::set_var("CODEMUX_PUSH_TEST_LOG", &log);
        std::env::set_var("CODEMUX_PUSH_TEST_HOME", fixture.path());

        super::verify_workspace_push_helper("older")
            .await
            .unwrap()
            .check_prepared_spawn()
            .unwrap();
        super::verify_workspace_push_helper("unadvertised")
            .await
            .unwrap()
            .check_prepared_spawn()
            .unwrap();
        let error = super::verify_workspace_push_helper("unsupported")
            .await
            .unwrap()
            .check_prepared_spawn()
            .unwrap_err();
        assert!(error.contains("does not support prepared terminal spawns"), "{error}");
        for (target, expected) in [
            ("incompatible", "uses PTY protocol 0"),
            ("malformed", "returned an unreadable version"),
            ("failed", "failed to report its version"),
            ("missing", "is missing"),
        ] {
            let error = super::verify_workspace_push_helper(target).await.unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
        assert_eq!(
            std::fs::read_to_string(log).unwrap(),
            "older\nunadvertised\nunsupported\nincompatible\nmalformed\nfailed\nmissing\n"
        );
    }

    #[test]
    fn host_fields_are_trimmed_and_checked() {
        assert_eq!(
            validate_host_fields("  zeus ", " deus@zeus "),
            Ok(("zeus".to_string(), "deus@zeus".to_string()))
        );
        assert_eq!(
            validate_host_fields("homelab", "ssh://deus@zeus:2222"),
            Ok(("homelab".to_string(), "ssh://deus@zeus:2222".to_string()))
        );
        assert!(validate_host_fields("   ", "deus@zeus").unwrap_err().contains("name"));
        assert!(validate_host_fields(&"x".repeat(201), "deus@zeus").is_err());
        assert!(validate_host_fields("zeus", &"x".repeat(501)).is_err());
        assert!(validate_host_fields("zeus", "  ").is_err());
    }

    #[test]
    fn host_fields_reject_targets_ssh_would_read_as_options() {
        // Targets reach `ssh` argv; a leading `-` would be parsed as a
        // flag (`-oProxyCommand=…` runs a local command).
        assert!(validate_host_fields("evil", "-oProxyCommand=x").is_err());
        let err = validate_host_fields("zeus", "deus@zeus -p 2222").unwrap_err();
        assert!(err.contains("spaces"), "{err}");
    }

    #[test]
    fn github_probe_reports_ready_when_git_and_gh_are_present() {
        let note = interpret_github_probe("GIT_OK\nGH_OK\n");
        assert!(note.contains("ready"));
        assert!(!note.contains("⚠"));
    }

    #[test]
    fn github_probe_flags_missing_git() {
        // No GIT_OK — git itself is absent.
        let note = interpret_github_probe("GH_OK\n");
        assert!(note.contains("⚠"));
        assert!(note.contains("git"));
    }

    #[test]
    fn github_probe_flags_unauthenticated_gh() {
        // git is present but `gh auth status` failed.
        let note = interpret_github_probe("GIT_OK\n");
        assert!(note.contains("⚠"));
        assert!(note.contains("gh auth login"));
    }

    #[test]
    fn github_probe_flags_an_empty_probe_as_missing_git() {
        assert!(interpret_github_probe("").contains("⚠"));
    }
}

#[cfg(all(test, unix))]
mod claude_sync_path_tests {
    //! The Claude JSONL session-continuity sync derives its remote encoded
    //! directory from the workspace's ACTUAL on-host path, not a recomputed
    //! basename — so history syncs for uid-keyed pushed workspaces too.
    use super::resolve_remote_cwd;

    #[test]
    fn expands_tilde_relative_uid_keyed_worktree_path() {
        // A uid-keyed pushed workspace lands at a `~/`-relative path; it must
        // expand against the remote $HOME so the encoded Claude dir matches the
        // dir `claude --resume` reads on the remote.
        let p = resolve_remote_cwd(
            "/home/deus",
            "~/.codemux/worktrees/api-11111111/main",
        );
        assert_eq!(
            p.to_string_lossy(),
            "/home/deus/.codemux/worktrees/api-11111111/main"
        );
    }

    #[test]
    fn expands_tilde_relative_uid_keyed_root_path() {
        let p = resolve_remote_cwd("/home/deus", "~/.codemux/projects/api-11111111");
        assert_eq!(
            p.to_string_lossy(),
            "/home/deus/.codemux/projects/api-11111111"
        );
    }

    #[test]
    fn passes_absolute_origin_path_through_unchanged() {
        // An agent-CREATED workspace records an absolute origin_path (e.g.
        // /home/deus/projects/passpage) — use it verbatim, no $HOME join.
        let p = resolve_remote_cwd("/home/deus", "/home/deus/projects/passpage");
        assert_eq!(p.to_string_lossy(), "/home/deus/projects/passpage");
    }
}
