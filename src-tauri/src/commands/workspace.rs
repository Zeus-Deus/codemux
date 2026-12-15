use crate::agent_browser::AgentBrowserManager;
use crate::config::{
    read_theme_colors_or_default,
    workspace_config::{LifecyclePaths, WorkspaceConfig},
    ThemeColors,
};
use crate::git::{CommitLoss, Kept};
use crate::state::{
    AppStateSnapshot,
    AppStateStore,
    LayoutCloseIntent,
    SplitDirection,
    TabKind,
    WorkspacePresetLayout,
    WorkspaceType,
    WorktreeWorkspaceClaim,
};
use crate::terminal::{self, TerminalCloseError};
use crate::workspace_paths::paths_equal;
use crate::workspace_service::{
    Checkpoint, CloseWorkspace, OpenWorkspace, OpenedWorkspace, PresetLaunch, WorktreeBase,
    WorktreeRequest,
};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Manager, State};

#[derive(Clone)]
pub(crate) struct WorkspaceGitInfo {
    pub is_git: bool,
    pub branch: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub additions: u32,
    pub deletions: u32,
    pub changed_files: u32,
}

pub(crate) fn gather_workspace_git_info(repo_path: &Path) -> WorkspaceGitInfo {
    let is_git = crate::config::workspace_config::find_git_root(repo_path).is_some();
    let branch_info = crate::git::git_branch_info(repo_path).ok();
    let diff_stat = crate::git::git_diff_stat(repo_path).ok();
    let changed_files = crate::git::git_changed_file_count(repo_path).map(|n| n as u32).unwrap_or(0);

    let branch = branch_info.as_ref().and_then(|i| i.branch.clone());
    let ahead = branch_info.as_ref().map(|i| i.ahead).unwrap_or(0);
    let behind = branch_info.as_ref().map(|i| i.behind).unwrap_or(0);
    let additions = diff_stat
        .as_ref()
        .map(|s| s.staged_additions + s.unstaged_additions)
        .unwrap_or(0);
    let deletions = diff_stat
        .as_ref()
        .map(|s| s.staged_deletions + s.unstaged_deletions)
        .unwrap_or(0);

    WorkspaceGitInfo { is_git, branch, ahead, behind, additions, deletions, changed_files }
}

impl Default for WorkspaceGitInfo {
    fn default() -> Self {
        Self {
            is_git: true,
            branch: None,
            ahead: 0,
            behind: 0,
            additions: 0,
            deletions: 0,
            changed_files: 0,
        }
    }
}

pub(crate) fn apply_workspace_git_info(
    state: &AppStateStore,
    workspace_id: &str,
    info: WorkspaceGitInfo,
) -> bool {
    state.update_workspace_git_info(
        workspace_id,
        info.is_git,
        info.branch,
        info.ahead,
        info.behind,
        info.additions,
        info.deletions,
        info.changed_files,
    )
}

pub(crate) fn git_delta_of(info: WorkspaceGitInfo) -> crate::state::WorkspaceGitDelta {
    crate::state::WorkspaceGitDelta {
        is_git: info.is_git,
        git_branch: info.branch,
        git_ahead: info.ahead,
        git_behind: info.behind,
        git_additions: info.additions,
        git_deletions: info.deletions,
        git_changed_files: info.changed_files,
    }
}

/// Read fresh git branch / ahead-behind / diff-stat / changed-file counts for
/// `repo_path` and write them into the workspace snapshot. `pub(crate)` so the
/// periodic refresh loop in `lib.rs` can reuse this instead of duplicating
/// the extraction logic.
/// Returns true when the write changed something.
pub(crate) fn populate_git_info(
    state: &AppStateStore,
    workspace_id: &str,
    repo_path: &Path,
) -> bool {
    apply_workspace_git_info(state, workspace_id, gather_workspace_git_info(repo_path))
}

/// Async equivalent of `populate_git_info` for use inside `async fn` Tauri
/// commands. Runs the 5-8 git subprocesses on the blocking pool so they do
/// not stall a Tokio worker (and through it, every other in-flight IPC call).
pub(crate) async fn populate_git_info_async(
    state: &AppStateStore,
    workspace_id: &str,
    repo_path: PathBuf,
) -> bool {
    let info = tokio::task::spawn_blocking(move || gather_workspace_git_info(&repo_path))
        .await
        .unwrap_or_default();
    apply_workspace_git_info(state, workspace_id, info)
}

pub(crate) async fn create_workspace_impl_with_selection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    _state: &AppStateStore,
    _db: &crate::database::DatabaseStore,
    cwd: Option<String>,
    select: bool,
) -> Result<String, String> {
    open_workspace_impl(
        app,
        OpenWorkspace { path: cwd, select, reuse_open: false, reserved_id: None },
        &Checkpoint::default(),
    )
    .await
    .map(|opened| opened.workspace_id)
}

pub(crate) async fn open_workspace_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: OpenWorkspace,
    checkpoint: &Checkpoint,
) -> Result<OpenedWorkspace, String> {
    let state = app.state::<AppStateStore>();
    let db = app.state::<crate::database::DatabaseStore>();
    let _opening = crate::worktree_cleanup::opening_guard().await;
    checkpoint.check()?;
    let repo_path = request
        .path
        .as_deref()
        .map(|path| PathBuf::from(crate::project::expand_tilde(path)))
        .unwrap_or_else(crate::project::current_project_root);

    if let Some(opened) = reopen_workspace(&app, &state, &request, &repo_path)? {
        return Ok(opened);
    }
    let git_info = {
        let path = repo_path.clone();
        tokio::task::spawn_blocking(move || gather_workspace_git_info(&path))
            .await
            .unwrap_or_default()
    };
    checkpoint.check()?;
    #[cfg(test)]
    open_pause::reached(&repo_path).await;
    let claim = state.open_or_create_workspace(
        repo_path.clone(),
        WorkspacePresetLayout::Single,
        request.select,
        request.reserved_id.clone(),
        |snapshot| open_at(snapshot, &request, &repo_path),
    );
    let workspace_id = match claim {
        WorktreeWorkspaceClaim::Adopted(existing) => return reopened(&app, &state, &request, existing),
        WorktreeWorkspaceClaim::Created(id) => id,
    };
    let lifecycle = bind_workspace_lifecycle(&db, &workspace_id.0, LifecyclePaths::resolve(&repo_path));

    let project_root = crate::config::workspace_config::find_git_root(&repo_path)
        .unwrap_or_else(|| repo_path.clone());
    state.set_workspace_project_root(&workspace_id.0, project_root.display().to_string());
    apply_workspace_git_info(&state, &workspace_id.0, git_info);

    terminal::spawn_missing_ptys_for_workspace(app.clone(), &workspace_id.0);

    spawn_setup_scripts(&app, &state, &db, &workspace_id.0, lifecycle, checkpoint);

    crate::state::emit_app_state(&app);
    Ok(OpenedWorkspace {
        workspace_id: workspace_id.0,
        cwd: repo_path.display().to_string(),
        created: true,
    })
}

#[cfg(test)]
pub(crate) mod open_pause {
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::sync::{Barrier, Notify};

    static LINE_UP: Mutex<Option<(PathBuf, Arc<Barrier>)>> = Mutex::new(None);
    static HOLD: Mutex<Option<(PathBuf, Arc<Notify>, Arc<Notify>)>> = Mutex::new(None);

    pub(crate) fn line_up(path: &Path, parties: usize) {
        *LINE_UP.lock().unwrap() = Some((path.to_path_buf(), Arc::new(Barrier::new(parties))));
    }

    pub(crate) fn hold(path: &Path) -> (Arc<Notify>, Arc<Notify>) {
        let (entered, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *HOLD.lock().unwrap() = Some((path.to_path_buf(), entered.clone(), release.clone()));
        (entered, release)
    }

    pub(crate) async fn reached(path: &Path) {
        let barrier = LINE_UP.lock().unwrap().as_ref().filter(|(at, _)| at == path).map(|(_, barrier)| barrier.clone());
        if let Some(barrier) = barrier {
            let _ = tokio::time::timeout(Duration::from_secs(10), barrier.wait()).await;
        }
        let held = {
            let mut hold = HOLD.lock().unwrap();
            if hold.as_ref().is_some_and(|(at, _, _)| at == path) { hold.take() } else { None }
        };
        if let Some((_, entered, release)) = held {
            entered.notify_one();
            let _ = tokio::time::timeout(Duration::from_secs(10), release.notified()).await;
        }
    }
}

fn reopen_workspace<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppStateStore,
    request: &OpenWorkspace,
    repo_path: &Path,
) -> Result<Option<OpenedWorkspace>, String> {
    let existing = {
        let snapshot = state.snapshot();
        request
            .reserved_id
            .as_ref()
            .filter(|id| snapshot.workspaces.iter().any(|w| &w.workspace_id == *id))
            .map(|id| id.0.clone())
            .or_else(|| open_at(&snapshot, request, repo_path))
    };
    existing.map(|workspace_id| reopened(app, state, request, workspace_id)).transpose()
}

fn open_at(snapshot: &AppStateSnapshot, request: &OpenWorkspace, path: &Path) -> Option<String> {
    request
        .reuse_open
        .then(|| find_open_workspace_at_path(snapshot, path))
        .flatten()
        .map(|w| w.workspace_id.0.clone())
}

fn reopened<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppStateStore,
    request: &OpenWorkspace,
    workspace_id: String,
) -> Result<OpenedWorkspace, String> {
    if request.select {
        activate_workspace_impl(app.clone(), state, workspace_id.clone())?;
    }
    let cwd = state.workspace_cwd(&workspace_id).unwrap_or_default();
    Ok(OpenedWorkspace { workspace_id, cwd, created: false })
}

fn find_open_workspace_at_path<'a>(
    snapshot: &'a AppStateSnapshot,
    path: &Path,
) -> Option<&'a crate::state::WorkspaceSnapshot> {
    snapshot.workspaces.iter().find(|w| {
        w.host_id.is_none()
            && !w.attach_only
            && !w.is_chat_child()
            && !w.is_local_import_snapshot_only()
            && !w.cwd.is_empty()
            && paths_equal(Path::new(&w.cwd), path)
    })
}

pub(crate) fn split_pane_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    pane_id: String,
    direction: String,
) -> Result<String, String> {
    split_pane_impl_with_selection(app, state, pane_id, direction, true)
}

pub(crate) fn split_pane_impl_with_selection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    pane_id: String,
    direction: String,
    select: bool,
) -> Result<String, String> {
    let direction = match direction.as_str() {
        "horizontal" => SplitDirection::Horizontal,
        "vertical" => SplitDirection::Vertical,
        _ => return Err(format!("Unsupported split direction: {direction}")),
    };

    let session_id = state.split_pane_with_selection(&pane_id, direction, select)?;
    terminal::spawn_pty_for_session(app.clone(), session_id.0.clone());
    crate::state::emit_app_state(&app);
    Ok(session_id.0)
}

#[tauri::command]
pub fn get_current_theme() -> Result<ThemeColors, String> {
    Ok(read_theme_colors_or_default())
}

#[tauri::command]
pub fn get_omarchy_theme() -> Option<crate::config::omarchy::OmarchyTheme> {
    crate::config::omarchy::read_theme(&crate::config::omarchy::theme_paths())
}

#[tauri::command]
pub fn get_app_state(state: State<'_, AppStateStore>) -> Result<AppStateSnapshot, String> {
    Ok(state.snapshot_at_current_revision())
}

// `async fn` so this command runs on Tokio's worker pool instead of the GTK
// main thread: `populate_git_info` shells out to 5-8 git subprocesses, and a
// sync handler would block every other IPC call (and the UI) while they run.
// Same pattern as `commands/git.rs` — see the note at the top of that file.
#[tauri::command]
pub async fn create_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    cwd: Option<String>,
    select: Option<bool>,
) -> Result<String, String> {
    create_workspace_impl_with_selection(app, &state, &db, cwd, select.unwrap_or(true)).await
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceCreated {
    pub workspace_id: String,
    pub cwd: String,
    pub adopted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_tab_id: Option<String>,
}

// `async fn` so the git-info subprocesses run on the blocking pool instead
// of the GTK main thread (same rationale as `create_workspace` above).
#[tauri::command]
pub async fn create_empty_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    cwd: String,
    skip_setup: Option<bool>,
    select: Option<bool>,
) -> Result<WorkspaceCreated, String> {
    create_empty_workspace_impl(
        app,
        &state,
        &db,
        cwd,
        skip_setup,
        select.unwrap_or(true),
        None,
    )
    .await
}

#[tauri::command]
pub async fn materialize_chat_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    observability: State<'_, crate::observability::ObservabilityStore>,
    cwd: String,
    skip_setup: Option<bool>,
    initial_chat: crate::state::InitialChatPane,
    select: Option<bool>,
) -> Result<WorkspaceCreated, String> {
    crate::commands::agent_chat::feature_flag_on(&observability)?;
    if initial_chat.thread_id.trim().is_empty() {
        return Err("thread id is required".into());
    }
    create_empty_workspace_impl(
        app,
        &state,
        &db,
        cwd,
        skip_setup,
        select.unwrap_or(true),
        Some(initial_chat),
    )
    .await
}

async fn create_empty_workspace_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    cwd: String,
    skip_setup: Option<bool>,
    select: bool,
    initial_chat: Option<crate::state::InitialChatPane>,
) -> Result<WorkspaceCreated, String> {
    let _opening = crate::worktree_cleanup::opening_guard().await;
    let cwd = crate::project::expand_tilde(&cwd);
    let repo_path = PathBuf::from(&cwd);
    let workspace_id = match initial_chat {
        Some(chat) => state.materialize_chat_workspace(repo_path.clone(), chat, select),
        None => state.create_empty_workspace_at_path_with_selection(repo_path.clone(), select),
    };
    let lifecycle = bind_workspace_lifecycle(&db, &workspace_id.0, LifecyclePaths::resolve(&repo_path));

    let project_root = crate::config::workspace_config::find_git_root(&repo_path)
        .unwrap_or_else(|| repo_path.clone());
    state.set_workspace_project_root(&workspace_id.0, project_root.display().to_string());
    populate_git_info_async(&state, &workspace_id.0, repo_path.clone()).await;

    // Home-chat surfaces and other non-project workspaces pass
    // skip_setup=true to bypass project-level ceremony: no setup
    // scripts. Git metadata still populates
    // (cheap, harmless for non-repo paths).
    if !skip_setup.unwrap_or(false) {
        spawn_setup_scripts(&app, &state, &db, &workspace_id.0, lifecycle, &Checkpoint::default());
    }

    crate::state::emit_app_state(&app);
    Ok(WorkspaceCreated {
        workspace_id: workspace_id.0,
        cwd,
        adopted: false,
        base_branch: None,
        initial_tab_id: None,
    })
}

/// Return the existing Home workspace id, or create one anchored at
/// `$HOME` if none exists yet.
///
/// Home is a singleton: the first workspace with
/// `workspace_type == Home` wins. If the user hard-deletes it, the next
/// call lazily recreates one (no delete protection by design). Creation
/// passes `skip_setup=true` semantics — no setup scripts — since the
/// home directory is not a project.
///
/// `async fn` so the git-info subprocesses run on the blocking pool
/// instead of the GTK main thread (same rationale as `create_workspace`).
#[tauri::command]
pub async fn get_or_create_home_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    select: Option<bool>,
) -> Result<String, String> {
    if let Some(existing) = state.find_home_workspace_id() {
        return Ok(existing);
    }

    let home_dir = dirs::home_dir().ok_or_else(|| "home_dir_unavailable".to_string())?;
    let repo_path = home_dir.clone();

    let workspace_id = state
        .create_empty_workspace_at_path_with_selection(repo_path.clone(), select.unwrap_or(true));

    let project_root = crate::config::workspace_config::find_git_root(&repo_path)
        .unwrap_or_else(|| repo_path.clone());
    state.set_workspace_project_root(&workspace_id.0, project_root.display().to_string());
    populate_git_info_async(&state, &workspace_id.0, repo_path.clone()).await;

    state.set_workspace_type(&workspace_id.0, WorkspaceType::Home);

    crate::state::emit_app_state(&app);
    Ok(workspace_id.0)
}

// `async fn` so this command runs on Tokio's worker pool instead of the GTK
// main thread. `git_create_worktree` shells out to `git worktree add`, which
// can take many seconds on large repos (fetches refs, checks out files), and
// `populate_git_info` shells out to 5-8 more git subprocesses for the new
// workspace. With a sync handler all of that blocks every other IPC call.
#[tauri::command]
pub async fn create_worktree_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    _state: State<'_, AppStateStore>,
    _db: State<'_, crate::database::DatabaseStore>,
    _pty_state: State<'_, crate::terminal::PtyState>,
    _presets: State<'_, crate::presets::PresetStoreState>,
    repo_path: String,
    branch: String,
    new_branch: bool,
    base: Option<String>,
    layout: String,
    initial_prompt: Option<String>,
    agent_preset_id: Option<String>,
    model_selection: Option<crate::agent_capability::ModelSelection>,
    pr_number: Option<u32>,
    select: Option<bool>,
    initial_chat: Option<crate::state::InitialChatPane>,
) -> Result<WorkspaceCreated, String> {
    create_worktree_from_request(
        app,
        WorktreeRequest {
            repo_path,
            branch,
            new_branch,
            base: base.map(WorktreeBase::Ref).unwrap_or(WorktreeBase::RepoHead),
            layout: crate::workspace_service::parse_layout(&layout)?,
            preset: agent_preset_id.map(|preset_id| PresetLaunch {
                preset_id,
                initial_prompt,
                model_selection,
            }),
            pr_number,
            select: select.unwrap_or(true),
            initial_chat,
            reserved_id: None,
        },
    )
    .await
}

pub(crate) fn find_live_workspace_for_worktree_path(
    snapshot: &AppStateSnapshot,
    worktree_path: &Path,
    branch: &str,
) -> Option<String> {
    snapshot
        .workspaces
        .iter()
        .find(|w| {
            // Remote workspaces are excluded: their `cwd`/`worktree_path` are
            // paths on the REMOTE host, not this machine, so a string match
            // against a local worktree directory would be a coincidence, not
            // a collision. `git worktree add` only ever produces local paths.
            if w.host_id.is_some() || w.attach_only {
                return false;
            }
            match w.worktree_path.as_deref() {
                Some(claimed) => {
                    !claimed.is_empty()
                        && paths_equal(Path::new(claimed), worktree_path)
                }
                None => {
                    w.parent_workspace_id.is_none()
                        && !w.cwd.is_empty()
                        && w.git_branch.as_deref() == Some(branch)
                        && paths_equal(Path::new(&w.cwd), worktree_path)
                }
            }
        })
        .map(|w| w.workspace_id.0.clone())
}

pub(crate) async fn create_worktree_from_request<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: WorktreeRequest,
) -> Result<WorkspaceCreated, String> {
    create_worktree_checked(app, request, &Checkpoint::default()).await
}

pub(crate) async fn create_worktree_checked<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: WorktreeRequest,
    checkpoint: &Checkpoint,
) -> Result<WorkspaceCreated, String> {
    create_worktree(app, request, checkpoint, true).await
}

pub(crate) async fn create_delegated_worktree<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: WorktreeRequest,
    checkpoint: &Checkpoint,
) -> Result<WorkspaceCreated, String> {
    create_worktree(app, request, checkpoint, false).await
}

