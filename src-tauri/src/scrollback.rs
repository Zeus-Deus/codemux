//! Terminal scrollback persistence.
//!
//! Saves and restores serialized xterm.js terminal buffers so that terminal
//! panes can show previous session content after an app restart.
//!
//! Storage layout:
//!   ~/.local/share/codemux/scrollback/{workspace_id}/{pane_id}.dat   — serialized terminal buffer
//!   ~/.local/share/codemux/scrollback/{workspace_id}/{pane_id}.json  — pane metadata sidecar

use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

// ── Types ──────────────────────────────────────────────────────

/// Metadata stored alongside each scrollback file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScrollbackMeta {
    pub pane_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub working_directory: String,
    pub original_command: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// Adapter-captured key-value pairs (e.g. session_id for resume).
    #[serde(default)]
    pub adapter_captures: std::collections::HashMap<String, String>,
    /// Which adapter matched (if any).
    pub adapter_id: Option<String>,
    /// True if the terminal was in alternate screen buffer mode when serialized.
    /// TUI apps (vim, htop, Claude Code) use the alternate buffer.
    /// Scrollback from alternate buffer mode is garbled and should not be restored.
    #[serde(default)]
    pub alternate_buffer: bool,
    /// Epoch millis when the scrollback was saved.
    pub saved_at: u64,
}

/// What the frontend sends back when serializing a single pane.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScrollbackPayload {
    pub pane_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub working_directory: String,
    pub original_command: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// The serialized xterm buffer content.
    pub data: String,
    /// Adapter-captured key-value pairs.
    #[serde(default)]
    pub adapter_captures: std::collections::HashMap<String, String>,
    pub adapter_id: Option<String>,
    /// True if the terminal was in alternate screen buffer mode when serialized.
    #[serde(default)]
    pub alternate_buffer: bool,
}

/// What the frontend receives when restoring a pane.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScrollbackRestore {
    pub data: String,
    pub meta: ScrollbackMeta,
}

// ── In-memory scrollback cache ──────────────────────────────────
//
// When a TerminalPane unmounts (tab switch, workspace switch), it caches its
// serialized buffer here. On close, the serialization flow uses cached data
// for unmounted panes and live serialization for mounted panes.

/// Tauri-managed state holding the in-memory scrollback cache.
#[derive(Default, Clone)]
pub struct ScrollbackCache {
    inner: Arc<Mutex<HashMap<String, ScrollbackPayload>>>,
}

impl ScrollbackCache {
    /// Cache a pane's scrollback data. Key is the session_id.
    pub fn put(&self, session_id: &str, payload: ScrollbackPayload) {
        self.inner
            .lock()
            .unwrap()
            .insert(session_id.to_string(), payload);
    }

    /// Remove cached data for a session (e.g. when re-mounting).
    pub fn remove(&self, session_id: &str) {
        self.inner.lock().unwrap().remove(session_id);
    }

    /// Take all cached entries, draining the cache.
    pub fn take_all(&self) -> Vec<ScrollbackPayload> {
        let mut guard = self.inner.lock().unwrap();
        guard.drain().map(|(_, v)| v).collect()
    }

    /// Return the number of cached entries (for testing/diagnostics).
    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().len()
    }
}

// ── Paths ──────────────────────────────────────────────────────

pub(crate) fn scrollback_base() -> PathBuf {
    #[cfg(test)]
    if let Some(root) = crate::test_isolation::isolated_root() {
        return root.join("scrollback");
    }
    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".local/share"));
    data_dir.join(crate::APP_DIR_NAME).join("scrollback")
}

fn workspace_dir(workspace_id: &str) -> PathBuf {
    scrollback_base().join(workspace_id)
}

fn valid_id(id: &str) -> bool {
    let mut components = Path::new(id).components();
    matches!(components.next(), Some(std::path::Component::Normal(name)) if name == id)
        && components.next().is_none()
}

#[cfg(test)]
fn data_path(workspace_id: &str, pane_id: &str) -> PathBuf {
    workspace_dir(workspace_id).join(format!("{pane_id}.dat"))
}

fn meta_path(workspace_id: &str, pane_id: &str) -> PathBuf {
    workspace_dir(workspace_id).join(format!("{pane_id}.json"))
}

/// Public accessor for the meta path — used by spawn_pty_for_session to check
/// if a pane has resumable scrollback before the frontend loads it.
pub fn meta_path_for(workspace_id: &str, pane_id: &str) -> PathBuf {
    meta_path(workspace_id, pane_id)
}

// ── Write ──────────────────────────────────────────────────────
//
// Scrollback is full terminal output, which often holds tokens and `env`
// dumps, so the tree is owner-only: directories 0700 and files 0600.

/// Tighten only the directory held by this handle, never a symlink target.
/// Existing directories that cannot be chmodded remain usable.
fn tighten_open_dir(dir: &Dir, path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let tightened = dir
            .open(".")
            .and_then(|opened| {
                opened
                    .into_std()
                    .set_permissions(fs::Permissions::from_mode(0o700))
            });
        if let Err(e) = tightened {
            eprintln!(
                "[codemux::scrollback] Could not make {} private: {e}",
                path.display()
            );
        }
    }
    #[cfg(not(unix))]
    let _ = (dir, path);
}

/// Open the known scrollback root without following its final component.
fn open_scrollback_base(base: &Path, create: bool) -> std::io::Result<Dir> {
    use std::io::{Error, ErrorKind};
    let name = base
        .file_name()
        .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "invalid scrollback root"))?;
    let parent = base
        .parent()
        .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "invalid scrollback root"))?;
    if create {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(parent)?;
        }
        #[cfg(not(unix))]
        fs::create_dir_all(parent)?;
    }
    let parent = Dir::open_ambient_dir(parent, cap_std::ambient_authority())?;
    if create {
        let mut builder = cap_std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use cap_std::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match parent.create_dir_with(name, &builder) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    let dir = parent.open_dir_nofollow(name)?;
    tighten_open_dir(&dir, base);
    Ok(dir)
}

fn open_workspace_dir(base: &Dir, workspace_id: &str, create: bool) -> std::io::Result<Dir> {
    use std::io::{Error, ErrorKind};
    if !valid_id(workspace_id) {
        return Err(Error::new(
            ErrorKind::InvalidInput,
            "invalid scrollback workspace ID",
        ));
    }
    if create {
        let mut builder = cap_std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use cap_std::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match base.create_dir_with(workspace_id, &builder) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    let dir = base.open_dir_nofollow(workspace_id)?;
    if create {
        tighten_open_dir(&dir, &workspace_dir(workspace_id));
    }
    Ok(dir)
}

/// Replace a file through the opened workspace directory. The temporary
/// file is created 0600, and rename replaces a symlink itself if one exists.
fn write_private(dir: &Dir, name: &str, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let temp = format!(".{name}.{}.tmp", uuid::Uuid::new_v4());
    let mut options = cap_std::fs::OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = dir.open_with(&temp, &options)?;
    let written = file.write_all(contents);
    drop(file);
    let result = written.and_then(|()| dir.rename(&temp, dir, name));
    if result.is_err() {
        let _ = dir.remove_file(&temp);
    }
    result
}

/// Read a regular file through the opened workspace directory. Opening a
/// FIFO for reading blocks until a writer connects, so on Unix the open is
/// non-blocking and anything but a regular file is rejected from its handle.
fn read_private(dir: &Dir, name: &str) -> std::io::Result<String> {
    use std::io::Read;
    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut file = dir.open_with(name, &options)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "scrollback entry is not a regular file",
        ));
    }
    let mut contents = String::new();
    file.read_to_string(&mut contents)?;
    Ok(contents)
}

