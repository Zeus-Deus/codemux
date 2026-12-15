#![cfg(unix)]

use std::path::PathBuf;
use std::process::Command;

use codemux_lib::database::DatabaseStore;
use codemux_lib::hosts_inventory::{parse_inventory_json, reconcile_host_inventory};
use codemux_lib::remote::{config, workspace::WorkspaceStore};
use tempfile::TempDir;

fn private_state_tmp() -> TempDir {
    use std::os::unix::fs::PermissionsExt;

    let dir = TempDir::new().unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

fn binary_path() -> PathBuf {
    if let Ok(path) = std::env::var("CARGO_BIN_EXE_codemux-remote") {
        return PathBuf::from(path);
    }
    PathBuf::from("target/debug/codemux-remote")
}

fn run_workspace_list(state_dir: &std::path::Path) -> String {
    let bin = binary_path();
    let output = Command::new(&bin)
        .arg("workspace")
        .arg("list")
        .arg("--state-dir")
        .arg(state_dir)
        .output()
        .expect("spawn codemux-remote workspace list");
    assert!(
        output.status.success(),
        "workspace list exited {}: stderr={}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).expect("utf-8 stdout")
}

#[test]
fn cli_to_reconcile_round_trip_publishes_remote_workspaces() {
    let bin = binary_path();
    if !bin.exists() {
        eprintln!(
            "[test] codemux-remote binary at {:?} not built — \
             run `cargo build --bin codemux-remote` first",
            bin
        );
        return;
    }

    let state_tmp = private_state_tmp();
    let state_dir = state_tmp.path();
    let (alpha_uid, beta_uid) = {
        let store = WorkspaceStore::open(
            &config::database_path(state_dir),
            "test-pandora".into(),
            config::workspaces_root(state_dir),
        )
        .expect("open WorkspaceStore");
        let alpha = store
            .create(
                Some("alpha".into()),
                "/srv/alpha".into(),
                Some("main".into()),
                Some("/srv/alpha-origin".into()),
            )
            .expect("create alpha");
        let beta = store
            .create(
                Some("beta".into()),
                "/srv/beta".into(),
                Some("dev".into()),
                Some("/srv/beta-origin".into()),
            )
            .expect("create beta");
        (alpha.id, beta.id)
    };

    let stdout = run_workspace_list(state_dir);
    let parsed = parse_inventory_json(&stdout)
        .expect("workspace list stdout must parse via parse_inventory_json — \
                 a mismatch between the CLI's printed shape and the parser \
                 means every poll tick on every host will silently fail");
    assert_eq!(parsed.workspaces.len(), 2);
    let parsed_uids: Vec<&str> =
        parsed.workspaces.iter().map(|w| w.id.as_str()).collect();
    assert!(parsed_uids.contains(&alpha_uid.as_str()));
    assert!(parsed_uids.contains(&beta_uid.as_str()));

    let desktop_db = DatabaseStore::new_in_memory();
    let stats = reconcile_host_inventory(&desktop_db, "host-pandora", &parsed);
    assert_eq!(stats.inserted, 2, "every remote workspace must insert once");
    assert_eq!(stats.updated, 0);
    assert_eq!(stats.soft_deleted, 0);

    let rows = desktop_db.list_remote_discovered_for_host("host-pandora");
    assert_eq!(rows.len(), 2);
    for r in &rows {
        assert!(
            r.workspace_id.is_none(),
            "sibling-only rows must not stamp a local workspace_id"
        );
        assert!(
            r.server_id.is_none(),
            "cloud server_id is assigned by push, not by reconcile"
        );
        assert!(r.dirty, "fresh row must be dirty so push uploads it");
        assert_eq!(r.host_server_id.as_deref(), Some("host-pandora"));
        assert!(
            r.origin_uid.is_some(),
            "remote-discovered rows must carry an origin_uid for dedupe"
        );
    }

    let alpha_row = rows
        .iter()
        .find(|r| r.origin_uid.as_deref() == Some(&alpha_uid))
        .expect("alpha must be present in the desktop DB");
    assert_eq!(alpha_row.title, "alpha");
    assert_eq!(alpha_row.git_branch.as_deref(), Some("main"));
    let beta_row = rows
        .iter()
        .find(|r| r.origin_uid.as_deref() == Some(&beta_uid))
        .expect("beta must be present in the desktop DB");
    assert_eq!(beta_row.title, "beta");
    assert_eq!(beta_row.git_branch.as_deref(), Some("dev"));
}

#[test]
fn cli_to_reconcile_propagates_project_identity() {
    let bin = binary_path();
    if !bin.exists() {
        return;
    }

    let repo_tmp = TempDir::new().unwrap();
    let repo = repo_tmp.path().join("passpage");
    std::fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let ok = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(args)
            .output()
            .expect("spawn git")
            .status
            .success();
        assert!(ok, "git {args:?} failed");
    };
    git(&["init", "-q"]);
    git(&["remote", "add", "origin", "git@github.com:acme/passpage.git"]);

    let state_tmp = private_state_tmp();
    let state_dir = state_tmp.path();
    let expected_uid = {
        let store = WorkspaceStore::open(
            &config::database_path(state_dir),
            "test-host".into(),
            config::workspaces_root(state_dir),
        )
        .unwrap();
        let ws = store
            .create(
                Some("passpage".into()),
                repo.display().to_string(),
                Some("main".into()),
                None,
            )
            .unwrap();
        assert_eq!(ws.kind.as_deref(), Some("main"));
        assert_eq!(
            ws.repo_remote.as_deref(),
            Some("github.com/acme/passpage"),
            "daemon must canonicalise the git origin remote"
        );
        ws.project_uid.expect("daemon must stamp a project_uid")
    };

    let stdout = run_workspace_list(state_dir);
    let parsed = parse_inventory_json(&stdout).unwrap();
    assert_eq!(parsed.workspaces.len(), 1);
    let w = &parsed.workspaces[0];
    assert_eq!(w.project_uid.as_deref(), Some(expected_uid.as_str()));
    assert_eq!(w.kind.as_deref(), Some("main"));
    assert_eq!(w.repo_remote.as_deref(), Some("github.com/acme/passpage"));

    let desktop_db = DatabaseStore::new_in_memory();
    reconcile_host_inventory(&desktop_db, "host-pandora", &parsed);
    let rows = desktop_db.list_remote_discovered_for_host("host-pandora");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].project_uid.as_deref(), Some(expected_uid.as_str()));
    assert_eq!(rows[0].workspace_kind.as_deref(), Some("main"));
    assert_eq!(
        rows[0].project_remote.as_deref(),
        Some("github.com/acme/passpage"),
        "project_remote is now populated for remote-discovered rows"
    );
}