async fn create_worktree<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: WorktreeRequest,
    checkpoint: &Checkpoint,
    run_setup: bool,
) -> Result<WorkspaceCreated, String> {
    let WorktreeRequest {
        repo_path,
        branch,
        new_branch,
        base,
        layout,
        preset,
        pr_number,
        select,
        initial_chat,
        reserved_id,
    } = request;
    if let Some(chat) = &initial_chat {
        crate::commands::agent_chat::feature_flag_on(
            &app.state::<crate::observability::ObservabilityStore>(),
        )?;
        if chat.thread_id.trim().is_empty() {
            return Err("thread id is required".into());
        }
    }
    let state = app.state::<AppStateStore>();
    let db = app.state::<crate::database::DatabaseStore>();

    let _opening = crate::worktree_cleanup::opening_guard().await;
    checkpoint.check()?;

    if crate::config::workspace_config::find_git_root(Path::new(&repo_path)).is_none() {
        return Err(format!("Not a git repository: {repo_path}"));
    }

    let (worktree_path, base_branch, made_here, lifecycle) = {
        let repo_path = repo_path.clone();
        let branch = branch.clone();
        tokio::task::spawn_blocking(move || {
            let repo = Path::new(&repo_path);
            let (start, label) = match base {
                WorktreeBase::RepoHead => (None, None),
                WorktreeBase::DefaultBranch => {
                    let name = crate::git::resolve_default_branch(repo);
                    (name.clone(), name)
                }
                WorktreeBase::Ref(name) => (Some(name.clone()), Some(name)),
                WorktreeBase::Commit { sha, label } => {
                    let label = label.unwrap_or_else(|| sha.clone());
                    (Some(sha), Some(label))
                }
            };
            let made_here = !crate::git::conventional_worktree_path(repo, &branch)
                .is_some_and(|p| p.exists());
            let base_branch = if new_branch && made_here {
                label.or_else(|| crate::git::current_branch(repo))
            } else {
                None
            };
            crate::git::git_create_worktree(repo, &branch, new_branch, start.as_deref(), pr_number)
                .map(|path| {
                    let lifecycle = LifecyclePaths::resolve_fresh_worktree(Path::new(&path), repo);
                    (path, base_branch, made_here, lifecycle)
                })
        })
        .await
        .map_err(|e| format!("git_create_worktree task join failed: {e}"))??
    };
    let wt_path_buf = PathBuf::from(&worktree_path);
    let git_info = {
        let path = wt_path_buf.clone();
        tokio::task::spawn_blocking(move || gather_workspace_git_info(&path))
            .await
            .unwrap_or_default()
    };
    if let Err(error) = checkpoint.check() {
        if made_here {
            crate::worktree_cleanup::remember_unclaimed_checkout(&db, &worktree_path, &branch);
        }
        return Err(format!(
            "{error}; the checkout at {worktree_path} was kept and nothing was started in it"
        ));
    }

    // ADOPT-EXISTING GUARD. `git_create_worktree` does not always create
    // something: when the conventional path is already on disk and
    // `git worktree list` maps it to the SAME branch, it short-circuits and
    // returns that existing checkout (see the path-reuse block in
    // `git::git_create_worktree`). Falling through to an unconditional
    // create there mints a SECOND workspace over one on-disk worktree — two
    // agents editing the same files, two PTYs, two setup runs. So if
    // a live workspace already claims this path, adopt it: focus it and
    // return its id, exactly as the unarchive flow does for an already-open
    // workspace.
    //
    // Lookup and insert happen as ONE atomic operation under the state lock
    // (`adopt_or_create_worktree_workspace`), which also stamps the new
    // workspace's `worktree_path` claim before releasing. With separate
    // lock acquisitions, two concurrent creates for the same worktree could
    // both probe empty and both insert — the exact duplicate this guard
    // prevents. The slow `git worktree add` above deliberately stays
    // outside the lock.
    //
    // Everything the create path does downstream is deliberately skipped for
    // an adopted workspace, because it already ran when that workspace was
    // first created and re-running it would disturb a live session: PTY
    // spawn, setup scripts, and preset launch.
    //
    // `initial_prompt` and `agent_preset_id` are DROPPED on the adopt path,
    // by design. The adopted workspace already has live panes with (likely)
    // a running agent in them; injecting a prompt or launching a second
    // preset would type into somebody else's in-flight session — a
    // destructive, unrecoverable side effect. Dropping the request is the
    // strictly safer failure mode: the caller still gets a valid workspace
    // id and the user sees the branch they asked for, focused. The returned
    // `adopted` flag lets the frontend tell the user the prompt wasn't sent.
    //
    // Archived workspaces do not participate — see
    // `find_live_workspace_for_worktree_path` for why they are neither a
    // blocker nor auto-unarchived here.
    let (claim, initial_tab_id) = state.adopt_or_create_worktree_workspace_with_selection(
        wt_path_buf.clone(),
        layout,
        worktree_path.clone(),
        branch.clone(),
        |snapshot| find_live_workspace_for_worktree_path(snapshot, &wt_path_buf, &branch),
        select,
        initial_chat,
        reserved_id,
    );
    let workspace_id = match claim {
        WorktreeWorkspaceClaim::Adopted(existing_id) => {
            if select {
                activate_workspace_impl(app.clone(), &state, existing_id.clone())?;
            } else {
                hydrate_workspace(&app, &state, &existing_id);
            }
            return Ok(WorkspaceCreated {
                cwd: state.workspace_cwd(&existing_id).unwrap_or_default(),
                workspace_id: existing_id,
                adopted: true,
                base_branch: None,
                initial_tab_id: None,
            });
        }
        WorktreeWorkspaceClaim::Created(id) => id,
    };
    let lifecycle = bind_workspace_lifecycle(&db, &workspace_id.0, lifecycle);

    state.set_workspace_project_root(&workspace_id.0, repo_path.clone());
    state.set_workspace_base_branch(&workspace_id.0, base_branch.clone());

    apply_workspace_git_info(&state, &workspace_id.0, git_info);

    if let Some(pr_num) = pr_number {
        state.update_workspace_pr_info(
            &workspace_id.0,
            Some(pr_num),
            None,
            None,
            Some(branch.clone()),
        );
    }

    let snapshot = state.snapshot();
    let session_ids = snapshot
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id.0)
        .map(|w| crate::state::collect_terminal_sessions(&w.surfaces))
        .unwrap_or_default();

    for session_id in session_ids {
        terminal::spawn_pty_for_session(app.clone(), session_id);
    }

    if run_setup {
        spawn_setup_scripts(&app, &state, &db, &workspace_id.0, lifecycle, checkpoint);
    }

    if let Some(PresetLaunch {
        preset_id,
        initial_prompt,
        model_selection,
    }) = preset
    {
        let preset = {
            let presets = app.state::<crate::presets::PresetStoreState>();
            let store = presets.inner.lock().unwrap_or_else(|e| e.into_inner());
            store.presets.iter().find(|p| p.id == preset_id).cloned()
        };

        if let Some(preset) = preset {
            let pane_shell = crate::agent_context::launch_shell_for_workspace(&state, &workspace_id.0);
            let commands: Vec<String> = if preset.commands.is_empty() {
                vec![String::new()]
            } else {
                preset
                    .commands
                    .iter()
                    .map(|cmd| {
                        let cmd = crate::agent_capability::apply_model_selection(
                            cmd,
                            model_selection.as_ref(),
                        );
                        crate::agent_context::inject_agent_context(&cmd, &workspace_id.0, &pane_shell)
                    })
                    .collect()
            };

            let sessions_arc = app.state::<crate::terminal::PtyState>().sessions.clone();

            let default_tab: Option<(String, String)> = {
                let snap = state.snapshot();
                snap.workspaces
                    .iter()
                    .find(|w| w.workspace_id.0 == workspace_id.0)
                    .and_then(|w| {
                        let tab = w.tabs.first()?;
                        let session = crate::state::collect_terminal_sessions(&w.surfaces)
                            .into_iter()
                            .next()?;
                        Some((tab.tab_id.clone(), session))
                    })
            };

            for (i, command) in commands.iter().enumerate() {
                let (tab_id, session_id) = if i == 0 && default_tab.is_some() {
                    let (tid, sid) = default_tab.as_ref().unwrap();
                    (tid.clone(), sid.clone())
                } else {
                    match state.create_tab(&workspace_id.0, TabKind::Terminal) {
                        Ok((tid, sid)) => {
                            if let Some(ref s) = sid {
                                terminal::spawn_pty_for_session(app.clone(), s.0.clone());
                            }
                            (tid, sid.map(|s| s.0).unwrap_or_default())
                        }
                        Err(_) => continue,
                    }
                };

                let _ = state.rename_tab(&workspace_id.0, &tab_id, preset.name.clone());
                let _ = state.set_tab_icon(&workspace_id.0, &tab_id, preset.icon.clone());

                if !session_id.is_empty() && !command.is_empty() {
                    let (cmd, prompt_requires_manual_entry) =
                        crate::branch_name::prepare_agent_command(
                            command,
                            initial_prompt.as_deref(),
                        );

                    state.update_terminal_session_command(&session_id, command.clone());

                    super::presets::write_command_when_ready(
                        sessions_arc.clone(),
                        session_id.clone(),
                        cmd,
                        120,
                    );

                    if prompt_requires_manual_entry {
                        super::presets::report_prompt_requires_manual_entry(
                            &app,
                            &session_id,
                            &preset.name,
                        );
                    }
                }
            }
        }
    }

    crate::state::emit_app_state(&app);
    Ok(WorkspaceCreated {
        workspace_id: workspace_id.0,
        cwd: worktree_path,
        adopted: false,
        base_branch,
        initial_tab_id,
    })
}

#[tauri::command]
pub async fn import_worktree_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    worktree_path: String,
    branch: String,
    layout: String,
    select: Option<bool>,
) -> Result<String, String> {
    import_worktree_workspace_impl(app, &state, &db, worktree_path, branch, layout, select.unwrap_or(true)).await
}

/// Adopt an already-on-disk git worktree into a fresh workspace WITHOUT
/// running `git worktree add` — the directory is already a registered
/// worktree, so we only build workspace state around it, spawn its
/// sessions, run setup scripts, and register MCP. Shared by the
/// "Import worktree" affordance and the unarchive restore path: an
/// archived worktree recorded at a NON-conventional path still exists on
/// disk (archiving touches nothing), so restore adopts it in place rather
/// than routing through `create_worktree_from_request`, whose
/// `git worktree add` at the conventional path would fail with "<branch>
/// is already used by worktree at <that path>".
pub(crate) async fn import_worktree_workspace_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    worktree_path: String,
    branch: String,
    layout: String,
    select: bool,
) -> Result<String, String> {
    import_worktree_workspace_checked(app, state, db, worktree_path, branch, layout, select, &Checkpoint::default()).await
}

#[allow(clippy::too_many_arguments)]
async fn import_worktree_workspace_checked<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    worktree_path: String,
    branch: String,
    layout: String,
    select: bool,
    checkpoint: &Checkpoint,
) -> Result<String, String> {
    let _opening = crate::worktree_cleanup::opening_guard().await;
    checkpoint.check()?;
    let layout = match layout.as_str() {
        "single" => WorkspacePresetLayout::Single,
        "empty" => WorkspacePresetLayout::Empty,
        "pair" => WorkspacePresetLayout::Pair,
        "quad" => WorkspacePresetLayout::Quad,
        "six" => WorkspacePresetLayout::Six,
        "eight" => WorkspacePresetLayout::Eight,
        "shell_browser" => WorkspacePresetLayout::ShellBrowser,
        _ => return Err(format!("Unsupported layout: {layout}")),
    };

    let wt_path_buf = PathBuf::from(&worktree_path);
    let (git_info, lifecycle) = {
        let path = wt_path_buf.clone();
        tokio::task::spawn_blocking(move || {
            let lifecycle = LifecyclePaths::resolve_linked_checkout(&path);
            (gather_workspace_git_info(&path), lifecycle)
        })
        .await
        .unwrap_or_else(|error| (WorkspaceGitInfo::default(), Err(error.to_string())))
    };
    #[cfg(test)]
    open_pause::reached(&wt_path_buf).await;
    checkpoint.check()?;
    let workspace_id = state.create_workspace_with_layout_with_selection(wt_path_buf.clone(), layout, select);
    let lifecycle = bind_workspace_lifecycle(db, &workspace_id.0, lifecycle);

    state.set_workspace_worktree(&workspace_id.0, worktree_path.clone(), branch);

    if let Some(root) = crate::config::workspace_config::find_git_root(&wt_path_buf) {
        state.set_workspace_project_root(&workspace_id.0, root.display().to_string());
    }
    apply_workspace_git_info(state, &workspace_id.0, git_info);

    let snapshot = state.snapshot();
    let session_ids = snapshot
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id.0)
        .map(|w| crate::state::collect_terminal_sessions(&w.surfaces))
        .unwrap_or_default();

    for session_id in session_ids {
        terminal::spawn_pty_for_session(app.clone(), session_id);
    }

    spawn_setup_scripts(&app, &state, db, &workspace_id.0, lifecycle, checkpoint);

    crate::state::emit_app_state(&app);
    Ok(workspace_id.0)
}

// `async fn` so this command runs on Tokio's worker pool instead of the GTK
// main thread. With a synchronous handler, `git worktree remove --force` on a
// large worktree (recursive filesystem delete) blocks every subsequent IPC
// call, freezing the UI hard enough that even window-close requests don't
// process. Same pattern as `commands/git.rs` — see the note at the top of that
// file.
#[tauri::command]
pub async fn close_workspace_with_worktree<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    workspace_id: String,
    remove_worktree: bool,
    delete_branch: Option<bool>,
    force_delete: Option<bool>,
) -> Result<(), String> {
    close_workspace_with_worktree_impl(
        app,
        &state,
        &db,
        workspace_id,
        remove_worktree,
        delete_branch,
        force_delete,
    )
    .await
}

pub(crate) fn reap_agent_browser_sessions<R: tauri::Runtime>(app: &tauri::AppHandle<R>, names: Vec<String>) {
    if names.is_empty() {
        return;
    }
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let manager: State<'_, AgentBrowserManager> = app_handle.state();
        let state: State<'_, AppStateStore> = app_handle.state();
        let live = state.live_agent_browser_session_names();
        for name in names {
            if live.contains(&name) {
                eprintln!(
                    "[codemux::browser] skip reap of {name}: still referenced by a live workspace"
                );
                continue;
            }
            if let Err(error) = manager.close(&name).await {
                eprintln!(
                    "[codemux::browser] failed to close agent-browser session {name} on workspace close: {error}"
                );
            }
        }
    });
}

pub(crate) async fn close_workspace_with_worktree_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    workspace_id: String,
    remove_worktree: bool,
    delete_branch: Option<bool>,
    force_delete: Option<bool>,
) -> Result<(), String> {
    close_workspace_tracked(
        app,
        state,
        db,
        workspace_id,
        CloseRoute::Tracked,
        remove_worktree,
        delete_branch,
        force_delete,
        // The close dialog's own behaviour: it warns only from the
        // workspace's ahead count. A detached HEAD's commits go with the
        // checkout, and the branch with `git branch -D`.
        CommitLoss::Allow,
        &Checkpoint::default(),
    )
    .await
    .map(drop)
}

pub(crate) async fn close_workspace_checked<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: CloseWorkspace,
    checkpoint: &Checkpoint,
) -> Result<Option<Kept>, String> {
    let state = app.state::<AppStateStore>();
    let db = app.state::<crate::database::DatabaseStore>();
    close_workspace_tracked(
        app.clone(),
        &state,
        &db,
        request.workspace_id,
        CloseRoute::Tracked,
        request.remove_worktree,
        Some(request.delete_branch),
        Some(request.force),
        request.commits,
        checkpoint,
    )
    .await
    .map(|closed| closed.kept)
}

#[derive(Clone, Copy)]
enum CloseRoute<'a> {
    Plain,
    Tracked,
    Archive {
        entry: &'a crate::state::ArchivedWorkspaceSnapshot,
        skip_teardown: bool,
    },
}

fn teardown_folder(ws: &crate::state::WorkspaceSnapshot, route: CloseRoute<'_>) -> Option<String> {
    if ws.is_chat_child() || ws.is_remote_only() {
        return None;
    }
    match route {
        CloseRoute::Plain => (!ws.is_local_import_snapshot_only()).then(|| ws.cwd.clone()),
        CloseRoute::Archive { skip_teardown: true, .. } => None,
        CloseRoute::Tracked | CloseRoute::Archive { .. } => ws.worktree_path.clone(),
    }
}

pub(crate) fn delegated_child_workspaces(
    snapshot: &crate::state::AppStateSnapshot,
    db: &crate::database::DatabaseStore,
    threads: &[String],
) -> Vec<String> {
    let mut children = Vec::new();
    for thread in threads {
        for task in db.delegation_tasks(Some(thread)).unwrap_or_default() {
            if task.backend != crate::database::delegation_tasks::TaskBackend::Local
                || children.contains(&task.workspace_id)
            {
                continue;
            }
            if snapshot
                .workspaces
                .iter()
                .any(|w| w.workspace_id.0 == task.workspace_id && w.is_chat_child())
            {
                children.push(task.workspace_id);
            }
        }
    }
    children
}

fn workspace_with_delegated_children(
    snapshot: &crate::state::AppStateSnapshot,
    db: &crate::database::DatabaseStore,
    workspace_id: &str,
) -> Vec<String> {
    let mut closing = vec![workspace_id.to_string()];
    let mut next = 0;
    while let Some(id) = closing.get(next).cloned() {
        next += 1;
        let threads: Vec<String> = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == id)
            .map(|w| crate::state::collect_agent_chat_threads(&w.surfaces))
            .unwrap_or_default()
            .into_iter()
            .map(|(_, thread)| thread)
            .collect();
        for child in delegated_child_workspaces(snapshot, db, &threads) {
            if !closing.contains(&child) {
                closing.push(child);
            }
        }
    }
    closing
}

fn refuse_checkout_in_use(
    snapshot: &crate::state::AppStateSnapshot,
    root: &Path,
    closing: &[String],
) -> Result<(), String> {
    let users: Vec<&str> = snapshot
        .workspaces
        .iter()
        .filter(|w| !closing.contains(&w.workspace_id.0) && !w.is_remote_only())
        .filter(|w| {
            crate::workspace_paths::path_within(Path::new(&w.cwd), root)
                || w.worktree_path
                    .as_deref()
                    .is_some_and(|p| crate::workspace_paths::path_within(Path::new(p), root))
        })
        .map(|w| w.title.as_str())
        .collect();
    match users.len() {
        0 => Ok(()),
        1 => Err(format!(
            "1 workspace still uses this checkout: {}. Close it first; no files were deleted.",
            users[0]
        )),
        n => Err(format!(
            "{n} workspaces still use this checkout: {}. Close them first; no files were deleted.",
            users.join(", ")
        )),
    }
}

struct Detached {
    closing: Option<crate::state::WorkspaceSnapshot>,
    claim: Option<crate::checkout_claims::CloseClaim>,
    fallback: String,
    earlier: crate::checkout_claims::Stops,
    threads: Vec<(crate::agent_provider::ProviderKind, String)>,
}

impl Detached {
    fn retire<R: tauri::Runtime>(
        self,
        app: &tauri::AppHandle<R>,
        record_close: bool,
    ) -> crate::checkout_claims::Stops {
        let issued = crate::commands::agent_chat::shutdown_agent_chat_threads(app, self.threads);
        let mut stops = self.earlier.clone();
        stops.extend(issued.clone());
        if let (Some(ws), Some(claim)) = (self.closing.as_ref(), self.claim) {
            crate::worktree_cleanup::retire_workspace(app, claim, ws, self.earlier, issued, record_close);
        }
        stops
    }
}

fn detach_workspace<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    workspace_id: &str,
    route: CloseRoute<'_>,
    checkpoint: &Checkpoint,
) -> Result<Detached, String> {
    let closing = state.find_workspace(workspace_id);
    let claim = closing.as_ref().map(crate::checkout_claims::claim_checkout);
    let closed = crate::state::with_terminal_close_layout_lock(|| {
        let intent = match route {
            CloseRoute::Archive { entry, .. } => LayoutCloseIntent::archive(entry.clone()),
            _ => LayoutCloseIntent::Workspace(workspace_id.to_owned()),
        };
        let (_scope, terminal_close) = commit_closed_terminals(app, state, intent, checkpoint)?;
        let result = state.close_workspace(workspace_id).unwrap_or_else(|_| crate::state::CloseWorkspaceResult {
            fallback: state.snapshot().active_workspace_id,
            removed_sessions: Vec::new(),
            removed_agent_chat_threads: Vec::new(),
            removed_agent_browser_sessions: Vec::new(),
        });
        Ok::<_, TerminalCloseError>((result, terminal_close))
    });
    let (result, terminal_close) = match closed {
        Ok(closed) => closed,
        Err(e) => {
            if let Some(claim) = claim {
                claim.release();
            }
            return Err(match e {
                TerminalCloseError::Failed(error) => format!("Failed to close workspace: {error}"),
                TerminalCloseError::Authorization(error) => error,
            });
        }
    };
    let earlier = crate::checkout_claims::stops_of_workspace(workspace_id);

    reap_agent_browser_sessions(app, result.removed_agent_browser_sessions);

    if let Err(error) = crate::workspaces_sync::record_closed(db, workspace_id) {
        eprintln!("[workspaces-sync] recording the close failed (reconcile will retry): {error}");
    }
    if let Err(error) = crate::workspaces_sync::reconcile_from_state(db, state) {
        eprintln!(
            "[workspaces-sync] reconcile after close failed (will \
             retry on next background tick): {error}"
        );
    }

    crate::state::emit_app_state(app);

    terminal_close.finish(app);

    Ok(Detached {
        closing,
        claim,
        fallback: result.fallback.0,
        earlier,
        threads: result.removed_agent_chat_threads,
    })
}

fn commit_closed_terminals<'a, R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &'a AppStateStore,
    intent: LayoutCloseIntent,
    checkpoint: &Checkpoint,
) -> Result<(crate::state::TerminalCloseScope<'a>, crate::terminal::CommittedTerminalClose), TerminalCloseError> {
    let terminal_state = app.try_state::<crate::terminal::PtyState>();
    crate::terminal::commit_terminal_close(
        app,
        state,
        terminal_state.as_ref().map(|state| &state.sessions),
        intent,
        checkpoint,
    )
}

