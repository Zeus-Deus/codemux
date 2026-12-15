use serde::Serialize;
use tauri::{Manager, State};

use crate::database::{DatabaseStore, WorkspaceSyncRecord};

// ── Adoption serialization lock ──
//
// Two near-simultaneous adopts of the SAME row — a double-clicked "Pull",
// or the host-inventory poller racing a manual pull — would both pass the
// `workspace_id`-already-set idempotency guard (a TOCTOU window) and create
// duplicate local shells / clobber the same landing path. A per-key async
// lock serializes them so the second waits, then sees the first's result
// and short-circuits. Mirrors Superset's `workspaceCreateLocks`.
//
// Keyed by `server_id` (the row identity). The map grows by one entry per
// distinct row ever adopted on this device — bounded in practice, and the
// guard is the whole point, so we don't bother pruning.
fn adopt_locks(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>
{
    static LOCKS: std::sync::OnceLock<
        std::sync::Mutex<
            std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>,
        >,
    > = std::sync::OnceLock::new();
    LOCKS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

async fn acquire_adopt_lock(key: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let mutex = {
        let mut map = adopt_locks().lock().unwrap();
        map.entry(key.to_string())
            .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    mutex.lock_owned().await
}

fn choose_landing(
    keyed: std::path::PathBuf,
    legacy: std::path::PathBuf,
    legacy_exists: bool,
) -> std::path::PathBuf {
    if keyed != legacy && legacy_exists {
        legacy
    } else {
        keyed
    }
}

fn adopt_root_landing(project_uid: Option<&str>, project_name: &str) -> String {
    let keyed = crate::workspace_paths::expand_tilde(
        &crate::workspace_paths::conventional_remote_root_path_keyed(
            project_uid,
            project_name,
        ),
    );
    let legacy = crate::workspace_paths::expand_tilde(
        &crate::workspace_paths::conventional_remote_root_path(project_name),
    );
    let legacy_exists = legacy.exists();
    choose_landing(keyed, legacy, legacy_exists)
        .to_string_lossy()
        .to_string()
}

static ADOPT_LANDING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn adopt_landing_guard() -> tokio::sync::MutexGuard<'static, ()> {
    ADOPT_LANDING.lock().await
}

struct AdoptLanding {
    _opening: tokio::sync::RwLockReadGuard<'static, ()>,
    _landing: tokio::sync::MutexGuard<'static, ()>,
}

async fn clone_adopt_worktree(
    project_remote: String,
    project_path: std::path::PathBuf,
    branch: String,
) -> Result<(String, AdoptLanding), String> {
    let landing = adopt_landing_guard().await;
    let (reuse_clone, created_here) = adopt_clone_plan(&project_path);

    let (path, fetch_branch) = (project_path.clone(), branch.clone());
    let prepared = tokio::task::spawn_blocking(move || {
        if reuse_clone {
            refresh_reused_clone(&path, &project_remote, &fetch_branch)
        } else {
            crate::git::git_clone(&project_remote, &path).map(|_| ())
        }
    })
    .await
    .map_err(|e| format!("git_clone join failed: {e}"))?;

    let opening = crate::worktree_cleanup::opening_guard().await;
    let result = match prepared {
        Err(e) => Err(e),
        Ok(()) => {
            let path = project_path.clone();
            tokio::task::spawn_blocking(move || {
                crate::git::git_create_worktree(&path, &branch, false, None, None)
            })
            .await
            .map_err(|e| format!("git worktree add join failed: {e}"))?
        }
    };

    match result {
        Ok(worktree) => Ok((worktree, AdoptLanding { _opening: opening, _landing: landing })),
        Err(e) => {
            if created_here {
                let _ = std::fs::remove_dir_all(&project_path);
            }
            Err(e)
        }
    }
}

fn refresh_reused_clone(
    project_path: &std::path::Path,
    project_remote: &str,
    branch: &str,
) -> Result<(), String> {
    let existing = crate::project_identity::git_canonical_remote(project_path);
    if existing.is_none() || existing != crate::project_identity::canonical_remote(project_remote) {
        return Err(format!(
            "path_in_use: {} already holds a different repository ({}).",
            project_path.display(),
            existing.as_deref().unwrap_or("no origin remote"),
        ));
    }
    if !crate::git::fetch_origin_branch(project_path, branch) {
        return Err(format!(
            "Could not fetch '{branch}' from origin into the existing clone at {}.",
            project_path.display()
        ));
    }
    Ok(())
}

fn adopt_clone_plan(project_path: &std::path::Path) -> (bool, bool) {
    (project_path.join(".git").exists(), !project_path.exists())
}

fn adopt_worktree_landing(
    project_uid: Option<&str>,
    project_name: &str,
    branch: &str,
) -> String {
    let keyed = crate::workspace_paths::expand_tilde(
        &crate::workspace_paths::conventional_remote_path_keyed(
            project_uid,
            project_name,
            branch,
        ),
    );
    let legacy = crate::workspace_paths::expand_tilde(
        &crate::workspace_paths::conventional_remote_path(project_name, branch),
    );
    let legacy_exists = legacy.exists();
    choose_landing(keyed, legacy, legacy_exists)
        .to_string_lossy()
        .to_string()
}

/// Predicted local worktree landing for a row that adopts via **repo-rsync +
/// `git_create_worktree`** — a `worktree`-kind host row (`adopt_worktree_via_repo_rsync`)
/// or any clone-adopt (`workspaces_adopt_via_clone`). `git_create_worktree`
/// derives the worktree dir from the repo ROOT dir's basename, so the
/// worktree's uid-suffix tracks the ROOT landing decision — NOT an independent
/// `worktrees/<name>/<branch>` existence check. The preview uses this so it
/// agrees with where such a row actually lands: e.g. when a copy adopted before
/// the re-key already occupies the bare `projects/<name>` path, `adopt_root_landing`
/// reuses it and the worktree lands bare too (`worktrees/<name>/<branch>`).
///
/// Single-dir adoptions (null/legacy host rows) use [`adopt_worktree_landing`]
/// instead, where the worktree dir IS the rsync target and so must key on the
/// `worktrees/` path directly.
fn adopt_worktree_landing_via_repo(
    project_uid: Option<&str>,
    project_name: &str,
    branch: &str,
) -> String {
    let root = adopt_root_landing(project_uid, project_name);
    let root_basename = std::path::Path::new(&root)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(project_name);
    let branch_seg = crate::git::sanitize_branch_for_worktree_path(branch);
    crate::workspace_paths::expand_tilde(&std::path::PathBuf::from(format!(
        "~/.codemux/worktrees/{root_basename}/{branch_seg}"
    )))
    .to_string_lossy()
    .to_string()
}

/// Wire shape sent to the frontend. Matches the field naming the
/// existing UI expects (snake_case from Rust, camelCase from
/// serde-rename on JS-facing structs would be inconsistent with the
/// rest of the codebase — keep snake_case throughout).
#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceSyncView {
    pub id: i64,
    pub server_id: Option<String>,
    pub workspace_id: Option<String>,
    pub title: String,
    pub host_server_id: Option<String>,
    pub project_path: Option<String>,
    pub project_remote: Option<String>,
    pub git_branch: Option<String>,
    pub git_head_sha: Option<String>,
    pub project_uid: Option<String>,
    pub workspace_kind: Option<String>,
    pub default_branch: Option<String>,
    pub origin_path: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub dirty: bool,
}

impl From<WorkspaceSyncRecord> for WorkspaceSyncView {
    fn from(r: WorkspaceSyncRecord) -> Self {
        WorkspaceSyncView {
            id: r.id,
            server_id: r.server_id,
            workspace_id: r.workspace_id,
            title: r.title,
            host_server_id: r.host_server_id,
            project_path: r.project_path,
            project_remote: r.project_remote,
            git_branch: r.git_branch,
            git_head_sha: r.git_head_sha,
            project_uid: r.project_uid,
            workspace_kind: r.workspace_kind,
            default_branch: r.default_branch,
            origin_path: r.origin_path,
            created_at: r.created_at,
            updated_at: r.updated_at,
            dirty: r.dirty,
        }
    }
}

#[tauri::command]
pub fn workspaces_sync_list(
    db: State<'_, DatabaseStore>,
) -> Vec<WorkspaceSyncView> {
    db.list_workspaces_sync()
        .into_iter()
        .map(Into::into)
        .collect()
}

#[tauri::command]
pub async fn workspaces_sync_now<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<(), String> {
    {
        let db_state: tauri::State<'_, DatabaseStore> = app.state();
        let app_state: tauri::State<'_, crate::state::AppStateStore> =
            app.state();
        crate::workspaces_sync::reconcile_from_state(db_state.inner(), app_state.inner())?;
    }
    crate::workspaces_sync::try_sync_with_app(&app).await
}

#[derive(Debug, Clone, Serialize)]
pub struct OpenOnHostOutcome {
    pub workspace_id: String,
    pub remote_cwd: String,
    pub message: String,
}

pub(crate) fn resolve_open_on_host_cwd(
    origin_path: Option<&str>,
    project_path: Option<&str>,
    title: &str,
    project_uid: Option<&str>,
    git_branch: Option<&str>,
    default_branch: Option<&str>,
) -> String {
    if let Some(p) = origin_path.map(str::trim).filter(|p| !p.is_empty()) {
        return p.to_string();
    }
    let project_name = project_path
        .and_then(|p| std::path::Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or(title);
    let branch = git_branch
        .or(default_branch)
        .filter(|b| !b.is_empty())
        .unwrap_or("main");
    // Use `workspace_paths` (cross-platform) rather than the `ssh`
    // re-export — `crate::ssh` is `#[cfg(unix)]`-gated and this command
    // module compiles on Windows too.
    crate::workspace_paths::conventional_remote_path_keyed(project_uid, project_name, branch)
        .to_string_lossy()
        .to_string()
}

#[tauri::command]
pub async fn workspace_open_on_host<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    sync_row_id: i64,
) -> Result<OpenOnHostOutcome, String> {
    let _guard = acquire_adopt_lock(&format!("open-on-host:{sync_row_id}")).await;

    let db: State<'_, DatabaseStore> = app.state();
    let app_state: State<'_, crate::state::AppStateStore> = app.state();

    let row = db
        .list_workspaces_sync_for_sync()
        .into_iter()
        .find(|r| r.id == sync_row_id)
        .ok_or_else(|| format!("Synced workspace not found: row {sync_row_id}"))?;

    let host_server_id = row.host_server_id.as_deref().ok_or_else(|| {
        "open_on_host_unsupported: This workspace isn't backed by a configured \
         host — it lives only on another device. Pull it to this device instead."
            .to_string()
    })?;

    let local_host = db
        .list_hosts()
        .into_iter()
        .find(|h| h.server_id.as_deref() == Some(host_server_id))
        .ok_or_else(|| {
            format!(
                "host_not_configured: The host this workspace lives on \
                 (host_server_id={host_server_id}) is not configured on this \
                 device. Add it in Settings → Connections → Devices, then try again."
            )
        })?;

    let remote_cwd = resolve_open_on_host_cwd(
        row.origin_path.as_deref(),
        row.project_path.as_deref(),
        row.title.as_str(),
        row.project_uid.as_deref(),
        row.git_branch.as_deref(),
        row.default_branch.as_deref(),
    );

    {
        let snapshot = app_state.snapshot();
        if let Some(existing) = snapshot.workspaces.iter().find(|w| {
            w.attach_only
                && w.host_id == Some(local_host.id)
                && w.remote_cwd.as_deref() == Some(remote_cwd.as_str())
        }) {
            let existing_id = existing.workspace_id.0.clone();
            app_state.activate_workspace(&existing_id);
            crate::state::emit_app_state(&app);
            return Ok(OpenOnHostOutcome {
                workspace_id: existing_id,
                remote_cwd,
                message: format!("Already open on {}.", local_host.name),
            });
        }
    }

    let workspace_id = app_state.create_remote_attach_workspace(
        row.title.clone(),
        local_host.id,
        remote_cwd.clone(),
        row.git_branch.clone(),
        row.project_path.clone(),
        row.project_uid.clone(),
        row.workspace_kind.clone(),
    );
    app_state.activate_workspace(&workspace_id.0);
    crate::state::emit_app_state(&app);

    Ok(OpenOnHostOutcome {
        workspace_id: workspace_id.0,
        remote_cwd,
        message: format!("Opened on {} — running in place on the host.", local_host.name),
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct AdoptionPreview {
    pub can_host_adopt: bool,
    pub can_clone_adopt: bool,
    pub host_configured: bool,
    pub host_label: Option<String>,
    pub project_already_cloned_at: Option<String>,
    pub suggested_path: String,
    pub is_path_in_use: bool,
    pub already_adopted_workspace_id: Option<String>,
    pub same_branch_project_exists_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AdoptOutcome {
    pub workspace_id: String,
    pub worktree_path: String,
    pub message: String,
}

#[tauri::command]
pub fn workspaces_adoption_preview<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    server_id: String,
) -> Result<AdoptionPreview, String> {
    let db: tauri::State<'_, DatabaseStore> = app.state();
    let app_state: tauri::State<'_, crate::state::AppStateStore> =
        app.state();

    let row = db
        .list_workspaces_sync_for_sync()
        .into_iter()
        .find(|r| r.server_id.as_deref() == Some(server_id.as_str()))
        .ok_or_else(|| format!("Synced workspace not found: {server_id}"))?;

    let (host_configured, host_label, local_host_id) = match row
        .host_server_id
        .as_deref()
    {
        Some(hsid) => {
            let local_host = db
                .list_hosts()
                .into_iter()
                .find(|h| h.server_id.as_deref() == Some(hsid));
            match local_host {
                Some(h) => (true, Some(h.name.clone()), Some(h.id)),
                None => (false, None, None),
            }
        }
        None => (false, None, None),
    };

    let can_clone_adopt = row.project_remote.is_some();

    let project_name = row
        .project_path
        .as_deref()
        .and_then(|p| std::path::Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or(row.title.as_str());
    let branch = row.git_branch.as_deref().unwrap_or("main");
    let suggested_path = match row.workspace_kind.as_deref() {
        Some("main") => adopt_root_landing(row.project_uid.as_deref(), project_name),
        Some("worktree") => adopt_worktree_landing_via_repo(
            row.project_uid.as_deref(),
            project_name,
            branch,
        ),
        _ => adopt_worktree_landing(row.project_uid.as_deref(), project_name, branch),
    };

    let snapshot = app_state.snapshot();
    let is_path_in_use = snapshot.workspaces.iter().any(|w| {
        let p = w.worktree_path.as_deref().unwrap_or(w.cwd.as_str());
        p == suggested_path.as_str()
            && row
                .workspace_id
                .as_deref()
                .map_or(true, |adopted| w.workspace_id.0 != adopted)
    });

    let live_workspace_ids: std::collections::HashSet<String> = snapshot
        .workspaces
        .iter()
        .map(|w| w.workspace_id.0.clone())
        .collect();

    let already_adopted_workspace_id = row.workspace_id.clone();

    // Cross-machine same-branch-same-project guard. The dialog uses
    // this to disable Pull and point the user at the existing local
    // workspace instead of silently creating a parallel copy of work
    // they're already doing on this device.
    //
    // We identify "same project" by the project_path basename (the
    // closest cross-machine identity we have without git remote URL
    // round-tripping — both devices may store the repo at different
    // absolute paths). "Same branch" is straightforward via
    // git_branch.
    //
    // Skip when the previewed row is itself the local one (already
    // adopted) — that's the `already_adopted_workspace_id` short-
    // circuit's job, not this guard's.
    let same_branch_project_exists_at = detect_same_branch_project_conflict(
        &db,
        &row,
        &live_workspace_ids,
    );

    Ok(AdoptionPreview {
        can_host_adopt: host_configured && local_host_id.is_some(),
        can_clone_adopt,
        host_configured,
        host_label,
        project_already_cloned_at: None,
        suggested_path,
        is_path_in_use,
        already_adopted_workspace_id,
        same_branch_project_exists_at,
    })
}

fn detect_same_branch_project_conflict(
    db: &DatabaseStore,
    previewed: &WorkspaceSyncRecord,
    live_workspace_ids: &std::collections::HashSet<String>,
) -> Option<String> {
    let previewed_branch = previewed.git_branch.as_deref()?;
    let previewed_basename = previewed
        .project_path
        .as_deref()
        .and_then(|p| std::path::Path::new(p).file_name())
        .and_then(|n| n.to_str());
    if previewed.project_uid.is_none() && previewed_basename.is_none() {
        return None;
    }

    for r in db.list_workspaces_sync() {
        let Some(local_wid) = r.workspace_id.as_deref() else {
            continue;
        };
        if !live_workspace_ids.contains(local_wid) {
            continue;
        }
        if previewed.workspace_id.as_deref() == Some(local_wid) {
            continue;
        }
        // Branch must match in all cases.
        if r.git_branch.as_deref() != Some(previewed_branch) {
            continue;
        }
        let same_project = match (previewed.project_uid.as_deref(), r.project_uid.as_deref()) {
            (Some(a), Some(b)) => a == b,
            _ => {
                let local_basename = r
                    .project_path
                    .as_deref()
                    .and_then(|p| std::path::Path::new(p).file_name())
                    .and_then(|n| n.to_str());
                previewed_basename.is_some() && local_basename == previewed_basename
            }
        };
        if !same_project {
            continue;
        }
        return Some(local_wid.to_string());
    }
    None
}

/// Adopt a sibling-device workspace into this device via the
/// host-backed rsync path.
///
/// Flow:
///   1. Look up the sync row by `server_id`.
///   2. Idempotency: if the row already has a local `workspace_id`,
///      return early with that id (no work to do; the user clicked
///      Pull on something already adopted).
///   3. Resolve `host_server_id` → local `hosts.id`. Fail with a
///      structured error if the host isn't on this device.
///   4. Compute the canonical local worktree path.
///   5. Bail if the path conflicts with a different workspace.
///   6. Create the local workspace shell with host_id pre-set
///      (`create_synced_workspace_shell`).
///   7. Link the sync row to the new local id
///      (`link_workspace_sync_to_local`).
///   8. Drive `workspace_pull_back_impl` — the exact same machinery
///      a manual pull-back uses. This rsyncs the remote worktree to
///      the local path, clears `host_id` on success, tears down the
///      SSH tunnel, respawns any PTY sessions locally.
///   9. Trigger a reconcile + sync push so the server learns the
///      workspace is now also on this device (and `host_server_id`
///      goes back to null because pull-back cleared it).
///
/// On pull-back failure the local shell is left in place with
/// `host_id` still set. The overview will render it under the host
/// bucket with the spinner and the user can retry via the regular
/// "Pull back to this device" action — the recovery path is the
/// same as a failed manual pull.
#[tauri::command]
pub async fn workspaces_adopt_synced<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    server_id: String,
) -> Result<AdoptOutcome, String> {
    let _adopt_guard = acquire_adopt_lock(&server_id).await;

    // A `worktree` row can't be pulled as a standalone directory: its
    // `.git` is a gitfile pointing at a parent repo that doesn't exist
    // on this device, so a bare rsync of the worktree dir lands with
    // broken git. Adopt the PARENT repo (rsync incl. `.git`) and
    // recreate the linked worktree locally instead. `main`/standard
    // rows fall through to the single-dir pull below.
    let is_worktree = {
        let db: tauri::State<'_, DatabaseStore> = app.state();
        db.list_workspaces_sync_for_sync()
            .into_iter()
            .find(|r| r.server_id.as_deref() == Some(server_id.as_str()))
            .and_then(|r| r.workspace_kind)
            .as_deref()
            == Some("worktree")
    };
    if is_worktree {
        return adopt_worktree_via_repo_rsync(app, server_id).await;
    }

    let (workspace_id, worktree_path, adopted_project_uid, adopted_kind, is_root) = {
        let db: tauri::State<'_, DatabaseStore> = app.state();
        let app_state: tauri::State<'_, crate::state::AppStateStore> =
            app.state();

        let row = db
            .list_workspaces_sync_for_sync()
            .into_iter()
            .find(|r| r.server_id.as_deref() == Some(server_id.as_str()))
            .ok_or_else(|| format!("Synced workspace not found: {server_id}"))?;

        if let Some(existing) = row.workspace_id.as_deref() {
            let snapshot = app_state.snapshot();
            if snapshot
                .workspaces
                .iter()
                .any(|w| w.workspace_id.0 == existing)
            {
                let worktree = snapshot
                    .workspaces
                    .iter()
                    .find(|w| w.workspace_id.0 == existing)
                    .and_then(|w| w.worktree_path.clone().or_else(|| Some(w.cwd.clone())))
                    .unwrap_or_default();
                return Ok(AdoptOutcome {
                    workspace_id: existing.to_string(),
                    worktree_path: worktree,
                    message: "Workspace already adopted on this device.".into(),
                });
            }
        }

        let host_server_id = row.host_server_id.as_deref().ok_or_else(|| {
            "This workspace has no host; clone-based adoption is not \
             implemented yet (Phase 3 of the workspaces-sync rollout)."
                .to_string()
        })?;
        let local_host = db
            .list_hosts()
            .into_iter()
            .find(|h| h.server_id.as_deref() == Some(host_server_id))
            .ok_or_else(|| {
                format!(
                    "host_not_configured: The host this workspace lives on \
                     (host_server_id={host_server_id}) is not configured on \
                     this device yet. Add it in Settings → Connections → Devices."
                )
            })?;

        // A `main` row is the repo ROOT. Land it at
        // `~/.codemux/projects/<repo>` — a genuine root that classifies
        // as protected — instead of in the worktrees tree, where a root
        // checkout gets mistaken for a disposable worktree (the
        // divergent-copy bug). Null/legacy rows keep the conventional
        // worktree landing for backward-compat. NOTE: the rsync SOURCE on
        // the host is resolved independently inside
        // `workspace_pull_back_impl` (from `origin_path` / the
        // conventional path), so only the LOCAL landing + classification
        // change here.
        let is_root = row.workspace_kind.as_deref() == Some("main");
        let project_name = row
            .project_path
            .as_deref()
            .and_then(|p| std::path::Path::new(p).file_name())
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(row.title.as_str());
        let branch = row.git_branch.as_deref().unwrap_or("main");
        let worktree_path = if is_root {
            adopt_root_landing(row.project_uid.as_deref(), project_name)
        } else {
            adopt_worktree_landing(row.project_uid.as_deref(), project_name, branch)
        };

        let snapshot = app_state.snapshot();
        let collision = snapshot.workspaces.iter().any(|w| {
            let p = w.worktree_path.as_deref().unwrap_or(w.cwd.as_str());
            p == worktree_path.as_str()
        });
        if collision {
            return Err(format!(
                "path_in_use: A different workspace is already using \
                 {worktree_path}. Close it first or choose another path."
            ));
        }

        let workspace_id = if is_root {
            app_state.create_synced_root_shell(
                row.title.clone(),
                local_host.id,
                worktree_path.clone(),
                row.git_branch.clone(),
            )
        } else {
            app_state.create_synced_workspace_shell(
                row.title.clone(),
                local_host.id,
                row.project_path.clone(),
                worktree_path.clone(),
                row.git_branch.clone(),
            )
        };
        let workspace_id_str = workspace_id.0.clone();

        db.link_workspace_sync_to_local(&server_id, &workspace_id_str)?;

        (
            workspace_id_str,
            worktree_path,
            row.project_uid.clone(),
            row.workspace_kind.clone(),
            is_root,
        )
    };

    let pull_outcome = crate::commands::hosts::workspace_pull_back_impl(
        app.clone(),
        workspace_id.clone(),
    )
    .await?;

    // CRITICAL: `workspace_pull_back_impl` reports rsync/SSH failure as
    // `Ok(WorkspacePullOutcome { ok: false, .. })`, NOT `Err`. The `?`
    // above only unwraps the OUTER Result, so a failed pull would
    // otherwise fall straight through to the success `Ok(AdoptOutcome)`
    // below — the user sees a "Pulled!" toast while an empty/broken
    // shell sits linked with `host_id` still set, and the idempotency
    // guard at the top then refuses every retry ("already adopted").
    // Roll the optimistic shell + link back so the row reverts to a
    // re-pullable sibling and surface the failure as a real error.
    if !pull_outcome.ok {
        {
            let app_state: tauri::State<'_, crate::state::AppStateStore> =
                app.state();
            let db: tauri::State<'_, DatabaseStore> = app.state();
            if let Ok(close_result) = app_state.close_workspace(&workspace_id) {
                crate::commands::workspace::reap_agent_browser_sessions(
                    &app,
                    close_result.removed_agent_browser_sessions,
                );
            }
            let _ = db.unlink_workspace_sync_from_local(&server_id);
        }
        crate::state::emit_app_state(&app);
        return Err(pull_outcome.message);
    }

    {
        let app_state: tauri::State<'_, crate::state::AppStateStore> =
            app.state();
        app_state.set_workspace_project_identity(
            &workspace_id,
            adopted_project_uid,
            adopted_kind,
        );
    }

    if is_root {
        let landing_for_check = worktree_path.clone();
        let protected = tokio::task::spawn_blocking(move || {
            let p = std::path::Path::new(&landing_for_check);
            // An rsync-pulled root may have copied an arbitrary checked-out
            // branch (and a clone leaves `origin/HEAD` unset until we ask).
            // Populate `origin/HEAD` (no-op for local-only repos) and land the
            // root on its default branch, then classify against the repo's
            // ACTUAL on-disk branch rather than the synced `git_branch`, which
            // is frequently NULL for a root checkout the agent never named.
            // Without this, a NULL synced branch made `is_protected_repo_root`
            // fail-open to "deletable" — the "fake main" the user saw.
            let _ = crate::git::ensure_origin_head(p);
            let local_branch = crate::git::checkout_default_branch(p).ok().flatten();
            crate::git::is_protected_repo_root(p, local_branch.as_deref())
        })
        .await
        .unwrap_or(false);
        let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
        app_state.set_workspace_protected(&workspace_id, protected);
    }

    crate::state::schedule_emit_app_state(&app);

    if let Err(e) = crate::workspaces_sync::try_sync_with_app(&app).await {
        eprintln!(
            "[workspaces-sync] post-adopt sync failed (will retry on next \
             background tick): {e}"
        );
    }

    Ok(AdoptOutcome {
        workspace_id,
        worktree_path,
        message: pull_outcome.message,
    })
}

#[cfg(unix)]
fn prepare_repo_adopt_landing(
    ssh_target: &str,
    remote_repo_path: &str,
    local_project_path: &std::path::Path,
) -> Result<(), String> {
    if !crate::ssh::push::is_transfer_safe_remote_path(remote_repo_path) {
        return Err(format!(
            "rsync failed: {}",
            crate::ssh::push::unsafe_remote_path_reason(remote_repo_path)
        ));
    }
    crate::ssh::push::rsync_ssh_target(ssh_target)
        .map_err(|reason| format!("rsync failed: {reason}"))?;
    std::fs::create_dir_all(local_project_path).map_err(|e| {
        format!(
            "could not create local project dir {}: {e}",
            local_project_path.display()
        )
    })
}

/// Adopt a `worktree` row by materialising its PARENT repo locally and
/// recreating the linked worktree — the "whole-repo + recreate" model.
///
/// Why not just rsync the worktree dir: a worktree's `.git` is a gitfile
/// pointing at `<parent>/.git/worktrees/<name>`, a path that only exists
/// on the originating host. Copied alone it's a broken repo. And the
/// parent may be a **local-only** repo (no remote), so we can't clone it
/// — rsync is the only way to get the objects + branch refs.
///
/// Flow (mirrors `workspaces_adopt_via_clone`, but the source is an SSH
/// host path instead of a git remote URL):
///   1. Resolve the row + host; idempotent short-circuit if already adopted.
///   2. rsync the parent repo (incl. `.git`) from `project_path` on the
///      host into `~/.codemux/projects/<repo>` — skipped if a local repo
///      is already there (adopting a second worktree of the same project).
///   3. `git worktree prune` (drops the host's stale worktree entries),
///      then `git worktree add` for the branch into the canonical
///      `~/.codemux/worktrees/<repo>/<branch>` path.
///   4. Register a local workspace pointing at the recreated worktree and
///      link the sync row.
async fn adopt_worktree_via_repo_rsync<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    server_id: String,
) -> Result<AdoptOutcome, String> {
    let (
        host,
        remote_repo_path,
        local_project_path,
        branch,
        title,
        adopted_project_uid,
        adopted_kind,
    ) = {
        let db: tauri::State<'_, DatabaseStore> = app.state();
        let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();

        let row = db
            .list_workspaces_sync_for_sync()
            .into_iter()
            .find(|r| r.server_id.as_deref() == Some(server_id.as_str()))
            .ok_or_else(|| format!("Synced workspace not found: {server_id}"))?;

        if let Some(existing) = row.workspace_id.as_deref() {
            let snapshot = app_state.snapshot();
            if let Some(w) = snapshot
                .workspaces
                .iter()
                .find(|w| w.workspace_id.0 == existing)
            {
                let worktree = w
                    .worktree_path
                    .clone()
                    .unwrap_or_else(|| w.cwd.clone());
                return Ok(AdoptOutcome {
                    workspace_id: existing.to_string(),
                    worktree_path: worktree,
                    message: "Workspace already adopted on this device.".into(),
                });
            }
        }

        let host_server_id = row.host_server_id.as_deref().ok_or_else(|| {
            "This workspace has no host; clone-based adoption is not \
             implemented yet (Phase 3 of the workspaces-sync rollout)."
                .to_string()
        })?;
        let local_host = db
            .list_hosts()
            .into_iter()
            .find(|h| h.server_id.as_deref() == Some(host_server_id))
            .ok_or_else(|| {
                format!(
                    "host_not_configured: The host this workspace lives on \
                     (host_server_id={host_server_id}) is not configured on \
                     this device yet. Add it in Settings → Connections → Devices."
                )
            })?;

        let remote_repo_path = row.project_path.clone().ok_or_else(|| {
            "no_parent_repo: this worktree has no recorded parent repo path \
             on the host, so it can't be reconstructed. Re-poll the host or \
             adopt its main checkout first."
                .to_string()
        })?;
        let project_name = std::path::Path::new(&remote_repo_path)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| row.title.clone());
        let branch = row.git_branch.clone().unwrap_or_else(|| "main".to_string());
        let local_project_path = std::path::PathBuf::from(adopt_root_landing(
            row.project_uid.as_deref(),
            &project_name,
        ));

        (
            local_host,
            remote_repo_path,
            local_project_path,
            branch,
            row.title.clone(),
            row.project_uid.clone(),
            row.workspace_kind.clone(),
        )
    };

    #[cfg(unix)]
    {
        let landing = adopt_landing_guard().await;
        let already_local = local_project_path.join(".git").exists();
        let created_here = !local_project_path.exists();
        if !already_local {
            prepare_repo_adopt_landing(&host.ssh_target, &remote_repo_path, &local_project_path)?;
            let opts = crate::ssh::PullOptions::new(
                &host.ssh_target,
                &remote_repo_path,
                &local_project_path,
            );
            match crate::ssh::pull_workspace_back(opts).await {
                crate::ssh::PullResult::Pulled { .. } => {}
                crate::ssh::PullResult::RemoteNotFound { path } => {
                    if created_here {
                        let _ = std::fs::remove_dir_all(&local_project_path);
                    }
                    return Err(format!(
                        "Remote repo not found at {path}. The host may have been \
                         wiped or the project moved."
                    ));
                }
                crate::ssh::PullResult::RsyncFailed { reason } => {
                    return Err(format!("rsync failed: {reason}"));
                }
                crate::ssh::PullResult::HostUnreachable { reason } => {
                    return Err(format!("Host unreachable: {reason}"));
                }
            }
        }

        let opening = crate::worktree_cleanup::opening_guard().await;
        let repo_for_blocking = local_project_path.clone();
        let branch_for_blocking = branch.clone();
        let worktree_actual_path = tokio::task::spawn_blocking(move || {
            crate::git::git_recreate_worktree_for_adopted_repo(
                &repo_for_blocking,
                &branch_for_blocking,
            )
        })
        .await
        .map_err(|e| format!("worktree recreate join failed: {e}"))??;

        let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
        let db: tauri::State<'_, DatabaseStore> = app.state();
        let local_project_str = local_project_path.to_string_lossy().to_string();
        let workspace_id = app_state.create_synced_workspace_shell(
            title,
            host.id,
            Some(local_project_str.clone()),
            worktree_actual_path.clone(),
            Some(branch.clone()),
        );
        if let Err(e) = app_state
            .set_workspace_host_id(&workspace_id.0, None)
            .and_then(|_| {
                db.link_workspace_sync_to_local(&server_id, &workspace_id.0)
            })
        {
            if let Ok(close_result) = app_state.close_workspace(&workspace_id.0) {
                crate::commands::workspace::reap_agent_browser_sessions(
                    &app,
                    close_result.removed_agent_browser_sessions,
                );
            }
            drop(app_state);
            drop(db);
            crate::state::emit_app_state(&app);
            return Err(e);
        }
        app_state.set_workspace_project_identity(
            &workspace_id.0,
            adopted_project_uid,
            adopted_kind,
        );
        drop(app_state);
        drop(db);
        drop(opening);
        drop(landing);

        if let Err(e) = crate::workspaces_sync::try_sync_with_app(&app).await {
            eprintln!(
                "[workspaces-sync] post-adopt (worktree) sync failed (will retry): {e}"
            );
        }
        crate::state::emit_app_state(&app);

        Ok(AdoptOutcome {
            workspace_id: workspace_id.0,
            worktree_path: worktree_actual_path,
            message: format!(
                "Adopted worktree: synced repo to {local_project_str} and \
                 recreated the '{branch}' worktree."
            ),
        })
    }
    #[cfg(not(unix))]
    {
        let _ = (
            host,
            remote_repo_path,
            local_project_path,
            branch,
            title,
            adopted_project_uid,
            adopted_kind,
        );
        Err("SSH transport is Unix-only for now.".into())
    }
}

#[tauri::command]
pub async fn workspaces_adopt_via_clone<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    server_id: String,
) -> Result<AdoptOutcome, String> {
    let _adopt_guard = acquire_adopt_lock(&server_id).await;

    let (project_remote, project_path, worktree_path, branch, title) = {
        let db: tauri::State<'_, DatabaseStore> = app.state();
        let app_state: tauri::State<'_, crate::state::AppStateStore> =
            app.state();

        let row = db
            .list_workspaces_sync_for_sync()
            .into_iter()
            .find(|r| r.server_id.as_deref() == Some(server_id.as_str()))
            .ok_or_else(|| format!("Synced workspace not found: {server_id}"))?;

        if row.workspace_id.is_some() {
            return Err(format!(
                "This workspace is already adopted on this device as {}",
                row.workspace_id.unwrap()
            ));
        }

        let project_remote = row.project_remote.as_deref().ok_or_else(|| {
            "no_project_remote: this workspace has no git remote URL \
             recorded, so it can't be cloned. Open the device it \
             lives on and push it to a shared device first."
                .to_string()
        })?;

        let project_name = row
            .project_path
            .as_deref()
            .and_then(|p| std::path::Path::new(p).file_name())
            .and_then(|n| n.to_str())
            .map(|s| s.to_string())
            .or_else(|| extract_project_name_from_remote(project_remote))
            .unwrap_or_else(|| "workspace".to_string());

        let branch = row
            .git_branch
            .clone()
            .unwrap_or_else(|| "main".to_string());

        let project_path = std::path::PathBuf::from(adopt_root_landing(
            row.project_uid.as_deref(),
            &project_name,
        ));
        let project_basename = project_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(project_name.as_str());
        let worktree_path = crate::workspace_paths::expand_tilde(
            &crate::workspace_paths::conventional_remote_path(project_basename, &branch),
        );

        let snapshot = app_state.snapshot();
        let collision = snapshot.workspaces.iter().any(|w| {
            let p = w.worktree_path.as_deref().unwrap_or(w.cwd.as_str());
            p == worktree_path.to_string_lossy().as_ref()
        });
        if collision {
            return Err(format!(
                "path_in_use: A different workspace is already using \
                 {}.",
                worktree_path.display()
            ));
        }

        (
            project_remote.to_string(),
            project_path,
            worktree_path,
            branch,
            row.title.clone(),
        )
    };

    let project_path_str = project_path.to_string_lossy().to_string();
    let worktree_path_str = worktree_path.to_string_lossy().to_string();
    let (worktree_actual_path, landing) =
        clone_adopt_worktree(project_remote, project_path.clone(), branch.clone()).await?;

    let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
    let workspace_id = app_state.create_synced_workspace_shell(
        title,
        0,
        Some(project_path_str.clone()),
        worktree_actual_path.clone(),
        Some(branch.clone()),
    );
    app_state.set_workspace_host_id(&workspace_id.0, None)?;

    // Stamp project identity from the freshly-cloned repo. Clone-adopt
    // mints a NEW server_id (it doesn't link the sibling row), so the
    // identity must be (re)derived locally — and because the clone has
    // the same canonical git remote as its siblings, the deterministic
    // UUIDv5 matches, so this independent copy still GROUPS/converges
    // with them in the overview instead of rendering as a stray project
    // (and being re-adopted as a duplicate). Recomputing from the local
    // checkout mirrors every other create path.
    app_state.set_workspace_project_root(&workspace_id.0, project_path_str.clone());
    drop(landing);

    crate::state::schedule_emit_app_state(&app);

    if let Err(e) = crate::workspaces_sync::try_sync_with_app(&app).await {
        eprintln!(
            "[workspaces-sync] post-clone-adopt sync failed (will retry): {e}"
        );
    }

    Ok(AdoptOutcome {
        workspace_id: workspace_id.0,
        worktree_path: worktree_actual_path,
        message: format!(
            "Cloned to {} and added worktree at {}",
            project_path_str, worktree_path_str
        ),
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectAdoptFailure {
    pub server_id: String,
    pub title: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectAdoptOutcome {
    pub adopted: Vec<AdoptOutcome>,
    pub failures: Vec<ProjectAdoptFailure>,
    pub message: String,
}

/// Pull an entire project — its repo ROOT first, then every worktree — in a
/// single action. This is the "project-first" model: instead of pulling a
/// lone worktree that lands as a deletable "<branch>" copy, we materialise
/// the protected repo root at `~/.codemux/projects/<repo>` and recreate each
/// worktree as a real linked worktree hanging off it.
///
/// Ordering matters: the root MUST land before the worktrees so the shared
/// object store + branch refs exist for each `git worktree add`. We compose
/// the existing, individually-tested per-row commands rather than
/// re-implementing their rsync/clone/worktree logic:
/// - the `kind == "main"` row → `workspaces_adopt_synced` (lands a protected
///   root at `projects/<repo>`),
/// - each worktree row → `workspaces_adopt_synced` (routes to
///   `adopt_worktree_via_repo_rsync`, which reuses the now-present
///   `projects/<repo>` repo and just `git worktree add`s the branch).
///
/// If the project has no `main` row (a legacy registry where the root was
/// never registered), the first worktree adopt rsyncs the parent repo itself,
/// so the pull still succeeds — just without a standalone protected-root
/// shell. Worktree failures are collected; a root failure aborts (nothing can
/// attach to a missing root).
#[tauri::command]
pub async fn workspaces_adopt_project<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    project_uid: String,
) -> Result<ProjectAdoptOutcome, String> {
    let (root_server_id, worktree_server_ids) = {
        let db: tauri::State<'_, DatabaseStore> = app.state();
        let rows: Vec<WorkspaceSyncRecord> = db
            .list_workspaces_sync()
            .into_iter()
            .filter(|r| r.project_uid.as_deref() == Some(project_uid.as_str()))
            .filter(|r| r.workspace_id.is_none() && r.server_id.is_some())
            .collect();
        if rows.is_empty() {
            return Err(format!(
                "No un-adopted workspaces found for project {project_uid}. They \
                 may already be on this device."
            ));
        }
        let root_server_id = rows
            .iter()
            .find(|r| r.workspace_kind.as_deref() == Some("main"))
            .and_then(|r| r.server_id.clone());
        let worktree_server_ids: Vec<(String, String)> = rows
            .iter()
            .filter(|r| r.workspace_kind.as_deref() != Some("main"))
            .filter_map(|r| r.server_id.clone().map(|sid| (sid, r.title.clone())))
            .collect();
        (root_server_id, worktree_server_ids)
    };

    let mut adopted: Vec<AdoptOutcome> = Vec::new();
    let mut failures: Vec<ProjectAdoptFailure> = Vec::new();

    if let Some(sid) = root_server_id {
        let outcome = workspaces_adopt_synced(app.clone(), sid).await?;
        adopted.push(outcome);
    }

    for (sid, title) in worktree_server_ids {
        match workspaces_adopt_synced(app.clone(), sid.clone()).await {
            Ok(o) => adopted.push(o),
            Err(e) => failures.push(ProjectAdoptFailure {
                server_id: sid,
                title,
                error: e,
            }),
        }
    }

    let message = if failures.is_empty() {
        format!("Pulled {} workspace(s) for this project.", adopted.len())
    } else {
        format!(
            "Pulled {} workspace(s); {} worktree(s) failed.",
            adopted.len(),
            failures.len()
        )
    };
    Ok(ProjectAdoptOutcome {
        adopted,
        failures,
        message,
    })
}

#[tauri::command]
pub async fn workspaces_reconcile_copy<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    workspace_id: String,
) -> Result<String, String> {
    let path = {
        let app_state: tauri::State<'_, crate::state::AppStateStore> = app.state();
        app_state
            .snapshot()
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .map(|w| w.worktree_path.clone().unwrap_or_else(|| w.cwd.clone()))
            .ok_or_else(|| format!("Workspace not found: {workspace_id}"))?
    };

    tokio::task::spawn_blocking(move || {
        let p = std::path::Path::new(&path);
        if !crate::git::is_divergent_copy(p) {
            return Err(
                "This workspace isn't a standalone copy — nothing to reconcile.".to_string(),
            );
        }
        if let Some(reason) = crate::git::reconcile_copy_blocker(p) {
            return Err(format!("Can't reconcile yet: {reason}."));
        }
        super::workspace::detach_reconciled_copy(&app, &workspace_id)
    })
    .await
    .map_err(|e| format!("reconcile copy task failed: {e}"))??;

    Ok("Closed the standalone copy (files kept on disk). Use \"Pull project\" \
        to materialize a proper repo root."
        .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::DatabaseStore;
    use serial_test::serial;

    #[cfg(unix)]
    #[tokio::test]
    async fn reconcile_copy_closes_guarded_terminal_and_keeps_checkout() {
        use crate::database::daemon_closes::{DaemonWorkspaceRoute, PendingDaemonClose};
        use crate::pty_daemon::{self, manifest::read_manifest};
        use crate::state::{AppStateStore, WorkspacePresetLayout};
        use crate::terminal::PtyState;
        use std::time::Duration;

        const TEST: &str = "commands::workspaces_sync::tests::reconcile_copy_closes_guarded_terminal_and_keeps_checkout";
        if crate::test_isolation::isolated(TEST) {
            return;
        }

        let root = crate::test_isolation::isolated_root().unwrap();
        let copy = dirs::home_dir().unwrap().join(".codemux/worktrees/copy/main");
        std::fs::create_dir_all(&copy).unwrap();
        std::fs::write(copy.join("README.md"), "keep this file\n").unwrap();
        let commands: &[&[&str]] = &[
            &["init", "--quiet"],
            &["add", "."],
            &["commit", "--quiet", "-m", "fixture"],
        ];
        for &args in commands {
            let output = std::process::Command::new("git")
                .current_dir(&copy)
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        }

        let layout = AppStateStore::default();
        let workspace_id = layout
            .create_workspace_with_layout(copy.clone(), WorkspacePresetLayout::Single).0;
        let copy_path = copy.to_str().unwrap().to_owned();
        layout.set_workspace_worktree(&workspace_id, copy_path.clone(), "Standalone copy".into());
        let plan = layout.pty_hydration_plan_for_workspace(&workspace_id).unwrap();
        let session_id = plan.sessions[0].session_id.clone();
        let shell_id = uuid::Uuid::new_v4();
        let ownership = PendingDaemonClose {
            route: DaemonWorkspaceRoute {
                workspace_id: workspace_id.clone(),
                host_id: None,
                ssh_target: None,
            },
            session_id: session_id.clone(),
            shell_id,
        };
        let db = DatabaseStore::test_file(&root.join("reconcile-copy.sqlite"));
        db.set_project_scripts(&copy.to_string_lossy(), &crate::database::ProjectScripts {
            teardown: vec!["touch teardown-ran".into()],
            ..Default::default()
        }).unwrap();
        std::fs::write(root.join("layout.json"), b"invalid layout").unwrap();
        assert!(crate::state::load_persisted_state_checked().unwrap().is_none());
        assert!(crate::state::layout_recovery_pending());
        crate::workspaces_sync::reconcile_from_state(&db, &layout).unwrap();
        let row = db.list_workspaces_sync().into_iter()
            .find(|row| row.workspace_id.as_deref() == Some(&workspace_id)).unwrap();
        db.mark_workspace_sync_synced(row.id, Some("cloud-copy")).unwrap();
        db.remember_daemon_shell(&ownership).unwrap();
        let app = tauri::test::mock_app();
        app.manage(layout);
        app.manage(PtyState::default());
        app.manage(db);

        let socket = root.join("reconcile-copy.sock");
        let daemon = tokio::spawn(pty_daemon::server::run(socket.clone()));
        tokio::time::timeout(Duration::from_secs(15), async {
            while !read_manifest().is_some_and(|manifest| manifest.socket_path == socket) {
                assert!(!daemon.is_finished(), "fixture daemon exited before publishing its socket");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let client = pty_daemon::ensure_daemon().await.unwrap();
            client.prepare_owned_spawn(session_id.clone(), shell_id).await.unwrap();
            client.spawn_prepared(
                session_id,
                shell_id,
                workspace_id.clone(),
                vec!["/bin/sleep".into(), "30".into()],
                copy_path,
                vec![],
                24,
                80,
            ).await.unwrap();
            let shells = client.list().await.unwrap();
            assert_eq!(shells.len(), 1);
            assert_eq!(shells[0].shell_id, Some(shell_id));

            workspaces_reconcile_copy(app.handle().clone(), workspace_id.clone()).await.unwrap();
            assert!(app.state::<AppStateStore>().find_workspace(&workspace_id).is_none());
            assert!(copy.join(".git").is_dir());
            assert_eq!(std::fs::read_to_string(copy.join("README.md")).unwrap(), "keep this file\n");
            assert!(!copy.join("teardown-ran").exists());

            let db = app.state::<DatabaseStore>();
            let closed = db.list_workspaces_sync_for_sync().into_iter().find(|r| r.id == row.id).unwrap();
            assert_eq!(closed.server_id.as_deref(), Some("cloud-copy"));
            assert!(closed.deleted_at.is_some());
            assert!(db.daemon_shell_ownership().unwrap().is_empty());
            while !client.list().await.unwrap().is_empty() || !db.pending_daemon_closes().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("Reconcile Copy should close the guarded shell without a relaunch");
        daemon.abort();
    }

    #[test]
    fn resolve_open_on_host_cwd_prefers_origin_path_then_conventional() {
        let cwd = resolve_open_on_host_cwd(
            Some("/var/data/agent-built/svc"),
            Some("/home/me/repo"),
            "svc",
            Some("uid-9"),
            Some("feature/x"),
            None,
        );
        assert_eq!(cwd, "/var/data/agent-built/svc");

        let cwd = resolve_open_on_host_cwd(
            None,
            Some("/home/me/widgets"),
            "ignored-title",
            Some("uid-1"),
            Some("feature/login"),
            Some("main"),
        );
        assert!(cwd.contains("worktrees"), "got {cwd}");
        assert!(cwd.contains("widgets"), "uses project basename; got {cwd}");
        assert!(cwd.ends_with("feature-login"), "got {cwd}");

        let cwd =
            resolve_open_on_host_cwd(Some("  "), Some("/home/me/api"), "api", None, None, None);
        assert!(cwd.contains("api"), "got {cwd}");
        assert!(cwd.ends_with("main"), "default branch when none given; got {cwd}");
    }

    fn live_set(ids: &[&str]) -> std::collections::HashSet<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    fn insert_local(
        db: &DatabaseStore,
        workspace_id: &str,
        project_path: Option<&str>,
        branch: Option<&str>,
    ) {
        db.insert_workspace_sync(
            workspace_id,
            "local-side",
            None,
            project_path,
            None,
            branch,
            None,
            None,
            None,
        )
        .unwrap();
    }

    fn make_remote_row(
        project_path: Option<&str>,
        branch: Option<&str>,
        adopted_as: Option<&str>,
    ) -> WorkspaceSyncRecord {
        WorkspaceSyncRecord {
            id: 0,
            server_id: Some("srv-x".into()),
            workspace_id: adopted_as.map(|s| s.into()),
            title: "remote-side".into(),
            host_server_id: Some("pandora".into()),
            project_path: project_path.map(|s| s.into()),
            project_remote: None,
            git_branch: branch.map(|s| s.into()),
            git_head_sha: None,
            origin_uid: Some("uuid-1".into()),
            project_uid: None,
            workspace_kind: None,
            origin_path: project_path.map(|s| s.into()),
            default_branch: None,
            created_at: "2026-01-01 00:00:00".into(),
            updated_at: "2026-01-01 00:00:00".into(),
            deleted_at: None,
            dirty: false,
        }
    }

    #[test]
    #[serial]
    fn conflict_detection_matches_on_basename_and_branch() {
        let db = DatabaseStore::new_in_memory();
        insert_local(
            &db,
            "workspace-local",
            Some("/home/zeus/projects/my-repo"),
            Some("feature/x"),
        );

        let remote = make_remote_row(
            Some("/home/deus/projects/my-repo"),
            Some("feature/x"),
            None,
        );
        let hit = detect_same_branch_project_conflict(
            &db,
            &remote,
            &live_set(&["workspace-local"]),
        );
        assert_eq!(
            hit.as_deref(),
            Some("workspace-local"),
            "matching basename + matching branch must surface the local workspace id"
        );
    }

    #[test]
    #[serial]
    fn conflict_detection_ignores_non_conflicting_rows() {
        let mine = Some("/home/zeus/projects/my-repo");
        let theirs = Some("/home/deus/projects/my-repo");
        let cases: [(&str, Option<&str>, Option<&str>, WorkspaceSyncRecord, &[&str]); 6] = [
            (
                "orphaned closed workspace",
                mine,
                Some("main"),
                make_remote_row(theirs, Some("main"), None),
                &[],
            ),
            (
                "different branch",
                mine,
                Some("main"),
                make_remote_row(theirs, Some("feature/x"), None),
                &["workspace-local"],
            ),
            (
                "different basename",
                Some("/home/zeus/projects/different-repo"),
                Some("feature/x"),
                make_remote_row(theirs, Some("feature/x"), None),
                &["workspace-local"],
            ),
            (
                "own adopted copy",
                mine,
                Some("feature/x"),
                make_remote_row(theirs, Some("feature/x"), Some("workspace-local")),
                &["workspace-local"],
            ),
            (
                "previewed row lacks branch",
                mine,
                Some("feature/x"),
                make_remote_row(theirs, None, None),
                &["workspace-local"],
            ),
            (
                "previewed row lacks path",
                mine,
                Some("feature/x"),
                make_remote_row(None, Some("feature/x"), None),
                &["workspace-local"],
            ),
        ];
        for (name, local_path, local_branch, remote, live) in cases {
            let db = DatabaseStore::new_in_memory();
            insert_local(&db, "workspace-local", local_path, local_branch);
            assert!(
                detect_same_branch_project_conflict(&db, &remote, &live_set(live)).is_none(),
                "{name} must not flag as a conflict"
            );
        }
    }

    #[test]
    #[serial]
    fn conflict_detection_ignores_sibling_only_rows() {
        let db = DatabaseStore::new_in_memory();
        db.upsert_workspace_sync_from_server(
            "srv-other-sibling",
            "another-sibling",
            Some("other-host"),
            Some("/home/eve/projects/my-repo"),
            None,
            Some("feature/x"),
            None,
            "2026-01-01 00:00:00",
            "2026-01-01 00:00:00",
            None,
            None,
            None,
        )
        .unwrap();
        let remote = make_remote_row(
            Some("/home/deus/projects/my-repo"),
            Some("feature/x"),
            None,
        );
        assert!(detect_same_branch_project_conflict(
            &db,
            &remote,
            &live_set(&["workspace-local"]),
        )
        .is_none());
    }
}

/// Best-effort: extract a project name from a git remote URL when
/// the synced row doesn't carry an explicit `project_path`. Handles
/// the common cases:
///   - https://host/owner/name.git → "name"
///   - git@host:owner/name.git    → "name"
///   - git@host:owner/name        → "name"
/// Returns None if no recognisable basename is present.
fn extract_project_name_from_remote(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches('/');
    let after_slash_or_colon = trimmed
        .rsplit(|c: char| c == '/' || c == ':')
        .next()
        .unwrap_or(trimmed);
    let stripped = after_slash_or_colon
        .strip_suffix(".git")
        .unwrap_or(after_slash_or_colon);
    if stripped.is_empty() {
        None
    } else {
        Some(stripped.to_string())
    }
}

#[cfg(test)]
mod landing_tests {
    use super::{
        adopt_clone_plan, adopt_root_landing, adopt_worktree_landing,
        adopt_worktree_landing_via_repo, choose_landing,
    };
    use std::path::{Path, PathBuf};

    #[cfg(unix)]
    #[test]
    fn rejected_remote_repo_does_not_create_adoption_landing() {
        let tmp = tempfile::tempdir().unwrap();
        let landing = tmp.path().join("project");
        let error = super::prepare_repo_adopt_landing("host", "/srv/project with space", &landing)
            .unwrap_err();
        assert!(error.contains("refusing remote path"), "{error}");
        assert!(!landing.exists());
        let error = super::prepare_repo_adopt_landing("host:", "/srv/project", &landing)
            .unwrap_err();
        assert!(error.contains("refusing SSH target"), "{error}");
        assert!(!landing.exists());
        super::prepare_repo_adopt_landing("host", "/srv/project", &landing).unwrap();
        assert!(landing.is_dir());
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=Test", "-c", "user.email=test@test.com"])
            .args(args)
            .output()
            .expect("git spawn");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn origin_with_feature(root: &Path) -> (PathBuf, PathBuf) {
        let publisher = root.join("publisher");
        std::fs::create_dir_all(&publisher).unwrap();
        git(&publisher, &["init", "--initial-branch=main"]);
        git(&publisher, &["commit", "--allow-empty", "-m", "initial"]);
        git(&publisher, &["branch", "feature"]);
        git(&publisher, &["branch", "other"]);
        let origin = root.join("origin.git");
        git(root, &["clone", "--bare", publisher.to_str().unwrap(), origin.to_str().unwrap()]);
        git(&publisher, &["remote", "add", "origin", origin.to_str().unwrap()]);
        (origin, publisher)
    }

    fn remove_worktree(worktree: &str) {
        let _ = crate::git::git_remove_worktree(Path::new(worktree), None, true);
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn a_failed_clone_adopt_never_removes_a_clone_its_sibling_uses() {
        let tmp = tempfile::tempdir().unwrap();
        let (origin, _publisher) = origin_with_feature(tmp.path());
        let remote = origin.to_string_lossy().to_string();
        let landing = tmp.path().join(format!("adopt-race-{}", std::process::id()));

        let adopt = |branch: &str| {
            let (remote, landing, branch) = (remote.clone(), landing.clone(), branch.to_string());
            async move {
                super::clone_adopt_worktree(remote, landing, branch).await.map(|(path, _)| path)
            }
        };
        let (good, bad) = tokio::join!(adopt("feature"), adopt("no-such-branch"));

        assert!(bad.is_err(), "a branch the remote lacks cannot be adopted");
        let worktree = good.expect("the sibling adopt succeeds");
        assert!(landing.join(".git").exists(), "its clone survives the other's rollback");
        assert_eq!(git(Path::new(&worktree), &["branch", "--show-current"]), "feature");
        remove_worktree(&worktree);
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn a_reused_clone_is_fetched_before_its_second_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let (origin, publisher) = origin_with_feature(tmp.path());
        let remote = origin.to_string_lossy().to_string();
        let landing = tmp.path().join(format!("adopt-fresh-{}", std::process::id()));

        let (first, guards) =
            super::clone_adopt_worktree(remote.clone(), landing.clone(), "other".into())
                .await
                .unwrap();
        drop(guards);

        git(&publisher, &["checkout", "feature"]);
        git(&publisher, &["commit", "--allow-empty", "-m", "later"]);
        git(&publisher, &["push", "origin", "feature"]);
        let tip = git(&publisher, &["rev-parse", "HEAD"]);

        let (second, guards) =
            super::clone_adopt_worktree(remote, landing.clone(), "feature".into()).await.unwrap();
        drop(guards);
        assert_eq!(git(Path::new(&second), &["rev-parse", "HEAD"]), tip);
        remove_worktree(&second);
        remove_worktree(&first);
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn a_landing_holding_another_repository_is_refused_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let (origin, _publisher) = origin_with_feature(tmp.path());
        let other = tmp.path().join("other");
        std::fs::create_dir_all(&other).unwrap();
        let (other_origin, _) = origin_with_feature(&other);
        let landing = tmp.path().join(format!("adopt-other-{}", std::process::id()));
        git(tmp.path(), &["clone", other_origin.to_str().unwrap(), landing.to_str().unwrap()]);

        let err = super::clone_adopt_worktree(
            origin.to_string_lossy().to_string(),
            landing.clone(),
            "feature".into(),
        )
        .await
        .err()
        .expect("another project's clone is not reused");
        assert!(err.starts_with("path_in_use:"), "unexpected error: {err}");
        assert!(landing.join(".git").exists(), "and it is left as it was");
    }

    #[test]
    fn clone_adopt_only_owns_a_landing_dir_it_creates() {
        let tmp = tempfile::tempdir().unwrap();

        assert_eq!(adopt_clone_plan(&tmp.path().join("fresh")), (false, true));

        let cloned = tmp.path().join("cloned");
        std::fs::create_dir_all(cloned.join(".git")).unwrap();
        assert_eq!(adopt_clone_plan(&cloned), (true, false));

        let plain = tmp.path().join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        assert_eq!(adopt_clone_plan(&plain), (false, false));
    }

    #[test]
    fn choose_landing_prefers_uid_keyed_unless_a_legacy_copy_exists() {
        let keyed = PathBuf::from("/home/u/.codemux/projects/api-11111111");
        let legacy = PathBuf::from("/home/u/.codemux/projects/api");
        assert_eq!(choose_landing(keyed.clone(), legacy.clone(), false), keyed);
        assert_eq!(choose_landing(keyed, legacy.clone(), true), legacy);
        for exists in [false, true] {
            assert_eq!(choose_landing(legacy.clone(), legacy.clone(), exists), legacy, "exists={exists}");
        }
    }

    const FIXTURE: &str = "codemux-rekey-fixture-zzq";
    const UID_A: &str = "11111111-2222-3333-4444-555555555555";
    const UID_B: &str = "99999999-8888-7777-6666-555555555555";

    #[test]
    fn landings_disambiguate_same_basename_and_keep_the_legacy_path_without_uid() {
        let a = adopt_worktree_landing(Some(UID_A), FIXTURE, "main");
        assert_ne!(a, adopt_worktree_landing(Some(UID_B), FIXTURE, "main"));
        assert!(a.ends_with(&format!("/worktrees/{FIXTURE}-11111111/main")), "got {a}");
        let a = adopt_root_landing(Some(UID_A), FIXTURE);
        assert_ne!(a, adopt_root_landing(Some(UID_B), FIXTURE));
        assert!(a.ends_with(&format!("/projects/{FIXTURE}-11111111")), "got {a}");

        let w = adopt_worktree_landing(None, FIXTURE, "feature/x");
        assert!(w.ends_with(&format!("/worktrees/{FIXTURE}/feature-x")), "got {w}");
        let r = adopt_root_landing(None, FIXTURE);
        assert!(r.ends_with(&format!("/projects/{FIXTURE}")), "got {r}");
    }

    #[test]
    fn worktree_via_repo_landing_tracks_root_uid() {
        let a = adopt_worktree_landing_via_repo(Some(UID_A), FIXTURE, "main");
        let b = adopt_worktree_landing_via_repo(Some(UID_B), FIXTURE, "main");
        assert_ne!(a, b, "different uids must land in different dirs");
        assert!(
            a.ends_with(&format!("/worktrees/{FIXTURE}-11111111/main")),
            "got {a}"
        );
        let n = adopt_worktree_landing_via_repo(None, FIXTURE, "feature/x");
        assert!(
            n.ends_with(&format!("/worktrees/{FIXTURE}/feature-x")),
            "got {n}"
        );
    }

    #[test]
    fn worktree_via_repo_landing_matches_git_create_worktree_branch_sanitizer() {
        // git_create_worktree only maps the Windows-forbidden set, so a branch
        // like `feat+ui` keeps its `+`. The preview must predict the same dir —
        // conventional_remote_path's sanitize_segment would wrongly map it to
        // `feat-ui`, so the dialog (and its path-in-use check) would point at a
        // directory the workspace never lands in.
        let branch = "feat+ui";
        let landing = adopt_worktree_landing_via_repo(Some(UID_A), FIXTURE, branch);
        let expected_seg = crate::git::sanitize_branch_for_worktree_path(branch);
        assert_eq!(expected_seg, "feat+ui");
        assert!(
            landing.ends_with(&format!("/{expected_seg}")),
            "preview landing must match git_create_worktree's branch dir; got {landing}"
        );
        assert!(!landing.ends_with("/feat-ui"), "got {landing}");
    }
}