#[test]
fn cli_to_reconcile_is_idempotent_across_polls() {
    let bin = binary_path();
    if !bin.exists() {
        return;
    }

    let state_tmp = private_state_tmp();
    let state_dir = state_tmp.path();
    let uid = {
        let store = WorkspaceStore::open(
            &config::database_path(state_dir),
            "test-host".into(),
            config::workspaces_root(state_dir),
        )
        .unwrap();
        store
            .create(
                Some("only-one".into()),
                "/srv/only".into(),
                Some("main".into()),
                None,
            )
            .unwrap()
            .id
    };

    let desktop_db = DatabaseStore::new_in_memory();

    let stdout1 = run_workspace_list(state_dir);
    let parsed1 = parse_inventory_json(&stdout1).unwrap();
    let stats1 = reconcile_host_inventory(&desktop_db, "host-1", &parsed1);
    assert_eq!(stats1.inserted, 1);

    let row = desktop_db
        .find_workspace_sync_by_host_and_origin_uid("host-1", &uid)
        .unwrap();
    desktop_db
        .mark_workspace_sync_synced(row.id, Some("cloud-7"))
        .unwrap();
    assert!(
        !desktop_db
            .find_workspace_sync_by_host_and_origin_uid("host-1", &uid)
            .unwrap()
            .dirty
    );

    let stdout2 = run_workspace_list(state_dir);
    let parsed2 = parse_inventory_json(&stdout2).unwrap();
    let stats2 = reconcile_host_inventory(&desktop_db, "host-1", &parsed2);
    assert_eq!(stats2.inserted, 0, "no inserts on identical re-poll");
    assert_eq!(stats2.updated, 0, "no updates on identical re-poll");
    assert_eq!(stats2.soft_deleted, 0);
    assert!(
        !desktop_db
            .find_workspace_sync_by_host_and_origin_uid("host-1", &uid)
            .unwrap()
            .dirty,
        "identical re-poll MUST NOT mark the row dirty — otherwise every \
         poll burns a cloud PATCH for no reason"
    );
}