#[cfg(test)]
pub(crate) mod close_pause {
    use std::sync::{Arc, Mutex};
    use tokio::sync::Notify;

    type Pause = (String, Arc<Notify>, Arc<Notify>);
    static PAUSE: Mutex<Option<Pause>> = Mutex::new(None);

    pub(crate) fn pause(workspace_id: &str) -> (Arc<Notify>, Arc<Notify>) {
        let (reached, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *PAUSE.lock().unwrap() = Some((workspace_id.into(), reached.clone(), release.clone()));
        (reached, release)
    }

    pub(crate) async fn reached(workspace_id: &str) {
        let pause = PAUSE.lock().unwrap().take_if(|(id, ..)| id == workspace_id);
        if let Some((_, reached, release)) = pause {
            reached.notify_one();
            release.notified().await;
        }
    }
}

async fn finish_detach<R: tauri::Runtime>(app: &tauri::AppHandle<R>, workspace_id: &str, host_id: Option<i64>) {
    #[cfg(unix)]
    if host_id.is_some() {
        crate::ssh::forget_workspace_client(workspace_id).await;
        crate::ssh::shutdown_supervisor(workspace_id).await;
    }
    #[cfg(not(unix))]
    let _ = (workspace_id, host_id);

    if let Err(error) = crate::workspaces_sync::try_sync_with_app(app).await {
        eprintln!(
            "[workspaces-sync] sync after close failed (will retry on \
             next background tick): {error}"
        );
    }
}

pub(crate) fn detach_reconciled_copy<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    workspace_id: &str,
) -> Result<(), String> {
    let state = app.state::<AppStateStore>();
    let db = app.state::<crate::database::DatabaseStore>();
    let attempt = WorkspaceCloseAttempt::begin(app, workspace_id)?;
    let detached = detach_workspace(app, &state, &db, workspace_id, CloseRoute::Tracked, &Checkpoint::default())
        .map_err(|error| attempt.close_error(&state, error))?;
    attempt.set_teardown(None);
    let host_id = detached.closing.as_ref().and_then(|workspace| workspace.host_id);
    detached.retire(app, false);
    let app = app.clone();
    let workspace_id = workspace_id.to_owned();
    tauri::async_runtime::spawn(async move {
        finish_detach(&app, &workspace_id, host_id).await;
        crate::state::emit_app_state(&app);
    });
    Ok(())
}

pub(crate) fn close_delegated_child_workspace<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    workspace_id: &str,
) -> crate::checkout_claims::Stops {
    let (Some(state), Some(db)) = (
        app.try_state::<AppStateStore>(),
        app.try_state::<crate::database::DatabaseStore>(),
    ) else {
        return Default::default();
    };
    let Some(host_id) = state
        .find_workspace(workspace_id)
        .filter(|w| w.is_chat_child())
        .map(|w| w.host_id)
    else {
        return Default::default();
    };
    let Ok(detached) = detach_workspace(app, &state, &db, workspace_id, CloseRoute::Tracked, &Checkpoint::default()) else {
        return Default::default();
    };
    let stops = detached.retire(app, true);
    let app = app.clone();
    let workspace_id = workspace_id.to_string();
    tauri::async_runtime::spawn(async move {
        finish_detach(&app, &workspace_id, host_id).await;
        crate::state::emit_app_state(&app);
    });
    stops
}

struct Closed {
    fallback: String,
    kept: Option<Kept>,
}

#[derive(PartialEq, Eq)]
struct CompletedTeardown {
    folder: String,
    commands: Vec<String>,
}

#[derive(Default)]
struct WorkspaceCloseProgress {
    active: bool,
    teardown: Option<CompletedTeardown>,
}

#[derive(Clone, Default)]
struct WorkspaceCloseAttempts(Arc<Mutex<HashMap<String, WorkspaceCloseProgress>>>);

struct WorkspaceCloseAttempt {
    attempts: WorkspaceCloseAttempts,
    workspace_id: String,
}

impl WorkspaceCloseAttempt {
    fn begin<R: tauri::Runtime>(app: &tauri::AppHandle<R>, workspace_id: &str) -> Result<Self, String> {
        if app.try_state::<WorkspaceCloseAttempts>().is_none() {
            app.manage(WorkspaceCloseAttempts::default());
        }
        let attempts = app.state::<WorkspaceCloseAttempts>().inner().clone();
        {
            let mut all = attempts.0.lock().unwrap();
            let progress = all.entry(workspace_id.to_owned()).or_default();
            if progress.active {
                return Err("A close is already in progress for this workspace".into());
            }
            progress.active = true;
        }
        Ok(Self { attempts, workspace_id: workspace_id.to_owned() })
    }

    fn already_ran(&self, teardown: &CompletedTeardown) -> bool {
        self.attempts.0.lock().unwrap()[&self.workspace_id].teardown.as_ref() == Some(teardown)
    }

    fn set_teardown(&self, teardown: Option<CompletedTeardown>) {
        self.attempts.0.lock().unwrap().get_mut(&self.workspace_id).unwrap().teardown = teardown;
    }

    fn close_error(&self, state: &AppStateStore, error: String) -> String {
        let completed = self.attempts.0.lock().unwrap()[&self.workspace_id].teardown.is_some();
        if completed && state.find_workspace(&self.workspace_id).is_some() {
            format!("{error}\nTeardown already completed. The workspace is still open.")
        } else {
            error
        }
    }
}

impl Drop for WorkspaceCloseAttempt {
    fn drop(&mut self) {
        let mut all = self.attempts.0.lock().unwrap();
        let progress = all.get_mut(&self.workspace_id).unwrap();
        if progress.teardown.is_some() {
            progress.active = false;
        } else {
            all.remove(&self.workspace_id);
        }
    }
}

async fn close_workspace_tracked<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    workspace_id: String,
    route: CloseRoute<'_>,
    remove_worktree: bool,
    delete_branch: Option<bool>,
    force_delete: Option<bool>,
    commits: CommitLoss,
    checkpoint: &Checkpoint,
) -> Result<Closed, String> {
    let attempt = Arc::new(WorkspaceCloseAttempt::begin(&app, &workspace_id)?);
    if remove_worktree && db.hermes_cleanup_pending(&workspace_id)? {
        return Err("Hermes worktree cleanup pending: the official runtime has no background-drain acknowledgment. Close or archive without deleting files.".into());
    }
    let force = force_delete.unwrap_or(false);

    // One pre-close snapshot serves both the file-deletion guards and
    // the teardown metadata below. Session IDs come from
    // `state.close_workspace`'s result — no TOCTOU race with concurrent
    // pane creation.
    //
    // The guards run BEFORE any teardown so a refused request leaves
    // the workspace fully intact. Every delete surface (UI close
    // dialog, control socket, MCP `workspace_close`) converges on this
    // impl, so one check here covers them all. A protected repo-root
    // checkout — or any workspace without a worktree of its own — must
    // never have its files removed through the close path;
    // archiving/closing (remove_worktree=false) is the supported way to
    // make it disappear. Nor may files go while another workspace still
    // works in them: only the delegated chats that close with this one
    // are exempt. Unknown workspace ids fall through so the lookup error
    // below stays identical to today.
    let (worktree_path, branch, ws_title, ws_host_id, project_root, teardown) = {
        let snapshot = state.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id);
        if remove_worktree {
            if let Some(ws) = ws {
                if db.hermes_cleanup_pending_path(&ws.cwd)? {
                    return Err("Hermes worktree cleanup pending: files retained until background completion can be verified.".into());
                }
                if let Some(reason) = refuse_worktree_removal(ws) {
                    return Err(reason);
                }
                if let Some(path) = ws.worktree_path.as_deref() {
                    refuse_checkout_in_use(
                        &snapshot,
                        Path::new(path),
                        &workspace_with_delegated_children(&snapshot, db, &workspace_id),
                    )?;
                    crate::checkout_claims::refuse_failed_in(Path::new(path))?;
                }
            }
        }
        (
            ws.and_then(|w| w.worktree_path.clone()),
            ws.and_then(|w| w.git_branch.clone()),
            ws.map(|w| w.title.clone()).unwrap_or_default(),
            ws.and_then(|w| w.host_id),
            ws.and_then(|w| w.project_root.clone()),
            ws.and_then(|w| teardown_folder(w, route)),
        )
    };

    // Dirty/unpushed PRE-FLIGHT, before any teardown. Without this, a
    // remove_worktree=true close with force_delete=false tore the
    // workspace down (teardown scripts, state removal, PTY kills) and
    // only THEN hit `git_remove_worktree`'s guard — the error arrived
    // after the sidebar row and its delete dialog had already
    // unmounted, so the frontend's force escalation could never render,
    // re-issuing with the same workspace_id failed ("No workspace
    // found"), and the dirty worktree was orphaned on disk. Checking
    // here returns with the workspace fully intact so the dialog stays
    // mounted and can escalate to force. The guard inside
    // `git_remove_worktree` still runs at removal time as a second line
    // of defense. Blocking pool: the check shells out to git.
    if remove_worktree && !force {
        if let Some(ref wt_path) = worktree_path {
            if Path::new(wt_path).exists() {
                let wt_path = wt_path.clone();
                tokio::task::spawn_blocking(move || {
                    crate::git::ensure_worktree_removable(Path::new(&wt_path))
                })
                .await
                .map_err(|e| format!("worktree removal pre-flight task join failed: {e}"))??;
            }
        }
    }
    // Nor may a close that must not discard work lose a commit nothing
    // else keeps: one a detached HEAD made, or one only the branch it
    // deletes holds. The check above sees neither without an upstream.
    // Refused here for the same reason, before any teardown. Teardown and
    // agents not yet stopped can still commit, so the removal checks both
    // again and keeps what holds such a commit (`git::remove_worktree`).
    if remove_worktree && commits == CommitLoss::Refuse {
        if let Some(wt_path) = worktree_path.clone() {
            if Path::new(&wt_path).exists() {
                let branch = branch.clone().filter(|_| delete_branch.unwrap_or(false));
                tokio::task::spawn_blocking(move || {
                    crate::git::ensure_commits_kept(Path::new(&wt_path), branch.as_deref())
                })
                .await
                .map_err(|e| format!("commit pre-flight task join failed: {e}"))??;
            }
        }
    }
    let hermes_pending = db.hermes_cleanup_pending(&workspace_id)? || {
        let snapshot = state.snapshot();
        match snapshot.workspaces.iter().find(|w| w.workspace_id.0 == workspace_id) {
            Some(ws) => db.hermes_cleanup_pending_path(&ws.cwd)?,
            None => false,
        }
    };
    let prepared_teardown = match teardown {
        Some(folder) if !force && !hermes_pending => LifecyclePaths::prepare_teardown(
            Path::new(&folder),
            project_root.as_deref(),
            db,
            &workspace_id,
            worktree_path.is_some(),
        )
        .map_err(|error| {
            let recovery = if remove_worktree {
                "\nUse force delete to skip teardown."
            } else {
                ""
            };
            format!("The workspace is still open because teardown could not be verified. {error}{recovery}")
        }),
        _ => Ok(None),
    };
    checkpoint.check()?;
    let teardown = prepared_teardown?;
    if let Some(registry) = app.try_state::<crate::commands::agent_chat::ProviderRegistry>() {
        if let Some(provider) = registry.get(crate::agent_provider::types::ProviderKind::Hermes).await {
            for thread in db.hermes_workspace_threads(&workspace_id)? {
                provider.stop_session(crate::agent_provider::types::ThreadId(thread)).await.map_err(|e| e.to_string())?;
            }
        }
    }
    checkpoint.check()?;
    let mut torn_down = Ok(());
    if let Some((paths, commands)) = teardown {
        let teardown = CompletedTeardown {
            folder: paths.workspace().to_string_lossy().into_owned(),
            commands,
        };
        if !attempt.already_ran(&teardown) {
            let (title, id, checkpoint) = (ws_title.clone(), workspace_id.clone(), checkpoint.clone());
            let running = attempt.clone();
            torn_down = tokio::task::spawn_blocking(move || {
                crate::scripts::run_teardown_scripts(
                    &paths, &title, &id, &teardown.commands, &checkpoint,
                )?;
                running.set_teardown(Some(teardown));
                Ok(())
            })
            .await
            .unwrap_or_else(|error| Err(format!("teardown task failed: {error}")));
        }
    }
    checkpoint.check().map_err(|error| attempt.close_error(state, error))?;
    torn_down.map_err(|e| format!("Teardown failed: {e}\nUse force delete to skip teardown."))?;

    let archive = match route {
        CloseRoute::Archive { entry, skip_teardown } => Some((entry.clone(), skip_teardown)),
        _ => None,
    };
    let ordinary_route = if matches!(route, CloseRoute::Plain) { CloseRoute::Plain } else { CloseRoute::Tracked };
    let detach_app = app.clone();
    let detach_id = workspace_id.clone();
    let detach_checkpoint = checkpoint.clone();
    let closing = attempt.clone();
    let detached = tauri::async_runtime::spawn_blocking(move || {
        let route = archive.as_ref().map_or(ordinary_route, |(entry, skip_teardown)| {
            CloseRoute::Archive { entry, skip_teardown: *skip_teardown }
        });
        let detached = detach_workspace(
            &detach_app, &detach_app.state(), &detach_app.state(), &detach_id, route, &detach_checkpoint,
        )?;
        closing.set_teardown(None);
        Ok::<_, String>(detached)
    }).await
        .map_err(|error| format!("Workspace close task failed: {error}"))
        .and_then(|result| result)
        .map_err(|error| attempt.close_error(state, error))?;
    drop(attempt);
    #[cfg(test)]
    close_pause::reached(&workspace_id).await;
    finish_detach(&app, &workspace_id, ws_host_id).await;
    let fallback = detached.fallback.clone();

    let deleting = worktree_path.filter(|_| remove_worktree);
    let Some(wt_path) = deleting else {
        detached.retire(&app, true);
        crate::state::emit_app_state(&app);
        return Ok(Closed { fallback, kept: None });
    };

    let Detached { closing, claim, earlier, threads, .. } = detached;
    if let Err(error) = crate::commands::agent_chat::shutdown_agent_chat_threads_and_wait(
        &app,
        &workspace_id,
        earlier,
        threads,
    )
    .await
    {
        if let Some(claim) = claim {
            claim.failed(error.clone());
        }
        return Err(format!("Agent session did not stop ({error}); worktree files retained."));
    }
    if let Some(claim) = &claim {
        claim.stopped();
    }
    crate::checkout_claims::wait_for(crate::checkout_claims::claims_in(Path::new(&wt_path), claim.as_ref()))
        .await
        .map_err(|error| format!("Agent session did not stop ({error}); worktree files retained."))?;

    let branch_to_delete = if delete_branch.unwrap_or(false) {
        branch
    } else {
        None
    };
    let _opening = crate::worktree_cleanup::removal_guard().await;
    let _hermes_lifecycle = crate::agent_provider::hermes::WORKTREE_LIFECYCLE.lock().await;
    if let Err(error) = checkpoint.check() {
        if let (Some(ws), Some(claim)) = (closing.as_ref(), claim) {
            crate::worktree_cleanup::retire_workspace(&app, claim, ws, Default::default(), Default::default(), true);
        }
        return Err(format!("{error}; the workspace was closed and its files were kept"));
    }
    if db.hermes_cleanup_pending(&workspace_id)? || db.hermes_cleanup_pending_path(&wt_path)? {
        return Err("Hermes worktree cleanup pending: files retained until background completion can be verified.".into());
    }
    // Checked again now this workspace and its delegated chats are gone:
    // a workspace opened in the checkout meanwhile, or an agent that
    // worked there and is still stopping, keeps the files.
    let _fence = state.fence_checkout_removal(Path::new(&wt_path), |snapshot| {
        refuse_checkout_in_use(snapshot, Path::new(&wt_path), &[])?;
        crate::checkout_claims::refuse_in(Path::new(&wt_path), claim.as_ref())
    })?;
    // The slow part: `git worktree remove` recursively deletes
    // the working tree directory. On a project with thousands of
    // commits / a heavy `node_modules` this can take many seconds.
    // Offload to the blocking pool so the Tokio worker stays free for
    // other commands.
    //
    // This final removal is INTENTIONALLY forced, regardless of the
    // caller's `force`. The dirty/unpushed pre-flight above (which
    // runs BEFORE any teardown) is the authoritative user-facing
    // guard: a non-forced close that reaches this point has already
    // passed it. Passing the caller's `force` through here instead
    // would reintroduce a TOCTOU hole — teardown scripts run after
    // the pre-flight and execute inside the worktree, so a script
    // that writes a file would make a non-forced
    // `git_remove_worktree` refuse AFTER `state.close_workspace`
    // already removed the workspace, stranding an orphaned worktree
    // with no live row left to escalate from. Forcing here closes
    // that hole; the pre-flight remains the only place uncommitted
    // work can block the close.
    //
    // Commits are another matter. With `CommitLoss::Refuse` the removal
    // checks again what holds the only copy of one, now that nothing works
    // in the checkout, and keeps it: the close stands and reports why.
    let kept = tokio::task::spawn_blocking(move || {
        crate::git::remove_worktree(Path::new(&wt_path), branch_to_delete.as_deref(), commits, true)
    })
    .await
    .map_err(|e| format!("git_remove_worktree task join failed: {e}"))??;
    if matches!(kept, Some(Kept::Checkout(_))) {
        if let (Some(ws), Some(claim)) = (closing.as_ref(), claim) {
            crate::worktree_cleanup::retire_workspace(&app, claim, ws, Default::default(), Default::default(), true);
        }
    }

    crate::state::emit_app_state(&app);
    Ok(Closed { fallback, kept })
}

fn is_undeletable_root(
    protected: bool,
    workspace_kind: Option<&str>,
    worktree_path: Option<&str>,
) -> bool {
    protected || workspace_kind == Some("main") || worktree_path.is_none()
}

pub(crate) fn refuse_worktree_removal(
    ws: &crate::state::WorkspaceSnapshot,
) -> Option<String> {
    if !is_undeletable_root(
        ws.protected,
        ws.workspace_kind.as_deref(),
        ws.worktree_path.as_deref(),
    ) {
        return None;
    }
    if ws.is_chat_child() && !ws.protected {
        return Some(
            "This workspace shares its folder with the workspace it was started from and \
             has no files of its own to delete. Archive or close it instead."
                .to_string(),
        );
    }
    Some(
        "This workspace is the project's root checkout and cannot be deleted. \
         Archive or close it instead."
            .to_string(),
    )
}

pub(crate) fn refuse_archived_file_delete(
    entry: &crate::state::ArchivedWorkspaceSnapshot,
) -> Option<String> {
    if is_undeletable_root(
        entry.protected,
        entry.workspace_kind.as_deref(),
        entry.worktree_path.as_deref(),
    ) {
        Some(
            "This entry is a project root checkout; its files can't be deleted from here."
                .to_string(),
        )
    } else {
        None
    }
}

const WORKTREE_SIZE_BUDGET: Duration = Duration::from_secs(5);

fn disposable_worktree_targets(
    snapshot: &AppStateSnapshot,
    ids: &[String],
) -> Vec<(String, PathBuf)> {
    ids.iter()
        .filter_map(|id| {
            let ws = snapshot.workspaces.iter().find(|w| &w.workspace_id.0 == id)?;
            if refuse_worktree_removal(ws).is_some() || archive_refusal_reason(ws).is_some() {
                return None;
            }
            let path = PathBuf::from(ws.worktree_path.as_deref()?);
            if !path.is_dir() {
                return None;
            }
            Some((id.clone(), path))
        })
        .collect()
}

fn size_worktree_targets(
    targets: Vec<(String, PathBuf)>,
    deadline: Instant,
) -> std::collections::HashMap<String, Option<u64>> {
    targets
        .into_iter()
        .map(|(id, path)| (id, crate::fs_size::dir_size_bounded(&path, Some(deadline))))
        .collect()
}

#[tauri::command]
pub async fn workspaces_worktree_sizes(
    state: State<'_, AppStateStore>,
    workspace_ids: Vec<String>,
) -> Result<std::collections::HashMap<String, Option<u64>>, String> {
    let targets = {
        let snapshot = state.snapshot();
        disposable_worktree_targets(&snapshot, &workspace_ids)
    };
    let deadline = Instant::now() + WORKTREE_SIZE_BUDGET;
    tokio::task::spawn_blocking(move || size_worktree_targets(targets, deadline))
        .await
        .map_err(|e| format!("worktree size walk failed: {e}"))
}