/// Tighten the scrollback tree left by versions that wrote it with the
/// default umask. The base directory is the boundary, so making it 0700 is
/// enough for files that are not rewritten again. Does not create it.
fn secure_existing_base(base: &Path) -> bool {
    open_scrollback_base(base, false).is_ok()
}

/// Save a single pane's scrollback to disk.
pub fn save_scrollback(payload: &ScrollbackPayload) -> Result<(), String> {
    if !valid_id(&payload.workspace_id) || !valid_id(&payload.pane_id) {
        return Err("Invalid scrollback workspace or pane ID".into());
    }
    let base = open_scrollback_base(&scrollback_base(), true)
        .map_err(|e| format!("Failed to create scrollback dir: {e}"))?;
    let ws_dir = open_workspace_dir(&base, &payload.workspace_id, true)
        .map_err(|e| format!("Failed to create scrollback dir: {e}"))?;

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let meta = ScrollbackMeta {
        pane_id: payload.pane_id.clone(),
        session_id: payload.session_id.clone(),
        workspace_id: payload.workspace_id.clone(),
        working_directory: payload.working_directory.clone(),
        original_command: payload.original_command.clone(),
        cols: payload.cols,
        rows: payload.rows,
        adapter_captures: payload.adapter_captures.clone(),
        adapter_id: payload.adapter_id.clone(),
        alternate_buffer: payload.alternate_buffer,
        saved_at: now_ms,
    };

    let data_file = format!("{}.dat", payload.pane_id);
    write_private(&ws_dir, &data_file, payload.data.as_bytes())
        .map_err(|e| format!("Failed to write scrollback data: {e}"))?;

    let meta_file = format!("{}.json", payload.pane_id);
    let meta_json = serde_json::to_string_pretty(&meta)
        .map_err(|e| format!("Failed to serialize scrollback meta: {e}"))?;
    write_private(&ws_dir, &meta_file, meta_json.as_bytes())
        .map_err(|e| format!("Failed to write scrollback meta: {e}"))?;

    Ok(())
}

// ── Read ───────────────────────────────────────────────────────

/// Load a single pane's scrollback from disk. Returns None if not found.
pub fn load_scrollback(workspace_id: &str, pane_id: &str) -> Option<ScrollbackRestore> {
    if !valid_id(workspace_id) || !valid_id(pane_id) {
        return None;
    }
    let base = open_scrollback_base(&scrollback_base(), false).ok()?;
    let ws_dir = open_workspace_dir(&base, workspace_id, false).ok()?;
    let data = read_private(&ws_dir, &format!("{pane_id}.dat")).ok()?;
    let meta_json = read_private(&ws_dir, &format!("{pane_id}.json")).ok()?;
    let meta: ScrollbackMeta = serde_json::from_str(&meta_json).ok()?;

    Some(ScrollbackRestore { data, meta })
}

/// Read a predecessor's metadata only from the pane it previously owned.
pub(crate) fn load_scrollback_meta_for_predecessor(
    workspace_id: &str,
    pane_id: &str,
    predecessor_id: &str,
) -> Option<(String, String, ScrollbackMeta)> {
    if !valid_id(workspace_id) || !valid_id(pane_id) {
        return None;
    }
    let base = open_scrollback_base(&scrollback_base(), false).ok()?;
    let ws_dir = open_workspace_dir(&base, workspace_id, false).ok()?;
    let json = read_private(&ws_dir, &format!("{pane_id}.json")).ok()?;
    let meta: ScrollbackMeta = serde_json::from_str(&json).ok()?;
    (meta.workspace_id == workspace_id
        && meta.pane_id == pane_id
        && meta.session_id == predecessor_id)
        .then(|| (workspace_id.to_owned(), pane_id.to_owned(), meta))
}

/// Find scrollback metadata for a live session by session_id.
/// Scans all workspace scrollback metadata files on disk.
pub fn find_scrollback_meta_for_session(
    session_id: &str,
) -> Option<(String, String, ScrollbackMeta)> {
    let mut wanted = HashSet::new();
    wanted.insert(session_id);
    find_scrollback_meta_for_sessions(&wanted).remove(session_id)
}

/// Batch form of [`find_scrollback_meta_for_session`]: one walk of the
/// scrollback tree resolves every session in `session_ids`, keyed by session
/// id. Hydrating a workspace with N panes used to walk (and parse) every
/// meta file on disk N times — O(sessions × files) reads of the same JSON.
///
/// Same semantics per session as the single-id lookup: directory iteration
/// order, first match wins, unreadable or unparsable files are skipped. The
/// walk stops as soon as every requested id has been found.
pub fn find_scrollback_meta_for_sessions(
    session_ids: &HashSet<&str>,
) -> HashMap<String, (String, String, ScrollbackMeta)> {
    let mut found = HashMap::with_capacity(session_ids.len());
    if session_ids.is_empty() {
        return found;
    }
    let Ok(base) = open_scrollback_base(&scrollback_base(), false) else {
        return found;
    };
    let Ok(workspace_entries) = base.entries() else {
        return found;
    };

    for workspace_entry in workspace_entries.flatten() {
        if !workspace_entry
            .file_type()
            .map(|t| t.is_dir())
            .unwrap_or(false)
        {
            continue;
        }

        let workspace_id = workspace_entry.file_name().to_string_lossy().to_string();
        let Ok(workspace) = open_workspace_dir(&base, &workspace_id, false) else {
            continue;
        };
        let Ok(entries) = workspace.entries() else {
            continue;
        };

        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let name = entry.file_name();
            if Path::new(&name).extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }

            let Ok(meta_json) = read_private(&workspace, &name.to_string_lossy()) else {
                continue;
            };
            let Ok(meta) = serde_json::from_str::<ScrollbackMeta>(&meta_json) else {
                continue;
            };

            if !session_ids.contains(meta.session_id.as_str())
                || found.contains_key(&meta.session_id)
            {
                continue;
            }
            let session_id = meta.session_id.clone();
            let pane_id = meta.pane_id.clone();
            found.insert(session_id, (workspace_id.clone(), pane_id, meta));
            if found.len() == session_ids.len() {
                return found;
            }
        }
    }

    found
}

/// List all pane IDs that have scrollback saved for a workspace.
pub fn list_workspace_scrollbacks(workspace_id: &str) -> Vec<String> {
    if !valid_id(workspace_id) {
        return vec![];
    }
    let Ok(base) = open_scrollback_base(&scrollback_base(), false) else {
        return vec![];
    };
    let Ok(ws_dir) = open_workspace_dir(&base, workspace_id, false) else {
        return vec![];
    };
    let Ok(entries) = ws_dir.entries() else {
        return vec![];
    };

    entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".dat") {
                Some(name.trim_end_matches(".dat").to_string())
            } else {
                None
            }
        })
        .collect()
}

// ── Cleanup ────────────────────────────────────────────────────

/// Remove scrollback files for a specific workspace.
pub fn remove_workspace_scrollback(workspace_id: &str) {
    if valid_id(workspace_id) {
        if let Ok(base) = open_scrollback_base(&scrollback_base(), false) {
            let _ = base.remove_dir_all(workspace_id);
        }
    }
}

/// Both cleanup passes can remove whole workspace directories. While the
/// layout is set aside, any directory could belong to a recoverable workspace.
pub(crate) fn cleanup_on_startup(
    base: &Path,
    layout_loaded: bool,
    recovery_pending: bool,
    active_workspace_ids: &[String],
    max_bytes: u64,
) {
    if !secure_existing_base(base) {
        return;
    }
    if recovery_pending || crate::state::retained_layouts().unreadable {
        eprintln!("[codemux::scrollback] Skipping startup cleanup during layout recovery");
        return;
    }
    if should_run_orphan_cleanup(layout_loaded) {
        let removed = cleanup_orphan_scrollbacks_in(base, active_workspace_ids);
        if !removed.is_empty() {
            eprintln!("[codemux::scrollback] Cleaned up {} orphan scrollback dirs", removed.len());
        }
    } else {
        eprintln!("[codemux::scrollback] Skipping orphan cleanup because the layout was not loaded");
    }
    let freed = enforce_disk_limit_in(base, max_bytes);
    if freed > 0 {
        eprintln!("[codemux::scrollback] Freed {freed} bytes to stay under the {max_bytes}-byte limit");
    }
}

