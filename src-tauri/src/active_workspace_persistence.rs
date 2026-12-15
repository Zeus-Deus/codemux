//! Ordered, coalesced persistence for the active workspace selection.
//!
//! Every full state emit passes through this stream. That makes sidebar clicks,
//! keyboard navigation, control/MCP activation, create/close fallback, and
//! archive restoration share one persistence path without holding the invoke
//! response open on SQLite.

use std::sync::{LazyLock, Mutex, MutexGuard};

use serde::Serialize;
use tauri::{Emitter, Manager};

#[derive(Clone, Debug, PartialEq, Eq)]
struct PersistRequest {
    generation: u64,
    workspace_id: String,
}

#[derive(Default)]
struct PersistQueue {
    closed: bool,
    next_generation: u64,
    latest_state_revision: u64,
    pending: Option<PersistRequest>,
    worker_running: bool,
    latest_desired: Option<String>,
    latest_requested: Option<String>,
    last_persisted: Option<String>,
    last_reported_failure: Option<String>,
}

impl PersistQueue {
    fn enqueue(&mut self, workspace_id: &str, state_revision: u64) -> bool {
        // Snapshot serialization and event delivery can finish out of order.
        // Reject an older snapshot even when it reaches this queue after a
        // newer selection, otherwise a slow A emit can overwrite B in SQLite.
        if self.closed || state_revision < self.latest_state_revision {
            return false;
        }
        if state_revision == self.latest_state_revision
            && self
                .latest_requested
                .as_deref()
                .is_some_and(|latest| latest != workspace_id)
        {
            return false;
        }
        self.latest_state_revision = state_revision;
        self.latest_desired = Some(workspace_id.to_owned());
        let queued_or_in_flight = self.latest_requested.as_deref() == Some(workspace_id)
            && (self.worker_running || self.pending.is_some());
        let already_durable = !self.worker_running
            && self.pending.is_none()
            && self.last_persisted.as_deref() == Some(workspace_id);
        if queued_or_in_flight || already_durable {
            if !self.worker_running && self.pending.is_some() {
                self.worker_running = true;
                return true;
            }
            return false;
        }
        if self.last_reported_failure.as_deref() != Some(workspace_id) {
            self.last_reported_failure = None;
        }
        self.next_generation = self.next_generation.saturating_add(1);
        self.pending = Some(PersistRequest {
            generation: self.next_generation,
            workspace_id: workspace_id.to_owned(),
        });
        self.latest_requested = Some(workspace_id.to_owned());
        if self.worker_running {
            false
        } else {
            self.worker_running = true;
            true
        }
    }

    fn take(&mut self) -> Option<PersistRequest> {
        match self.pending.take() {
            Some(request) => Some(request),
            None => {
                self.worker_running = false;
                None
            }
        }
    }

    fn complete(&mut self, request: &PersistRequest, succeeded: bool) -> bool {
        if succeeded {
            self.last_persisted = Some(request.workspace_id.clone());
            if self.last_reported_failure.as_deref() == Some(&request.workspace_id) {
                self.last_reported_failure = None;
            }
        }
        let authoritative = self
            .pending
            .as_ref()
            .map_or(true, |pending| pending.generation <= request.generation)
            && self.latest_requested.as_deref() == Some(request.workspace_id.as_str());
        let report_failure = !succeeded
            && authoritative
            && self.last_reported_failure.as_deref() != Some(&request.workspace_id);
        if report_failure {
            self.last_reported_failure = Some(request.workspace_id.clone());
        }
        if self.pending.is_none()
            && self.latest_requested.as_deref() == Some(request.workspace_id.as_str())
        {
            self.latest_requested = succeeded.then(|| request.workspace_id.clone());
        }
        report_failure
    }

    fn seed_persisted(&mut self, workspace_id: &str) {
        if self.closed || self.worker_running || self.pending.is_some() {
            return;
        }
        self.latest_requested = Some(workspace_id.to_owned());
        self.last_persisted = Some(workspace_id.to_owned());
        self.latest_desired = Some(workspace_id.to_owned());
    }

    fn reset_after_worker_abort(&mut self) {
        self.worker_running = false;
    }

    fn take_latest_for_flush(&mut self) -> Option<PersistRequest> {
        if self.closed {
            return None;
        }
        let latest = self.latest_desired.clone()?;
        if self.last_persisted.as_deref() == Some(&latest) && self.pending.is_none() {
            return None;
        }
        self.pending = None;
        self.next_generation = self.next_generation.saturating_add(1);
        Some(PersistRequest {
            generation: self.next_generation,
            workspace_id: latest,
        })
    }