/// Central archivability decision: `Some(reason)` when `ws` must not
/// be archived. Pure and shared by every archive surface (Tauri
/// command, control socket, MCP tool) so the rules can't drift.
///
/// - Attach-in-place workspaces have no local files to keep and their
///   close is a detach (the host process keeps running) — "archive and
///   restore later" semantics don't apply.
/// - Remote (pushed-to-host) workspaces are managed from the
///   Workspaces Overview; archiving would strand the tunnel/daemon
///   lifecycle. The frontend gives remote rows a plain close instead.
pub(crate) fn archive_refusal_reason(
    ws: &crate::state::WorkspaceSnapshot,
) -> Option<String> {
    if ws.attach_only {
        return Some(
            "Attach-in-place workspaces can't be archived — close them from the \
             workspaces overview."
                .to_string(),
        );
    }
    if ws.host_id.is_some() {
        return Some(
            "Remote workspaces can't be archived — they're managed from the \
             Workspaces Overview. Pull the workspace back to this device first."
                .to_string(),
        );
    }
    None
}

pub(crate) async fn archive_workspace_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    workspace_id: String,
) -> Result<String, String> {
    archive_workspace_checked(app, state, db, workspace_id, &Checkpoint::default()).await
}

pub(crate) async fn archive_workspace_checked<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    workspace_id: String,
    checkpoint: &Checkpoint,
) -> Result<String, String> {
    archive_workspace_with_teardown_choice(app, state, db, workspace_id, checkpoint, false).await
}

async fn archive_workspace_with_teardown_choice<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    workspace_id: String,
    checkpoint: &Checkpoint,
    skip_teardown: bool,
) -> Result<String, String> {
    let ws = state
        .find_workspace(&workspace_id)
        .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

    if let Some(reason) = archive_refusal_reason(&ws) {
        return Err(reason);
    }
    if skip_teardown && (ws.worktree_path.is_none() || ws.is_chat_child() || ws.is_remote_only()) {
        return Err("Archiving without teardown is available for local worktrees.".into());
    }

    let entry = crate::state::build_archive_entry(&ws);
    let archive_id = entry.archive_id.clone();

    close_workspace_tracked(
        app.clone(),
        state,
        db,
        workspace_id,
        CloseRoute::Archive { entry: &entry, skip_teardown },
        false,
        None,
        None,
        CommitLoss::Allow,
        checkpoint,
    )
    .await?;

    state.add_archived_workspace(entry.clone());
    crate::state::emit_app_state(&app);
    match db.pending_archive(&entry) {
        Ok(Some(pending)) => crate::state::persist_pending_layout_closes(
            &app, vec![LayoutCloseIntent::Archive(Box::new(pending))],
        ),
        Ok(None) => {}
        Err(error) => log::error!("Could not check pending archive {archive_id}: {error}"),
    }
    Ok(archive_id)
}

pub(crate) async fn unarchive_workspace_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    _pty_state: &crate::terminal::PtyState,
    _presets: &crate::presets::PresetStoreState,
    archive_id: String,
) -> Result<String, String> {
    unarchive_workspace_impl_with_selection(app, state, db, archive_id, true).await
}

pub(crate) async fn unarchive_workspace_impl_with_selection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    archive_id: String,
    select: bool,
) -> Result<String, String> {
    unarchive_workspace_checked(app, state, db, archive_id, select, &Checkpoint::default()).await
}

fn settle_pending_archive(
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    entry: &crate::state::ArchivedWorkspaceSnapshot,
) -> Result<Option<String>, String> {
    let Some(pending) = db.pending_archive(entry)? else { return Ok(None) };
    if let Some(id) = &pending.restored_workspace_id {
        if state.find_workspace(id).is_some() {
            return Ok(Some(id.clone()));
        }
    }
    crate::state::persist_layout_closes(state, db, &[LayoutCloseIntent::Archive(Box::new(pending))])?;
    Ok(None)
}

pub(crate) async fn unarchive_workspace_checked<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    archive_id: String,
    select: bool,
    checkpoint: &Checkpoint,
) -> Result<String, String> {
    static RESTORE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _restore = RESTORE.lock().await;
    checkpoint.check()?;
    let entry = state
        .find_archived_workspace(&archive_id)
        .ok_or_else(|| format!("No archived workspace found for {archive_id}"))?;
    let pending_replacement = settle_pending_archive(state, db, &entry)?;

    let chat_child = crate::state::is_chat_child_entry(&entry);
    let existing = pending_replacement.or_else(|| {
        let snapshot = state.snapshot();
        snapshot
            .workspaces
            .iter()
            .find(|w| {
                if chat_child {
                    w.workspace_id.0 == entry.workspace_id
                } else if entry.worktree_path.is_some() {
                    w.worktree_path == entry.worktree_path
                } else {
                    w.cwd == entry.cwd
                        && w.worktree_path.is_none()
                        && w.parent_workspace_id.is_none()
                }
            })
            .map(|w| w.workspace_id.0.clone())
    });
    if let Some(existing_id) = existing {
        if entry.pinned_at.is_some() {
            state.restore_workspace_pinned_at(&existing_id, entry.pinned_at)?;
        }
        if select { activate_workspace_impl(app.clone(), state, existing_id.clone())?; }
        retire_restored_archive(state, db, &entry, &existing_id)?;
        crate::state::emit_app_state(&app);
        return Ok(existing_id);
    }

    let restored_id = if chat_child {
        state.restore_chat_child_workspace(&entry, select)?.0
    } else if let Some(ref wt_path) = entry.worktree_path {
        let repo_path = entry
            .project_root
            .clone()
            .or_else(|| {
                crate::config::workspace_config::find_git_root(Path::new(&entry.cwd))
                    .map(|p| p.display().to_string())
            })
            .ok_or_else(|| {
                "Can't restore this workspace: its repository root is no longer known."
                    .to_string()
            })?;
        let branch = entry.git_branch.clone().ok_or_else(|| {
            "Can't restore this workspace: no branch was recorded for its worktree."
                .to_string()
        })?;

        // Pre-flight on the blocking pool (the existence check shells
        // out to git): with BOTH the directory and the branch gone
        // there is nothing to rebuild the workspace from, and
        // `git worktree add` would only fail with a cryptic ref error
        // later. `git_branch_exists` covers local AND all-remote refs
        // in one show-ref call — unlike the previous branch-list scan,
        // which returned non-origin remote branches qualified
        // ("upstream/feature/x") and so never matched a shortname.
        let restorable = {
            let wt_path = wt_path.clone();
            let repo_path = repo_path.clone();
            let branch = branch.clone();
            tokio::task::spawn_blocking(move || {
                Path::new(&wt_path).exists()
                    || crate::git::git_branch_exists(Path::new(&repo_path), &branch)
            })
            .await
            .map_err(|e| format!("unarchive pre-flight task join failed: {e}"))?
        };
        if !restorable {
            return Err(
                "Nothing left to restore: the worktree and its branch no longer exist."
                    .to_string(),
            );
        }

        // Imported worktree at a NON-conventional path: the directory
        // still exists on disk (archiving touched nothing) but lives
        // somewhere other than the `~/.codemux/worktrees/<repo>/<branch>`
        // path the create flow would target. Adopt it in place —
        // `create_worktree_from_request` would compute the conventional
        // path and its `git worktree add` would fail with "<branch> is
        // already used by worktree at <recorded path>". When the recorded
        // path IS the conventional one (or the dir is gone and the branch
        // survives), fall through to the create flow, whose reuse-on-disk /
        // recreate-from-branch handling is exactly right.
        let adopt_in_place = Path::new(wt_path).exists()
            && crate::git::conventional_worktree_path(Path::new(&repo_path), &branch)
                .map(|conventional| conventional != Path::new(wt_path))
                .unwrap_or(false);

        let id = if adopt_in_place {
            import_worktree_workspace_checked(
                app.clone(),
                state,
                db,
                wt_path.clone(),
                branch,
                "single".to_string(),
                select,
                checkpoint,
            )
            .await?
        } else {
            create_worktree_checked(
                app.clone(),
                WorktreeRequest {
                    repo_path,
                    branch,
                    new_branch: false,
                    base: WorktreeBase::RepoHead,
                    layout: WorkspacePresetLayout::Single,
                    preset: None,
                    pr_number: None,
                    select,
                    initial_chat: None,
                    reserved_id: None,
                },
                checkpoint,
            )
            .await?
            .workspace_id
        };
        state.rename_workspace(&id, entry.title.clone());
        id
    } else {
        if !Path::new(&entry.cwd).exists() {
            return Err(format!(
                "Nothing left to restore: {} no longer exists on disk.",
                entry.cwd
            ));
        }
        let id = open_workspace_impl(
            app.clone(),
            OpenWorkspace { path: Some(entry.cwd.clone()), select, reuse_open: false, reserved_id: None },
            checkpoint,
        )
        .await?
        .workspace_id;
        state.rename_workspace(&id, entry.title.clone());
        id
    };

    if entry.pinned_at.is_some() {
        state.restore_workspace_pinned_at(&restored_id, entry.pinned_at)?;
    }
    if entry.parent_workspace_id.is_some() {
        state.set_workspace_parent(&restored_id, entry.parent_workspace_id.clone());
    }

    retire_restored_archive(state, db, &entry, &restored_id)?;
    if select { activate_workspace_impl(app.clone(), state, restored_id.clone())?; }
    crate::state::emit_app_state(&app);
    Ok(restored_id)
}

fn retire_restored_archive(
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    entry: &crate::state::ArchivedWorkspaceSnapshot,
    restored_workspace_id: &str,
) -> Result<(), String> {
    if crate::state::layout_recovery_pending() || crate::state::retained_layouts().references_archive(entry) {
        return crate::state::with_terminal_close_layout_lock(|| {
            let snapshot = state.snapshot();
            if !snapshot.workspaces.iter().any(|ws| ws.workspace_id.0 == restored_workspace_id) {
                return Err("Restored workspace was closed before the archive could be retired".to_string());
            }
            let pending = db.consume_recovery_archive(entry, Some(restored_workspace_id))?
                .ok_or("Archive was deleted before its history could be restored")?;
            crate::state::save_persisted_state(&snapshot)?;
            db.settle_layout_closes(&[LayoutCloseIntent::Archive(Box::new(pending))], &snapshot, false)?;
            let _ = state.remove_archived_workspace(&entry.archive_id);
            Ok(())
        });
    }
    db.restore_hermes_chat_history(&entry.workspace_id, restored_workspace_id,
        entry.worktree_path.as_deref().unwrap_or(&entry.cwd))?;
    let _ = state.remove_archived_workspace(&entry.archive_id);
    Ok(())
}

pub(crate) async fn delete_archived_workspace_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    archive_id: String,
    delete_worktree: bool,
    delete_branch: bool,
    force_delete: bool,
) -> Result<(), String> {
    if delete_worktree {
        if let Some(path) = state.find_archived_workspace(&archive_id).and_then(|e| e.worktree_path) {
            let stopping = crate::checkout_claims::claims_in(Path::new(&path), None);
            crate::checkout_claims::wait_for(stopping)
                .await
                .map_err(|error| format!("Agent session did not stop ({error}); worktree files retained."))?;
        }
    }
    let _opening = if delete_worktree {
        Some(crate::worktree_cleanup::removal_guard().await)
    } else { None };
    let _hermes_lifecycle = if delete_worktree {
        Some(crate::agent_provider::hermes::WORKTREE_LIFECYCLE.lock().await)
    } else { None };
    let entry = state
        .find_archived_workspace(&archive_id)
        .ok_or_else(|| format!("No archived workspace found for {archive_id}"))?;
    if let Some(db) = app.try_state::<crate::database::DatabaseStore>() {
        settle_pending_archive(state, &db, &entry)?;
    }

    if delete_worktree
        && (app
            .state::<crate::database::DatabaseStore>()
            .hermes_cleanup_pending(&entry.workspace_id)?
            || app
                .state::<crate::database::DatabaseStore>()
                .hermes_cleanup_pending_path(&entry.cwd)?)
    {
        return Err("Hermes worktree cleanup pending: background completion cannot be verified; files have been retained.".into());
    }

    if delete_worktree {
        if let Some(reason) = refuse_archived_file_delete(&entry) {
            return Err(reason);
        }
        let wt_path = entry.worktree_path.clone().unwrap_or_default();
        let branch_to_delete = if delete_branch {
            entry.git_branch.clone()
        } else {
            None
        };
        let _fence = state.fence_checkout_removal(Path::new(&wt_path), |snapshot| {
            refuse_checkout_in_use(snapshot, Path::new(&wt_path), &[])?;
            crate::checkout_claims::refuse_in(Path::new(&wt_path), None)
        })?;
        tokio::task::spawn_blocking(move || {
            crate::git::git_remove_worktree(
                Path::new(&wt_path),
                branch_to_delete.as_deref(),
                force_delete,
            )
        })
        .await
        .map_err(|e| format!("git_remove_worktree task join failed: {e}"))??;
    }

    if let Some(db) = app.try_state::<crate::database::DatabaseStore>() {
        db.consume_recovery_archive(&entry, None)?;
    }
    state.remove_archived_workspace(&archive_id)?;
    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub async fn archive_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    workspace_id: String,
) -> Result<String, String> {
    archive_workspace_impl(app, &state, &db, workspace_id).await
}

#[tauri::command]
pub async fn archive_workspace_without_teardown<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    workspace_id: String,
) -> Result<String, String> {
    archive_workspace_with_teardown_choice(app, &state, &db, workspace_id, &Checkpoint::default(), true)
        .await
}

#[tauri::command]
pub async fn unarchive_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    archive_id: String,
    select: Option<bool>,
) -> Result<String, String> {
    unarchive_workspace_impl_with_selection(app, &state, &db, archive_id, select.unwrap_or(true)).await
}

#[tauri::command]
pub async fn delete_archived_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    archive_id: String,
    delete_worktree: bool,
    delete_branch: bool,
    force_delete: bool,
) -> Result<(), String> {
    delete_archived_workspace_impl(
        app,
        &state,
        archive_id,
        delete_worktree,
        delete_branch,
        force_delete,
    )
    .await
}

#[tauri::command]
pub fn activate_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
) -> Result<(), String> {
    activate_workspace_impl(app, &state, workspace_id)
}

#[tauri::command]
pub fn touch_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
) -> Result<(), String> {
    if !state.touch_workspace(&workspace_id) {
        return Err(format!("No workspace found for {workspace_id}"));
    }
    hydrate_workspace(&app, &state, &workspace_id);
    crate::state::schedule_emit_app_state(&app);
    Ok(())
}

/// Shared workspace-switch implementation used by both the Tauri command
/// (sidebar / palette click) and the `activate_workspace` control-socket
/// command exposed via the `workspace_open` MCP tool.
///
/// Keeping the body in one place guarantees both surfaces have identical
/// side effects: the in-memory active id flip, the `populate_git_info`
/// background refresh, lazy PTY hydration via
/// `spawn_missing_ptys_for_workspace`, and the synchronous activation delta
/// emit that pushes the switch to any open UI. That emit also queues the
/// active id on the shared ordered/coalesced persistence stream, so no
/// caller blocks on SQLite and every switch surface restores identically.
pub(crate) fn activate_workspace_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    workspace_id: String,
) -> Result<(), String> {
    let activate_started = std::time::Instant::now();
    // Section timings feed the attribution harness: a slow activate must name
    // whether it was the locked state mutation or the delta emit, rather
    // than reporting one opaque total. SQLite runs after return on the shared
    // persistence worker.
    let mutate_started = std::time::Instant::now();
    let activated = state.activate_workspace_delta(&workspace_id);
    let mutate_ms = mutate_started.elapsed().as_secs_f64() * 1000.0;
    if let Some(delta) = activated {
        let emit_ms = run_activation_side_effects(&app, state, &workspace_id, delta);
        let elapsed_ms = activate_started.elapsed().as_millis();
        if elapsed_ms > 8 {
            eprintln!(
                "[codemux::workspace] activate_workspace({workspace_id}) returned in \
                 {elapsed_ms}ms (mutate={mutate_ms:.1}ms emit={emit_ms:.1}ms)"
            );
        }
        Ok(())
    } else {
        Err(format!("No workspace found for {workspace_id}"))
    }
}

fn run_activation_side_effects<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppStateStore,
    workspace_id: &str,
    delta: crate::state::RevisionedDelta,
) -> f64 {
    hydrate_workspace(app, state, workspace_id);

    let emit_started = std::time::Instant::now();
    crate::state::emit_activation_delta(app, delta);
    emit_started.elapsed().as_secs_f64() * 1000.0
}

fn hydrate_workspace<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppStateStore,
    workspace_id: &str,
) {
    // Kick off git refresh in a background thread — don't block the
    // activate click. `populate_git_info` runs 5-8 git subprocesses
    // (branch + upstream + ahead/behind + two diff-stat calls + status
    // with duplicated `diff --numstat`), which can hit 100-300ms on a
    // cold filesystem cache or a large repo. The 5s polling loop
    // reconciles, so worst case the sidebar shows slightly stale branch
    // info for one tick. `git_branch_info` handles non-git / detached /
    // corrupted repos without panicking, and the spawned thread emits
    // app state when done so the sidebar picks up the refresh.
    if let Some(cwd) = state.workspace_cwd(workspace_id) {
        let refresh_app = app.clone();
        let refresh_ws = workspace_id.to_string();
        std::thread::spawn(move || {
            let state: tauri::State<'_, AppStateStore> = refresh_app.state();
            if !populate_git_info(&state, &refresh_ws, Path::new(&cwd)) {
                return;
            }
            crate::state::schedule_emit_app_state(&refresh_app);
        });
    }

    let spawn_app = app.clone();
    let spawn_ws = workspace_id.to_string();
    std::thread::spawn(move || {
        terminal::spawn_missing_ptys_for_workspace(spawn_app, &spawn_ws);
    });
}

#[tauri::command]
pub fn rename_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
    title: String,
) -> Result<(), String> {
    if state.rename_workspace(&workspace_id, title) {
        crate::state::emit_app_state(&app);
        Ok(())
    } else {
        Err(format!("No workspace found for {workspace_id}"))
    }
}

#[tauri::command]
pub fn set_workspace_muted<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
    muted: bool,
) -> Result<(), String> {
    if state.set_workspace_muted(&workspace_id, muted) {
        crate::state::emit_app_state(&app);
        Ok(())
    } else {
        Err(format!("No workspace found for {workspace_id}"))
    }
}

#[tauri::command]
pub fn set_workspace_pinned<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
    pinned: bool,
) -> Result<(), String> {
    if state.set_workspace_pinned(&workspace_id, pinned)? {
        crate::state::emit_app_state(&app);
    }
    Ok(())
}

// `async fn` so this command runs on Tokio's worker pool instead of the GTK
// main thread. User-defined teardown scripts shell out to arbitrary commands
// — typically fast (`docker compose down`) but can stall on a hung process —
// and we'd rather not freeze the UI while one runs. Mirrors the fix in
// `close_workspace_with_worktree`.
#[tauri::command]
pub async fn close_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    workspace_id: String,
    force_delete: Option<bool>,
) -> Result<String, String> {
    close_workspace_tracked(app, &state, &db, workspace_id, CloseRoute::Plain, false, None, force_delete, CommitLoss::Allow, &Checkpoint::default())
        .await
        .map(|closed| closed.fallback)
}

#[tauri::command]
pub fn split_pane<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    pane_id: String,
    direction: String,
    select: Option<bool>,
) -> Result<String, String> {
    split_pane_impl_with_selection(app, &state, pane_id, direction, select.unwrap_or(true))
}

#[tauri::command]
pub fn activate_pane<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    pane_id: String,
    select: Option<bool>,
) -> Result<(), String> {
    if state.activate_pane_with_selection(&pane_id, select.unwrap_or(true)) {
        crate::state::emit_app_state(&app);
        Ok(())
    } else {
        Err(format!("No pane found for {pane_id}"))
    }
}

#[tauri::command]
pub fn cycle_pane<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    step: isize,
) -> Result<String, String> {
    let pane_id = state
        .pane_navigation_target(step)
        .ok_or_else(|| "No pane navigation target available".to_string())?;

    if state.activate_pane(&pane_id.0) {
        crate::state::emit_app_state(&app);
        Ok(pane_id.0)
    } else {
        Err(format!("No pane found for {}", pane_id.0))
    }
}

#[tauri::command]
pub async fn close_pane<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    pane_id: String,
    select: Option<bool>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppStateStore>();
        close_pane_impl_with_selection(app.clone(), &state, pane_id, select.unwrap_or(true))
    }).await.map_err(|error| error.to_string())?
}

pub(crate) fn close_pane_impl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    pane_id: String,
) -> Result<Option<String>, String> {
    close_pane_impl_with_selection(app, state, pane_id, true)
}

