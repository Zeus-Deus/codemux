#![cfg(unix)]

use std::collections::HashSet;
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::future::join_all;
use futures_util::FutureExt;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::Notify;
use tokio::time::timeout;

use crate::database::{DatabaseStore, HostRecord};
use crate::hosts_status::{HostFacts, HostStatusStore, Observation, HOSTS_STATUS_CHANGED_EVENT};
use crate::hosts_upgrade::{auto_upgrade_for, is_older, AutoUpgrade};
use crate::remote::host_status::{DISK_WALK_BUDGET, SKIP_DISK_ENV};
use crate::ssh::exec::{codemux_remote_command, one_shot_args};
use crate::ssh::probe::{probe_host, ProbeOptions, ProbeOutcome};

const POLL_INTERVAL: Duration = Duration::from_secs(60);

const INVENTORY_BUDGET: Duration = Duration::from_secs(20);

const DISK_REFRESH_SECS: i64 = 5 * 60;

static POLL_REQUESTS: Notify = Notify::const_new();

pub fn spawn<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(12)).await;
        loop {
            let _ = POLL_REQUESTS.notified().now_or_never();
            run_once(&app).await;
            tokio::select! {
                _ = tokio::time::sleep(POLL_INTERVAL) => {}
                _ = POLL_REQUESTS.notified() => {}
            }
        }
    });
}

pub fn request_poll() {
    POLL_REQUESTS.notify_one();
}

pub async fn refresh_host<R: Runtime>(app: AppHandle<R>, host_id: i64) {
    let Some(db) = app.try_state::<DatabaseStore>() else {
        return;
    };
    let Some(host) = db.list_hosts().into_iter().find(|h| h.id == host_id) else {
        return;
    };
    let status = app.state::<HostStatusStore>();
    if observe_host(&app, &db, &status, &host).await {
        emit_status(&app, &db, &status);
    }
}

pub(crate) fn record_observation<R: Runtime>(
    app: &AppHandle<R>,
    host_id: i64,
    observation: &Observation,
) {
    let (Some(db), Some(status)) = (
        app.try_state::<DatabaseStore>(),
        app.try_state::<HostStatusStore>(),
    ) else {
        return;
    };
    status.apply(host_id, observation);
    if !matches!(observation, Observation::Unreachable { .. }) {
        if let Err(e) = db.record_host_seen(host_id, &Utc::now().to_rfc3339(), None) {
            eprintln!("[hosts_inventory] persist status for host {host_id}: {e}");
        }
    }
    emit_status(app, &db, &status);
}

/// What a probe alone says about a host. Shared with the connection
/// test so a device reads the same in Settings, the picker and here.
/// A helper that is missing, broken or older than this build needs setup
/// before threads can run there. A newer one, from a newer desktop
/// sharing the device, already does everything this build asks of it.
pub(crate) fn probe_observation(outcome: &ProbeOutcome) -> Observation {
    let ours = env!("CARGO_PKG_VERSION");
    match outcome {
        ProbeOutcome::Unreachable { reason } => Observation::Unreachable {
            reason: reason.clone(),
        },
        ProbeOutcome::Reachable {
            codemux_remote_version: Some(version),
            ..
        } if !is_older(version, ours) => Observation::Alive,
        ProbeOutcome::Reachable {
            codemux_remote_version: Some(version),
            ..
        } => Observation::Degraded {
            reason: format!(
                "Codemux on this device is out of date (v{version}, this app is v{ours})"
            ),
            facts: None,
        },
        ProbeOutcome::Reachable {
            binary_present_but_broken: true,
            ..
        } => Observation::Degraded {
            reason: "Codemux on this device is damaged and needs to be set up again".into(),
            facts: None,
        },
        ProbeOutcome::Reachable { .. } => Observation::Degraded {
            reason: "Codemux isn't set up on this device yet".into(),
            facts: None,
        },
    }
}

pub fn disk_walk_due(disk_measured_at: Option<&str>, now: DateTime<Utc>) -> bool {
    match disk_measured_at.and_then(|s| DateTime::parse_from_rfc3339(s).ok()) {
        None => true,
        Some(measured) => {
            now.signed_duration_since(measured.with_timezone(&Utc))
                .num_seconds()
                >= DISK_REFRESH_SECS
        }
    }
}

pub async fn run_once<R: Runtime>(app: &AppHandle<R>) {
    let Some(db) = app.try_state::<DatabaseStore>() else {
        eprintln!("[hosts_inventory] database state unavailable; skipping inventory poll");
        return;
    };
    let hosts = db.list_hosts();
    if hosts.is_empty() {
        return;
    }
    let status = app.state::<HostStatusStore>();
    let changed = join_all(
        hosts
            .iter()
            .map(|host| observe_host(app, &db, &status, host)),
    )
    .await;
    if changed.contains(&true) {
        emit_status(app, &db, &status);
    }
}

async fn observe_host<R: Runtime>(
    app: &AppHandle<R>,
    db: &DatabaseStore,
    status: &HostStatusStore,
    host: &HostRecord,
) -> bool {
    let now = Utc::now();
    let walk_disk = disk_walk_due(host.disk_measured_at.as_deref(), now);
    let probe = probe_host(ProbeOptions::new(&host.ssh_target)).await;
    let (observation, seen_disk) = poll_one_host(host, db, &probe, walk_disk).await;
    let follow_up = match current_record(db, host) {
        Some(_) => auto_upgrade_for(&probe, &host.ssh_target),
        None => AutoUpgrade::Nothing,
    };
    let observation = if follow_up.updating() {
        updating(observation)
    } else {
        observation
    };
    let changed = record_poll(db, status, host, &observation, seen_disk, now);
    follow_up.start(app, host);
    changed
}