#[test]
fn cli_to_reconcile_propagates_host_side_renames_and_closes() {
    let bin = binary_path();
    if !bin.exists() {
        return;
    }

    let state_tmp = private_state_tmp();
    let state_dir = state_tmp.path();

    let (rename_uid, doomed_uid) = {
        let store = WorkspaceStore::open(
            &config::database_path(state_dir),
            "test-host".into(),
            config::workspaces_root(state_dir),
        )
        .unwrap();
        let rn = store
            .create(Some("original".into()), "/srv/rn".into(), Some("main".into()), None)
            .unwrap();
        let dm = store
            .create(Some("doomed".into()), "/srv/dm".into(), Some("main".into()), None)
            .unwrap();
        (rn.id, dm.id)
    };

    let desktop_db = DatabaseStore::new_in_memory();
    let stats = reconcile_host_inventory(
        &desktop_db,
        "host-1",
        &parse_inventory_json(&run_workspace_list(state_dir)).unwrap(),
    );
    assert_eq!(stats.inserted, 2);
    for uid in [&rename_uid, &doomed_uid] {
        let r = desktop_db
            .find_workspace_sync_by_host_and_origin_uid("host-1", uid)
            .unwrap();
        desktop_db
            .mark_workspace_sync_synced(r.id, Some(&format!("cloud-{uid}")))
            .unwrap();
    }

    {
        let store = WorkspaceStore::open(
            &config::database_path(state_dir),
            "test-host".into(),
            config::workspaces_root(state_dir),
        )
        .unwrap();
        store
            .update(&rename_uid, Some("renamed-on-host".into()), None, None)
            .unwrap();
        store.close(&doomed_uid).unwrap();
    }

    let stats2 = reconcile_host_inventory(
        &desktop_db,
        "host-1",
        &parse_inventory_json(&run_workspace_list(state_dir)).unwrap(),
    );
    assert_eq!(stats2.inserted, 0);
    assert_eq!(stats2.updated, 1, "renamed workspace must UPDATE in place");
    assert_eq!(
        stats2.soft_deleted, 1,
        "closed workspace must be soft-deleted so push DELETEs the cloud row"
    );

    let after_rename = desktop_db
        .find_workspace_sync_by_host_and_origin_uid("host-1", &rename_uid)
        .unwrap();
    assert_eq!(after_rename.title, "renamed-on-host");
    assert_eq!(
        after_rename.server_id.as_deref(),
        Some(format!("cloud-{rename_uid}").as_str()),
        "in-place update must preserve the cloud server_id"
    );
    assert!(
        after_rename.dirty,
        "a real field change must mark the row dirty so push propagates it"
    );

    let tombstone = desktop_db
        .list_workspaces_sync_for_sync()
        .into_iter()
        .find(|r| r.origin_uid.as_deref() == Some(&doomed_uid))
        .expect("tombstone must still be present pre-push");
    assert!(tombstone.deleted_at.is_some());
    assert!(tombstone.dirty);
    assert_eq!(
        tombstone.server_id.as_deref(),
        Some(format!("cloud-{doomed_uid}").as_str())
    );
}

#[test]
fn workspace_list_carries_host_facts_and_honours_skip_disk() {
    let bin = binary_path();
    if !bin.exists() {
        return;
    }

    let state_tmp = private_state_tmp();
    let state_dir = state_tmp.path();
    let ws_dir = state_tmp.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    std::fs::write(ws_dir.join("payload"), vec![b'x'; 1234]).unwrap();
    {
        let store = WorkspaceStore::open(
            &config::database_path(state_dir),
            "test-host".into(),
            config::workspaces_root(state_dir),
        )
        .unwrap();
        store
            .create(Some("sized".into()), ws_dir.display().to_string(), None, None)
            .unwrap();
    }

    let run = |skip_disk: bool| {
        let mut cmd = Command::new(&bin);
        cmd.arg("workspace")
            .arg("list")
            .arg("--state-dir")
            .arg(state_dir)
            .env_remove("CODEMUX_SKIP_DISK");
        if skip_disk {
            cmd.env("CODEMUX_SKIP_DISK", "1");
        }
        let output = cmd.output().expect("spawn codemux-remote workspace list");
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        parse_inventory_json(&String::from_utf8(output.stdout).unwrap()).unwrap()
    };

    let walked = run(false);
    assert_eq!(walked.workspaces.len(), 1);
    assert_eq!(
        walked.facts().disk_bytes,
        Some(1234),
        "the walk sums the registered workspace directories"
    );
    assert!(
        walked.facts().remote_control_serving.is_some(),
        "a current daemon always answers the serving flag"
    );

    let skipped = run(true);
    assert_eq!(skipped.workspaces.len(), 1, "the inventory itself is unaffected");
    assert_eq!(skipped.facts().disk_bytes, None, "skip-disk must report null");
    assert!(skipped.facts().remote_control_serving.is_some());
}