pub(crate) fn close_pane_impl_with_selection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &AppStateStore,
    pane_id: String,
    select: bool,
) -> Result<Option<String>, String> {
    let removed_browser_id = state.pane_browser_id(&pane_id);
    let (removed, terminal_close) = crate::state::with_terminal_close_layout_lock(|| {
        let intent = LayoutCloseIntent::Pane(pane_id.clone());
        let (_scope, terminal_close) = commit_closed_terminals(&app, state, intent, &Checkpoint::default())?;
        let removed = state.close_pane_with_selection(&pane_id, select).unwrap_or(None);
        Ok::<_, String>((removed, terminal_close))
    })?;
    state.clear_manual_monitors_for_panes(&[pane_id.clone()]);

    terminal_close.finish(&app);

    if let Some(browser_id) = removed_browser_id {
        state.detach_agent_browser_from_pane(&browser_id, true);
    }

    crate::state::emit_app_state(&app);
    Ok(removed.map(|session_id| session_id.0))
}

#[tauri::command]
pub fn swap_panes<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    source_pane_id: String,
    target_pane_id: String,
    select: Option<bool>,
) -> Result<(), String> {
    state.swap_panes_with_selection(&source_pane_id, &target_pane_id, select.unwrap_or(true))?;
    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub fn resize_split<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    pane_id: String,
    child_sizes: Vec<f32>,
) -> Result<(), String> {
    state.resize_split(&pane_id, child_sizes)?;
    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub fn set_ai_commit_message_enabled<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    enabled: bool,
) -> Result<(), String> {
    state.set_ai_commit_message_enabled(enabled);
    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub fn set_ai_commit_message_cli<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    cli: Option<String>,
) -> Result<(), String> {
    state.set_ai_commit_message_cli(cli);
    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub fn set_ai_commit_message_model<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    model: Option<String>,
) -> Result<(), String> {
    state.set_ai_commit_message_model(model);
    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub fn create_tab<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
    kind: String,
    select: Option<bool>,
) -> Result<String, String> {
    let kind = match kind.as_str() {
        "terminal" => TabKind::Terminal,
        "browser" => TabKind::Browser,
        "diff" => TabKind::Diff,
        "editor" => TabKind::Editor,
        _ => return Err(format!("Unsupported tab kind: {kind}")),
    };

    let (tab_id, session_id) =
        state.create_tab_with_selection(&workspace_id, kind, select.unwrap_or(true))?;

    if let Some(session_id) = session_id {
        terminal::spawn_pty_for_session(app.clone(), session_id.0);
    }

    crate::state::emit_app_state(&app);
    Ok(tab_id)
}

#[cfg(test)]
mod create_tab_selection_tests {
    use super::*;
    use tauri::Manager;

    #[test]
    fn background_tab_creation_keeps_desktop_and_workspace_selection() {
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        let state = app.state::<AppStateStore>();
        let background =
            state.create_workspace_at_path(std::path::PathBuf::from("/tmp/background"));
        let desktop = state.create_workspace_at_path(std::path::PathBuf::from("/tmp/desktop"));
        assert!(state.activate_workspace(&desktop.0));
        let before = state.snapshot();
        let background_before = before
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == background)
            .unwrap();
        let desktop_before = before
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == desktop)
            .unwrap();
        let background_tab = background_before.active_tab_id.clone();
        let background_surface = background_before.active_surface_id.clone();
        let desktop_tab = desktop_before.active_tab_id.clone();

        let tab_id = create_tab(
            app.handle().clone(),
            state,
            background.0.clone(),
            "browser".into(),
            Some(false),
        )
        .unwrap();

        let after = app.state::<AppStateStore>().snapshot();
        assert_eq!(after.active_workspace_id, desktop);
        let background_after = after
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == background)
            .unwrap();
        assert_eq!(background_after.tabs.len(), 2);
        assert!(background_after.tabs.iter().any(|tab| tab.tab_id == tab_id));
        assert_eq!(background_after.active_tab_id, background_tab);
        assert_eq!(background_after.active_surface_id, background_surface);
        assert_eq!(after
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == desktop)
            .unwrap()
            .active_tab_id, desktop_tab);
    }
}

#[tauri::command]
pub async fn close_tab<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    workspace_id: String,
    tab_id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || close_tab_sync(app, workspace_id, tab_id))
        .await.map_err(|error| error.to_string())?
}

fn close_tab_sync<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    workspace_id: String,
    tab_id: String,
) -> Result<(), String> {
    let state = app.state::<AppStateStore>();
    let (result, terminal_close) = crate::state::with_terminal_close_layout_lock(|| {
        let intent = LayoutCloseIntent::Tab { workspace_id: workspace_id.clone(), tab_id: tab_id.clone() };
        let (_scope, terminal_close) = commit_closed_terminals(&app, &state, intent, &Checkpoint::default())?;
        let result = state.close_tab(&workspace_id, &tab_id).unwrap_or_else(|_| crate::state::CloseTabResult {
            removed_sessions: Vec::new(),
            removed_browser_ids: Vec::new(),
            removed_agent_chat_threads: Vec::new(),
        });
        Ok::<_, String>((result, terminal_close))
    })?;

    crate::commands::agent_chat::shutdown_agent_chat_threads(
        &app,
        result.removed_agent_chat_threads,
    );

    terminal_close.finish(&app);

    for browser_id in &result.removed_browser_ids {
        state.detach_agent_browser_from_pane(&browser_id.0, false);
    }

    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub fn activate_tab<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
    tab_id: String,
) -> Result<(), String> {
    state.activate_tab(&workspace_id, &tab_id)?;
    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub fn rename_tab<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
    tab_id: String,
    title: String,
) -> Result<(), String> {
    state.rename_tab(&workspace_id, &tab_id, title)?;
    crate::state::emit_app_state(&app);
    Ok(())
}

// `async fn` so `populate_git_info_async`'s 5-8 git subprocesses run on the
// blocking pool instead of the GTK main thread. Same pattern as
// `commands/git.rs` — see the note at the top of that file.
#[tauri::command]
pub async fn refresh_workspace_git_info<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
) -> Result<(), String> {
    let snapshot = state.snapshot();
    let workspace = snapshot
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id)
        .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;
    let cwd = workspace.cwd.clone();
    populate_git_info_async(&state, &workspace_id, PathBuf::from(&cwd)).await;
    crate::state::emit_app_state(&app);
    Ok(())
}

/// Switch a workspace's repo to its default branch (main / master / origin
/// HEAD). On success, refresh git info synchronously so the sidebar label
/// updates without waiting for the 5s polling loop. On failure, return the
/// git stderr verbatim for the frontend to surface as a toast.
///
/// Used by the sidebar's right-click "Checkout default branch" action to
/// close the intent gap where `Open ↵ main` attaches to a repo currently on
/// a different branch (attach-only by design — no HEAD mutation).
///
/// `async fn` so neither the checkout itself (which can be slow on large
/// repos) nor the follow-up git-info gather runs on the GTK main thread.
#[tauri::command]
pub async fn checkout_default_branch_in_workspace<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
) -> Result<String, String> {
    let cwd = {
        let snapshot = state.snapshot();
        snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .map(|w| w.cwd.clone())
            .ok_or_else(|| "Workspace not found".to_string())?
    };
    let repo_path = PathBuf::from(&cwd);

    let checkout_result = {
        let repo_path = repo_path.clone();
        tokio::task::spawn_blocking(move || crate::git::checkout_default_branch(&repo_path))
            .await
            .map_err(|e| format!("checkout_default_branch task join failed: {e}"))?
    };

    match checkout_result {
        Ok(Some(branch)) => {
            populate_git_info_async(&state, &workspace_id, repo_path).await;
            crate::state::emit_app_state(&app);
            Ok(branch)
        }
        Ok(None) => Err("No default branch could be determined for this repo.".to_string()),
        Err(stderr) => Err(stderr),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EditorInfo {
    pub id: String,
    pub name: String,
    pub command: String,
}

static DETECTED_EDITORS: OnceLock<Vec<EditorInfo>> = OnceLock::new();

// Order matters: this is the order shown in the IDE launcher dropdown when
// multiple editors are detected, and the first installed entry becomes the
// auto-picked default on first run. Roughly: VS Code family → AI-first
// editors → other modern GUI editors → JetBrains family → other GUI.
const EDITOR_CANDIDATES: &[(&str, &str)] = &[
    ("code", "VS Code"),
    ("cursor", "Cursor"),
    ("windsurf", "Windsurf"),
    ("trae", "Trae"),
    ("codium", "VSCodium"),
    ("zed", "Zed"),
    ("fleet", "Fleet"),
    ("lapce", "Lapce"),
    ("idea", "IntelliJ IDEA"),
    ("pycharm", "PyCharm"),
    ("phpstorm", "PhpStorm"),
    ("webstorm", "WebStorm"),
    ("goland", "GoLand"),
    ("rubymine", "RubyMine"),
    ("clion", "CLion"),
    ("rider", "Rider"),
    ("datagrip", "DataGrip"),
    ("studio", "Android Studio"),
    ("sublime_text", "Sublime Text"),
];

/// Well-known Windows install paths, checked when an editor isn't on PATH.
/// VS Code / Cursor / Zed are installed per-user under `%LOCALAPPDATA%\Programs\`
/// by default and don't always add themselves to PATH. Hit ratio is high for
/// these three; JetBrains installers vary too much to hardcode and users who
/// run those typically have the IDE on PATH via JetBrains Toolbox's shims.
#[cfg(windows)]
const WINDOWS_EDITOR_FALLBACKS: &[(&str, &[&str])] = &[
    (
        "code",
        &[
            r"Microsoft VS Code\Code.exe",
            r"Microsoft VS Code Insiders\Code - Insiders.exe",
        ],
    ),
    ("cursor", &[r"cursor\Cursor.exe"]),
    ("windsurf", &[r"Windsurf\Windsurf.exe"]),
    ("trae", &[r"Trae\Trae.exe"]),
    ("codium", &[r"VSCodium\VSCodium.exe"]),
    ("zed", &[r"Zed\Zed.exe"]),
    ("lapce", &[r"Lapce\lapce.exe"]),
];

/// Resolve an editor command to an absolute path:
/// 1. `which::which(cmd)` walks `PATH` with the right executable extension
///    semantics on each OS (`.exe`/`.cmd`/`.bat` via `PATHEXT` on Windows).
/// 2. On Windows, if `PATH` lookup fails, check well-known per-user install
///    paths under `%LOCALAPPDATA%\Programs\` and `%ProgramFiles%\`.
/// Returns the full path as a `String` on success, `None` if not installed.
fn resolve_editor_command(cmd: &str) -> Option<String> {
    if let Ok(path) = which::which(cmd) {
        return Some(path.display().to_string());
    }
    #[cfg(windows)]
    {
        let fallbacks = WINDOWS_EDITOR_FALLBACKS
            .iter()
            .find(|(id, _)| *id == cmd)
            .map(|(_, paths)| *paths)
            .unwrap_or(&[]);
        let roots = windows_install_roots();
        for rel in fallbacks {
            for root in &roots {
                let candidate = std::path::Path::new(root).join(rel);
                if candidate.is_file() {
                    return Some(candidate.display().to_string());
                }
            }
        }
    }
    None
}

/// Returns the search roots where per-user and system-wide editor installs
/// typically live on Windows: `%LOCALAPPDATA%\Programs`, `%ProgramFiles%`,
/// and `%ProgramFiles(x86)%`. Missing env vars are skipped silently.
#[cfg(windows)]
fn windows_install_roots() -> Vec<String> {
    let mut roots = Vec::new();
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        roots.push(format!(r"{}\Programs", local_app_data));
    }
    if let Ok(program_files) = std::env::var("ProgramFiles") {
        roots.push(program_files);
    }
    if let Ok(program_files_x86) = std::env::var("ProgramFiles(x86)") {
        roots.push(program_files_x86);
    }
    roots
}

fn find_editors() -> Vec<EditorInfo> {
    EDITOR_CANDIDATES
        .iter()
        .filter_map(|(cmd, name)| {
            resolve_editor_command(cmd).map(|resolved| EditorInfo {
                id: cmd.to_string(),
                name: name.to_string(),
                command: resolved,
            })
        })
        .collect()
}

#[tauri::command]
pub fn detect_editors() -> Vec<EditorInfo> {
    DETECTED_EDITORS.get_or_init(find_editors).clone()
}

#[tauri::command]
pub fn open_in_editor(editor_id: String, path: String) -> Result<(), String> {
    let editors = DETECTED_EDITORS.get_or_init(find_editors);
    let editor = editors
        .iter()
        .find(|e| e.id == editor_id)
        .ok_or_else(|| format!("Editor not found: {editor_id}"))?;
    let mut cmd = crate::execution::host_command(&editor.command);
    cmd.arg(&path);
    // Intentionally NOT calling `sanitize_gui_env_std` here. The
    // standing project rule strips DISPLAY/WAYLAND_DISPLAY/XDG_* so
    // agent-spawned processes can't pop windows on the user's
    // session — but `open_in_editor` is the *opposite* case: the
    // user explicitly clicked "open this file in my editor" and the
    // editor must inherit the GUI env to render a window. Stripping
    // it here makes the spawn succeed silently with no visible
    // result (Wayland/X11 reject the window because the env was
    // unset). This is the same exception class as explicitly requested
    // desktop-control commands such as `hyprctl` and `ydotool`.
    cmd.spawn()
        .map_err(|e| format!("Failed to open editor: {e}"))?;
    Ok(())
}

fn bind_workspace_lifecycle(
    db: &crate::database::DatabaseStore,
    workspace_id: &str,
    paths: Result<LifecyclePaths, String>,
) -> Result<LifecyclePaths, String> {
    let mut paths = paths?;
    paths.bind_to_workspace(db, workspace_id)?;
    Ok(paths)
}

fn spawn_setup_scripts<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppStateStore,
    db: &crate::database::DatabaseStore,
    workspace_id: &str,
    paths: Result<LifecyclePaths, String>,
    checkpoint: &Checkpoint,
) {
    let paths = match paths {
        Ok(paths) => paths,
        Err(error) => {
            eprintln!("[codemux::scripts] Setup failed for workspace {workspace_id}: {error}");
            return;
        }
    };
    let config = paths.automatic_config(db);

    let (ws_title, ws_branch) = {
        let snapshot = state.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id);
        let title = ws.map(|w| w.title.clone()).unwrap_or_default();
        let branch = ws.and_then(|w| w.git_branch.clone());
        (title, branch)
    };
    let port = crate::scripts::allocate_workspace_port(workspace_id);

    let ws_id = workspace_id.to_string();
    let app2 = app.clone();
    let checkpoint = checkpoint.background();

    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if let Err(error) = crate::scripts::run_setup_pipeline(
            crate::scripts::ScriptLocation::Checked(&paths), &ws_title, &ws_id, &app2, Some(&config),
            ws_branch.as_deref(), Some(port), &checkpoint,
        ) {
            eprintln!("[codemux::scripts] Setup failed for workspace {ws_id}: {error}");
        }
    });
}

#[tauri::command]
pub fn get_workspace_config(path: String) -> Option<WorkspaceConfig> {
    crate::config::workspace_config::read_workspace_config(Path::new(&path))
}

#[tauri::command]
pub fn has_codemuxinclude(path: String) -> bool {
    let root = crate::scripts::resolve_root_path(Path::new(&path));
    root.join(".codemuxinclude").exists()
}

#[tauri::command]
pub fn run_workspace_setup<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    workspace_id: String,
) -> Result<(), String> {
    let (cwd, title, branch) = {
        let snapshot = state.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;
        (ws.cwd.clone(), ws.title.clone(), ws.git_branch.clone())
    };
    let port = crate::scripts::allocate_workspace_port(&workspace_id);
    let config = crate::config::workspace_config::read_effective_config(Path::new(&cwd), &db);
    crate::scripts::run_setup_scripts(
        Path::new(&cwd), &title, &workspace_id, &app, config,
        branch.as_deref(), Some(port),
    )
}

#[tauri::command(async)]
pub fn run_project_dev_command<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    db: State<'_, crate::database::DatabaseStore>,
    pty_state: State<'_, crate::terminal::PtyState>,
    workspace_id: String,
    force_new: bool,
) -> Result<(), String> {
    let (cwd, project_root) = {
        let snapshot = state.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;
        (ws.cwd.clone(), ws.project_root.clone())
    };

    let config_path = project_root
        .as_ref()
        .map(|p| PathBuf::from(p))
        .unwrap_or_else(|| PathBuf::from(&cwd));
    let config = crate::config::workspace_config::read_effective_config(&config_path, &db);
    let run_cmd = config
        .and_then(|c| c.run)
        .ok_or_else(|| {
            "No run command configured. Set one in Settings → Workspaces → Projects.".to_string()
        })?;

    let existing_run_tab = if force_new {
        None
    } else {
        let snapshot = state.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id);
        ws.and_then(|w| {
            w.tabs
                .iter()
                .find(|t| t.title == "Workspace Run" && t.kind == TabKind::Terminal)
                .map(|t| (t.tab_id.clone(), t.surface_id.clone()))
        })
    };

    if let Some((tab_id, surface_id)) = existing_run_tab {
        state.activate_tab(&workspace_id, &tab_id).ok();

        if let Some(surface_id) = surface_id {
            let session_id = {
                let snapshot = state.snapshot();
                let ws = snapshot
                    .workspaces
                    .iter()
                    .find(|w| w.workspace_id.0 == workspace_id);
                ws.and_then(|w| {
                    w.surfaces
                        .iter()
                        .find(|s| s.surface_id == surface_id)
                        .and_then(|s| {
                            crate::state::session_id_for_pane(&s.root, &s.active_pane_id)
                        })
                })
            };

            if let Some(session_id) = session_id {
                let data = format!("\x03\n{}\n", run_cmd);
                crate::terminal::write_to_pty_by_session(
                    &pty_state,
                    &session_id.0,
                    &data,
                )?;
            }
        }
    } else {
        let (tab_id, session_id) = state.create_tab(&workspace_id, TabKind::Terminal)?;

        if let Some(session_id) = &session_id {
            terminal::spawn_pty_for_session(app.clone(), session_id.0.clone());
        }

        state
            .rename_tab(&workspace_id, &tab_id, "Workspace Run".to_string())
            .ok();

        if let Some(session_id) = session_id {
            let cmd = run_cmd.clone();
            let sessions = pty_state.sessions.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(300));
                let data = format!("{}\n", cmd);
                if let Err(error) =
                    terminal::write_pty_input_sync(&sessions, &session_id.0, data.as_bytes())
                {
                    eprintln!("[codemux::scripts] Failed to write run command: {error}");
                }
            });
        }
    }

    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub fn reorder_tabs<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
    tab_ids: Vec<String>,
) -> Result<(), String> {
    if state.reorder_tabs(&workspace_id, tab_ids) {
        crate::state::emit_app_state(&app);
        Ok(())
    } else {
        Err("Failed to reorder tabs".to_string())
    }
}

#[cfg(test)]
mod phase_1_5_workspace_create_path_tests {
    use super::*;
    use crate::state::AppStateStore;

    #[test]
    fn create_workspace_at_path_uses_supplied_cwd() {
        let store = AppStateStore::default();
        let target = PathBuf::from("/tmp/codemux-phase-1-5-cwd-test");
        let ws_id = store.create_workspace_at_path(target.clone());

        let snapshot = store.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == ws_id)
            .expect("newly created workspace must appear in snapshot");
        assert_eq!(
            ws.cwd,
            target.display().to_string(),
            "create_workspace_at_path must store the supplied path verbatim — \
             the workspace_create path-bug fix depends on this contract"
        );
    }

}

#[cfg(test)]
mod phase_1_6_close_tests {
    use super::*;
    use crate::state::{AppStateStore, SplitDirection, WorkspacePresetLayout};

    #[test]
    fn close_workspace_removes_it_and_rejects_unknown_ids() {
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/phase-1-6-close-ws"),
            WorkspacePresetLayout::Single,
        );
        assert!(store.snapshot().workspaces.iter().any(|w| w.workspace_id == ws_id));
        assert!(store.close_workspace(&ws_id.0).is_ok(), "close should succeed");
        assert!(
            !store.snapshot().workspaces.iter().any(|w| w.workspace_id == ws_id),
            "closed workspace must NOT appear in snapshot post-close"
        );