    fn close_and_take_latest(&mut self) -> Option<PersistRequest> {
        let request = self.take_latest_for_flush();
        self.closed = true;
        request
    }
}

static QUEUE: LazyLock<Mutex<PersistQueue>> =
    LazyLock::new(|| Mutex::new(PersistQueue::default()));
static WRITE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Both locks recover from poisoning instead of giving up: a single
/// panicked worker must never disable selection persistence for the rest
/// of the session.
///
/// This is sound for `WRITE_LOCK` because it guards exactly one SQLite
/// upsert. A worker that panicked mid-write left the row either updated or
/// untouched, and both are states the generation-ordered queue already
/// handles (a failed write retries on the next emit, an obsolete one is
/// superseded), so the poison carries no invariant worth honouring.
fn lock_writer() -> MutexGuard<'static, ()> {
    WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_queue() -> MutexGuard<'static, PersistQueue> {
    QUEUE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct WorkerExitGuard {
    armed: bool,
}

impl WorkerExitGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for WorkerExitGuard {
    fn drop(&mut self) {
        if self.armed {
            lock_queue().reset_after_worker_abort();
        }
    }
}

pub fn seed_persisted(workspace_id: &str) {
    lock_queue().seed_persisted(workspace_id);
}

pub fn apply_restored_selection(
    snapshot: &mut crate::state::AppStateSnapshot,
    persisted_workspace_id: Option<&str>,
) -> bool {
    let Some(workspace_id) = persisted_workspace_id else {
        return false;
    };
    if !snapshot
        .workspaces
        .iter()
        .any(|workspace| workspace.workspace_id.0 == workspace_id)
    {
        return false;
    }
    snapshot.active_workspace_id = crate::state::WorkspaceId(workspace_id.to_owned());
    true
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PersistFailure {
    generation: u64,
    error: String,
}

pub fn schedule<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    workspace_id: &str,
    state_revision: u64,
) {
    if workspace_id.is_empty() {
        return;
    }
    let should_start = lock_queue().enqueue(workspace_id, state_revision);
    if !should_start {
        return;
    }

    let app = app.clone();
    std::thread::spawn(move || {
        let mut exit_guard = WorkerExitGuard { armed: true };
        loop {
            // Lock order everywhere: WRITE_LOCK, then QUEUE.
            let _write_guard = lock_writer();
            let request = match lock_queue().take() {
                Some(request) => request,
                None => {
                    exit_guard.disarm();
                    return;
                }
            };
            let started = std::time::Instant::now();
            let result = match app.try_state::<crate::database::DatabaseStore>() {
                Some(db) => db.set_ui_state("active_workspace", &request.workspace_id),
                None => Err("database store not initialized".to_string()),
            };
            crate::diagnostics::record_perf_timing(
                "state.active-workspace-persist",
                started.elapsed(),
            );
            let report_failure = lock_queue().complete(&request, result.is_ok());
            if report_failure {
                if let Err(error) = result {
                    let _ = app.emit(
                        "active-workspace-persist-failed",
                        PersistFailure {
                            generation: request.generation,
                            error,
                        },
                    );
                }
            }
        }
    });
}

pub fn flush_latest<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    flush_selection(app, PersistQueue::take_latest_for_flush)
}

pub(crate) fn finish_persistence<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<(), String> {
    flush_selection(app, PersistQueue::close_and_take_latest)
}

