use crate::auth::{api_base_url, is_token_expired, load_token, AuthState};
use crate::database::DatabaseStore;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{Emitter, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerHost {
    pub id: String,
    pub name: String,
    #[serde(rename = "sshTarget")]
    pub ssh_target: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "deletedAt")]
    pub deleted_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ListHostsResponse {
    hosts: Vec<ServerHost>,
}

#[derive(Debug, Deserialize)]
struct OneHostResponse {
    host: ServerHost,
}

#[derive(Debug, Serialize)]
struct HostUpsertBody<'a> {
    name: &'a str,
    #[serde(rename = "sshTarget")]
    ssh_target: &'a str,
}

static SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const SYNC_BUDGET: Duration = Duration::from_secs(60);

pub const HOSTS_CHANGED_EVENT: &str = "hosts-changed";

fn visible_hosts(db: &DatabaseStore) -> Vec<(i64, Option<String>, String, String, bool)> {
    db.list_hosts()
        .into_iter()
        .map(|h| (h.id, h.server_id, h.name, h.ssh_target, h.dirty))
        .collect()
}

struct SyncSession<'a> {
    auth: &'a AuthState,
    generation: u64,
}

impl SyncSession<'_> {
    fn commit<T>(&self, commit: impl FnOnce() -> T) -> Result<T, String> {
        self.auth
            .commit_if_session_current(self.generation, commit)
            .ok_or_else(|| "the signed-in account changed during sync".to_string())
    }

    fn ensure_current(&self) -> Result<(), String> {
        self.commit(|| ())
    }
}

pub async fn try_sync_with_app<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    // Queue before reading the token: a run that waited out a sign-out
    // or account switch must sync whoever is signed in now, not upload
    // the new account's devices with the old account's token.
    let _queued = SYNC_LOCK.lock().await;
    let db = app.state::<DatabaseStore>();
    let auth = app.state::<AuthState>();
    let (generation, token) = auth.session_snapshot(|| valid_token(&db));
    let Some(token) = token else {
        return Ok(());
    };
    let session = SyncSession {
        auth: &auth,
        generation,
    };
    // Clone-by-value the Arc/State so we can drop the State borrow
    // before awaiting (Tauri's State is not Send across awaits).
    let db_ref: &DatabaseStore = &db;
    let before = visible_hosts(db_ref);
    let outcome = tokio::time::timeout(SYNC_BUDGET, async {
        let pull_err = pull(&token, db_ref, &session).await.err();
        let push_err = push(&token, db_ref, &session).await.err();
        (pull_err, push_err)
    })
    .await;
    if visible_hosts(db_ref) != before {
        if let Err(e) = app.emit(HOSTS_CHANGED_EVENT, ()) {
            eprintln!("[hosts-sync] emit {HOSTS_CHANGED_EVENT}: {e}");
        }
    }
    let (pull_err, push_err) =
        outcome.map_err(|_| format!("timed out after {}s", SYNC_BUDGET.as_secs()))?;
    match (pull_err, push_err) {
        (None, None) => Ok(()),
        (Some(p), None) => Err(format!("pull failed: {p}")),
        (None, Some(p)) => Err(format!("push failed: {p}")),
        (Some(a), Some(b)) => Err(format!("pull failed: {a}; push failed: {b}")),
    }
}

pub fn spawn_startup_host_sync<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if let Err(error) = try_sync_with_app(&app).await {
            eprintln!("[hosts-sync] startup sync failed: {error}");
        }
        #[cfg(unix)]
        crate::hosts_inventory::request_poll();
    });
}

fn accept_server_host(host: &ServerHost) -> bool {
    host.deleted_at.is_some()
        || crate::commands::hosts::validate_ssh_target(&host.ssh_target).is_ok()
}

fn valid_token(db: &DatabaseStore) -> Option<String> {
    let (token, expires_at) = load_token(db)?;
    if is_token_expired(&expires_at) {
        None
    } else {
        Some(token)
    }
}