        let err = match store.close_workspace("workspace-does-not-exist") {
            Ok(_) => panic!("closing unknown id must error, got Ok"),
            Err(e) => e,
        };
        assert!(
            err.to_lowercase().contains("not found")
                || err.to_lowercase().contains("no workspace"),
            "unexpected error string: {err}"
        );
    }

    #[test]
    fn close_pane_removes_a_split_pane_then_the_last_leaves_workspace_empty() {
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/phase-1-6-close-pane"),
            WorkspacePresetLayout::Single,
        );
        let workspace = || {
            store
                .snapshot()
                .workspaces
                .into_iter()
                .find(|w| w.workspace_id == ws_id)
                .expect("workspace must still exist")
        };
        let active_pane = workspace().surfaces[0].active_pane_id.0.clone();

        store
            .split_pane(&active_pane, SplitDirection::Horizontal)
            .expect("split must succeed");
        let ws_after_split = workspace();
        let panes = crate::state::collect_terminal_sessions(&ws_after_split.surfaces);
        assert_eq!(panes.len(), 2, "expected 2 panes after split, got {panes:?}");

        let target_pane_id = pick_non_active_pane(&ws_after_split.surfaces[0].root, &active_pane)
            .expect("split should have produced a second pane");
        let removed = store.close_pane(&target_pane_id).expect("close_pane must succeed");
        assert!(removed.is_some(), "closing a terminal pane returns its session_id");
        let panes = crate::state::collect_terminal_sessions(&workspace().surfaces);
        assert_eq!(panes.len(), 1, "exactly one pane must remain; got {panes:?}");

        store.close_pane(&active_pane).expect("close_pane succeeds");
        let ws_after = workspace();
        assert!(ws_after.surfaces.is_empty(), "surfaces must be cleared");
        assert!(ws_after.tabs.is_empty(), "tabs must be cleared");
    }

    fn pick_non_active_pane(
        node: &crate::state::PaneNodeSnapshot,
        exclude: &str,
    ) -> Option<String> {
        use crate::state::PaneNodeSnapshot;
        match node {
            PaneNodeSnapshot::Terminal { pane_id, .. } if pane_id.0 != exclude => {
                Some(pane_id.0.clone())
            }
            PaneNodeSnapshot::Terminal { .. } => None,
            PaneNodeSnapshot::Browser { pane_id, .. } if pane_id.0 != exclude => {
                Some(pane_id.0.clone())
            }
            PaneNodeSnapshot::Browser { .. } => None,
            PaneNodeSnapshot::AgentChat { pane_id, .. } if pane_id.0 != exclude => {
                Some(pane_id.0.clone())
            }
            PaneNodeSnapshot::AgentChat { .. } => None,
            PaneNodeSnapshot::Split { children, .. } => {
                children.iter().find_map(|c| pick_non_active_pane(c, exclude))
            }
        }
    }
}

#[cfg(test)]
mod editor_detection_tests {
    use super::*;

    #[test]
    fn resolve_editor_command_resolves_path_binaries_and_misses_cleanly() {
        let path = resolve_editor_command("git")
            .expect("git is expected to be on PATH on every dev/CI machine");
        assert!(
            std::path::Path::new(&path).exists(),
            "resolved path does not exist on disk: {path:?}"
        );
        for missing in ["codemux-definitely-not-a-real-binary-xyz", ""] {
            let resolved = resolve_editor_command(missing);
            assert!(resolved.is_none(), "{missing:?} resolved to {resolved:?}");
        }
    }

    /// Windows-only: the fallback path must not panic when `%LOCALAPPDATA%`
    /// or `%ProgramFiles%` are missing from the environment. Simulates a
    /// stripped environment to make sure `windows_install_roots()` returns
    /// gracefully rather than unwrapping an `Err`.
    #[cfg(windows)]
    #[test]
    fn windows_install_roots_tolerates_missing_env_vars() {
        // SAFETY: tests run single-threaded by default per crate, but env
        // mutation is still a footgun. We snapshot + restore the three
        // vars we touch to keep sibling tests unaffected.
        let snapshot = [
            ("LOCALAPPDATA", std::env::var("LOCALAPPDATA").ok()),
            ("ProgramFiles", std::env::var("ProgramFiles").ok()),
            ("ProgramFiles(x86)", std::env::var("ProgramFiles(x86)").ok()),
        ];

        for (key, _) in &snapshot {
            std::env::remove_var(key);
        }
        let roots = windows_install_roots();
        assert!(
            roots.is_empty(),
            "expected empty roots when all env vars are unset, got: {roots:?}"
        );

        for (key, value) in &snapshot {
            if let Some(v) = value {
                std::env::set_var(key, v);
            }
        }
    }

    /// Windows-only: when `%LOCALAPPDATA%` IS set, the helper should
    /// produce a `\Programs`-suffixed root as the first entry. Guards
    /// against future refactors accidentally dropping the suffix.
    #[cfg(windows)]
    #[test]
    fn windows_install_roots_parses_localappdata_with_programs_suffix() {
        let saved = std::env::var("LOCALAPPDATA").ok();
        std::env::set_var("LOCALAPPDATA", r"C:\Users\test\AppData\Local");
        let roots = windows_install_roots();
        match saved {
            Some(v) => std::env::set_var("LOCALAPPDATA", v),
            None => std::env::remove_var("LOCALAPPDATA"),
        }

        assert!(
            roots.iter().any(|r| r == r"C:\Users\test\AppData\Local\Programs"),
            "expected LOCALAPPDATA\\Programs in roots, got: {roots:?}"
        );
    }

}

#[cfg(test)]
mod git_info_tests {

    use super::*;
    use std::process::Command;
    use tempfile::TempDir;

    fn run_git(repo: &std::path::Path, args: &[&str]) {
        let status = Command::new("git")
            .args(args)
            .current_dir(repo)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@test.invalid")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@test.invalid")
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    }

    #[test]
    fn gather_workspace_git_info_returns_defaults_for_non_git_paths() {
        let tmp = TempDir::new().expect("tempdir");
        let missing = std::path::Path::new("/nonexistent/codemux/test/path/xyz");
        for path in [tmp.path(), missing] {
            let info = gather_workspace_git_info(path);
            assert!(!info.is_git, "{path:?}");
            assert!(info.branch.is_none(), "{path:?}");
            assert_eq!(info.ahead, 0);
            assert_eq!(info.behind, 0);
            assert_eq!(info.additions, 0);
            assert_eq!(info.deletions, 0);
            assert_eq!(info.changed_files, 0);
        }
    }

    #[test]
    fn gather_workspace_git_info_flips_is_git_after_git_init() {
        let tmp = TempDir::new().expect("tempdir");

        std::fs::write(tmp.path().join(".env"), "SECRET=x").expect("write .env");

        assert!(
            !gather_workspace_git_info(tmp.path()).is_git,
            "a plain folder must report is_git=false before init"
        );

        crate::git::git_init_no_commit(tmp.path()).expect("git_init_no_commit");

        assert!(
            gather_workspace_git_info(tmp.path()).is_git,
            "freshly-initialized repo must report is_git=true"
        );

        let head = std::process::Command::new("git")
            .args(["rev-parse", "--verify", "HEAD"])
            .current_dir(tmp.path())
            .output()
            .expect("run git rev-parse");
        assert!(
            !head.status.success(),
            "HEAD must be unborn after a bare init (no commit), got: {head:?}"
        );

        let status = std::process::Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(tmp.path())
            .output()
            .expect("run git status");
        assert!(status.status.success(), "git status failed: {status:?}");
        let porcelain = String::from_utf8_lossy(&status.stdout);
        assert!(
            porcelain.lines().any(|l| l == "?? .env"),
            "the .env file must be UNTRACKED (`?? .env`), not staged; \
             porcelain was: {porcelain:?}"
        );
    }

    #[test]
    fn gather_workspace_git_info_reports_branch_and_changed_files() {
        let tmp = TempDir::new().expect("tempdir");
        let repo = tmp.path();
        run_git(repo, &["init", "-q", "-b", "main"]);
        run_git(repo, &["commit", "--allow-empty", "-q", "-m", "initial"]);

        let info = gather_workspace_git_info(repo);
        assert_eq!(info.branch.as_deref(), Some("main"));
        assert_eq!(info.changed_files, 0);
        assert_eq!(info.additions, 0);
        assert_eq!(info.deletions, 0);

        std::fs::write(repo.join("untracked.txt"), "hi").expect("write file");
        let info = gather_workspace_git_info(repo);
        assert!(
            info.changed_files >= 1,
            "untracked file should be counted, got {}",
            info.changed_files,
        );
    }

    #[tokio::test]
    async fn populate_git_info_async_writes_branch_into_state() {
        let tmp = TempDir::new().expect("tempdir");
        let repo = tmp.path();
        run_git(repo, &["init", "-q", "-b", "main"]);
        run_git(repo, &["commit", "--allow-empty", "-q", "-m", "initial"]);

        let state = AppStateStore::default();
        let workspace_id = state.create_workspace_at_path(repo.to_path_buf());

        populate_git_info_async(&state, &workspace_id.0, repo.to_path_buf()).await;

        let snapshot = state.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id.0)
            .expect("workspace exists");
        assert_eq!(ws.git_branch.as_deref(), Some("main"));
    }
}

#[cfg(test)]
mod archive_guard_tests {

    use super::*;
    use crate::state::{build_archive_entry, AppStateStore};

    fn sample_workspace() -> crate::state::WorkspaceSnapshot {
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_at_path(PathBuf::from("/tmp/archive-guard"));
        store
            .snapshot()
            .workspaces
            .iter()
            .find(|w| w.workspace_id == ws_id)
            .cloned()
            .expect("workspace exists")
    }

    #[test]
    fn is_undeletable_root_truth_table() {
        assert!(is_undeletable_root(true, Some("worktree"), Some("/tmp/wt")));
        assert!(is_undeletable_root(false, Some("main"), Some("/tmp/wt")));
        assert!(is_undeletable_root(false, None, None));
        assert!(is_undeletable_root(false, Some("worktree"), None));
        assert!(
            !is_undeletable_root(false, Some("worktree"), Some("/tmp/wt")),
            "an unprotected per-branch worktree is the one deletable case"
        );
        assert!(!is_undeletable_root(false, None, Some("/tmp/wt")));
    }

    #[test]
    fn worktree_removal_guard_allows_only_disposable_worktrees() {
        let wt = Some("/tmp/archive-guard-wt");
        for (protected, kind, worktree, refusal) in [
            (false, Some("main"), wt, Some("")),
            (true, None, wt, Some("root checkout")),
            (false, None, None, Some("")),
            (false, None, wt, None),
        ] {
            let mut ws = sample_workspace();
            ws.protected = protected;
            ws.workspace_kind = kind.map(Into::into);
            ws.worktree_path = worktree.map(Into::into);
            let reason = refuse_worktree_removal(&ws);
            match refusal {
                Some(text) => assert!(
                    reason.as_deref().is_some_and(|r| r.contains(text)),
                    "{protected} {kind:?} {worktree:?}: {reason:?}"
                ),
                None => assert!(reason.is_none(), "{reason:?}"),
            }
        }
    }

    #[test]
    fn archived_file_delete_guard_allows_only_disposable_worktree_entries() {
        let wt = Some("/tmp/archive-guard-wt");
        for (protected, kind, worktree, refusal) in [
            (true, Some("worktree"), wt, Some("project root checkout")),
            (false, Some("main"), wt, Some("")),
            (false, None, None, Some("")),
            (false, Some("worktree"), wt, None),
        ] {
            let mut ws = sample_workspace();
            ws.protected = protected;
            ws.workspace_kind = kind.map(Into::into);
            ws.worktree_path = worktree.map(Into::into);
            let reason = refuse_archived_file_delete(&build_archive_entry(&ws));
            match refusal {
                Some(text) => assert!(
                    reason.as_deref().is_some_and(|r| r.contains(text)),
                    "{protected} {kind:?} {worktree:?}: {reason:?}"
                ),
                None => assert!(reason.is_none(), "{reason:?}"),
            }
        }
    }

    #[test]
    fn archive_refuses_attach_only_and_remote_workspaces() {
        for (attach_only, host_id, refusal) in [
            (true, None, Some("Attach-in-place")),
            (false, Some(42), Some("Remote workspaces can't be archived")),
            (false, None, None),
        ] {
            let mut ws = sample_workspace();
            ws.attach_only = attach_only;
            ws.host_id = host_id;
            let reason = archive_refusal_reason(&ws);
            match refusal {
                Some(text) => assert!(
                    reason.as_deref().is_some_and(|r| r.contains(text)),
                    "{reason:?}"
                ),
                None => assert!(reason.is_none(), "{reason:?}"),
            }
        }
    }

    #[test]
    fn chat_child_delete_refusal_does_not_call_it_the_root_checkout() {
        let mut ws = sample_workspace();
        ws.worktree_path = None;
        ws.protected = false;
        ws.workspace_kind = None;
        ws.parent_workspace_id = Some("workspace-parent".into());
        let reason = refuse_worktree_removal(&ws).expect("a chat child owns no files");
        assert!(!reason.contains("root checkout"), "{reason}");
        assert!(reason.contains("Archive or close it instead"), "{reason}");
    }