/// Remove scrollback for a single pane.
pub fn remove_pane_scrollback(workspace_id: &str, pane_id: &str) {
    if !valid_id(workspace_id) || !valid_id(pane_id) {
        return;
    }
    if let Ok(base) = open_scrollback_base(&scrollback_base(), false) {
        if let Ok(ws_dir) = open_workspace_dir(&base, workspace_id, false) {
            let _ = ws_dir.remove_file(format!("{pane_id}.dat"));
            let _ = ws_dir.remove_file(format!("{pane_id}.json"));
        }
    }
}

/// Remove scrollback directories that don't correspond to any known workspace.
/// Returns the list of removed workspace IDs.
pub fn cleanup_orphan_scrollbacks(active_workspace_ids: &[String]) -> Vec<String> {
    cleanup_orphan_scrollbacks_in(&scrollback_base(), active_workspace_ids)
}

/// Same as `cleanup_orphan_scrollbacks` but reads from a caller-supplied
/// base. Split out so the test can exercise the wiping logic in a
/// private tempdir; without this, the test had to call the shared
/// `scrollback_base()` and races against any peer test mid-write
/// inside `save_scrollback`.
pub(crate) fn cleanup_orphan_scrollbacks_in(
    base: &Path,
    active_workspace_ids: &[String],
) -> Vec<String> {
    let Ok(entries) = fs::read_dir(base) else {
        return vec![];
    };

    let mut removed = Vec::new();
    let retained = crate::state::retained_layouts();
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();
        if !active_workspace_ids.contains(&dir_name) && !retained.protects(&dir_name) {
            let _ = fs::remove_dir_all(entry.path());
            removed.push(dir_name);
        }
    }
    removed
}

/// Enforce a total disk usage limit for all scrollback files.
/// Removes oldest workspaces first until under the limit.
/// Returns the number of bytes freed.
pub fn enforce_disk_limit(max_bytes: u64) -> u64 {
    enforce_disk_limit_in(&scrollback_base(), max_bytes)
}

fn enforce_disk_limit_in(base: &Path, max_bytes: u64) -> u64 {
    if !base.exists() {
        return 0;
    }

    // Collect (workspace_dir, total_size, oldest_mtime)
    let mut workspaces: Vec<(PathBuf, u64, u64)> = Vec::new();

    if let Ok(entries) = fs::read_dir(base) {
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let mut total_size = 0u64;
            let mut oldest_mtime = u64::MAX;

            if let Ok(files) = fs::read_dir(entry.path()) {
                for file in files.flatten() {
                    if let Ok(meta) = file.metadata() {
                        total_size += meta.len();
                        if let Ok(modified) = meta.modified() {
                            let ms = modified
                                .duration_since(std::time::UNIX_EPOCH)
                                .unwrap_or_default()
                                .as_millis() as u64;
                            oldest_mtime = oldest_mtime.min(ms);
                        }
                    }
                }
            }

            workspaces.push((entry.path(), total_size, oldest_mtime));
        }
    }

    let current_total: u64 = workspaces.iter().map(|(_, s, _)| s).sum();
    if current_total <= max_bytes {
        return 0;
    }

    // Sort oldest first
    workspaces.sort_by_key(|(_, _, mtime)| *mtime);

    let mut freed = 0u64;
    let overshoot = current_total - max_bytes;
    let retained = crate::state::retained_layouts();
    for (path, size, _) in &workspaces {
        if freed >= overshoot {
            break;
        }
        if !retained.protects(&path.file_name().unwrap().to_string_lossy()) && fs::remove_dir_all(path).is_ok() {
            freed += size;
        }
    }

    freed
}

/// Get total disk usage of all scrollback files in bytes.
pub fn total_disk_usage() -> u64 {
    let base = scrollback_base();
    if !base.exists() {
        return 0;
    }

    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(&base) {
        for entry in entries.flatten() {
            if let Ok(files) = fs::read_dir(entry.path()) {
                for file in files.flatten() {
                    if let Ok(meta) = file.metadata() {
                        total += meta.len();
                    }
                }
            }
        }
    }
    total
}

// ── Tauri Commands ─────────────────────────────────────────────

/// Enrich a scrollback payload with adapter captures from multiple sources:
/// 1. Pane-level adapter captures (written by hooks during the session)
/// 2. PTY output scanner captures (for tools that print session IDs)
/// 3. Command matching to tag the adapter_id even without captures
fn enrich_with_adapter_captures(
    payload: &mut ScrollbackPayload,
    adapter_state: &crate::session_adapters::AdapterState,
    app_state: &crate::state::AppStateStore,
) {
    // Source 1: pane-level captures (from hook callbacks during the active session).
    let pane_captures = app_state.get_terminal_adapter_captures(&payload.session_id);
    if !pane_captures.is_empty() {
        payload.adapter_captures.extend(pane_captures);
    }

    // Source 2: scanner captures (from PTY output regex matching)
    if let Some((adapter_id, captures)) = adapter_state.get_captures(&payload.session_id) {
        payload.adapter_id = Some(adapter_id);
        payload.adapter_captures.extend(captures);
    } else if payload.original_command.is_some() {
        // No scanner captures. Match against adapter detect_pattern to tag adapter_id.
        let config = adapter_state.config.lock().unwrap();
        for (id, adapter) in &config.adapters {
            if let Ok(re) = regex::Regex::new(&adapter.detect_pattern) {
                if re.is_match(payload.original_command.as_deref().unwrap_or("")) {
                    payload.adapter_id = Some(id.clone());
                    break;
                }
            }
        }
    }
}

/// Refresh scrollback metadata files with fresh adapter captures from the
/// in-memory snapshot.  Called during the close sequence so that sessions whose
/// panes were never mounted (inactive workspaces) still get up-to-date captures
/// written to disk.  Only the metadata sidecar is touched — scrollback content
/// is left as-is.
pub fn refresh_stale_scrollback_metadata(store: &crate::state::AppStateStore) {
    let snapshot = store.snapshot();
    let wanted: HashSet<&str> = snapshot
        .terminal_sessions
        .iter()
        .filter(|session| !session.adapter_captures.is_empty())
        .map(|session| session.session_id.0.as_str())
        .collect();
    let mut metadata = find_scrollback_meta_for_sessions(&wanted);
    for session in &snapshot.terminal_sessions {
        let captures = &session.adapter_captures;
        if captures.is_empty() {
            continue;
        }
        let Some((ws_id, pane_id, stored_meta)) = metadata.get_mut(&session.session_id.0) else {
            continue;
        };
        let mut meta = stored_meta.clone();
        // Merge snapshot captures into the metadata (snapshot wins on conflict).
        let mut changed = false;
        for (key, value) in captures {
            if meta.adapter_captures.get(key) != Some(value) {
                meta.adapter_captures.insert(key.clone(), value.clone());
                changed = true;
            }
        }
        if !changed {
            continue;
        }
        if !valid_id(&ws_id) || !valid_id(&pane_id) {
            continue;
        }
        match serde_json::to_string_pretty(&meta) {
            Ok(json) => {
                let result = open_scrollback_base(&scrollback_base(), false)
                    .and_then(|base| open_workspace_dir(&base, &ws_id, false))
                    .and_then(|dir| {
                        write_private(&dir, &format!("{pane_id}.json"), json.as_bytes())
                    });
                if let Err(e) = result {
                    eprintln!(
                        "[codemux::scrollback] Failed to refresh metadata for {}/{}: {e}",
                        ws_id, pane_id
                    );
                } else {
                    // Repeated snapshot entries merge in order and can retry failed writes.
                    *stored_meta = meta;
                }
            }
            Err(e) => {
                eprintln!("[codemux::scrollback] Failed to serialize refreshed metadata: {e}");
            }
        }
    }
}