fn flush_selection<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    take_request: fn(&mut PersistQueue) -> Option<PersistRequest>,
) -> Result<(), String> {
    let _write_guard = lock_writer();
    let request = take_request(&mut lock_queue());
    let Some(request) = request else {
        return Ok(());
    };
    let result = match app.try_state::<crate::database::DatabaseStore>() {
        Some(db) => db.set_ui_state("active_workspace", &request.workspace_id),
        None => Err("database store not initialized".to_string()),
    };
    lock_queue().complete(&request, result.is_ok());
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rapid_requests_coalesce_to_the_latest_generation() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        assert!(!queue.enqueue("b", 2));
        assert!(!queue.enqueue("c", 3));
        let request = queue.take().unwrap();
        assert_eq!(request.workspace_id, "c");
        assert_eq!(request.generation, 3);
        queue.complete(&request, true);
        assert!(queue.take().is_none());
        assert_eq!(queue.last_persisted.as_deref(), Some("c"));
    }

    #[test]
    fn same_selection_is_a_noop_but_a_failed_write_retries() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        let first = queue.take().unwrap();
        queue.complete(&first, true);
        assert!(queue.take().is_none());
        assert!(!queue.enqueue("a", 2));

        assert!(queue.enqueue("b", 3));
        let failed = queue.take().unwrap();
        queue.complete(&failed, false);
        assert!(queue.take().is_none());
        assert!(queue.enqueue("b", 4));
    }

    #[test]
    fn in_flight_commit_is_followed_by_the_latest_rapid_cycle() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        let in_flight = queue.take().unwrap();

        assert!(!queue.enqueue("b", 2));
        assert!(!queue.enqueue("c", 3));
        queue.complete(&in_flight, true);

        let latest = queue.take().unwrap();
        assert_eq!(latest.workspace_id, "c");
        assert!(latest.generation > in_flight.generation);
        queue.complete(&latest, true);
        assert!(queue.take().is_none());
        assert_eq!(queue.last_persisted.as_deref(), Some("c"));
    }

    #[test]
    fn shutdown_flush_takes_latest_pending_selection() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        let in_flight = queue.take().unwrap();
        assert!(!queue.enqueue("b", 2));
        assert!(!queue.enqueue("c", 3));
        queue.complete(&in_flight, true);

        let flush = queue.take_latest_for_flush().unwrap();
        assert_eq!(flush.workspace_id, "c");
        queue.complete(&flush, true);
        assert!(queue.take_latest_for_flush().is_none());
    }

    #[test]
    fn terminal_flush_drains_latest_and_blocks_late_selection_writes() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        assert!(!queue.enqueue("b", 2));

        let flush = queue.close_and_take_latest().unwrap();
        assert_eq!(flush.workspace_id, "b");
        assert!(!queue.enqueue("c", 3));
        assert!(queue.take().is_none());
        queue.seed_persisted("d");
        queue.complete(&flush, false);

        assert_eq!(queue.latest_desired.as_deref(), Some("b"));
        assert!(queue.take_latest_for_flush().is_none());
        assert!(queue.close_and_take_latest().is_none());
    }

    #[test]
    fn shutdown_flush_retries_a_failed_final_selection_without_another_emit() {
        let mut queue = PersistQueue::default();
        queue.seed_persisted("a");
        assert!(queue.enqueue("b", 1));
        let failed = queue.take().unwrap();
        assert!(queue.complete(&failed, false));
        assert!(queue.take().is_none());

        let flush = queue
            .take_latest_for_flush()
            .expect("failed selection must survive");
        assert_eq!(flush.workspace_id, "b");
        assert!(flush.generation > failed.generation);
        assert!(
            !queue.complete(&flush, false),
            "do not repeat the failure toast"
        );
        let retry = queue
            .take_latest_for_flush()
            .expect("failed flush must also retry");
        assert_eq!(retry.workspace_id, "b");
        assert!(retry.generation > flush.generation);
        queue.complete(&retry, true);
        assert_eq!(queue.last_persisted.as_deref(), Some("b"));
        assert!(queue.take_latest_for_flush().is_none());
    }

    #[test]
    fn returning_to_durable_selection_after_failure_cancels_shutdown_retry() {
        let mut queue = PersistQueue::default();
        queue.seed_persisted("a");
        assert!(queue.enqueue("b", 1));
        let failed = queue.take().unwrap();
        queue.complete(&failed, false);
        assert!(queue.take().is_none());

        assert!(
            !queue.enqueue("a", 2),
            "already durable selection needs no worker"
        );
        assert!(queue.take_latest_for_flush().is_none());
    }

    #[test]
    fn failed_selection_can_retry_before_worker_exits_without_accepting_stale_emit() {
        let mut queue = PersistQueue::default();
        queue.seed_persisted("a");
        assert!(queue.enqueue("b", 2));
        let failed = queue.take().unwrap();
        queue.complete(&failed, false);

        assert!(!queue.enqueue("a", 1));
        assert!(
            !queue.enqueue("b", 2),
            "reuse the worker that has not exited yet"
        );
        let retry = queue.take().expect("same-revision retry must be queued");
        assert_eq!(retry.workspace_id, "b");
        assert!(retry.generation > failed.generation);
        queue.complete(&retry, true);
        assert!(queue.take().is_none());
        assert!(queue.take_latest_for_flush().is_none());
    }

    #[test]
    fn obsolete_and_duplicate_failures_are_not_reported() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        let obsolete = queue.take().unwrap();
        assert!(!queue.enqueue("b", 2));
        assert!(!queue.complete(&obsolete, false));
        let latest = queue.take().unwrap();
        assert!(queue.complete(&latest, false));
        assert!(queue.take().is_none());
        assert!(queue.enqueue("b", 3));
        let retry = queue.take().unwrap();
        assert!(!queue.complete(&retry, false));
    }

    #[test]
    fn stale_snapshot_cannot_overtake_a_newer_selection() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("workspace-b", 2));

        assert!(!queue.enqueue("workspace-a", 1));

        let request = queue.take().unwrap();
        assert_eq!(request.workspace_id, "workspace-b");
        queue.complete(&request, true);
        assert!(queue.take().is_none());
        assert_eq!(queue.last_persisted.as_deref(), Some("workspace-b"));
    }

    #[test]
    fn worker_abort_leaves_the_queue_able_to_start_a_new_worker() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        let _in_flight = queue.take().unwrap();

        queue.reset_after_worker_abort();
        assert!(!queue.worker_running);

        assert!(queue.enqueue("a", 2));
        let retry = queue.take().unwrap();
        assert_eq!(retry.workspace_id, "a");
        queue.complete(&retry, true);
        assert!(queue.take().is_none());
        assert_eq!(queue.last_persisted.as_deref(), Some("a"));
    }

    #[test]
    fn selection_enqueued_during_worker_unwind_survives_the_abort() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        let _died = queue.take().unwrap();

        assert!(!queue.enqueue("b", 2));
        queue.reset_after_worker_abort();

        assert!(queue.enqueue("b", 3));
        let survivor = queue.take().unwrap();
        assert_eq!(survivor.workspace_id, "b");
        queue.complete(&survivor, true);
        assert!(queue.take().is_none());
        assert_eq!(queue.last_persisted.as_deref(), Some("b"));
    }

    #[test]
    fn flush_persists_selections_stranded_by_a_worker_abort() {
        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("a", 1));
        let _died = queue.take().unwrap();
        assert!(!queue.enqueue("b", 2));
        queue.reset_after_worker_abort();

        let flush = queue.take_latest_for_flush().unwrap();
        assert_eq!(flush.workspace_id, "b");
        queue.complete(&flush, true);
        assert!(queue.take_latest_for_flush().is_none());

        let mut queue = PersistQueue::default();
        assert!(queue.enqueue("c", 1));
        let _died = queue.take().unwrap();
        queue.reset_after_worker_abort();

        let flush = queue.take_latest_for_flush().unwrap();
        assert_eq!(flush.workspace_id, "c");
        queue.complete(&flush, true);
        assert!(queue.take_latest_for_flush().is_none());
    }

    /// End to end: a worker panic that poisoned `WRITE_LOCK` and left
    /// `worker_running` set must not disable persistence — a later
    /// `schedule` starts a new worker and the value reaches SQLite, and
    /// `flush_latest` keeps working too.
    #[test]
    fn persistence_survives_a_poisoned_write_lock_and_a_leaked_worker_flag() {
        let _ = std::thread::spawn(|| {
            let _guard = WRITE_LOCK.lock().unwrap();
            panic!("simulated worker panic while holding the write lock");
        })
        .join();
        assert!(WRITE_LOCK.lock().is_err(), "lock should really be poisoned");

        lock_queue().worker_running = true;
        lock_queue().reset_after_worker_abort();

        let app = tauri::test::mock_app();
        app.manage(crate::database::DatabaseStore::new_in_memory());

        schedule(app.handle(), "workspace-after-panic", u64::MAX);

        let db = app.state::<crate::database::DatabaseStore>();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if db.get_ui_state("active_workspace").as_deref()
                == Some("workspace-after-panic")
            {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "worker never persisted after the poisoned lock"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        assert_eq!(flush_latest(app.handle()), Ok(()));
    }

    #[test]
    fn authoritative_selection_overrides_a_stale_layout_on_restart() {
        let store = crate::state::AppStateStore::default();
        let mut snapshot = store.snapshot();
        let layout_selection = snapshot.active_workspace_id.clone();
        let mut latest_workspace = snapshot.workspaces[0].clone();
        latest_workspace.workspace_id = crate::state::WorkspaceId("workspace-c".into());
        snapshot.workspaces.push(latest_workspace);

        assert!(apply_restored_selection(
            &mut snapshot,
            Some("workspace-c")
        ));
        assert_eq!(snapshot.active_workspace_id.0, "workspace-c");
        assert_ne!(snapshot.active_workspace_id, layout_selection);

        assert!(!apply_restored_selection(
            &mut snapshot,
            Some("removed-workspace")
        ));
        assert_eq!(snapshot.active_workspace_id.0, "workspace-c");
    }
}