    #[tokio::test]
    async fn chat_children_sharing_a_folder_archive_and_restore_independently() {
        if crate::state::run_with_isolated_layout(
            "commands::workspace::archive_guard_tests::chat_children_sharing_a_folder_archive_and_restore_independently",
        ) {
            return;
        }
        use tauri::Manager;
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().display().to_string();
        let store = AppStateStore::default();
        let parent = store.create_empty_workspace_at_path(dir.path().to_path_buf()).0;
        let mut children = vec![];
        for title in ["Child A", "Child B"] {
            let id = AppStateStore::reserve_workspace_id();
            store.create_chat_child_workspace(&id, &parent, &cwd, title).unwrap();
            children.push(id.0);
        }
        let app = tauri::test::mock_app();
        app.manage(store);
        app.manage(crate::database::DatabaseStore::new_in_memory());
        app.manage(crate::terminal::PtyState::default());
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();

        let mut archives = vec![];
        for child in &children {
            archives.push(archive_workspace_impl(app.handle().clone(), &state, &db, child.clone()).await.unwrap());
        }
        let mut folder = build_archive_entry(&state.find_workspace(&parent).unwrap());
        folder.workspace_id = "workspace-gone".into();
        state.add_archived_workspace(folder);
        assert_eq!(state.archived_workspaces_list().len(), 3);

        let mut restored = vec![];
        for (archive, title) in archives.into_iter().zip(["Child A", "Child B"]) {
            let id = unarchive_workspace_impl_with_selection(
                app.handle().clone(), &state, &db, archive, false,
            )
            .await
            .unwrap();
            let ws = state.find_workspace(&id).unwrap();
            assert_ne!(id, parent);
            assert_eq!(ws.title, title);
            assert_eq!(ws.parent_workspace_id.as_deref(), Some(parent.as_str()));
            assert_eq!(ws.worktree_path, None);
            assert_eq!(ws.cwd, cwd);
            assert!(ws.tabs.is_empty(), "restore starts no terminal");
            restored.push(id);
        }
        assert_ne!(restored[0], restored[1]);
        assert_eq!(state.archived_workspaces_list().len(), 1, "only the folder entry is left");
        assert_eq!(state.snapshot().active_workspace_id.0, parent);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn consumed_recovery_archive_stays_closed_after_backup_restore() {
        const TEST: &str = "commands::workspace::archive_guard_tests::consumed_recovery_archive_stays_closed_after_backup_restore";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        let root = crate::test_isolation::isolated_root().unwrap();
        let db = crate::database::DatabaseStore::test_file(&root.join("closes.sqlite"));
        let app = tauri::test::mock_app();
        app.manage(db);
        app.manage(AppStateStore::default());
        let db = app.state::<crate::database::DatabaseStore>();
        let store = app.state::<AppStateStore>();
        let original = store.snapshot();
        let entry = crate::state::build_archive_entry(&original.workspaces[0]);
        let intent = LayoutCloseIntent::archive(entry.clone());
        let mut displaced = entry.clone();
        displaced.workspace_id = "earlier-workspace".into();
        displaced.archive_id = uuid::Uuid::new_v4().to_string();
        displaced.archived_at -= 1;
        db.record_layout_close(&LayoutCloseIntent::archive(displaced.clone()), &[]).unwrap();
        db.record_layout_close(&intent, &[]).unwrap();
        crate::state::restore_pending_layout_closes(&store, &[intent]).unwrap();

        let archived = store.snapshot();
        crate::state::TEST_RECOVERY_PENDING.with(|flag| flag.set(Some(true)));
        let delete = |files| delete_archived_workspace_impl(
            app.handle().clone(), &store, entry.archive_id.clone(), files, false, false,
        );
        assert!(delete(true).await.is_err(), "a root checkout cannot be deleted as a worktree");
        assert!(db.pending_archive(&entry).unwrap().is_some());
        delete(false).await.unwrap();
        db.consume_recovery_archive(&entry, None).unwrap();
        db.consume_recovery_archive(&entry, Some("late-replacement")).unwrap();
        let reopened = crate::database::DatabaseStore::test_file(&root.join("closes.sqlite"));
        let remaining = reopened.pending_layout_closes().unwrap();
        assert_eq!(remaining.len(), 2);
        let mut other = entry.clone();
        other.archive_id = uuid::Uuid::new_v4().to_string();
        other.workspace_id = "another-workspace".into();
        for mut snapshot in [archived, original, store.snapshot()] {
            snapshot.archived_workspaces.extend([displaced.clone(), other.clone()]);
            store.replace_snapshot(snapshot);
            for _ in 0..2 {
                crate::state::restore_pending_layout_closes(&store, &remaining).unwrap();
                assert!(store.find_archived_workspace(&entry.archive_id).is_none());
                assert!(store.find_workspace(&entry.workspace_id).is_none());
                assert!(store.find_archived_workspace(&displaced.archive_id).is_none());
                assert!(store.find_archived_workspace(&other.archive_id).is_some());
            }
        }
        crate::state::TEST_RECOVERY_PENDING.with(|flag| flag.set(Some(false)));
        crate::state::persist_layout_closes(&store, &reopened, &remaining).unwrap();
        assert!(reopened.pending_layout_closes().unwrap().is_empty());
    }

    fn archived_chat_fixture(db: &crate::database::DatabaseStore, entry: &crate::state::ArchivedWorkspaceSnapshot) {
        for (id, workspace, cwd, provider) in [
            ("archived-chat", entry.workspace_id.as_str(), entry.cwd.as_str(), "hermes"),
            ("other-provider", &entry.workspace_id, &entry.cwd, "claude"),
            ("other-folder", &entry.workspace_id, "/other-folder", "hermes"),
            ("other-workspace", "sibling", &entry.cwd, "hermes"),
        ] {
            db.upsert_agent_chat_session(id, workspace, Some(cwd), provider).unwrap();
            db.set_agent_chat_sdk_session_id(id, &format!("sdk-{id}")).unwrap();
        }
        db.append_agent_chat_message("archived-chat", r#"{"text":"saved conversation"}"#).unwrap().unwrap();
    }

    fn assert_archived_chat_owner(
        db: &crate::database::DatabaseStore,
        entry: &crate::state::ArchivedWorkspaceSnapshot,
        owner: &str,
    ) {
        let history = db.list_agent_chat_sessions(owner, Some(&entry.cwd), 20);
        assert!(history.iter().any(|row| row.thread_id == "archived-chat"), "conversation missing from {owner}");
        assert_eq!(db.list_agent_chat_messages("archived-chat"), [r#"{"text":"saved conversation"}"#]);
        for (id, expected) in [
            ("other-provider", entry.workspace_id.as_str()),
            ("other-folder", &entry.workspace_id),
            ("other-workspace", "sibling"),
        ] {
            assert_eq!(db.get_agent_chat_session(id).unwrap().workspace_id, expected);
        }
    }

    #[tokio::test]
    async fn recovery_unarchive_persists_replacement_before_consuming_an_unjournaled_archive() {
        const TEST: &str = "commands::workspace::archive_guard_tests::recovery_unarchive_persists_replacement_before_consuming_an_unjournaled_archive";
        if crate::test_isolation::isolated(TEST) { return; }
        let root = crate::test_isolation::isolated_root().unwrap();
        std::fs::write(root.join("layout.json"), b"broken").unwrap();
        assert!(crate::state::load_persisted_state_checked().unwrap().is_none());
        let app = tauri::test::mock_app();
        app.manage(crate::database::DatabaseStore::test_file(&root.join("closes.sqlite")));
        app.manage(AppStateStore::default());
        let db = app.state::<crate::database::DatabaseStore>();
        let state = app.state::<AppStateStore>();
        let parent = state.create_empty_workspace_at_path(root.clone()).0;
        let mut entry = crate::state::build_archive_entry(&state.find_workspace(&parent).unwrap());
        entry.workspace_id = "old-child".into();
        entry.parent_workspace_id = Some(parent);
        state.add_archived_workspace(entry.clone());
        archived_chat_fixture(&db, &entry);
        let session = root.join("layout.json.recovery-session");
        std::fs::create_dir(&session).unwrap();
        let restore = || unarchive_workspace_impl_with_selection(
            app.handle().clone(), &state, &db, entry.archive_id.clone(), false,
        );
        let error = restore().await.unwrap_err();
        assert!(error.starts_with("Failed to replace"), "{error}");
        let replacement = db.pending_archive(&entry).unwrap().unwrap().restored_workspace_id.unwrap();
        assert_archived_chat_owner(&db, &entry, &entry.workspace_id);
        let count = state.workspace_ids().len();
        assert!(state.find_workspace(&replacement).is_some());
        let before_save = AppStateStore::default();
        let crash_db = crate::database::DatabaseStore::test_file(&root.join("closes.sqlite"));
        crate::state::restore_pending_layout_closes(&before_save, &crash_db.pending_layout_closes().unwrap()).unwrap();
        assert_eq!(before_save.find_archived_workspace(&entry.archive_id), Some(entry.clone()));

        std::fs::remove_dir(session).unwrap();
        let restored = restore().await.unwrap();
        assert_eq!(restored, replacement);
        assert_archived_chat_owner(&db, &entry, &replacement);
        assert_eq!(state.workspace_ids().len(), count, "retry reused the same child");
        let reboot = AppStateStore::default();
        reboot.replace_snapshot(crate::state::load_persisted_state_checked().unwrap().unwrap());
        let reopened = crate::database::DatabaseStore::test_file(&root.join("closes.sqlite"));
        crate::state::restore_pending_layout_closes(&reboot, &reopened.pending_layout_closes().unwrap()).unwrap();
        assert!(reboot.find_workspace(&restored).is_some());
        assert!(reboot.find_workspace(&entry.workspace_id).is_none());
        assert!(reboot.find_archived_workspace(&entry.archive_id).is_none());

        let close = LayoutCloseIntent::Workspace(restored.clone());
        reopened.record_recovery_layout_close(&close).unwrap();
        let closes = reopened.pending_layout_closes().unwrap();
        for _ in 0..2 {
            crate::state::restore_pending_layout_closes(&reboot, &closes).unwrap();
            assert!(reboot.find_workspace(&restored).is_none());
            assert!(reboot.find_archived_workspace(&entry.archive_id).is_none());
        }
    }

    #[tokio::test]
    async fn recovery_unarchive_keeps_an_archive_when_the_repaired_primary_lacks_its_replacement() {
        const TEST: &str = "commands::workspace::archive_guard_tests::recovery_unarchive_keeps_an_archive_when_the_repaired_primary_lacks_its_replacement";
        if crate::test_isolation::isolated(TEST) { return; }
        let root = crate::test_isolation::isolated_root().unwrap();
        let layout = root.join("layout.json");
        // Each boot gets a new layout writer, SQLite connection and process.
        // Only the stopped-backend driver renames or copies layout files.
        const PHASE: &str = "CODEMUX_TEST_ARCHIVE_BOOT";
        let Ok(phase) = std::env::var(PHASE) else {
            let boot = |phase: &str| {
                let output = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", TEST, "--nocapture"]).env(PHASE, phase).output().unwrap();
                let stdout = String::from_utf8_lossy(&output.stdout);
                assert!(output.status.success() && stdout.contains("1 passed"),
                    "{phase}: {stdout}{}", String::from_utf8_lossy(&output.stderr));
            };
            std::fs::write(&layout, b"broken").unwrap();
            boot("recovery");
            let name = std::fs::read_to_string(layout.with_extension("json.recovery-pending")).unwrap();
            let backup = root.join(name.trim());
            std::fs::copy(root.join("repaired.json"), &backup).unwrap();
            std::fs::rename(backup, &layout).unwrap();
            boot("repaired");
            boot("retry-unarchive");
            boot("retry-saved");
            let retained = std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().path())
                .find(|p| p.file_name().unwrap().to_string_lossy().starts_with("layout.json.recovery-saved-")).unwrap();
            std::fs::copy(&retained, &layout).unwrap();
            boot("restored");
            boot("restored");
            return;
        };

        let loaded = crate::state::load_persisted_state_checked().unwrap();
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        app.manage(crate::database::DatabaseStore::test_file(&root.join("closes.sqlite")));
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();
        let fixture = root.join("archive-fixture.json");
        if phase == "recovery" {
            assert!(loaded.is_none());
            let parent = state.create_empty_workspace_at_path(root.clone()).0;
            let mut entry = crate::state::build_archive_entry(&state.find_workspace(&parent).unwrap());
            entry.workspace_id = "old-child".into();
            entry.parent_workspace_id = Some(parent);
            state.add_archived_workspace(entry.clone());
            archived_chat_fixture(&db, &entry);
            db.record_recovery_layout_close(&LayoutCloseIntent::archive(entry.clone())).unwrap();
            std::fs::write(root.join("repaired.json"), serde_json::to_vec(&state.snapshot()).unwrap()).unwrap();
            let replacement = unarchive_workspace_impl_with_selection(
                app.handle().clone(), &state, &db, entry.archive_id.clone(), false,
            ).await.unwrap();
            assert_archived_chat_owner(&db, &entry, &replacement);
            db.upsert_agent_chat_session("replacement-chat", &replacement, Some(&entry.cwd), "hermes").unwrap();
            std::fs::write(fixture, serde_json::to_vec(&(entry, replacement)).unwrap()).unwrap();
        } else {
            let (entry, replacement): (crate::state::ArchivedWorkspaceSnapshot, String) =
                serde_json::from_slice(&std::fs::read(fixture).unwrap()).unwrap();
            state.replace_snapshot(loaded.unwrap());
            assert!(!crate::state::layout_recovery_pending());
            let closes = db.pending_layout_closes().unwrap();
            assert_eq!(!closes.is_empty(), phase == "repaired");
            crate::state::restore_pending_layout_closes(&state, &closes).unwrap();
            db.settle_startup_chat_history(&closes, &state.snapshot()).unwrap();
            if !closes.is_empty() {
                crate::state::persist_layout_closes(&state, &db, &closes).unwrap();
                assert!(db.pending_layout_closes().unwrap().is_empty());
            }
            if phase == "restored" || phase == "retry-saved" {
                let retry = std::fs::read_to_string(root.join("retry-id")).unwrap();
                let owner = if phase == "restored" { &replacement } else { &retry };
                assert!(state.find_workspace(owner).is_some());
                assert!(state.find_archived_workspace(&entry.archive_id).is_none());
                assert_archived_chat_owner(&db, &entry, owner);
            } else {
                assert!(state.find_workspace(&replacement).is_none());
                assert_eq!(state.find_archived_workspace(&entry.archive_id), Some(entry.clone()));
                assert_archived_chat_owner(&db, &entry, &entry.workspace_id);
                if phase == "retry-unarchive" {
                    let retry = unarchive_workspace_impl_with_selection(
                        app.handle().clone(), &state, &db, entry.archive_id.clone(), false,
                    ).await.unwrap();
                    assert_ne!(retry, replacement);
                    std::fs::write(root.join("retry-id"), &retry).unwrap();
                    assert!(state.find_archived_workspace(&entry.archive_id).is_none());
                    assert_archived_chat_owner(&db, &entry, &retry);
                }
            }
            assert_eq!(db.get_agent_chat_session("replacement-chat").unwrap().workspace_id, replacement);
        }
        crate::state::finish_layout_persistence(&state).unwrap();
    }

    #[test]
    fn retained_layout_replays_explicit_workspace_and_pane_closes_on_each_restore() {
        const TEST: &str = "commands::workspace::archive_guard_tests::retained_layout_replays_explicit_workspace_and_pane_closes_on_each_restore";
        if crate::test_isolation::isolated(TEST) { return; }
        let root = crate::test_isolation::isolated_root().unwrap();
        let layout = root.join("layout.json");
        let retained = layout.with_added_extension("recovery-saved-00000000-0000-0000-0000-000000000001.json");
        let identities = root.join("ids.json");
        const PHASE: &str = "CODEMUX_TEST_CLOSE_BOOT";
        let Ok(phase) = std::env::var(PHASE) else {
            let original = AppStateStore::default();
            let owner = original.active_workspace_id();
            let plan = original.pty_hydration_plan_for_workspace(&owner).unwrap();
            let pane = plan.sessions[0].pane_id.as_deref().unwrap();
            let sibling = original.split_pane(pane, crate::state::SplitDirection::Horizontal).unwrap();
            let closed = original.create_empty_workspace_at_path(root.clone());
            let legacy = original.create_workspace_at_path(root.clone()).0;
            let mut snapshot = original.snapshot();
            let ws = snapshot.workspaces.iter_mut().find(|ws| ws.workspace_id.0 == legacy).unwrap();
            ws.tabs.clear();
            ws.active_tab_id.clear();
            std::fs::write(&identities, serde_json::to_vec(&(closed.0, pane, sibling.0, legacy)).unwrap()).unwrap();
            std::fs::write(&retained, serde_json::to_vec(&snapshot).unwrap()).unwrap();
            for phase in ["close", "restore", "restore", "discard"] {
                if phase == "discard" {
                    std::fs::remove_file(&retained).unwrap();
                } else {
                    std::fs::copy(&retained, &layout).unwrap();
                }
                let output = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", TEST, "--nocapture"]).env(PHASE, phase).output().unwrap();
                let stdout = String::from_utf8_lossy(&output.stdout);
                assert!(output.status.success() && stdout.contains("1 passed"),
                    "{phase}: {stdout}{}", String::from_utf8_lossy(&output.stderr));
            }
            return;
        };

        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        app.manage(crate::database::DatabaseStore::test_file(&root.join("closes.sqlite")));
        let store = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();
        store.replace_snapshot(crate::state::load_persisted_state_checked().unwrap().unwrap());
        assert!(!crate::state::layout_recovery_pending());
        store.migrate_tabs_if_needed();
        let (workspace, pane, sibling, legacy): (String, String, String, String) =
            serde_json::from_slice(&std::fs::read(identities).unwrap()).unwrap();
        if phase == "close" {
            let tab = store.find_workspace(&legacy).unwrap().active_tab_id;
            close_tab_sync(app.handle().clone(), legacy.clone(), tab).unwrap();
            close_pane_impl_with_selection(app.handle().clone(), &store, pane.clone(), false).unwrap();
            detach_workspace(app.handle(), &store, &db, &workspace, CloseRoute::Plain, &Checkpoint::default())
                .unwrap().retire(app.handle(), false);
        }
        let closes = db.pending_layout_closes().unwrap();
        assert!(closes.contains(&LayoutCloseIntent::Workspace(workspace.clone())));
        assert!(closes.contains(&LayoutCloseIntent::Pane(pane.clone())));
        crate::state::restore_pending_layout_closes(&store, &closes).unwrap();
        assert!(store.find_workspace(&workspace).is_none());
        assert!(store.workspace_id_for_pane(&pane).is_none());
        assert!(store.find_workspace(&legacy).unwrap().tabs.is_empty());
        assert!(store.pty_hydration_plan_for_session(&sibling).is_some());
        crate::state::persist_layout_closes(&store, &db, &closes).unwrap();
        assert_eq!(db.pending_layout_closes().unwrap().is_empty(), phase == "discard");
        crate::state::finish_layout_persistence(&store).unwrap();
    }

    fn close_test_app(store: AppStateStore) -> tauri::App<tauri::test::MockRuntime> {
        use tauri::Manager;
        let app = tauri::test::mock_app();
        app.manage(store);
        app.manage(crate::database::DatabaseStore::new_in_memory());
        app.manage(crate::terminal::PtyState::default());
        app
    }

    #[tokio::test]
    async fn archived_checkout_delete_refuses_while_a_launched_chat_uses_it() {
        if crate::state::run_with_isolated_layout(
            "commands::workspace::archive_guard_tests::archived_checkout_delete_refuses_while_a_launched_chat_uses_it",
        ) {
            return;
        }
        use tauri::Manager;
        let repo = tempfile::tempdir().unwrap();
        for args in [
            vec!["init", "--initial-branch=main"],
            vec!["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "initial"],
        ] {
            let output = std::process::Command::new("git").current_dir(repo.path()).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        }
        let worktree = crate::git::git_create_worktree(repo.path(), "archived-parent", true, None, None).unwrap();
        let store = AppStateStore::default();
        let parent = store.create_empty_workspace_at_path(std::path::PathBuf::from(&worktree)).0;
        store.set_workspace_worktree(&parent, worktree.clone(), "Parent".into());
        let launched = AppStateStore::reserve_workspace_id();
        store.create_chat_child_workspace(&launched, &parent, &worktree, "Launched review").unwrap();
        let app = close_test_app(store);
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();

        let archive = archive_workspace_impl(app.handle().clone(), &state, &db, parent).await.unwrap();
        assert!(state.find_workspace(&launched.0).is_some(), "a launched chat outlives its parent");
        let error = delete_archived_workspace_impl(app.handle().clone(), &state, archive.clone(), true, false, true)
            .await
            .unwrap_err();
        assert_eq!(
            error,
            "1 workspace still uses this checkout: Launched review. Close it first; no files were deleted."
        );
        assert!(std::path::Path::new(&worktree).exists());
        assert!(state.find_archived_workspace(&archive).is_some(), "the entry stays");

        close_workspace(app.handle().clone(), app.state(), app.state(), launched.0, None).await.unwrap();
        delete_archived_workspace_impl(app.handle().clone(), &state, archive.clone(), true, false, true)
            .await
            .unwrap();
        assert!(!std::path::Path::new(&worktree).exists());
        assert!(state.find_archived_workspace(&archive).is_none());
    }

    #[test]
    fn remote_only_workspaces_never_hold_a_local_checkout() {
        let checkout = tempfile::tempdir().unwrap();
        let path = checkout.path().display().to_string();
        let store = AppStateStore::default();
        let remote = store
            .create_remote_attach_workspace("On host".into(), 7, path.clone(), None, None, None, None)
            .0;
        let child = AppStateStore::reserve_workspace_id();
        store.create_chat_child_workspace(&child, &remote, &path, "Host review").unwrap();
        assert!(store.find_workspace(&child.0).unwrap().is_remote_only(), "its chat inherits the host");
        let snapshot = store.snapshot();
        assert_eq!(refuse_checkout_in_use(&snapshot, checkout.path(), &[]), Ok(()));
        let claim = crate::checkout_claims::claim_checkout(&store.find_workspace(&remote).unwrap());
        assert!(!crate::checkout_claims::held_in(checkout.path()), "nothing local is claimed");
        claim.release();

        let mut import = store.find_workspace(&remote).unwrap();
        (import.host_id, import.remote_cwd, import.imported_snapshot_only) = (None, None, Some(true));
        assert!(!import.is_remote_only());
        let claim = crate::checkout_claims::claim_checkout(&import);
        assert!(crate::checkout_claims::held_in(checkout.path()));
        claim.release();
        let mut snapshot = store.snapshot();
        snapshot.workspaces.push(import);
        assert!(refuse_checkout_in_use(&snapshot, checkout.path(), &[]).is_err());
    }

    fn save_teardown(db: &crate::database::DatabaseStore, folder: &Path, command: &str) {
        db.set_project_scripts(&folder.to_string_lossy(), &crate::database::ProjectScripts {
            teardown: vec![command.to_owned()],
            ..Default::default()
        }).unwrap();
    }

    fn linked_teardown_fixture(base: &Path) -> (PathBuf, PathBuf) {
        let project = base.join("project");
        let checkout = base.join("checkout");
        std::fs::create_dir(&project).unwrap();
        for args in [
            vec!["init", "--initial-branch=main"],
            vec!["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"],
            vec!["worktree", "add", "-b", "feature", checkout.to_str().unwrap()],
        ] {
            let result = crate::git::git_command().current_dir(&project).args(args).output().unwrap();
            assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        }
        (project, checkout)
    }

    fn restore_worktree_before_bindings(base: &Path) -> (AppStateStore, String, PathBuf, PathBuf) {
        let (root, worktree) = linked_teardown_fixture(base);
        let before_upgrade = AppStateStore::default();
        let id = before_upgrade.create_empty_workspace_at_path(worktree.clone()).0;
        before_upgrade.set_workspace_worktree(&id, worktree.display().to_string(), "feature".into());
        before_upgrade.set_workspace_project_root(&id, root.display().to_string());
        crate::state::flush_persisted_state(&before_upgrade).unwrap();

        let restored = AppStateStore::default();
        restored.replace_snapshot(crate::state::load_persisted_state().unwrap());
        (restored, id, root, worktree)
    }

    #[tokio::test]
    async fn closing_a_chat_child_workspace_runs_no_teardown() {
        if crate::state::run_with_isolated_layout(
            "commands::workspace::archive_guard_tests::closing_a_chat_child_workspace_runs_no_teardown",
        ) {
            return;
        }
        use tauri::Manager;
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("teardown-ran");
        let cwd = dir.path().display().to_string();
        let store = AppStateStore::default();
        let parent = store.create_empty_workspace_at_path(dir.path().to_path_buf()).0;
        store.rename_workspace(&parent, "Parent".into());
        let children: Vec<String> = ["Plain close", "Tracked close", "Archived"]
            .into_iter()
            .map(|title| {
                let id = AppStateStore::reserve_workspace_id();
                store.create_chat_child_workspace(&id, &parent, &cwd, title).unwrap();
                id.0
            })
            .collect();
        let app = close_test_app(store);
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();
        save_teardown(&db, dir.path(), r#"echo "$CODEMUX_WORKSPACE_NAME" >> teardown-ran"#);

        close_workspace(app.handle().clone(), app.state(), app.state(), children[0].clone(), None).await.unwrap();
        close_workspace_with_worktree_impl(app.handle().clone(), &state, &db, children[1].clone(), false, None, None)
            .await
            .unwrap();
        archive_workspace_impl(app.handle().clone(), &state, &db, children[2].clone()).await.unwrap();
        assert!(!marker.exists(), "{:?}", std::fs::read_to_string(&marker));

        close_workspace(app.handle().clone(), app.state(), app.state(), parent, None).await.unwrap();
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "Parent\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn nonforced_workspace_close_retries_journal_without_rerunning_teardown() {
        const TEST: &str = "commands::workspace::archive_guard_tests::nonforced_workspace_close_retries_journal_without_rerunning_teardown";
        if crate::test_isolation::isolated(TEST) {
            return;
        }

        let root = crate::test_isolation::isolated_root().unwrap();
        let folder = root.join("workspace");
        std::fs::create_dir_all(&folder).unwrap();
        let marker = folder.join("teardown-ran");

        let store = AppStateStore::default();
        let workspace_id = store.create_empty_workspace_at_path(folder.clone()).0;
        crate::state::flush_persisted_state(&store).unwrap();
        let saved = std::fs::read(root.join("layout.json")).unwrap();
        let db_path = root.join("workspace-close.sqlite");
        let app = tauri::test::mock_app();
        app.manage(store);
        app.manage(crate::terminal::PtyState::default());
        app.manage(crate::database::DatabaseStore::test_file(&db_path));
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();
        save_teardown(&db, &folder, "echo teardown >> teardown-ran");
        let fault = rusqlite::Connection::open(&db_path).unwrap();
        fault.execute_batch(
            "CREATE TRIGGER reject_layout_close BEFORE INSERT ON pending_layout_closes
             BEGIN SELECT RAISE(ABORT, 'fixture rejected the close intent'); END;",
        ).unwrap();

        let close = || close_workspace(
            app.handle().clone(), app.state(), app.state(), workspace_id.clone(), Some(false),
        );
        for _ in 0..2 {
            let error = close().await.unwrap_err();
            assert!(error.contains("fixture rejected the close intent"), "{error}");
            assert!(error.contains("Teardown already completed. The workspace is still open."), "{error}");
            assert_eq!(std::fs::read_to_string(&marker).unwrap(), "teardown\n");
            assert!(state.find_workspace(&workspace_id).is_some());
            assert_eq!(std::fs::read(root.join("layout.json")).unwrap(), saved);
            assert!(db.pending_layout_closes().unwrap().is_empty());
        }

        fault.execute_batch("DROP TRIGGER reject_layout_close").unwrap();
        close().await.unwrap();
        assert!(state.find_workspace(&workspace_id).is_none());
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "teardown\n");
    }

    #[tokio::test]
    async fn teardown_runs_only_where_each_close_route_runs_it() {
        if crate::state::run_with_isolated_layout(
            "commands::workspace::archive_guard_tests::teardown_runs_only_where_each_close_route_runs_it",
        ) {
            return;
        }
        use tauri::Manager;
        let fixture = tempfile::tempdir().unwrap();
        let (root, worktree) = linked_teardown_fixture(fixture.path());
        let ran = |dir: &Path| std::fs::read_to_string(dir.join("teardown-ran")).ok();
        let store = AppStateStore::default();
        let open_root = |store: &AppStateStore, title: &str| {
            let id = store.create_empty_workspace_at_path(root.clone()).0;
            store.rename_workspace(&id, title.into());
            store.set_workspace_protected(&id, true);
            id
        };
        let archived = open_root(&store, "Archived root");
        let tracked = open_root(&store, "Tracked root");
        let plain = open_root(&store, "Plain root");
        let feature = store.create_empty_workspace_at_path(worktree.clone()).0;
        store.set_workspace_worktree(&feature, worktree.display().to_string(), "feature".into());
        store.set_workspace_project_root(&feature, root.display().to_string());
        store.rename_workspace(&feature, "Feature".into());
        let app = close_test_app(store);
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();

        save_teardown(&db, &root, r#"echo "$CODEMUX_WORKSPACE_NAME" >> teardown-ran"#);
        LifecyclePaths::resolve_fresh_worktree(&worktree, &root)
            .unwrap()
            .bind_to_workspace(&db, &feature)
            .unwrap();

        archive_workspace_impl(app.handle().clone(), &state, &db, archived).await.unwrap();
        close_workspace_with_worktree_impl(app.handle().clone(), &state, &db, tracked, false, None, None)
            .await
            .unwrap();
        assert_eq!(ran(&root), None, "archive and tracked close skip a root checkout");

        close_workspace(app.handle().clone(), app.state(), app.state(), plain, None).await.unwrap();
        assert_eq!(ran(&root).as_deref(), Some("Plain root\n"));

        close_workspace_with_worktree_impl(app.handle().clone(), &state, &db, feature, false, None, None)
            .await
            .unwrap();
        assert_eq!(ran(&worktree).as_deref(), Some("Feature\n"), "an owned worktree runs them");
    }

    #[tokio::test]
    async fn restored_worktree_with_unverified_teardown_requires_explicit_force_delete() {
        if crate::state::run_with_isolated_layout(
            "commands::workspace::archive_guard_tests::restored_worktree_with_unverified_teardown_requires_explicit_force_delete",
        ) {
            return;
        }
        use tauri::Manager;

        let fixture = tempfile::tempdir().unwrap();
        let (restored, id, root, worktree) = restore_worktree_before_bindings(fixture.path());
        let app = close_test_app(restored);
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();
        save_teardown(&db, &root, "touch teardown-ran; exit 43");
        assert!(db.lifecycle_worktree_id(&id).unwrap().is_none());

        let delete = |force| {
            close_workspace_with_worktree_impl(
                app.handle().clone(), &state, &db, id.clone(), true, Some(false), Some(force),
            )
        };
        let error = delete(false).await.unwrap_err();
        assert!(error.contains("teardown could not be verified"), "{error}");
        assert!(error.contains("Use force delete to skip teardown"), "{error}");
        assert!(state.find_workspace(&id).is_some());
        assert!(db.pending_layout_closes().unwrap().is_empty());
        assert!(worktree.join(".git").is_file());
        assert!(!worktree.join("teardown-ran").exists());

        delete(true).await.unwrap();
        assert!(state.find_workspace(&id).is_none());
        assert!(!worktree.exists());
    }

    #[tokio::test]
    async fn restored_worktree_can_be_archived_without_running_unverified_teardown() {
        if crate::state::run_with_isolated_layout(
            "commands::workspace::archive_guard_tests::restored_worktree_can_be_archived_without_running_unverified_teardown",
        ) {
            return;
        }
        use tauri::Manager;

        let fixture = tempfile::tempdir().unwrap();
        let (restored, id, root, worktree) = restore_worktree_before_bindings(fixture.path());
        std::fs::write(worktree.join("local-notes"), "keep these changes").unwrap();
        let app = close_test_app(restored);
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();
        save_teardown(&db, &root, "touch teardown-ran; exit 43");
        assert!(db.lifecycle_worktree_id(&id).unwrap().is_none());

        let error = archive_workspace_impl(app.handle().clone(), &state, &db, id.clone())
            .await
            .unwrap_err();
        assert!(error.contains("teardown could not be verified"), "{error}");
        assert!(state.find_workspace(&id).is_some());
        assert!(state.snapshot().archived_workspaces.is_empty());
        assert!(db.pending_layout_closes().unwrap().is_empty());

        let archive_id = archive_workspace_without_teardown(
            app.handle().clone(),
            app.state(),
            app.state(),
            id.clone(),
        )
        .await
        .unwrap();
        let archive = state.find_archived_workspace(&archive_id).unwrap();
        assert_eq!(archive.worktree_path.as_deref(), worktree.to_str());
        assert!(state.find_workspace(&id).is_none());
        assert_eq!(std::fs::read_to_string(worktree.join("local-notes")).unwrap(), "keep these changes");
        assert!(worktree.join(".git").is_file());
        assert!(!worktree.join("teardown-ran").exists());
        let branch = crate::git::git_command()
            .current_dir(&worktree)
            .args(["symbolic-ref", "--short", "HEAD"])
            .output()
            .unwrap();
        assert!(branch.status.success(), "{branch:?}");
        assert_eq!(String::from_utf8_lossy(&branch.stdout).trim(), "feature");
        let branch_ref = crate::git::git_command()
            .current_dir(&root)
            .args(["show-ref", "--verify", "refs/heads/feature"])
            .output()
            .unwrap();
        assert!(branch_ref.status.success(), "{branch_ref:?}");
    }

    #[tokio::test]
    async fn nothing_opens_in_a_checkout_after_its_deletions_final_check() {
        if crate::state::run_with_isolated_layout(
            "commands::workspace::archive_guard_tests::nothing_opens_in_a_checkout_after_its_deletions_final_check",
        ) {
            return;
        }
        use tauri::Manager;
        let dir = tempfile::tempdir().unwrap();
        let store = AppStateStore::default();
        let parent = store.create_empty_workspace_at_path(dir.path().to_path_buf()).0;
        let child = AppStateStore::reserve_workspace_id();
        store
            .create_chat_child_workspace(&child, &parent, &dir.path().display().to_string(), "Review")
            .unwrap();
        let app = close_test_app(store);
        let state = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();
        let archive = archive_workspace_impl(app.handle().clone(), &state, &db, child.0).await.unwrap();
        let restore = || {
            unarchive_workspace_impl_with_selection(
                app.handle().clone(), &state, &db, archive.clone(), false,
            )
        };

        let removal = crate::worktree_cleanup::removal_guard().await;
        let fence = state.fence_checkout_removal(dir.path(), |_| Ok(())).unwrap();
        let error = restore().await.unwrap_err();
        assert!(error.contains("is being deleted"), "{error}");
        assert!(state.find_archived_workspace(&archive).is_some(), "the entry stays");
        let opening = tokio::time::timeout(
            std::time::Duration::from_millis(50),
            crate::worktree_cleanup::opening_guard(),
        )
        .await;
        assert!(opening.is_err(), "other openings wait for the delete");
        drop(fence);
        drop(removal);

        let restored = restore().await.unwrap();
        assert_eq!(state.find_workspace(&restored).unwrap().title, "Review");
    }

    #[test]
    fn chat_workspaces_cannot_open_in_a_checkout_being_deleted() {
        let checkout = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let inside = checkout.path().join("pkg");
        std::fs::create_dir_all(&inside).unwrap();
        let store = AppStateStore::default();
        let parent = store.create_empty_workspace_at_path(elsewhere.path().to_path_buf()).0;
        let fence = store.fence_checkout_removal(checkout.path(), |_| Ok(())).unwrap();
        let id = AppStateStore::reserve_workspace_id();
        let error = store
            .create_chat_child_workspace(&id, &parent, &inside.display().to_string(), "Late")
            .unwrap_err();
        assert!(error.contains("is being deleted"), "{error}");
        assert!(store.find_workspace(&id.0).is_none());
        store
            .create_chat_child_workspace(&id, &parent, &elsewhere.path().display().to_string(), "Elsewhere")
            .unwrap();
        drop(fence);
        let id = AppStateStore::reserve_workspace_id();
        store
            .create_chat_child_workspace(&id, &parent, &inside.display().to_string(), "After")
            .unwrap();
        let refused = store.fence_checkout_removal(checkout.path(), |_| Err("in use".into()));
        assert_eq!(refused.err().as_deref(), Some("in use"));
        let id = AppStateStore::reserve_workspace_id();
        store
            .create_chat_child_workspace(&id, &parent, &inside.display().to_string(), "Again")
            .unwrap();
    }
}

#[cfg(test)]
mod worktree_adopt_tests {

    use super::*;
    use crate::state::{build_archive_entry, AppStateStore, WorkspacePresetLayout};
    use tempfile::TempDir;

    fn worktree_workspace(store: &AppStateStore, path: &Path, branch: &str) -> String {
        let id = store.create_workspace_with_layout(path.to_path_buf(), WorkspacePresetLayout::Single);
        store.set_workspace_worktree(&id.0, path.display().to_string(), branch.to_string());
        id.0
    }

    #[test]
    fn second_create_at_same_worktree_path_adopts_instead_of_duplicating() {
        let tmp = TempDir::new().expect("tempdir");
        let wt = tmp.path().join("repo-feature");
        std::fs::create_dir_all(&wt).expect("mkdir worktree");

        let store = AppStateStore::default();
        let first_id = worktree_workspace(&store, &wt, "feature");
        let count_after_first = store.snapshot().workspaces.len();

        let adopted = find_live_workspace_for_worktree_path(&store.snapshot(), &wt, "feature")
            .expect("a live workspace already claims this worktree path");

        assert_eq!(
            adopted, first_id,
            "the second worktree_create for the same path must resolve to the \
             FIRST workspace's id, not mint a new one"
        );
        assert_eq!(
            store.snapshot().workspaces.len(),
            count_after_first,
            "the adopt path must not add a workspace — two workspaces over one \
             on-disk worktree means two agents writing the same files"
        );
    }

    #[test]
    fn distinct_worktree_paths_still_create() {
        let tmp = TempDir::new().expect("tempdir");
        let first = tmp.path().join("repo-feature");
        let second = tmp.path().join("repo-other");
        std::fs::create_dir_all(&first).expect("mkdir first");
        std::fs::create_dir_all(&second).expect("mkdir second");

        let store = AppStateStore::default();
        worktree_workspace(&store, &first, "feature");

        assert!(
            find_live_workspace_for_worktree_path(&store.snapshot(), &second, "other").is_none(),
            "a different branch's worktree must not be adopted — creation \
             has to proceed normally for it"
        );
    }

    #[test]
    fn adopt_matches_through_non_canonical_path_spelling() {
        let tmp = TempDir::new().expect("tempdir");
        let wt = tmp.path().join("repo-feature");
        std::fs::create_dir_all(&wt).expect("mkdir worktree");

        let store = AppStateStore::default();
        let id = worktree_workspace(&store, &wt, "feature");

        let round_trip = wt.join("..").join("repo-feature");

        assert_eq!(
            find_live_workspace_for_worktree_path(&store.snapshot(), &round_trip, "feature"),
            Some(id),
            "path identity must be resolved by canonicalization, not raw string \
             comparison"
        );
    }

    #[test]
    fn plain_workspace_opened_at_the_path_is_adopted_via_cwd() {
        let tmp = TempDir::new().expect("tempdir");
        let dir = tmp.path().join("plain");
        std::fs::create_dir_all(&dir).expect("mkdir");

        let store = AppStateStore::default();
        let id = store.create_workspace_at_path(dir.clone());
        store.update_workspace_git_info(&id.0, true, Some("feature".into()), 0, 0, 0, 0, 0);

        assert_eq!(
            find_live_workspace_for_worktree_path(&store.snapshot(), &dir, "feature"),
            Some(id.0),
            "the `cwd` fallback must catch a plain workspace already sitting on \
             the checkout"
        );
    }

    #[test]
    fn cwd_fallback_does_not_adopt_across_branches() {
        let tmp = TempDir::new().expect("tempdir");
        let dir = tmp.path().join("plain");
        std::fs::create_dir_all(&dir).expect("mkdir");

        let store = AppStateStore::default();
        let id = store.create_workspace_at_path(dir.clone());

        store.update_workspace_git_info(&id.0, true, Some("other".into()), 0, 0, 0, 0, 0);
        assert!(
            find_live_workspace_for_worktree_path(&store.snapshot(), &dir, "feature").is_none(),
            "a cwd-matched workspace on a different branch must not be adopted"
        );

        store.update_workspace_git_info(&id.0, true, None, 0, 0, 0, 0, 0);
        assert!(
            find_live_workspace_for_worktree_path(&store.snapshot(), &dir, "feature").is_none(),
            "a cwd-matched workspace with an unknown branch must not be adopted"
        );
    }

    #[test]
    fn chat_child_workspace_is_never_adopted_for_its_parents_worktree() {
        let tmp = TempDir::new().expect("tempdir");
        let wt = tmp.path().join("repo-feature");
        std::fs::create_dir_all(&wt).expect("mkdir worktree");
        let store = AppStateStore::default();
        let parent = worktree_workspace(&store, &wt, "feature");
        store.update_workspace_git_info(&parent, true, Some("feature".into()), 0, 0, 0, 0, 0);
        let child = AppStateStore::reserve_workspace_id();
        store
            .create_chat_child_workspace(&child, &parent, &wt.display().to_string(), "Review")
            .unwrap();
        store.close_workspace(&parent).unwrap();
        assert_eq!(
            store.find_workspace(&child.0).unwrap().git_branch.as_deref(),
            Some("feature")
        );
        assert!(find_live_workspace_for_worktree_path(&store.snapshot(), &wt, "feature").is_none());
    }

    #[test]
    fn remote_workspace_with_the_same_path_string_is_not_adopted() {
        let tmp = TempDir::new().expect("tempdir");
        let wt = tmp.path().join("repo-feature");
        std::fs::create_dir_all(&wt).expect("mkdir worktree");

        let store = AppStateStore::default();
        store.create_remote_attach_workspace(
            "remote".into(),
            7,
            wt.display().to_string(),
            Some("feature".into()),
            None,
            None,
            Some("worktree".into()),
        );

        assert!(
            find_live_workspace_for_worktree_path(&store.snapshot(), &wt, "feature").is_none(),
            "a remote/attach-only workspace's host path must never match a \
             local worktree directory"
        );
    }

    #[test]
    fn archived_workspace_at_same_path_does_not_block_creation() {
        let tmp = TempDir::new().expect("tempdir");
        let wt = tmp.path().join("repo-feature");
        std::fs::create_dir_all(&wt).expect("mkdir worktree");

        let store = AppStateStore::default();
        let id = worktree_workspace(&store, &wt, "feature");
        let ws = store.find_workspace(&id).expect("workspace exists");

        store.add_archived_workspace(build_archive_entry(&ws));
        store.close_workspace(&id).expect("close the now-archived workspace");

        assert_eq!(
            store.snapshot().archived_workspaces.len(),
            1,
            "pre-condition: the archived entry is parked and still points at \
             this worktree path"
        );
        assert!(
            find_live_workspace_for_worktree_path(&store.snapshot(), &wt, "feature").is_none(),
            "an archived workspace must not be adopted — worktree_create has to \
             build a fresh workspace over the directory"
        );
    }

    #[test]
    fn concurrent_creates_for_same_worktree_yield_one_workspace() {
        use crate::state::WorktreeWorkspaceClaim;
        use std::sync::{Arc, Barrier};

        let tmp = TempDir::new().expect("tempdir");
        let wt = tmp.path().join("repo-feature");
        std::fs::create_dir_all(&wt).expect("mkdir worktree");

        let store = Arc::new(AppStateStore::default());
        let barrier = Arc::new(Barrier::new(2));

        let handles: Vec<_> = (0..2)
            .map(|_| {
                let store = Arc::clone(&store);
                let barrier = Arc::clone(&barrier);
                let wt = wt.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    store.adopt_or_create_worktree_workspace(
                        wt.clone(),
                        WorkspacePresetLayout::Single,
                        wt.display().to_string(),
                        "feature".to_string(),
                        |snapshot| {
                            find_live_workspace_for_worktree_path(snapshot, &wt, "feature")
                        },
                    )
                })
            })
            .collect();

        let outcomes: Vec<_> = handles
            .into_iter()
            .map(|h| h.join().expect("thread panicked"))
            .collect();

        let claimants: Vec<String> = store
            .snapshot()
            .workspaces
            .iter()
            .filter(|w| w.worktree_path.as_deref() == Some(wt.display().to_string().as_str()))
            .map(|w| w.workspace_id.0.clone())
            .collect();
        assert_eq!(
            claimants.len(),
            1,
            "exactly ONE workspace may claim the worktree path after a race — \
             found {claimants:?}"
        );

        let created: Vec<&str> = outcomes
            .iter()
            .filter_map(|o| match o {
                WorktreeWorkspaceClaim::Created(id) => Some(id.0.as_str()),
                WorktreeWorkspaceClaim::Adopted(_) => None,
            })
            .collect();
        let adopted: Vec<&str> = outcomes
            .iter()
            .filter_map(|o| match o {
                WorktreeWorkspaceClaim::Adopted(id) => Some(id.as_str()),
                WorktreeWorkspaceClaim::Created(_) => None,
            })
            .collect();
        assert_eq!(created.len(), 1, "one racer must win the create");
        assert_eq!(adopted.len(), 1, "the other racer must adopt");
        assert_eq!(
            created[0], adopted[0],
            "the adopter must resolve to the creator's workspace id"
        );
        assert_eq!(created[0], claimants[0]);
    }
}

#[cfg(test)]
mod worktree_size_tests {

    use super::*;
    use crate::state::AppStateStore;

    fn snapshot_with(ids: &[&str], dir: &Path) -> (AppStateSnapshot, Vec<String>) {
        let store = AppStateStore::default();
        let mut created = Vec::new();
        for id in ids {
            let wt = dir.join(id);
            std::fs::create_dir_all(&wt).unwrap();
            std::fs::write(wt.join("f"), b"12345").unwrap();
            let ws_id = store.create_workspace_at_path(wt.clone());
            store.set_workspace_worktree(&ws_id.0, wt.display().to_string(), (*id).to_string());
            created.push(ws_id.0);
        }
        let mut snapshot = store.snapshot();
        for ws in snapshot.workspaces.iter_mut() {
            ws.protected = false;
            ws.workspace_kind = Some("worktree".into());
            ws.attach_only = false;
            ws.host_id = None;
        }
        (snapshot, created)
    }

    #[test]
    fn sizes_only_disposable_worktrees() {
        let dir = tempfile::tempdir().unwrap();
        let (mut snapshot, ids) = snapshot_with(
            &["ok", "protected", "attach", "remote", "root", "main", "gone"],
            dir.path(),
        );
        for ws in snapshot.workspaces.iter_mut() {
            match ws.title.as_str() {
                "protected" => ws.protected = true,
                "attach" => ws.attach_only = true,
                "remote" => ws.host_id = Some(7),
                "root" => ws.worktree_path = None,
                "main" => ws.workspace_kind = Some("main".into()),
                "gone" => ws.worktree_path = Some(dir.path().join("missing").display().to_string()),
                _ => {}
            }
        }
        let mut requested = ids.clone();
        requested.push("no-such-workspace".into());

        let targets = disposable_worktree_targets(&snapshot, &requested);
        let titles: Vec<&str> = targets
            .iter()
            .map(|(id, _)| {
                snapshot
                    .workspaces
                    .iter()
                    .find(|w| &w.workspace_id.0 == id)
                    .unwrap()
                    .title
                    .as_str()
            })
            .collect();
        assert_eq!(titles, vec!["ok"], "only the plain unprotected worktree qualifies");
        assert_eq!(targets[0].1, dir.path().join("ok"));

        for (id, _) in &targets {
            let ws = snapshot.workspaces.iter().find(|w| &w.workspace_id.0 == id).unwrap();
            assert!(refuse_worktree_removal(ws).is_none());
            assert!(archive_refusal_reason(ws).is_none());
        }

        let sizes = size_worktree_targets(targets, Instant::now() + Duration::from_secs(30));
        assert_eq!(sizes.len(), 1);
        assert_eq!(sizes.values().next().copied(), Some(Some(5)));
    }

    #[test]
    fn ids_not_requested_are_not_returned() {
        let dir = tempfile::tempdir().unwrap();
        let (snapshot, ids) = snapshot_with(&["a", "b"], dir.path());
        let targets = disposable_worktree_targets(&snapshot, &ids[..1]);
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].0, ids[0]);
    }

    #[test]
    fn expired_budget_keeps_keys_with_unknown_size() {
        let dir = tempfile::tempdir().unwrap();
        let (snapshot, ids) = snapshot_with(&["a", "b"], dir.path());
        for i in 0..700 {
            std::fs::write(dir.path().join("a").join(format!("f{i}")), b"x").unwrap();
        }
        let targets = disposable_worktree_targets(&snapshot, &ids);
        let sizes = size_worktree_targets(targets, Instant::now() - Duration::from_secs(1));
        assert_eq!(sizes.len(), 2, "both qualifying ids keep their key");
        assert_eq!(sizes[&ids[0]], None, "the big one ran out of budget");
        assert!(sizes.contains_key(&ids[1]));
    }
}