async fn pull(token: &str, db: &DatabaseStore, session: &SyncSession<'_>) -> Result<(), String> {
    let base = api_base_url()?;
    let client = crate::auth::api_client(&base)?;
    let resp = client
        .get(format!("{base}/api/hosts"))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() {
        // 404 is "endpoint not deployed yet" — treat as harmless skip
        // so dev/prod skew doesn't break the desktop. Matches the
        // pattern Vexis's voice sync uses.
        if resp.status().as_u16() == 404 {
            return Ok(());
        }
        return Err(format!("API error: {}", resp.status()));
    }
    let body: ListHostsResponse = resp.json().await.map_err(|e| format!("Parse: {e}"))?;
    session.commit(|| apply_server_hosts(db, &body.hosts))?
}

fn apply_server_hosts(db: &DatabaseStore, hosts: &[ServerHost]) -> Result<(), String> {
    let local = db.list_hosts_for_sync();
    let server_ids: std::collections::HashSet<String> =
        hosts.iter().map(|h| h.id.clone()).collect();

    for h in hosts {
        if !accept_server_host(h) {
            eprintln!("[hosts-sync] skipping {}: unsafe SSH target", h.id);
            continue;
        }
        db.upsert_host_from_server(
            &h.id,
            &h.name,
            &h.ssh_target,
            &h.created_at,
            &h.updated_at,
            h.deleted_at.as_deref(),
        )?;
    }

    for local_row in &local {
        if let Some(sid) = &local_row.server_id {
            if !server_ids.contains(sid) && local_row.deleted_at.is_none() && !local_row.dirty {
                eprintln!(
                    "[hosts-sync] server no longer has {sid}; tombstoning locally"
                );
                // Use upsert with deleted_at = now to keep the dirty=0
                // invariant (server-sourced changes are always clean).
                let now = chrono::Utc::now()
                    .format("%Y-%m-%d %H:%M:%S")
                    .to_string();
                db.upsert_host_from_server(
                    sid,
                    &local_row.name,
                    &local_row.ssh_target,
                    &local_row.created_at,
                    &now,
                    Some(&now),
                )?;
            }
        }
    }

    Ok(())
}

async fn push(token: &str, db: &DatabaseStore, session: &SyncSession<'_>) -> Result<(), String> {
    let base = api_base_url()?;
    let client = crate::auth::api_client(&base)?;
    let dirty = session.commit(|| db.list_dirty_hosts())?;
    let mut any_failed = false;

    for row in &dirty {
        session.ensure_current()?;
        let result = if row.deleted_at.is_some() {
            push_delete(&client, &base, token, row, db, session).await
        } else if row.server_id.is_none() {
            push_insert(&client, &base, token, row, db, session).await
        } else {
            push_update(&client, &base, token, row, db, session).await
        };
        if let Err(error) = result {
            eprintln!(
                "[hosts-sync] push failed for local id {}: {error}",
                row.id
            );
            any_failed = true;
        }
    }

    session.commit(|| db.purge_acknowledged_deletes())??;

    if any_failed {
        Err("one or more host pushes failed; see logs".into())
    } else {
        Ok(())
    }
}

async fn push_insert(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    row: &crate::database::HostRecord,
    db: &DatabaseStore,
    session: &SyncSession<'_>,
) -> Result<(), String> {
    let body = HostUpsertBody {
        name: &row.name,
        ssh_target: &row.ssh_target,
    };
    let resp = client
        .post(format!("{base}/api/hosts"))
        .header("Authorization", format!("Bearer {token}"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("API error: {}", resp.status()));
    }
    let parsed: OneHostResponse = resp.json().await.map_err(|e| format!("Parse: {e}"))?;
    session.commit(|| db.mark_host_synced(row, Some(&parsed.host.id)))?
}

async fn account_lacks_host(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    server_id: &str,
) -> bool {
    let Ok(resp) = client
        .get(format!("{base}/api/hosts"))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
    else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    match resp.json::<ListHostsResponse>().await {
        Ok(list) => !list.hosts.iter().any(|host| host.id == server_id),
        Err(_) => false,
    }
}