fn updating(observation: Observation) -> Observation {
    match observation {
        Observation::Degraded { facts, .. } => Observation::Degraded {
            reason: format!(
                "Updating Codemux on this device to v{}",
                env!("CARGO_PKG_VERSION")
            ),
            facts,
        },
        other => other,
    }
}

fn current_record(db: &DatabaseStore, host: &HostRecord) -> Option<HostRecord> {
    db.list_hosts()
        .into_iter()
        .find(|h| h.id == host.id && h.ssh_target == host.ssh_target)
}

fn record_poll(
    db: &DatabaseStore,
    status: &HostStatusStore,
    host: &HostRecord,
    observation: &Observation,
    seen_disk: Option<u64>,
    now: DateTime<Utc>,
) -> bool {
    if current_record(db, host).is_none() {
        return false;
    }
    match observation {
        Observation::Unreachable { reason } => {
            eprintln!("[hosts_inventory] {} unreachable: {reason}", host.name);
        }
        Observation::Degraded { reason, .. } => {
            eprintln!("[hosts_inventory] {} needs attention: {reason}", host.name);
        }
        Observation::Reachable { .. } | Observation::Alive => {}
    }

    let mut changed = status.apply(host.id, observation);
    if matches!(observation, Observation::Unreachable { .. }) {
        return changed;
    }
    if seen_disk.is_some() && seen_disk != host.disk_bytes {
        changed = true;
    }
    if let Err(e) = db.record_host_seen(host.id, &now.to_rfc3339(), seen_disk) {
        eprintln!("[hosts_inventory] persist status for {}: {e}", host.name);
    }
    changed
}

fn emit_status<R: Runtime>(app: &AppHandle<R>, db: &DatabaseStore, status: &HostStatusStore) {
    let payload = status.views_for(&db.list_hosts());
    if let Err(e) = app.emit(HOSTS_STATUS_CHANGED_EVENT, payload) {
        eprintln!("[hosts_inventory] emit {HOSTS_STATUS_CHANGED_EVENT}: {e}");
    }
}

#[derive(Default, Debug, Clone, Copy)]
pub struct PollStats {
    pub inserted: usize,
    pub updated: usize,
    pub soft_deleted: usize,
}

impl PollStats {
    fn changed(&self) -> bool {
        self.inserted > 0 || self.updated > 0 || self.soft_deleted > 0
    }
}

async fn poll_one_host(
    host: &HostRecord,
    db: &DatabaseStore,
    outcome: &ProbeOutcome,
    walk_disk: bool,
) -> (Observation, Option<u64>) {
    let probed = probe_observation(outcome);
    let installed = matches!(
        outcome,
        ProbeOutcome::Reachable {
            codemux_remote_version: Some(_),
            ..
        }
    );
    if !installed {
        return (probed, None);
    }

    let parsed = match fetch_inventory(&host.ssh_target, walk_disk).await.and_then(|stdout| {
        parse_inventory_json(&stdout).map_err(|e| format!("parse inventory: {e}"))
    }) {
        Ok(parsed) => parsed,
        Err(reason) => {
            eprintln!("[hosts_inventory] {} inventory failed: {reason}", host.name);
            return (probed, None);
        }
    };

    let stats = reconcile_if_current(db, host, &parsed);
    if stats.changed() {
        eprintln!(
            "[hosts_inventory] {} synced ({} discovered, {} updated, {} disappeared)",
            host.name, stats.inserted, stats.updated, stats.soft_deleted
        );
    }
    (with_inventory_facts(probed, &parsed), parsed.disk_bytes)
}

fn with_inventory_facts(probed: Observation, inventory: &InventoryEnvelope) -> Observation {
    match probed {
        Observation::Alive => Observation::Reachable {
            facts: inventory.facts(),
        },
        Observation::Degraded { reason, .. } => Observation::Degraded {
            reason,
            facts: Some(inventory.facts()),
        },
        other => other,
    }
}

fn reconcile_if_current(
    db: &DatabaseStore,
    host: &HostRecord,
    inventory: &InventoryEnvelope,
) -> PollStats {
    match current_record(db, host) {
        Some(current) => apply_inventory(db, current.server_id.as_deref(), inventory),
        None => PollStats::default(),
    }
}

pub fn apply_inventory(
    db: &DatabaseStore,
    host_server_id: Option<&str>,
    inventory: &InventoryEnvelope,
) -> PollStats {
    match host_server_id {
        Some(server_id) => reconcile_host_inventory(db, server_id, inventory),
        None => PollStats::default(),
    }
}