#[tauri::command]
pub fn save_terminal_scrollback(
    app_state: tauri::State<'_, crate::state::AppStateStore>,
    adapter_state: tauri::State<'_, crate::session_adapters::AdapterState>,
    mut payload: ScrollbackPayload,
) -> Result<(), String> {
    enrich_with_adapter_captures(&mut payload, &adapter_state, &app_state);
    save_scrollback(&payload)
}

#[tauri::command]
pub fn get_terminal_scrollback(
    workspace_id: String,
    pane_id: String,
) -> Result<Option<ScrollbackRestore>, String> {
    let result = load_scrollback(&workspace_id, &pane_id);
    Ok(result)
}

/// Cache a pane's scrollback in memory (called on TerminalPane unmount).
#[tauri::command]
pub fn cache_terminal_scrollback(
    cache: tauri::State<'_, ScrollbackCache>,
    app_state: tauri::State<'_, crate::state::AppStateStore>,
    adapter_state: tauri::State<'_, crate::session_adapters::AdapterState>,
    mut payload: ScrollbackPayload,
) -> Result<(), String> {
    enrich_with_adapter_captures(&mut payload, &adapter_state, &app_state);
    let session_id = payload.session_id.clone();
    cache.put(&session_id, payload);
    Ok(())
}

/// Remove a pane's cached scrollback (called when TerminalPane re-mounts).
#[tauri::command]
pub fn uncache_terminal_scrollback(
    cache: tauri::State<'_, ScrollbackCache>,
    session_id: String,
) -> Result<(), String> {
    cache.remove(&session_id);
    Ok(())
}

/// Flush all in-memory cached scrollback entries to disk. Returns the
/// number of entries successfully written.
///
/// Used by two callers: the Tauri command `flush_scrollback_cache`
/// (frontend-driven, normal close path) and the Windows backend
/// close-handler backstop in `lib.rs` (added 2026-04-15 to fix the
/// "terminals start fresh on Windows" symptom).
///
/// Idempotent — drains the cache, so calling it twice is safe (the
/// second call returns 0). Empty-data payloads are silently skipped
/// (they're useless to restore from) but still removed from the cache.
///
/// Cross-platform on purpose: the helper itself has no Windows-only
/// behavior. Its second caller (the close-handler backstop) is the
/// thing that's gated to Windows, because that's where the frontend
/// 3-second serialization timeout actually fires in practice. Linux
/// IPC is fast enough that the frontend reliably drains the cache
/// itself before the backend's timeout expires; on Windows slower
/// Tauri IPC + slower xterm serialization can blow the budget and
/// leave cached entries unwritten.
pub fn flush_cache_to_disk(cache: &ScrollbackCache) -> u32 {
    let entries = cache.take_all();
    let mut saved = 0u32;
    for payload in entries {
        if !payload.data.is_empty() {
            if let Err(e) = save_scrollback(&payload) {
                eprintln!("[codemux::scrollback] Failed to flush cached scrollback: {e}");
            } else {
                saved += 1;
            }
        }
    }
    saved
}

/// Flush all cached scrollback entries to disk. Called during the close
/// sequence AFTER live panes have been serialized, so that cached (unmounted)
/// panes also get persisted.
#[tauri::command]
pub fn flush_scrollback_cache(cache: tauri::State<'_, ScrollbackCache>) -> Result<u32, String> {
    Ok(flush_cache_to_disk(&cache))
}

/// Decides whether startup should run `cleanup_orphan_scrollbacks`.
///
/// On Windows, returns false when `layout_loaded` is false. The reason
/// is that `cleanup_orphan_scrollbacks(&[])` (called with an empty
/// active-workspace list, which is what `state.clear_workspaces()`
/// produces) deletes EVERY scrollback dir on disk. Force-close cascade:
///
/// 1. User force-closes Codemux on Windows (e.g. from the historic
///    runaway-spawn freeze, or because the close-handler timeout fired).
/// 2. The `WindowEvent::CloseRequested` handler never runs, so
///    `flush_persisted_state` never runs, so `layout.json` is missing.
/// 3. Next launch: `load_persisted_state()` returns `None`, the setup
///    code calls `state.clear_workspaces()`, the workspace ID list
///    is now empty.
/// 4. The startup cleanup pass calls `cleanup_orphan_scrollbacks(&[])`
///    and wipes every saved scrollback dir on disk.
/// 5. Even after the user fixes the original close issue, every
///    previously-saved terminal is gone forever — terminals "start fresh"
///    on every launch.
///
/// Skipping cleanup when we don't actually know which workspaces are
/// valid preserves recovery state. The tradeoff is that genuinely
/// orphaned scrollback (from workspaces deleted between sessions) won't
/// be cleaned up until a successful load happens — but the
/// `enforce_disk_limit` pass that runs right after still reclaims space
/// if the orphans pile up, so this isn't a leak.
///
/// On Linux/macOS, returns true regardless. The historical behavior is
/// preserved verbatim — the cascade isn't observed on Linux in practice
/// (the close handler is reliable), so the gate is added only where
/// it's needed.
///
/// Implementation note: uses `cfg!(windows)` (a compile-time constant)
/// instead of a `#[cfg(windows)] { ... }` block-form so that
/// `layout_loaded` is syntactically referenced on every platform. The
/// runtime check is constant-folded by the optimizer to the same code
/// either form would produce, but the syntactic reference silences both
/// rustc and rust-analyzer `unused_variables` / `unused_assignments`
/// warnings at the `lib.rs` call site without needing `#[allow]`
/// plumbing on the caller.
pub fn should_run_orphan_cleanup(layout_loaded: bool) -> bool {
    if cfg!(windows) {
        layout_loaded
    } else {
        // Linux/macOS: the historical behavior is preserved verbatim.
        // `layout_loaded` is referenced in the `if cfg!(windows)` arm
        // above, so the compiler sees it as used on every platform.
        true
    }
}