async fn push_update(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    row: &crate::database::HostRecord,
    db: &DatabaseStore,
    session: &SyncSession<'_>,
) -> Result<(), String> {
    let server_id = row
        .server_id
        .as_ref()
        .ok_or_else(|| "push_update called without server_id".to_string())?;
    let body = HostUpsertBody {
        name: &row.name,
        ssh_target: &row.ssh_target,
    };
    let resp = client
        .patch(format!("{base}/api/hosts/{server_id}"))
        .header("Authorization", format!("Bearer {token}"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if resp.status().as_u16() == 404 {
        session.ensure_current()?;
        if !account_lacks_host(client, base, token, server_id).await {
            return Err(format!("API error: {}", resp.status()));
        }
        let now = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string();
        return session.commit(|| {
            eprintln!("[hosts-sync] server no longer has {server_id}; dropping the local edit");
            db.mark_host_synced(row, None)?;
            db.upsert_host_from_server(
                server_id,
                &row.name,
                &row.ssh_target,
                &row.created_at,
                &now,
                Some(&now),
            )
        })?;
    }
    if !resp.status().is_success() {
        return Err(format!("API error: {}", resp.status()));
    }
    session.commit(|| db.mark_host_synced(row, None))?
}

async fn push_delete(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    row: &crate::database::HostRecord,
    db: &DatabaseStore,
    session: &SyncSession<'_>,
) -> Result<(), String> {
    let Some(server_id) = &row.server_id else {
        return session.commit(|| db.mark_host_synced(row, None))?;
    };
    let resp = client
        .delete(format!("{base}/api/hosts/{server_id}"))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() && resp.status().as_u16() != 404 {
        return Err(format!("API error: {}", resp.status()));
    }
    session.commit(|| db.mark_host_synced(row, None))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::save_token;
    use serial_test::serial;

    fn server_host(ssh_target: &str, deleted_at: Option<&str>) -> ServerHost {
        ServerHost {
            id: "srv-1".into(),
            name: "zeus".into(),
            ssh_target: ssh_target.into(),
            created_at: String::new(),
            updated_at: String::new(),
            deleted_at: deleted_at.map(Into::into),
        }
    }

    #[test]
    fn pull_drops_option_like_targets_but_keeps_tombstones() {
        assert!(accept_server_host(&server_host("deus@zeus", None)));
        assert!(accept_server_host(&server_host("homelab", None)));
        assert!(!accept_server_host(&server_host("-oProxyCommand=touch /tmp/x", None)));
        assert!(!accept_server_host(&server_host("user@host -p 22", None)));
        assert!(!accept_server_host(&server_host("", None)));
        assert!(
            accept_server_host(&server_host("-oProxyCommand=x", Some("2026-01-01"))),
            "a deletion still applies so the local copy goes away"
        );
    }

    fn synced(db: &DatabaseStore, name: &str, target: &str, server_id: &str) -> i64 {
        let host = db.insert_host(name, target).unwrap();
        db.mark_host_synced(&host, Some(server_id)).unwrap();
        host.id
    }

    fn row(db: &DatabaseStore, id: i64) -> crate::database::HostRecord {
        db.list_hosts_for_sync().into_iter().find(|h| h.id == id).unwrap()
    }

    #[test]
    fn pull_keeps_unpushed_edits_and_removals() {
        let db = DatabaseStore::new_in_memory();
        let edited = synced(&db, "box", "u@typo", "srv-1");
        let removed = synced(&db, "old", "u@old", "srv-2");
        let edited_gone = synced(&db, "lab", "u@lab", "srv-3");
        let clean_gone = synced(&db, "spare", "u@spare", "srv-4");
        db.update_host(edited, "box", "u@fixed").unwrap();
        db.delete_host(removed).unwrap();
        db.update_host(edited_gone, "lab-renamed", "u@lab").unwrap();

        let mut first = server_host("u@typo", None);
        first.name = "box".into();
        let mut second = server_host("u@old", None);
        second.id = "srv-2".into();
        second.name = "old".into();
        apply_server_hosts(&db, &[first, second]).unwrap();

        let edited = row(&db, edited);
        assert_eq!(edited.ssh_target, "u@fixed", "the fix is not reverted");
        assert!(edited.dirty, "and still goes up with the push");
        let removed = row(&db, removed);
        assert!(removed.deleted_at.is_some(), "a removed device is not resurrected");
        assert!(removed.dirty, "and its removal still goes up");
        let edited_gone = row(&db, edited_gone);
        assert!(edited_gone.deleted_at.is_none() && edited_gone.dirty, "left to its push");
        assert!(
            row(&db, clean_gone).deleted_at.is_some(),
            "a clean row the account dropped is still tombstoned"
        );
    }

    #[test]
    fn visible_hosts_tracks_list_changes_but_not_poller_stamps() {
        let db = DatabaseStore::new_in_memory();
        let host = db.insert_host("box", "u@box").unwrap();
        let fresh = visible_hosts(&db);
        db.record_host_seen(host.id, "2026-08-27T10:00:00Z", Some(1)).unwrap();
        assert_eq!(visible_hosts(&db), fresh, "a poll tick is not a list change");

        db.mark_host_synced(&host, Some("srv-1")).unwrap();
        let uploaded = visible_hosts(&db);
        assert_ne!(uploaded, fresh, "a first upload sets server_id and clears dirty");

        let mut renamed = server_host("u@box", None);
        renamed.name = "renamed-elsewhere".into();
        apply_server_hosts(&db, &[renamed]).unwrap();
        assert_ne!(visible_hosts(&db), uploaded, "a rename pulled from the account");

        apply_server_hosts(&db, &[]).unwrap();
        assert!(visible_hosts(&db).is_empty(), "a removal pulled from the account");
    }

    const UNEXPIRED: &str = "2099-01-01T00:00:00Z";

    fn signed_in_app(token: &str) -> tauri::App<tauri::test::MockRuntime> {
        let app = tauri::test::mock_app();
        app.manage(DatabaseStore::new_in_memory());
        app.manage(AuthState::default());
        save_token(&app.state::<DatabaseStore>(), token, UNEXPIRED).unwrap();
        app
    }

    fn switch_account(app: &tauri::AppHandle<tauri::test::MockRuntime>) {
        let db = app.state::<DatabaseStore>();
        app.state::<AuthState>()
            .replace_session(|| save_token(&db, "token-b", UNEXPIRED))
            .unwrap();
    }

    fn switch_account_and_add_device(app: &tauri::AppHandle<tauri::test::MockRuntime>) {
        switch_account(app);
        app.state::<DatabaseStore>().insert_host("b-box", "u@b-box").unwrap();
    }

    fn created_host_body() -> &'static str {
        r#"{"host":{"id":"srv-b","name":"b-box","sshTarget":"u@b-box",
            "createdAt":"","updatedAt":"","deletedAt":null}}"#
    }

    #[tokio::test]
    #[serial]
    async fn a_queued_sync_uses_the_account_signed_in_when_it_runs() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        let app = signed_in_app("token-a");
        let handle = app.handle().clone();

        let running = SYNC_LOCK.lock().await;
        let queued = try_sync_with_app(&handle);
        tokio::pin!(queued);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut queued)
                .await
                .is_err(),
            "waits its turn"
        );
        switch_account_and_add_device(&handle);

        let with_old_token = server
            .mock("POST", "/api/hosts")
            .match_header("authorization", "Bearer token-a")
            .expect(0)
            .create_async()
            .await;
        let list = server
            .mock("GET", "/api/hosts")
            .match_header("authorization", "Bearer token-b")
            .with_body(r#"{"hosts":[]}"#)
            .create_async()
            .await;
        let upload = server
            .mock("POST", "/api/hosts")
            .match_header("authorization", "Bearer token-b")
            .with_body(created_host_body())
            .create_async()
            .await;
        drop(running);
        let result = queued.await;
        std::env::remove_var("CODEMUX_API_URL");

        result.unwrap();
        with_old_token.assert_async().await;
        list.assert_async().await;
        upload.assert_async().await;
    }

    #[tokio::test]
    #[serial]
    async fn an_account_switch_mid_sync_stops_the_old_accounts_run() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        let app = signed_in_app("token-a");
        let handle = app.handle().clone();

        let switcher = handle.clone();
        let list = server
            .mock("GET", "/api/hosts")
            .match_header("authorization", "Bearer token-a")
            .with_body_from_request(move |_| {
                switch_account_and_add_device(&switcher);
                br#"{"hosts":[{"id":"srv-a","name":"a-box","sshTarget":"u@a-box",
                    "createdAt":"","updatedAt":"","deletedAt":null}]}"#
                    .to_vec()
            })
            .create_async()
            .await;
        let upload = server
            .mock("POST", "/api/hosts")
            .with_body(created_host_body())
            .expect(0)
            .create_async()
            .await;
        let result = try_sync_with_app(&handle).await;
        std::env::remove_var("CODEMUX_API_URL");

        assert!(result.is_err(), "the run reports it stopped");
        list.assert_async().await;
        upload.assert_async().await;
        let names: Vec<String> = handle
            .state::<DatabaseStore>()
            .list_hosts()
            .into_iter()
            .map(|h| h.name)
            .collect();
        assert_eq!(names, ["b-box"], "account A's list is not merged into B's");
    }

    async fn sync_answered_after_account_switch(
        app: &tauri::App<tauri::test::MockRuntime>,
        method: &str,
        status: usize,
        body: &'static str,
    ) -> Vec<crate::database::HostRecord> {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        let handle = app.handle().clone();
        let list = server
            .mock("GET", "/api/hosts")
            .match_header("authorization", "Bearer token-a")
            .with_body(r#"{"hosts":[]}"#)
            .expect(1)
            .create_async()
            .await;
        let switcher = handle.clone();
        let in_flight = server
            .mock(method, mockito::Matcher::Regex("^/api/hosts".into()))
            .match_header("authorization", "Bearer token-a")
            .with_status(status)
            .with_body_from_request(move |_| {
                switch_account(&switcher);
                body.as_bytes().to_vec()
            })
            .expect(1)
            .create_async()
            .await;
        let result = try_sync_with_app(&handle).await;
        std::env::remove_var("CODEMUX_API_URL");

        assert!(result.is_err(), "the run reports it stopped");
        list.assert_async().await;
        in_flight.assert_async().await;
        handle.state::<DatabaseStore>().list_hosts_for_sync()
    }

    #[tokio::test]
    #[serial]
    async fn an_upload_acknowledged_after_an_account_switch_is_not_recorded() {
        let app = signed_in_app("token-a");
        let db = app.state::<DatabaseStore>();
        db.insert_host("box", "u@box").unwrap();
        db.insert_host("lab", "u@lab").unwrap();

        let rows = sync_answered_after_account_switch(
            &app,
            "POST",
            200,
            r#"{"host":{"id":"srv-a","name":"box","sshTarget":"u@box",
                "createdAt":"","updatedAt":"","deletedAt":null}}"#,
        )
        .await;

        assert_eq!(rows.len(), 2);
        for row in rows {
            assert_eq!(row.server_id, None, "{} has no id from account A", row.name);
            assert!(row.dirty, "{} still goes up for account B", row.name);
        }
    }

    #[tokio::test]
    #[serial]
    async fn an_edit_acknowledged_after_an_account_switch_stays_pending() {
        for status in [200, 404] {
            let app = signed_in_app("token-a");
            let db = app.state::<DatabaseStore>();
            let first = synced(&db, "box", "u@box", "srv-1");
            let second = synced(&db, "lab", "u@lab", "srv-2");
            db.update_host(first, "box-renamed", "u@box").unwrap();
            db.update_host(second, "lab-renamed", "u@lab").unwrap();

            let rows = sync_answered_after_account_switch(&app, "PATCH", status, "{}").await;

            assert_eq!(rows.len(), 2);
            for row in rows {
                assert!(row.name.ends_with("-renamed"), "{status}: the edit is kept");
                assert!(row.deleted_at.is_none(), "{status}: {} is not removed", row.name);
                assert!(row.dirty, "{status}: {} still goes up", row.name);
            }
        }
    }

    #[tokio::test]
    #[serial]
    async fn a_removal_acknowledged_after_an_account_switch_stays_pending() {
        let app = signed_in_app("token-a");
        let db = app.state::<DatabaseStore>();
        let first = synced(&db, "box", "u@box", "srv-1");
        let second = synced(&db, "lab", "u@lab", "srv-2");
        db.delete_host(first).unwrap();
        db.delete_host(second).unwrap();

        let rows = sync_answered_after_account_switch(&app, "DELETE", 200, "").await;

        assert_eq!(rows.len(), 2, "neither tombstone is purged");
        for row in rows {
            assert!(row.deleted_at.is_some() && row.dirty, "{} still goes up", row.name);
        }
    }
}