async fn fetch_inventory(ssh_target: &str, walk_disk: bool) -> Result<String, String> {
    let budget = if walk_disk {
        INVENTORY_BUDGET + DISK_WALK_BUDGET
    } else {
        INVENTORY_BUDGET
    };
    let argv = build_inventory_argv(ssh_target, INVENTORY_BUDGET.as_secs(), walk_disk);
    let output = match timeout(budget, async {
        let mut cmd = crate::ssh_policy::checked_ssh(&argv).await?;
        crate::ssh_policy::owned_output(&mut cmd, None).await
    })
    .await
    {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(format!("ssh: {e}")),
        Err(_) => {
            return Err(format!(
                "inventory timed out after {}s",
                budget.as_secs()
            ))
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("ssh exited with status {}", output.status)
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub fn build_inventory_argv(ssh_target: &str, timeout_secs: u64, walk_disk: bool) -> Vec<String> {
    let env_prefix = if walk_disk {
        String::new()
    } else {
        format!("export {SKIP_DISK_ENV}=1 ; ")
    };
    let mut args = one_shot_args(timeout_secs);
    args.extend([
        "--".into(),
        ssh_target.into(),
        format!("{env_prefix}{}", codemux_remote_command("workspace list")),
    ]);
    args
}

#[derive(Debug, Clone, Deserialize)]
pub struct InventoryEnvelope {
    pub host_id: String,
    pub workspaces: Vec<RemoteWorkspace>,
    /// Host facts for the Devices page (`remote::host_status`). Older
    /// daemons omit both; serde defaults them to `None`, which the
    /// status store treats as "unknown".
    #[serde(default)]
    pub disk_bytes: Option<u64>,
    #[serde(default)]
    pub remote_control_serving: Option<bool>,
}

impl InventoryEnvelope {
    pub fn facts(&self) -> HostFacts {
        HostFacts {
            disk_bytes: self.disk_bytes,
            remote_control_serving: self.remote_control_serving,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct RemoteWorkspace {
    pub id: String,
    pub name: String,
    pub path: String,
    pub branch: Option<String>,
    pub project_root: Option<String>,
    /// First-class project identity from the daemon registry (see
    /// `crate::project_identity`). Older daemons won't send these;
    /// serde defaults them to `None`, so the poller degrades to the
    /// path-based fallback below.
    #[serde(default)]
    pub project_uid: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub repo_remote: Option<String>,
    /// Repo default branch from the daemon (`origin/HEAD` → main/master →
    /// current). Older daemons omit it → serde defaults to `None` → the
    /// desktop falls back to resolving it locally at pull time.
    #[serde(default)]
    pub default_branch: Option<String>,
}

pub fn parse_inventory_json(stdout: &str) -> Result<InventoryEnvelope, String> {
    serde_json::from_str(stdout.trim()).map_err(|e| {
        let preview: String = stdout.chars().take(200).collect();
        format!("not valid inventory JSON: {e}; first 200 chars: {preview:?}")
    })
}

pub fn reconcile_host_inventory(
    db: &DatabaseStore,
    host_server_id: &str,
    inventory: &InventoryEnvelope,
) -> PollStats {
    let mut stats = PollStats::default();

    let local_rows = db.list_remote_discovered_for_host(host_server_id);
    let local_by_uid: std::collections::HashMap<String, &crate::database::WorkspaceSyncRecord> =
        local_rows
            .iter()
            .filter_map(|r| r.origin_uid.clone().map(|uid| (uid, r)))
            .collect();

    let mut seen_uids: HashSet<String> = HashSet::new();
    for ws in &inventory.workspaces {
        if !seen_uids.insert(ws.id.clone()) {
            continue;
        }

        let project_path = ws
            .project_root
            .as_deref()
            .or(Some(ws.path.as_str()));
        let project_remote = ws.repo_remote.as_deref();
        let project_uid = ws.project_uid.as_deref();
        let workspace_kind = ws.kind.as_deref();
        let branch = ws.branch.as_deref();
        let default_branch = ws.default_branch.as_deref();
        let origin_path = Some(ws.path.as_str());

        if let Some(existing) = local_by_uid.get(&ws.id) {
            let changed = existing.title != ws.name
                || existing.project_path.as_deref() != project_path
                || existing.project_remote.as_deref() != project_remote
                || existing.git_branch.as_deref() != branch
                || existing.project_uid.as_deref() != project_uid
                || existing.workspace_kind.as_deref() != workspace_kind
                || existing.origin_path.as_deref() != origin_path
                || existing.default_branch.as_deref() != default_branch;
            if changed {
                if let Err(e) = db.update_remote_discovered_workspace_sync(
                    existing.id,
                    &ws.name,
                    project_path,
                    project_remote,
                    branch,
                    project_uid,
                    workspace_kind,
                    origin_path,
                    default_branch,
                ) {
                    eprintln!(
                        "[hosts_inventory] update failed for {host_server_id}/{}: {e}",
                        ws.id
                    );
                    continue;
                }
                stats.updated += 1;
            }
        } else if let Some(tomb) =
            db.find_remote_discovered_tombstone(host_server_id, &ws.id)
        {
            if let Err(e) = db.undelete_remote_discovered_workspace_sync(
                tomb.id,
                &ws.name,
                project_path,
                project_remote,
                branch,
                project_uid,
                workspace_kind,
                origin_path,
                default_branch,
            ) {
                eprintln!(
                    "[hosts_inventory] undelete failed for {host_server_id}/{}: {e}",
                    ws.id
                );
                continue;
            }
            stats.updated += 1;
        } else if let Err(e) = db.insert_remote_discovered_workspace_sync(
            host_server_id,
            &ws.id,
            &ws.name,
            project_path,
            project_remote,
            branch,
            project_uid,
            workspace_kind,
            origin_path,
            default_branch,
        ) {
            eprintln!(
                "[hosts_inventory] insert failed for {host_server_id}/{}: {e}",
                ws.id
            );
            continue;
        } else {
            stats.inserted += 1;
        }
    }

    for local in &local_rows {
        if let Some(uid) = &local.origin_uid {
            if !seen_uids.contains(uid) {
                if let Err(e) =
                    db.soft_delete_remote_discovered_workspace_sync_by_id(local.id)
                {
                    eprintln!(
                        "[hosts_inventory] soft-delete failed for id={}: {e}",
                        local.id
                    );
                    continue;
                }
                stats.soft_deleted += 1;
            }
        }
    }

    stats
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::DatabaseStore;
    use serial_test::serial;

    fn fresh_db() -> DatabaseStore {
        DatabaseStore::new_in_memory()
    }

    fn make_remote(id: &str, name: &str, branch: Option<&str>) -> RemoteWorkspace {
        RemoteWorkspace {
            id: id.into(),
            name: name.into(),
            path: format!("/srv/{name}"),
            branch: branch.map(|s| s.into()),
            project_root: Some("/srv/origin".into()),
            project_uid: Some("uid-origin".into()),
            kind: Some("worktree".into()),
            repo_remote: Some("github.com/acme/origin".into()),
            default_branch: Some("main".into()),
        }
    }

    fn make_envelope(workspaces: Vec<RemoteWorkspace>) -> InventoryEnvelope {
        InventoryEnvelope {
            host_id: "test-host".into(),
            workspaces,
            disk_bytes: None,
            remote_control_serving: None,
        }
    }

    fn reachable(version: Option<&str>, broken: bool) -> ProbeOutcome {
        ProbeOutcome::Reachable {
            codemux_remote_version: version.map(Into::into),
            uname: Some("Linux x86_64".into()),
            binary_present_but_broken: broken,
        }
    }

    #[test]
    #[serial]
    fn hosts_without_server_id_get_status_but_write_no_rows() {
        let db = fresh_db();
        let envelope = make_envelope(vec![make_remote("uid-1", "alpha", Some("main"))]);

        let unsynced = apply_inventory(&db, None, &envelope);
        assert!(!unsynced.changed());
        assert!(db.list_workspaces_sync_for_sync().is_empty());

        let synced = apply_inventory(&db, Some("srv-2"), &envelope);
        assert_eq!(synced.inserted, 1);
        assert_eq!(db.list_remote_discovered_for_host("srv-2").len(), 1);
    }

    #[test]
    fn probe_observation_maps_each_outcome() {
        let ours = env!("CARGO_PKG_VERSION");
        assert_eq!(probe_observation(&reachable(Some(ours), false)), Observation::Alive);
        assert_eq!(
            probe_observation(&reachable(Some("999.0.0"), false)),
            Observation::Alive,
            "a newer helper from a newer desktop works here and is never downgraded"
        );
        assert_eq!(
            probe_observation(&ProbeOutcome::Unreachable {
                reason: "Connection refused".into()
            }),
            Observation::Unreachable {
                reason: "Connection refused".into()
            }
        );
        let Observation::Degraded { reason, facts: None } =
            probe_observation(&reachable(Some("0.0.1"), false))
        else {
            panic!("an outdated helper needs setup");
        };
        assert!(reason.contains("out of date") && reason.contains("v0.0.1"), "{reason}");
        let Observation::Degraded { reason, .. } = probe_observation(&reachable(None, false)) else {
            panic!("a missing helper needs setup");
        };
        assert!(reason.contains("isn't set up"), "{reason}");
        let Observation::Degraded { reason, .. } = probe_observation(&reachable(None, true)) else {
            panic!("a broken helper needs setup");
        };
        assert!(reason.contains("damaged"), "{reason}");
    }

    #[test]
    fn an_upgrading_helper_says_so_instead_of_asking_for_setup() {
        let facts = Some(HostFacts {
            disk_bytes: Some(3),
            remote_control_serving: Some(true),
        });
        let outdated = Observation::Degraded {
            reason: "out of date".into(),
            facts,
        };
        let Observation::Degraded {
            reason,
            facts: kept,
        } = updating(outdated)
        else {
            panic!("still not ready until the upgrade lands");
        };
        assert!(reason.starts_with("Updating Codemux"), "{reason}");
        assert_eq!(kept, facts, "the envelope's facts stand");
        let down = Observation::Unreachable {
            reason: "down".into(),
        };
        assert_eq!(updating(down.clone()), down);
        assert_eq!(updating(Observation::Alive), Observation::Alive);
    }

    #[test]
    fn outdated_helper_keeps_the_facts_its_envelope_reported() {
        let mut envelope = make_envelope(Vec::new());
        envelope.remote_control_serving = Some(true);
        envelope.disk_bytes = Some(9);

        let outdated = probe_observation(&reachable(Some("0.0.1"), false));
        let Observation::Degraded { reason, facts } = with_inventory_facts(outdated, &envelope)
        else {
            panic!("an outdated helper still needs setup");
        };
        assert!(reason.contains("out of date"), "{reason}");
        assert_eq!(facts, Some(envelope.facts()));
        assert_eq!(
            with_inventory_facts(Observation::Alive, &envelope),
            Observation::Reachable {
                facts: envelope.facts()
            }
        );

        let status = HostStatusStore::default();
        let outdated = probe_observation(&reachable(Some("0.0.1"), false));
        status.apply(1, &with_inventory_facts(outdated, &envelope));
        assert!(
            status.get(1).unwrap().remote_control_serving,
            "a running server shows even before the helper is upgraded"
        );
    }

    #[test]
    fn failed_inventory_read_on_a_current_helper_stays_online() {
        let db = fresh_db();
        let host = db.insert_host("box", "u@box").unwrap();
        let status = HostStatusStore::default();
        let facts = HostFacts {
            disk_bytes: Some(1),
            remote_control_serving: Some(true),
        };
        record_poll(&db, &status, &host, &Observation::Reachable { facts }, Some(1), Utc::now());

        let probed = probe_observation(&reachable(Some(env!("CARGO_PKG_VERSION")), false));
        record_poll(&db, &status, &host, &probed, None, Utc::now());
        let live = status.get(host.id).unwrap();
        assert!(live.reachable);
        assert!(live.last_error.is_none(), "not 'Needs setup'");
        assert!(live.remote_control_serving);
        let row = db.list_hosts().into_iter().find(|h| h.id == host.id).unwrap();
        assert_eq!(row.disk_bytes, Some(1), "the last disk figure stands");
    }

    #[test]
    fn poll_results_for_a_removed_or_re_pointed_host_are_dropped() {
        let db = fresh_db();
        let status = HostStatusStore::default();
        let down = Observation::Unreachable {
            reason: "old target timed out".into(),
        };

        let edited = db.insert_host("box", "u@typo").unwrap();
        db.update_host(edited.id, "box", "u@fixed").unwrap();
        status.apply(edited.id, &Observation::Alive);
        assert!(
            !record_poll(&db, &status, &edited, &down, None, Utc::now()),
            "a probe of the old target is not news"
        );
        assert!(status.get(edited.id).unwrap().reachable, "the fresh result stands");

        let removed = db.insert_host("gone", "u@gone").unwrap();
        db.delete_host(removed.id).unwrap();
        assert!(!record_poll(&db, &status, &removed, &Observation::Alive, None, Utc::now()));
        assert!(status.get(removed.id).is_none(), "no status for a removed device");

        let current = db.insert_host("lab", "u@lab").unwrap();
        assert!(record_poll(&db, &status, &current, &down, None, Utc::now()));
        assert!(!status.get(current.id).unwrap().reachable);
    }

    #[test]
    #[serial]
    fn inventory_is_reconciled_only_for_the_target_it_was_read_from() {
        let db = fresh_db();
        let envelope = make_envelope(vec![make_remote("uid-1", "alpha", Some("main"))]);

        let edited = db.insert_host("box", "u@old").unwrap();
        db.mark_host_synced(&edited, Some("srv-box")).unwrap();
        let snapshot = db.list_hosts().into_iter().find(|h| h.id == edited.id).unwrap();
        db.update_host(edited.id, "box", "u@new").unwrap();
        assert!(!reconcile_if_current(&db, &snapshot, &envelope).changed());
        assert!(db.list_remote_discovered_for_host("srv-box").is_empty());

        let fresh = db.insert_host("lab", "u@lab").unwrap();
        db.mark_host_synced(&fresh, Some("srv-lab")).unwrap();
        assert_eq!(reconcile_if_current(&db, &fresh, &envelope).inserted, 1);
        assert_eq!(db.list_remote_discovered_for_host("srv-lab").len(), 1);
    }

    #[test]
    fn disk_walk_is_due_when_never_measured_or_stale() {
        let now = DateTime::parse_from_rfc3339("2026-08-27T10:10:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(disk_walk_due(None, now), "never measured");
        assert!(disk_walk_due(Some("not a timestamp"), now), "unparseable counts as never");
        assert!(
            !disk_walk_due(Some("2026-08-27T10:08:00Z"), now),
            "two minutes old is fresh"
        );
        assert!(
            !disk_walk_due(Some("2026-08-27T10:05:01Z"), now),
            "just under five minutes is still fresh"
        );
        assert!(disk_walk_due(Some("2026-08-27T10:05:00Z"), now), "exactly five minutes");
        assert!(disk_walk_due(Some("2026-08-27T09:00:00Z"), now), "an hour old");
    }

    #[test]
    fn build_inventory_argv_has_path_fallback_and_batch_mode() {
        let argv = build_inventory_argv("user@10.0.0.7", 15, true);
        assert!(argv.iter().any(|a| a == "BatchMode=yes"));
        assert!(argv.iter().any(|a| a == "ConnectTimeout=15"));
        assert!(argv.iter().any(|a| a == "StrictHostKeyChecking=yes"));
        assert!(argv.iter().any(|a| a == "ControlPath=none"));
        let dd = argv.iter().position(|a| a == "--").expect("`--` before the target");
        assert_eq!(argv[dd + 1], "user@10.0.0.7");
        let cmd = argv.last().unwrap();
        assert!(
            cmd.contains("command -v codemux-remote"),
            "fast-path PATH lookup must remain"
        );
        assert!(
            cmd.contains("$HOME/.local/bin/codemux-remote"),
            "absolute-path fallback must remain (Arch/Ubuntu non-interactive SSH \
             doesn't have ~/.local/bin on PATH)"
        );
        assert!(
            cmd.contains("workspace list"),
            "remote command must be the workspace list subcommand"
        );
        assert!(
            !cmd.contains(SKIP_DISK_ENV),
            "a tick that wants the disk walk must not set the skip variable"
        );
    }

    #[test]
    fn build_inventory_argv_skips_disk_walk_via_env_prefix() {
        let argv = build_inventory_argv("user@10.0.0.7", 15, false);
        let cmd = argv.last().unwrap();
        assert!(
            cmd.starts_with("export CODEMUX_SKIP_DISK=1 ; if "),
            "{cmd}"
        );
    }

    #[test]
    fn inventory_runs_the_helper_the_version_check_inspects() {
        for walk_disk in [true, false] {
            let cmd = build_inventory_argv("user@10.0.0.7", 15, walk_disk).pop().unwrap();
            let local = cmd.find("$HOME/.local/bin/codemux-remote").unwrap();
            let path = cmd.find("command -v codemux-remote").unwrap();
            assert!(local < path, "~/.local/bin must be checked before PATH: {cmd}");
            assert!(cmd.ends_with("\"$CMR\" workspace list"), "{cmd}");
        }
    }

    #[test]
    fn parse_inventory_json_round_trip() {
        let stdout = r#"{
          "host_id": "pandora",
          "workspaces": [
            {
              "id": "11111111-2222-3333-4444-555555555555",
              "name": "alpha",
              "path": "/srv/alpha",
              "branch": "main",
              "project_root": "/srv/alpha-origin",
              "created_at": "2026-05-01T00:00:00Z",
              "updated_at": "2026-05-01T00:00:00Z",
              "owner_id": null,
              "origin_host_id": "pandora",
              "notes": null
            }
          ]
        }"#;
        let parsed = parse_inventory_json(stdout).unwrap();
        assert_eq!(parsed.host_id, "pandora");
        assert_eq!(parsed.workspaces.len(), 1);
        let w = &parsed.workspaces[0];
        assert_eq!(w.id, "11111111-2222-3333-4444-555555555555");
        assert_eq!(w.name, "alpha");
        assert_eq!(w.branch.as_deref(), Some("main"));
        assert_eq!(w.project_root.as_deref(), Some("/srv/alpha-origin"));
    }

    #[test]
    fn parse_inventory_json_reads_optional_host_facts() {
        let stdout = r#"{"host_id":"pandora","workspaces":[],"disk_bytes":42,"remote_control_serving":true}"#;
        let facts = parse_inventory_json(stdout).unwrap().facts();
        assert_eq!(facts.disk_bytes, Some(42));
        assert_eq!(facts.remote_control_serving, Some(true));

        let stdout = r#"{"host_id":"pandora","workspaces":[],"disk_bytes":null,"remote_control_serving":false}"#;
        let facts = parse_inventory_json(stdout).unwrap().facts();
        assert_eq!(facts.disk_bytes, None);
        assert_eq!(facts.remote_control_serving, Some(false));

        // Older daemons send no host facts at all.
        let facts = parse_inventory_json(r#"{"host_id":"old","workspaces":[]}"#)
            .unwrap()
            .facts();
        assert_eq!(facts, HostFacts::default());
    }

    #[test]
    fn parse_inventory_json_rejects_garbage_with_useful_message() {
        let result = parse_inventory_json("not even close to JSON");
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("first 200 chars"),
            "error must include a stdout preview so we can debug what the host \
             actually returned: got {err}"
        );
    }

    #[test]
    #[serial]
    fn reconcile_inserts_new_remote_workspaces() {
        let db = fresh_db();
        let envelope = make_envelope(vec![
            make_remote("uid-1", "alpha", Some("main")),
            make_remote("uid-2", "beta", Some("dev")),
        ]);
        let stats = reconcile_host_inventory(&db, "host-99", &envelope);
        assert_eq!(stats.inserted, 2);
        assert_eq!(stats.updated, 0);
        assert_eq!(stats.soft_deleted, 0);

        let rows = db.list_remote_discovered_for_host("host-99");
        assert_eq!(rows.len(), 2);
        for r in &rows {
            assert!(r.workspace_id.is_none(), "sibling-only rows");
            assert!(r.server_id.is_none(), "no cloud id until first push");
            assert!(r.dirty);
            assert_eq!(r.host_server_id.as_deref(), Some("host-99"));
        }
    }

    #[test]
    fn parse_inventory_json_reads_project_identity_fields() {
        let stdout = r#"{
          "host_id": "pandora",
          "workspaces": [
            {
              "id": "uid-1",
              "name": "app",
              "path": "/home/agent/projects/app",
              "branch": "main",
              "project_root": "/home/agent/projects/app",
              "project_uid": "0f9a-deterministic",
              "project_name": "app",
              "kind": "main",
              "repo_remote": "github.com/acme/app"
            }
          ]
        }"#;
        let w = &parse_inventory_json(stdout).unwrap().workspaces[0];
        assert_eq!(w.project_uid.as_deref(), Some("0f9a-deterministic"));
        assert_eq!(w.kind.as_deref(), Some("main"));
        assert_eq!(w.repo_remote.as_deref(), Some("github.com/acme/app"));
    }

    #[test]
    #[serial]
    fn e2e_daemon_to_sync_row_carries_project_identity() {
        let daemon_json = r#"{
          "host_id": "pandora",
          "workspaces": [
            {
              "id": "wt-uid",
              "name": "ui-polish",
              "path": "/home/agent/.codemux/worktrees/passpage/ui-polish",
              "branch": "ui-polish-v1",
              "project_root": "/home/agent/projects/passpage",
              "project_uid": "shared-passpage-uid",
              "project_name": "passpage",
              "kind": "worktree",
              "repo_remote": "github.com/acme/passpage"
            },
            {
              "id": "main-uid",
              "name": "passpage",
              "path": "/home/agent/projects/passpage",
              "branch": "main",
              "project_root": "/home/agent/projects/passpage",
              "project_uid": "shared-passpage-uid",
              "project_name": "passpage",
              "kind": "main",
              "repo_remote": "github.com/acme/passpage"
            }
          ]
        }"#;
        let envelope = parse_inventory_json(daemon_json).unwrap();

        let db = fresh_db();
        let stats = reconcile_host_inventory(&db, "pandora", &envelope);
        assert_eq!(stats.inserted, 2);

        let rows = db.list_remote_discovered_for_host("pandora");
        assert_eq!(rows.len(), 2);

        let uids: std::collections::HashSet<_> =
            rows.iter().filter_map(|r| r.project_uid.clone()).collect();
        assert_eq!(uids.len(), 1, "main + worktree share one project_uid");
        assert!(uids.contains("shared-passpage-uid"));

        let kinds: std::collections::HashSet<_> =
            rows.iter().filter_map(|r| r.workspace_kind.clone()).collect();
        assert!(kinds.contains("main") && kinds.contains("worktree"));
        for r in &rows {
            assert_eq!(r.project_remote.as_deref(), Some("github.com/acme/passpage"));
        }
    }

    #[test]
    #[serial]
    fn reconcile_falls_back_to_path_when_project_root_is_missing() {
        let db = fresh_db();
        let mut ws = make_remote("uid-root", "passpage", Some("main"));
        ws.project_root = None;
        ws.path = "/home/agent/projects/passpage".into();
        let envelope = make_envelope(vec![ws]);

        reconcile_host_inventory(&db, "host-1", &envelope);

        let rows = db.list_remote_discovered_for_host("host-1");
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].project_path.as_deref(),
            Some("/home/agent/projects/passpage"),
            "missing project_root must fall back to the workspace path so the \
             overview can derive the 'passpage' project name"
        );
    }

    #[test]
    #[serial]
    fn reconcile_prefers_project_root_over_path_for_worktrees() {
        let db = fresh_db();
        let mut ws =
            make_remote("uid-wt", "passpage-ui-polish", Some("ui-polish-v1"));
        ws.project_root = Some("/home/agent/projects/passpage".into());
        ws.path = "/home/agent/.codemux/worktrees/passpage/ui-polish-v1".into();
        let envelope = make_envelope(vec![ws]);

        reconcile_host_inventory(&db, "host-2", &envelope);

        let rows = db.list_remote_discovered_for_host("host-2");
        assert_eq!(
            rows[0].project_path.as_deref(),
            Some("/home/agent/projects/passpage"),
            "project_root must win over the worktree path basename"
        );
    }

    #[test]
    #[serial]
    fn reconcile_records_real_origin_path_distinct_from_project_path() {
        // The crux of the empty-pull bug: a worktree's `project_path`
        // collapses to the PARENT repo, but the pull must rsync from the
        // worktree's OWN on-host path. `origin_path` carries that real
        // path verbatim so pull-back never reconstructs a wrong location.
        let db = fresh_db();
        let mut ws = make_remote("uid-wt", "passpage-ui-polish", Some("ui-polish-v1"));
        ws.project_root = Some("/home/deus/projects/passpage".into());
        ws.path = "/home/deus/projects/passpage-ui-polish".into();
        let envelope = make_envelope(vec![ws]);

        reconcile_host_inventory(&db, "host-3", &envelope);

        let rows = db.list_remote_discovered_for_host("host-3");
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].origin_path.as_deref(),
            Some("/home/deus/projects/passpage-ui-polish"),
            "origin_path must be the workspace's REAL on-host path (the rsync source)"
        );
        assert_eq!(
            rows[0].project_path.as_deref(),
            Some("/home/deus/projects/passpage"),
            "project_path stays the parent repo — distinct from origin_path"
        );
    }

    #[test]
    #[serial]
    fn reconcile_updates_origin_path_when_host_path_changes() {
        let db = fresh_db();
        let mut ws = make_remote("uid-move", "proj", Some("main"));
        ws.path = "/srv/old/proj".into();
        reconcile_host_inventory(&db, "host-4", &make_envelope(vec![ws.clone()]));
        ws.path = "/srv/new/proj".into();
        let stats = reconcile_host_inventory(&db, "host-4", &make_envelope(vec![ws]));
        assert_eq!(stats.updated, 1, "changed origin_path should trigger an update");
        let rows = db.list_remote_discovered_for_host("host-4");
        assert_eq!(rows[0].origin_path.as_deref(), Some("/srv/new/proj"));
    }

    #[test]
    #[serial]
    fn reconcile_is_idempotent_when_nothing_changed() {
        let db = fresh_db();
        let envelope = make_envelope(vec![make_remote("uid-1", "alpha", Some("main"))]);
        let first = reconcile_host_inventory(&db, "host-99", &envelope);
        assert_eq!(first.inserted, 1);
        let row = db
            .find_workspace_sync_by_host_and_origin_uid("host-99", "uid-1")
            .unwrap();
        db.mark_workspace_sync_synced(row.id, Some("cloud-1")).unwrap();
        assert!(!db
            .find_workspace_sync_by_host_and_origin_uid("host-99", "uid-1")
            .unwrap()
            .dirty);

        let second = reconcile_host_inventory(&db, "host-99", &envelope);
        assert_eq!(second.inserted, 0, "no inserts on identical re-poll");
        assert_eq!(second.updated, 0, "no updates on identical re-poll");
        assert!(
            !db.find_workspace_sync_by_host_and_origin_uid("host-99", "uid-1")
                .unwrap()
                .dirty,
            "identical re-poll must not mark the row dirty again"
        );
    }

    #[test]
    #[serial]
    fn reconcile_updates_in_place_when_remote_renames() {
        let db = fresh_db();
        let initial = make_envelope(vec![make_remote("uid-1", "original-name", Some("main"))]);
        reconcile_host_inventory(&db, "host-99", &initial);
        let row = db
            .find_workspace_sync_by_host_and_origin_uid("host-99", "uid-1")
            .unwrap();
        db.mark_workspace_sync_synced(row.id, Some("cloud-7")).unwrap();

        let renamed =
            make_envelope(vec![make_remote("uid-1", "renamed-on-host", Some("main"))]);
        let stats = reconcile_host_inventory(&db, "host-99", &renamed);
        assert_eq!(stats.inserted, 0);
        assert_eq!(stats.updated, 1);
        assert_eq!(stats.soft_deleted, 0);

        let after = db
            .find_workspace_sync_by_host_and_origin_uid("host-99", "uid-1")
            .unwrap();
        assert_eq!(after.title, "renamed-on-host");
        assert_eq!(
            after.server_id.as_deref(),
            Some("cloud-7"),
            "in-place update must preserve the cloud server_id"
        );
        assert!(after.dirty, "title change must mark the row dirty so push propagates");
    }

    #[test]
    #[serial]
    fn reconcile_soft_deletes_when_remote_workspace_disappears() {
        let db = fresh_db();
        let initial = make_envelope(vec![
            make_remote("uid-1", "kept", Some("main")),
            make_remote("uid-2", "doomed", Some("dev")),
        ]);
        reconcile_host_inventory(&db, "host-99", &initial);
        assert_eq!(db.list_remote_discovered_for_host("host-99").len(), 2);

        let after = make_envelope(vec![make_remote("uid-1", "kept", Some("main"))]);
        let stats = reconcile_host_inventory(&db, "host-99", &after);
        assert_eq!(stats.inserted, 0);
        assert_eq!(stats.updated, 0);
        assert_eq!(stats.soft_deleted, 1);

        let live = db.list_remote_discovered_for_host("host-99");
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].origin_uid.as_deref(), Some("uid-1"));

        let tombstone = db
            .list_workspaces_sync_for_sync()
            .into_iter()
            .find(|r| r.origin_uid.as_deref() == Some("uid-2"))
            .expect("tombstone must remain in *_for_sync until push acknowledges");
        assert!(tombstone.deleted_at.is_some());
        assert!(
            tombstone.dirty,
            "tombstone must be dirty so push DELETEs the cloud row"
        );
    }

    #[test]
    fn reconcile_undeletes_tombstone_on_reappear_instead_of_duplicating() {
        let db = fresh_db();
        let env = make_envelope(vec![make_remote("uid-1", "proj", Some("main"))]);

        reconcile_host_inventory(&db, "host-99", &env);
        let row = db
            .find_workspace_sync_by_host_and_origin_uid("host-99", "uid-1")
            .expect("first poll inserts the row");
        db.mark_workspace_sync_synced(row.id, Some("srv-1")).unwrap();
        db.link_workspace_sync_to_local("srv-1", "workspace-7").unwrap();
        db.soft_delete_workspace_sync_by_workspace_id("workspace-7")
            .unwrap();

        assert!(db.list_remote_discovered_for_host("host-99").is_empty());
        assert!(db
            .find_remote_discovered_tombstone("host-99", "uid-1")
            .is_some());

        let stats = reconcile_host_inventory(&db, "host-99", &env);
        assert_eq!(stats.inserted, 0, "must NOT insert a duplicate row");
        assert_eq!(stats.updated, 1, "must resurrect the tombstone in place");

        let live = db.list_remote_discovered_for_host("host-99");
        assert_eq!(live.len(), 1, "exactly one live row — no duplicate");
        assert_eq!(
            live[0].id, row.id,
            "same row resurrected, so the cloud server_id survives"
        );
        assert_eq!(live[0].server_id.as_deref(), Some("srv-1"));
        assert!(
            live[0].workspace_id.is_none(),
            "stale adoption link must be cleared so it's a clean re-pullable sibling"
        );
        assert!(live[0].deleted_at.is_none());
        assert!(
            live[0].dirty,
            "resurrected row must be dirty so push re-asserts it as a PATCH"
        );
    }

    #[test]
    fn reconcile_dedupes_duplicate_ids_within_one_envelope() {
        let db = fresh_db();
        let env = make_envelope(vec![
            make_remote("dup", "proj", Some("main")),
            make_remote("dup", "proj", Some("main")),
        ]);
        let stats = reconcile_host_inventory(&db, "host-99", &env);
        assert_eq!(stats.inserted, 1, "duplicate id inserts exactly once");
        assert_eq!(db.list_remote_discovered_for_host("host-99").len(), 1);
    }

    #[test]
    #[serial]
    fn reconcile_scope_is_per_host() {
        let db = fresh_db();
        let env_a = make_envelope(vec![make_remote("uid-shared", "from-A", Some("main"))]);
        let env_b = make_envelope(vec![make_remote("uid-shared", "from-B", Some("main"))]);

        reconcile_host_inventory(&db, "host-A", &env_a);
        reconcile_host_inventory(&db, "host-B", &env_b);

        let row_a = db
            .find_workspace_sync_by_host_and_origin_uid("host-A", "uid-shared")
            .expect("host-A row");
        let row_b = db
            .find_workspace_sync_by_host_and_origin_uid("host-B", "uid-shared")
            .expect("host-B row");
        assert_ne!(row_a.id, row_b.id, "rows must be distinct per host");
        assert_eq!(row_a.title, "from-A");
        assert_eq!(row_b.title, "from-B");

        let empty = make_envelope(Vec::new());
        let stats = reconcile_host_inventory(&db, "host-A", &empty);
        assert_eq!(stats.soft_deleted, 1);
        assert_eq!(db.list_remote_discovered_for_host("host-A").len(), 0);
        assert_eq!(
            db.list_remote_discovered_for_host("host-B").len(),
            1,
            "polling host-A must not touch host-B's rows"
        );
    }
}
