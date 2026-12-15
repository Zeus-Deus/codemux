// Cross-platform file watcher for the skills system.
//
// Watches every enumerated skill path (user / project / optional plugin
// pool) and emits a single `skills-changed` Tauri event when files
// change. The frontend listens, invalidates the skills-store cache, and
// the next popup open / Settings refresh re-reads the disk.
//
// Backend selection: `notify::recommended_watcher` picks the best per
// OS — inotify on Linux, FSEvents on macOS, ReadDirectoryChangesW on
// Windows. For local skill paths (~/.claude, ~/.codex, etc.) all three
// behave equivalently.
//
// Debouncing: file editors typically write + close in two events, and
// some IDEs do atomic rename-to-replace which fires multiple events in
// a single tick. We coalesce by tracking the last-emit timestamp and
// dropping events that arrive within `DEBOUNCE_MS`. The frontend
// invalidates on any single event so missing the burst tail is fine.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{recommended_watcher, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use super::paths::{enumerate_ancestor_project_paths, enumerate_scan_paths};

const DEBOUNCE_MS: u64 = 300;

pub const SKILLS_CHANGED_EVENT: &str = "skills-changed";

fn changes_inventory(event: &Event) -> bool {
    event.need_rescan() || !matches!(event.kind, EventKind::Access(_))
}

#[derive(Default)]
pub struct SkillsWatcherState {
    inner: Mutex<SkillsWatcherInner>,
}

#[derive(Default)]
struct SkillsWatcherInner {
    watcher: Option<RecommendedWatcher>,
    last_emit: Option<Instant>,
}

impl SkillsWatcherState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn start<R: Runtime>(
        &self,
        app: AppHandle<R>,
        project_root: Option<PathBuf>,
        include_plugins: bool,
    ) -> Result<usize, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|e| format!("lock poisoned: {e}"))?;
        inner.watcher = None;

        let paths = collect_paths(project_root.as_deref(), include_plugins);
        let last_emit = Arc::new(Mutex::new(inner.last_emit));
        let app_for_closure = app.clone();
        let last_emit_for_closure = Arc::clone(&last_emit);

        let mut watcher = recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                return;
            };
            if !changes_inventory(&event) {
                return;
            }
            let now = Instant::now();
            let mut last = match last_emit_for_closure.lock() {
                Ok(l) => l,
                Err(_) => return,
            };
            if let Some(prev) = *last {
                if now.duration_since(prev) < Duration::from_millis(DEBOUNCE_MS) {
                    return;
                }
            }
            *last = Some(now);
            let app_for_invalidation = app_for_closure.clone();
            tauri::async_runtime::spawn(async move {
                app_for_invalidation
                    .state::<crate::skills::inventory::SkillInventoryService>()
                    .invalidate()
                    .await;
                let _ = app_for_invalidation.emit(SKILLS_CHANGED_EVENT, ());
            });
        })
        .map_err(|e| format!("create watcher: {e}"))?;

        let mut watched = 0usize;
        for path in paths {
            if !path.exists() {
                continue;
            }
            match watcher.watch(&path, RecursiveMode::Recursive) {
                Ok(()) => watched += 1,
                Err(e) => {
                    eprintln!("skills-watcher: failed to watch {} — {e}", path.display());
                }
            }
        }

        if let Ok(closure_last) = last_emit.lock() {
            inner.last_emit = *closure_last;
        }
        inner.watcher = Some(watcher);
        Ok(watched)
    }

}

fn collect_paths(project_root: Option<&std::path::Path>, include_plugins: bool) -> Vec<PathBuf> {
    let scan = enumerate_scan_paths(project_root, include_plugins);
    let mut out: Vec<PathBuf> = Vec::new();
    for (path, _) in scan.user_paths {
        out.push(path);
    }
    for (path, _) in scan.project_paths {
        out.push(path);
    }
    for (path, _) in scan.plugin_paths {
        out.push(path);
    }
    if let Some(project_root) = project_root {
        out.extend(
            enumerate_ancestor_project_paths(project_root)
                .into_iter()
                .map(|(path, _)| path),
        );
    }
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn reads_do_not_invalidate_skill_discovery() {
        use notify::event::{AccessKind, AccessMode, CreateKind, ModifyKind, RemoveKind};
        for kind in [
            AccessKind::Open(AccessMode::Read),
            AccessKind::Open(AccessMode::Any),
            AccessKind::Read,
            AccessKind::Close(AccessMode::Read),
        ] {
            assert!(!changes_inventory(&Event::new(EventKind::Access(kind))));
        }
        for kind in [
            EventKind::Create(CreateKind::File),
            EventKind::Modify(ModifyKind::Any),
            EventKind::Remove(RemoveKind::File),
            EventKind::Any,
        ] {
            assert!(changes_inventory(&Event::new(kind)));
        }
    }

    #[test]
    fn collect_paths_skips_nonexistent_dirs_via_existence_check() {
        let project = TempDir::new().unwrap();
        fs::create_dir_all(project.path().join(".claude/skills")).unwrap();
        let paths = collect_paths(Some(project.path()), false);
        assert!(!paths.is_empty());
    }

    #[test]
    fn collect_paths_includes_inherited_project_roots() {
        let project = TempDir::new().unwrap();
        let nested = project.path().join("packages/app");
        fs::create_dir_all(&nested).unwrap();
        let inherited = project.path().join(".claude/skills");
        fs::create_dir_all(&inherited).unwrap();
        let paths = collect_paths(Some(&nested), false);
        assert!(paths.contains(&inherited));
    }

    #[test]
    fn debounce_window_is_a_sane_default() {
        assert!((100..=1000).contains(&DEBOUNCE_MS));
    }
}