// ── Tests ──────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn test_payload(ws: &str, pane: &str) -> ScrollbackPayload {
        ScrollbackPayload {
            pane_id: pane.into(),
            session_id: "sess-1".into(),
            workspace_id: ws.into(),
            working_directory: "/tmp".into(),
            original_command: Some("claude --dangerously-skip-permissions".into()),
            cols: 120,
            rows: 40,
            data: "test scrollback content\r\nline 2\r\n".into(),
            adapter_captures: HashMap::new(),
            adapter_id: None,
            alternate_buffer: false,
        }
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    /// Scrollback is full terminal output, so a save keeps it owner-only.
    #[cfg(unix)]
    #[test]
    fn save_writes_owner_only_dirs_and_files() {
        if crate::test_isolation::isolated("scrollback::tests::save_writes_owner_only_dirs_and_files") {
            return;
        }
        save_scrollback(&test_payload("ws-private", "pane-1")).unwrap();
        assert_eq!(mode(&scrollback_base()), 0o700);
        assert_eq!(mode(&workspace_dir("ws-private")), 0o700);
        assert_eq!(mode(&data_path("ws-private", "pane-1")), 0o600);
        assert_eq!(mode(&meta_path("ws-private", "pane-1")), 0o600);
        assert!(load_scrollback("ws-private", "pane-1").is_some());
    }

    /// Trees written by older versions at the default umask are tightened:
    /// the base on startup, and each file when it is rewritten.
    #[cfg(unix)]
    #[test]
    fn existing_world_readable_scrollback_is_tightened() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_isolation::isolated("scrollback::tests::existing_world_readable_scrollback_is_tightened") {
            return;
        }
        let base = scrollback_base();
        let ws_dir = workspace_dir("ws-old");
        fs::create_dir_all(&ws_dir).unwrap();
        let data = data_path("ws-old", "pane-1");
        fs::write(&data, "old").unwrap();
        for (path, old) in [(&base, 0o755), (&ws_dir, 0o755), (&data, 0o644)] {
            fs::set_permissions(path, fs::Permissions::from_mode(old)).unwrap();
        }

        cleanup_on_startup(&base, true, false, &["ws-old".into()], u64::MAX);
        assert_eq!(mode(&base), 0o700);

        save_scrollback(&test_payload("ws-old", "pane-1")).unwrap();
        assert_eq!(mode(&ws_dir), 0o700);
        assert_eq!(mode(&data), 0o600);
        assert_eq!(fs::read_to_string(&data).unwrap(), test_payload("ws-old", "pane-1").data);
    }

    /// An existing workspace symlink cannot redirect a save or a chmod.
    #[cfg(unix)]
    #[test]
    fn save_rejects_workspace_symlink() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_isolation::isolated("scrollback::tests::save_rejects_workspace_symlink") {
            return;
        }
        let base = scrollback_base();
        fs::create_dir_all(&base).unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::set_permissions(outside.path(), fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(outside.path(), workspace_dir("ws-linked")).unwrap();

        assert!(save_scrollback(&test_payload("ws-linked", "pane-1")).is_err());
        assert_eq!(mode(outside.path()), 0o755);
        assert!(!outside.path().join("pane-1.dat").exists());
        assert!(load_scrollback("ws-linked", "pane-1").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn save_rejects_scrollback_root_symlink() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_isolation::isolated("scrollback::tests::save_rejects_scrollback_root_symlink") {
            return;
        }
        let base = scrollback_base();
        fs::create_dir_all(base.parent().unwrap()).unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::set_permissions(outside.path(), fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(outside.path(), &base).unwrap();

        assert!(save_scrollback(&test_payload("ws", "pane")).is_err());
        assert_eq!(mode(outside.path()), 0o755);
        assert!(!outside.path().join("ws").exists());
    }

    /// A FIFO in place of a scrollback file is skipped, not waited on.
    #[cfg(unix)]
    #[test]
    fn load_rejects_fifo_without_waiting_for_a_writer() {
        use std::os::unix::ffi::OsStrExt;
        use std::sync::mpsc;
        use std::time::Duration;
        if crate::test_isolation::isolated("scrollback::tests::load_rejects_fifo_without_waiting_for_a_writer") {
            return;
        }
        save_scrollback(&test_payload("ws-fifo", "pane-1")).unwrap();
        let mkfifo = |path: PathBuf| {
            fs::remove_file(&path).unwrap();
            let name = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
            // SAFETY: `name` is a valid NUL-terminated path in this test's isolated root.
            assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        };
        mkfifo(data_path("ws-fifo", "pane-1"));
        save_scrollback(&test_payload("ws-fifo", "pane-2")).unwrap();
        mkfifo(meta_path("ws-fifo", "pane-2"));

        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            sender
                .send((
                    load_scrollback("ws-fifo", "pane-1").is_none(),
                    load_scrollback("ws-fifo", "pane-2").is_none(),
                    load_scrollback_meta_for_predecessor("ws-fifo", "pane-2", "any").is_none(),
                ))
                .unwrap();
        });
        let result = receiver
            .recv_timeout(Duration::from_secs(2))
            .expect("loading a FIFO scrollback file must not block");
        assert_eq!(result, (true, true, true));
    }

    #[test]
    fn save_rejects_non_component_ids() {
        if crate::test_isolation::isolated("scrollback::tests::save_rejects_non_component_ids") {
            return;
        }
        for (workspace, pane) in [
            ("../outside", "pane"),
            ("/tmp", "pane"),
            ("ws", "../pane"),
            ("ws", "a/b"),
            (".", "pane"),
            ("ws", ""),
        ] {
            assert!(save_scrollback(&test_payload(workspace, pane)).is_err());
            assert!(load_scrollback(workspace, pane).is_none());
        }
    }

    #[test]
    fn scrollback_roundtrip() {
        let ws = format!("test-ws-{}", std::process::id());
        let payload = test_payload(&ws, "pane-1");

        save_scrollback(&payload).unwrap();

        let restored = load_scrollback(&ws, "pane-1").unwrap();
        assert_eq!(restored.data, payload.data);
        assert_eq!(restored.meta.pane_id, "pane-1");
        assert_eq!(restored.meta.working_directory, "/tmp");
        assert_eq!(
            restored.meta.original_command.as_deref(),
            Some("claude --dangerously-skip-permissions")
        );
        assert_eq!(restored.meta.cols, 120);

        // Cleanup
        remove_workspace_scrollback(&ws);
        assert!(load_scrollback(&ws, "pane-1").is_none());
    }

    #[test]
    fn list_workspace_scrollbacks_works() {
        let ws = format!("test-ws-list-{}", std::process::id());
        save_scrollback(&test_payload(&ws, "pane-a")).unwrap();
        save_scrollback(&test_payload(&ws, "pane-b")).unwrap();

        let mut ids = list_workspace_scrollbacks(&ws);
        ids.sort();
        assert_eq!(ids, vec!["pane-a", "pane-b"]);

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn cleanup_orphan_scrollbacks_works() {
        // Drive the wiping logic against a private tempdir, NOT the
        // shared `scrollback_base()`. The previous version called
        // `save_scrollback` (writes to the shared base) followed by
        // `cleanup_orphan_scrollbacks` (wipes everything in the
        // shared base not in the keep list). When tests ran in
        // parallel, the wipe could fire between another test's
        // data-write and meta-write, corrupting that peer mid-flight.
        // Using a tempdir + the `_in` core function isolates the
        // wipe and exercises the same logic.
        let base = tempfile::tempdir().unwrap();
        let ws_keep = "ws-keep-isolated";
        let ws_orphan = "ws-orphan-isolated";
        fs::create_dir_all(base.path().join(ws_keep)).unwrap();
        fs::write(base.path().join(ws_keep).join("pane-1.dat"), b"keep").unwrap();
        fs::create_dir_all(base.path().join(ws_orphan)).unwrap();
        fs::write(base.path().join(ws_orphan).join("pane-1.dat"), b"orphan").unwrap();

        let removed =
            cleanup_orphan_scrollbacks_in(base.path(), &[ws_keep.to_string()]);
        assert!(removed.contains(&ws_orphan.to_string()));

        assert!(base.path().join(ws_keep).exists());
        assert!(!base.path().join(ws_orphan).exists());
    }

    #[test]
    fn missing_scrollback_returns_none() {
        assert!(load_scrollback("nonexistent-ws", "nonexistent-pane").is_none());
    }

    #[test]
    fn corrupted_meta_returns_none() {
        let ws = format!("test-ws-corrupt-{}", std::process::id());
        let payload = test_payload(&ws, "pane-1");
        save_scrollback(&payload).unwrap();

        // Corrupt the meta file
        let meta = meta_path(&ws, "pane-1");
        fs::write(&meta, "not valid json").unwrap();

        assert!(load_scrollback(&ws, "pane-1").is_none());

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn find_scrollback_meta_for_session_works() {
        let pid = std::process::id();
        let ws = format!("test-ws-find-{pid}");
        let sid = format!("sess-find-{pid}");
        let payload = test_payload_with_session(&ws, "pane-1", &sid);
        save_scrollback(&payload).unwrap();

        let found = find_scrollback_meta_for_session(&sid).unwrap();
        assert_eq!(found.0, payload.workspace_id);
        assert_eq!(found.1, "pane-1");
        assert_eq!(found.2.session_id, sid);

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn predecessor_scrollback_requires_the_exact_owner() {
        const TEST: &str = "scrollback::tests::predecessor_scrollback_requires_the_exact_owner";
        if crate::test_isolation::isolated(TEST) {
            return;
        }
        let (workspace, pane, predecessor) = ("workspace", "pane", "predecessor");
        save_scrollback(&test_payload_with_session(workspace, pane, predecessor)).unwrap();

        let (_, _, meta) = load_scrollback_meta_for_predecessor(workspace, pane, predecessor)
            .expect("metadata belongs to this pane and predecessor");
        assert!(load_scrollback_meta_for_predecessor(workspace, pane, "other-session").is_none());

        let path = meta_path(workspace, pane);
        for foreign in [
            ScrollbackMeta { workspace_id: "other-workspace".into(), ..meta.clone() },
            ScrollbackMeta { pane_id: "other-pane".into(), ..meta.clone() },
        ] {
            fs::write(&path, serde_json::to_vec(&foreign).unwrap()).unwrap();
            assert!(load_scrollback_meta_for_predecessor(workspace, pane, predecessor).is_none());
        }
    }

    #[test]
    fn find_scrollback_meta_for_sessions_resolves_a_batch_in_one_walk() {
        let pid = std::process::id();
        let ws_a = format!("test-ws-batch-a-{pid}");
        let ws_b = format!("test-ws-batch-b-{pid}");
        let sid_a = format!("sess-batch-a-{pid}");
        let sid_b = format!("sess-batch-b-{pid}");
        let sid_missing = format!("sess-batch-missing-{pid}");
        save_scrollback(&test_payload_with_session(&ws_a, "pane-a", &sid_a)).unwrap();
        save_scrollback(&test_payload_with_session(&ws_b, "pane-b", &sid_b)).unwrap();
        // A sibling that must not be returned: it was not asked for.
        save_scrollback(&test_payload_with_session(
            &ws_b,
            "pane-other",
            &format!("sess-batch-other-{pid}"),
        ))
        .unwrap();

        let wanted: HashSet<&str> = [sid_a.as_str(), sid_b.as_str(), sid_missing.as_str()]
            .into_iter()
            .collect();
        let found = find_scrollback_meta_for_sessions(&wanted);

        assert_eq!(found.len(), 2);
        let (ws, pane, meta) = &found[&sid_a];
        assert_eq!((ws.as_str(), pane.as_str()), (ws_a.as_str(), "pane-a"));
        assert_eq!(meta.session_id, sid_a);
        let (ws, pane, _) = &found[&sid_b];
        assert_eq!((ws.as_str(), pane.as_str()), (ws_b.as_str(), "pane-b"));
        assert!(!found.contains_key(&sid_missing));

        // Batch and single lookups agree, entry for entry.
        for sid in [&sid_a, &sid_b] {
            let single = find_scrollback_meta_for_session(sid).unwrap();
            let batch = &found[sid.as_str()];
            assert_eq!(single.0, batch.0);
            assert_eq!(single.1, batch.1);
            assert_eq!(single.2.session_id, batch.2.session_id);
        }
        assert!(find_scrollback_meta_for_sessions(&HashSet::new()).is_empty());

        remove_workspace_scrollback(&ws_a);
        remove_workspace_scrollback(&ws_b);
    }

    #[test]
    fn empty_data_roundtrips() {
        let ws = format!("test-ws-empty-{}", std::process::id());
        let mut payload = test_payload(&ws, "pane-1");
        payload.data = String::new();

        save_scrollback(&payload).unwrap();

        let restored = load_scrollback(&ws, "pane-1").unwrap();
        assert!(restored.data.is_empty());
        assert_eq!(restored.meta.pane_id, "pane-1");

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn ansi_escape_data_roundtrips() {
        let ws = format!("test-ws-ansi-{}", std::process::id());
        let mut payload = test_payload(&ws, "pane-1");
        // Simulate serialized xterm data with ANSI colors
        payload.data = "\x1b[32mgreen text\x1b[0m\r\n\x1b[1;31mbold red\x1b[0m\r\n".into();

        save_scrollback(&payload).unwrap();

        let restored = load_scrollback(&ws, "pane-1").unwrap();
        assert_eq!(restored.data, payload.data);

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn adapter_captures_roundtrip() {
        let ws = format!("test-ws-adapter-{}", std::process::id());
        let mut payload = test_payload(&ws, "pane-1");
        payload.adapter_id = Some("claude-code".into());
        payload
            .adapter_captures
            .insert("session_id".into(), "abc-123".into());

        save_scrollback(&payload).unwrap();

        let restored = load_scrollback(&ws, "pane-1").unwrap();
        assert_eq!(restored.meta.adapter_id.as_deref(), Some("claude-code"));
        assert_eq!(
            restored.meta.adapter_captures.get("session_id").unwrap(),
            "abc-123"
        );

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn cache_put_and_take_all() {
        let cache = ScrollbackCache::default();

        let p1 = test_payload("ws-1", "pane-1");
        let p2 = test_payload("ws-1", "pane-2");

        cache.put("sess-1", p1);
        cache.put("sess-2", p2);
        assert_eq!(cache.len(), 2);

        let entries = cache.take_all();
        assert_eq!(entries.len(), 2);
        assert_eq!(cache.len(), 0); // drained
    }

    #[test]
    fn cache_remove_clears_entry() {
        let cache = ScrollbackCache::default();
        cache.put("sess-1", test_payload("ws-1", "pane-1"));
        assert_eq!(cache.len(), 1);

        cache.remove("sess-1");
        assert_eq!(cache.len(), 0);
    }

    #[test]
    fn cache_put_overwrites_stale_entry() {
        let cache = ScrollbackCache::default();

        let mut p1 = test_payload("ws-1", "pane-1");
        p1.data = "old data".into();
        cache.put("sess-1", p1);

        let mut p2 = test_payload("ws-1", "pane-1");
        p2.data = "new data".into();
        cache.put("sess-1", p2);

        assert_eq!(cache.len(), 1);
        let entries = cache.take_all();
        assert_eq!(entries[0].data, "new data");
    }

    #[test]
    fn cache_flush_writes_to_disk() {
        let cache = ScrollbackCache::default();
        let ws = format!("test-ws-cacheflush-{}", std::process::id());

        cache.put("sess-1", test_payload(&ws, "pane-1"));
        cache.put("sess-2", test_payload(&ws, "pane-2"));

        // Flush manually (mirrors what flush_scrollback_cache command does)
        let entries = cache.take_all();
        for payload in &entries {
            save_scrollback(payload).unwrap();
        }

        // Both panes should now be on disk
        assert!(load_scrollback(&ws, "pane-1").is_some());
        assert!(load_scrollback(&ws, "pane-2").is_some());

        remove_workspace_scrollback(&ws);
    }

    // ── Bug 3: refresh_stale_scrollback_metadata tests ────────────

    /// Build a test payload with a unique session ID to avoid collisions when
    /// `find_scrollback_meta_for_session` scans all workspace directories.
    fn test_payload_with_session(ws: &str, pane: &str, session_id: &str) -> ScrollbackPayload {
        ScrollbackPayload {
            pane_id: pane.into(),
            session_id: session_id.into(),
            workspace_id: ws.into(),
            working_directory: "/tmp".into(),
            original_command: Some("claude --dangerously-skip-permissions".into()),
            cols: 120,
            rows: 40,
            data: "test scrollback content\r\nline 2\r\n".into(),
            adapter_captures: HashMap::new(),
            adapter_id: None,
            alternate_buffer: false,
        }
    }

    fn store_with_session(ws_id: &str, session_id: &str, captures: HashMap<String, String>) -> crate::state::AppStateStore {
        use crate::state::*;
        let store = AppStateStore::default();
        let mut snap = store.snapshot();
        snap.terminal_sessions.push(TerminalSessionSnapshot {
            session_id: SessionId(session_id.into()),
            daemon_unused: false,
            restore_predecessor_session_id: None,
            title: "test".into(),
            shell: None,
            cwd: "/tmp".into(),
            cols: 120,
            rows: 40,
            state: TerminalSessionState::Ready,
            last_message: None,
            exit_code: None,
            original_command: Some("claude".into()),
            adapter_captures: captures,
        });
        snap.active_workspace_id = WorkspaceId(ws_id.into());
        store.replace_snapshot(snap);
        store
    }

    #[test]
    fn refresh_updates_stale_adapter_captures() {
        let pid = std::process::id();
        let ws = format!("test-ws-rfrsh-upd-{pid}");
        let sid = format!("sess-rfrsh-upd-{pid}");

        // Save scrollback with old capture
        let mut payload = test_payload_with_session(&ws, "pane-1", &sid);
        payload.adapter_captures.insert("claude_session_id".into(), "old-uuid".into());
        save_scrollback(&payload).unwrap();

        // Build store where the snapshot has a fresh capture
        let mut captures = HashMap::new();
        captures.insert("claude_session_id".into(), "new-uuid".into());
        let store = store_with_session(&ws, &sid, captures);

        refresh_stale_scrollback_metadata(&store);

        // Verify metadata on disk was updated
        let restored = load_scrollback(&ws, "pane-1").unwrap();
        assert_eq!(
            restored.meta.adapter_captures.get("claude_session_id").unwrap(),
            "new-uuid"
        );

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn refresh_updates_multiple_sessions_preserving_selection() {
        let pid = std::process::id();
        let ws_a = format!("test-ws-refresh-batch-a-{pid}");
        let ws_b = format!("test-ws-refresh-batch-b-{pid}");
        let sid_a = format!("sess-refresh-batch-a-{pid}");
        let sid_b = format!("sess-refresh-batch-b-{pid}");
        let sid_empty = format!("sess-refresh-batch-empty-{pid}");
        let sid_missing = format!("sess-refresh-batch-missing-{pid}");
        let sid_other = format!("sess-refresh-batch-other-{pid}");

        let mut saved = Vec::new();
        for (ws, pane, sid) in [
            (&ws_a, "pane-a", &sid_a),
            (&ws_b, "pane-duplicate", &sid_a),
            (&ws_b, "pane-b", &sid_b),
            (&ws_b, "pane-empty", &sid_empty),
            (&ws_b, "pane-other", &sid_other),
        ] {
            let mut payload = test_payload_with_session(ws, pane, sid);
            payload.adapter_captures = HashMap::from([
                ("session_id".into(), "old".into()),
                ("disk_only".into(), "preserved".into()),
            ]);
            save_scrollback(&payload).unwrap();
            saved.push((payload, fs::read(meta_path(ws, pane)).unwrap()));
        }

        // Duplicate metadata must use the same first match as a single lookup,
        // without depending on the filesystem's directory iteration order.
        let (selected_ws, selected_pane, _) = find_scrollback_meta_for_session(&sid_a).unwrap();
        let store = store_with_session(
            &ws_a,
            &sid_a,
            HashMap::from([
                ("session_id".into(), "first".into()),
                ("first_only".into(), "retained".into()),
            ]),
        );
        let mut snapshot = store.snapshot();
        for (sid, captures) in [
            (&sid_b, HashMap::from([("session_id".into(), "fresh-b".into())])),
            (&sid_missing, HashMap::from([("session_id".into(), "missing".into())])),
            (&sid_empty, HashMap::new()),
            // Repeated snapshot entries still merge in snapshot order.
            (&sid_a, HashMap::from([("session_id".into(), "last".into())])),
        ] {
            snapshot.terminal_sessions.extend(
                store_with_session(&ws_b, sid, captures).snapshot().terminal_sessions,
            );
        }
        store.replace_snapshot(snapshot);

        refresh_stale_scrollback_metadata(&store);

        for (payload, original_meta) in saved {
            let restored = load_scrollback(&payload.workspace_id, &payload.pane_id).unwrap();
            assert_eq!(restored.data, payload.data);
            let mut expected_meta: serde_json::Value = serde_json::from_slice(&original_meta).unwrap();
            let actual_meta = serde_json::to_value(&restored.meta).unwrap();
            expected_meta["adapter_captures"] = actual_meta["adapter_captures"].clone();
            assert_eq!(actual_meta, expected_meta);
            assert_eq!(restored.meta.adapter_captures["disk_only"], "preserved");
            if payload.workspace_id == selected_ws && payload.pane_id == selected_pane {
                assert_eq!(restored.meta.adapter_captures["session_id"], "last");
                assert_eq!(restored.meta.adapter_captures["first_only"], "retained");
            } else if payload.session_id == sid_b {
                assert_eq!(restored.meta.adapter_captures["session_id"], "fresh-b");
            } else {
                assert_eq!(
                    fs::read(meta_path(&payload.workspace_id, &payload.pane_id)).unwrap(),
                    original_meta,
                );
            }
        }
        remove_workspace_scrollback(&ws_a);
        remove_workspace_scrollback(&ws_b);
    }

    #[test]
    fn refresh_keeps_existing_when_snapshot_has_no_captures() {
        let pid = std::process::id();
        let ws = format!("test-ws-rfrsh-keep-{pid}");
        let sid = format!("sess-rfrsh-keep-{pid}");

        // Save scrollback with existing capture
        let mut payload = test_payload_with_session(&ws, "pane-1", &sid);
        payload.adapter_captures.insert("claude_session_id".into(), "old-uuid".into());
        save_scrollback(&payload).unwrap();

        // Store with empty captures — simulates dead PTY
        let store = store_with_session(&ws, &sid, HashMap::new());

        refresh_stale_scrollback_metadata(&store);

        // Old capture should be preserved (not wiped)
        let restored = load_scrollback(&ws, "pane-1").unwrap();
        assert_eq!(
            restored.meta.adapter_captures.get("claude_session_id").unwrap(),
            "old-uuid"
        );

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn refresh_skips_sessions_without_scrollback_on_disk() {
        // Store has a session but no scrollback file exists — should not crash
        let mut captures = HashMap::new();
        captures.insert("claude_session_id".into(), "uuid".into());
        let store = store_with_session("nonexistent-ws", "sess-no-disk", captures);

        // Should complete without error
        refresh_stale_scrollback_metadata(&store);
    }

    #[test]
    fn refresh_no_write_when_captures_already_match() {
        let pid = std::process::id();
        let ws = format!("test-ws-rfrsh-noop-{pid}");
        let sid = format!("sess-rfrsh-noop-{pid}");

        // Save with captures that already match the snapshot
        let mut payload = test_payload_with_session(&ws, "pane-1", &sid);
        payload.adapter_captures.insert("claude_session_id".into(), "same-uuid".into());
        save_scrollback(&payload).unwrap();

        let original_meta_json = std::fs::read_to_string(meta_path(&ws, "pane-1")).unwrap();
        let original: ScrollbackMeta = serde_json::from_str(&original_meta_json).unwrap();
        let original_saved_at = original.saved_at;
        // A redundant refresh would replace this compact JSON with pretty JSON.
        let original_meta_json = serde_json::to_string(&original).unwrap();
        fs::write(meta_path(&ws, "pane-1"), &original_meta_json).unwrap();

        // Store with identical captures
        let mut captures = HashMap::new();
        captures.insert("claude_session_id".into(), "same-uuid".into());
        let store = store_with_session(&ws, &sid, captures);

        refresh_stale_scrollback_metadata(&store);

        // saved_at should NOT have changed (no write occurred)
        let after_meta_json = std::fs::read_to_string(meta_path(&ws, "pane-1")).unwrap();
        let after: ScrollbackMeta = serde_json::from_str(&after_meta_json).unwrap();
        assert_eq!(after.saved_at, original_saved_at);
        assert_eq!(after_meta_json, original_meta_json);

        remove_workspace_scrollback(&ws);
    }

    // ── flush_cache_to_disk tests ─────────────────────────────────
    //
    // These test the helper that the Windows close-handler backstop
    // calls in `lib.rs`. The helper itself is cross-platform; the
    // backstop call site is `#[cfg(windows)]`. Tests run on every
    // platform via the cross-platform helper interface.

    #[test]
    fn flush_cache_to_disk_empty_returns_zero() {
        // Idempotency guarantee: calling on an empty cache must not
        // panic and must return 0. This is the post-drain state, so
        // the backstop calling it after the frontend has already
        // drained the cache is a documented no-op.
        let cache = ScrollbackCache::default();
        assert_eq!(flush_cache_to_disk(&cache), 0);
        assert_eq!(cache.len(), 0);
    }

    #[test]
    fn flush_cache_to_disk_writes_payloads_to_disk() {
        let pid = std::process::id();
        let ws = format!("test-ws-flushcache-{pid}");
        let cache = ScrollbackCache::default();

        // Two cached entries with non-empty data
        let mut p1 = test_payload(&ws, "pane-fc-1");
        p1.session_id = format!("sess-fc-1-{pid}");
        let mut p2 = test_payload(&ws, "pane-fc-2");
        p2.session_id = format!("sess-fc-2-{pid}");

        let sid1 = p1.session_id.clone();
        let sid2 = p2.session_id.clone();
        cache.put(&sid1, p1);
        cache.put(&sid2, p2);
        assert_eq!(cache.len(), 2);

        // Flush the cache through the helper the Windows backstop calls
        let saved = flush_cache_to_disk(&cache);
        assert_eq!(saved, 2);

        // Cache must be drained
        assert_eq!(cache.len(), 0);

        // Both files must exist on disk
        assert!(load_scrollback(&ws, "pane-fc-1").is_some());
        assert!(load_scrollback(&ws, "pane-fc-2").is_some());

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn flush_cache_to_disk_drains_so_second_call_returns_zero() {
        // Regression guard: the helper MUST drain the cache. If a
        // future refactor switches to non-draining iteration, the
        // backstop could double-write entries OR (worse) the frontend
        // and backstop could race. Drain semantics keep both callers
        // from stepping on each other.
        let pid = std::process::id();
        let ws = format!("test-ws-drain-{pid}");
        let cache = ScrollbackCache::default();

        let mut p = test_payload(&ws, "pane-drain");
        p.session_id = format!("sess-drain-{pid}");
        let sid = p.session_id.clone();
        cache.put(&sid, p);

        assert_eq!(flush_cache_to_disk(&cache), 1);
        assert_eq!(flush_cache_to_disk(&cache), 0);
        assert_eq!(cache.len(), 0);

        remove_workspace_scrollback(&ws);
    }

    #[test]
    fn flush_cache_to_disk_skips_empty_data_payloads() {
        // Empty-data payloads are useless to restore from (the xterm
        // serialize addon would just produce a blank pane). The
        // helper drains them from the cache but does NOT write them
        // to disk, so they don't count toward the saved tally.
        let pid = std::process::id();
        let ws = format!("test-ws-emptydata-{pid}");
        let cache = ScrollbackCache::default();

        let mut p = test_payload(&ws, "pane-emptydata");
        p.session_id = format!("sess-emptydata-{pid}");
        p.data = String::new();
        let sid = p.session_id.clone();
        cache.put(&sid, p);

        let saved = flush_cache_to_disk(&cache);
        assert_eq!(saved, 0);

        // Cache IS drained even though nothing was written
        assert_eq!(cache.len(), 0);

        // No file on disk
        assert!(load_scrollback(&ws, "pane-emptydata").is_none());
    }

    #[test]
    fn flush_cache_to_disk_mixed_empty_and_nonempty_counts_only_writes() {
        // Verifies the per-entry decision: skip empty, write non-empty,
        // and the returned count reflects only the actual writes.
        let pid = std::process::id();
        let ws = format!("test-ws-mixed-{pid}");
        let cache = ScrollbackCache::default();

        let mut p_empty = test_payload(&ws, "pane-mix-empty");
        p_empty.session_id = format!("sess-mix-empty-{pid}");
        p_empty.data = String::new();

        let mut p_nonempty = test_payload(&ws, "pane-mix-data");
        p_nonempty.session_id = format!("sess-mix-data-{pid}");

        let sid1 = p_empty.session_id.clone();
        let sid2 = p_nonempty.session_id.clone();
        cache.put(&sid1, p_empty);
        cache.put(&sid2, p_nonempty);
        assert_eq!(cache.len(), 2);

        let saved = flush_cache_to_disk(&cache);
        assert_eq!(saved, 1, "only the non-empty payload should count");

        // Both removed from cache
        assert_eq!(cache.len(), 0);

        // Only the non-empty one is on disk
        assert!(load_scrollback(&ws, "pane-mix-empty").is_none());
        assert!(load_scrollback(&ws, "pane-mix-data").is_some());

        remove_workspace_scrollback(&ws);
    }

    // ── should_run_orphan_cleanup gate tests ──────────────────────
    //
    // The Windows fix for "terminals start fresh" closes the
    // force-close cascade by skipping orphan cleanup when the layout
    // file failed to load. Linux preserves historical behavior.

    #[cfg(windows)]
    #[test]
    fn should_run_orphan_cleanup_windows_skips_when_layout_not_loaded() {
        // The whole point of the Windows gate. layout_loaded=false
        // means we don't actually know which workspaces are valid,
        // so cleanup must NOT run — otherwise an empty workspace ID
        // list would wipe every scrollback dir on disk.
        assert!(
            !should_run_orphan_cleanup(false),
            "Windows must skip orphan cleanup when layout was not loaded; \
             otherwise cleanup_orphan_scrollbacks(&[]) wipes everything"
        );
    }

    #[cfg(windows)]
    #[test]
    fn should_run_orphan_cleanup_windows_runs_when_layout_loaded() {
        // Happy path on Windows: layout loaded, workspace IDs are
        // trustworthy, cleanup proceeds normally.
        assert!(
            should_run_orphan_cleanup(true),
            "Windows must run orphan cleanup when layout loaded successfully"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn should_run_orphan_cleanup_unix_always_runs_regardless_of_layout() {
        // Linux/macOS preserves historical behavior. The cascade
        // isn't observed on Linux in practice (close handler is
        // reliable), so cleanup runs unconditionally — same as
        // before this fix.
        assert!(
            should_run_orphan_cleanup(false),
            "Linux must preserve historical behavior — cleanup always runs"
        );
        assert!(
            should_run_orphan_cleanup(true),
            "Linux must preserve historical behavior — cleanup always runs"
        );
    }

    #[test]
    fn should_run_orphan_cleanup_signature_is_cross_platform() {
        // Compile-time guard: the signature must accept a bool on
        // every platform so callers in `lib.rs` can pass `layout_loaded`
        // without a `cfg`-gated wrapper. Both branches must compile.
        let _ = should_run_orphan_cleanup(true);
        let _ = should_run_orphan_cleanup(false);
    }
}
