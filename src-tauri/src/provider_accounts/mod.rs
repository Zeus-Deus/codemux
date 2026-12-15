//! Several accounts per provider (Claude Code, Codex).
//!
//! The CLI's own sign-in is the implicit [`DEFAULT_ACCOUNT_ID`] account.
//! Every extra account is a separate CLI home (see [`homes`]) selected with
//! `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, so each keeps its own login, plan
//! limits, and history while sharing the user's configuration.
//!
//! Which account a chat runs on, first match wins:
//! 1. the thread's binding (a chat stays on its account until switched);
//! 2. the account the caller picked for a new chat;
//! 3. the app-wide default;
//! 4. the CLI's own sign-in.
//!
//! Defaults once could be set per workspace too. Those rows may still be
//! stored, but nothing reads them: the app-wide default is the only one.
//!
//! A thread that already has native history but no binding predates
//! accounts, so its transcript lives in the CLI's own home: it binds there.
//! Workspaces on another device run with that device's own sign-in and are
//! never given a local account.

pub mod homes;
pub mod probe;
pub mod usage;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use tauri::{AppHandle, Manager, Runtime};

use crate::agent_provider::{ProviderKind, StartSessionInput, ThreadId};
use crate::database::provider_accounts::ProviderAccountRow;
use crate::database::DatabaseStore;

pub const DEFAULT_ACCOUNT_ID: &str = "default";

pub const START_EXTRA_KEY: &str = "provider_account_id";

pub const FROM_THREAD_EXTRA_KEY: &str = "provider_account_from_thread";

pub const SESSION_ACCOUNT_ENV: &str = "CODEMUX_PROVIDER_ACCOUNT";

pub fn supports(provider: ProviderKind) -> bool {
    matches!(provider, ProviderKind::Claude | ProviderKind::Codex)
}

pub fn provider_slug(provider: ProviderKind) -> &'static str {
    match provider {
        ProviderKind::Claude => "claude",
        ProviderKind::Codex => "codex",
        ProviderKind::Cursor => "cursor",
        ProviderKind::Grok => "grok",
        ProviderKind::Antigravity => "antigravity",
        ProviderKind::Hermes => "hermes",
        ProviderKind::Acp => "acp",
        ProviderKind::OpenCode => "opencode",
    }
}

pub fn parse_provider(slug: &str) -> Option<ProviderKind> {
    match slug {
        "claude" => Some(ProviderKind::Claude),
        "codex" => Some(ProviderKind::Codex),
        _ => None,
    }
}

pub fn quota_key(provider: &str, account_id: Option<&str>) -> String {
    match account_id {
        Some(id) if id != DEFAULT_ACCOUNT_ID => format!("{provider}@{id}"),
        _ => provider.to_string(),
    }
}

pub fn quota_key_for_thread<R: Runtime>(app: &AppHandle<R>, provider: &str, thread_id: &str) -> String {
    let account = app
        .try_state::<DatabaseStore>()
        .and_then(|db| db.provider_account_binding(thread_id, provider).ok().flatten());
    quota_key(provider, account.as_deref())
}

#[derive(Debug, Clone, PartialEq)]
pub struct Resolution {
    pub account: Option<ProviderAccountRow>,
    pub bound: bool,
}

impl Resolution {
    pub fn account_id(&self) -> &str {
        self.account.as_ref().map(|a| a.id.as_str()).unwrap_or(DEFAULT_ACCOUNT_ID)
    }
}

fn lookup(db: &DatabaseStore, provider: &str, id: &str) -> Result<Option<Option<ProviderAccountRow>>, String> {
    if id == DEFAULT_ACCOUNT_ID {
        return Ok(Some(None));
    }
    Ok(db
        .provider_account(id)?
        .filter(|account| account.provider == provider)
        .map(Some))
}

pub fn resolve(
    db: &DatabaseStore,
    provider: ProviderKind,
    thread_id: Option<&str>,
    explicit: Option<&str>,
    has_history: bool,
) -> Result<Resolution, String> {
    let slug = provider_slug(provider);
    if let Some(thread_id) = thread_id {
        if let Some(id) = db.provider_account_binding(thread_id, slug)? {
            if let Some(account) = lookup(db, slug, &id)? {
                return Ok(Resolution { account, bound: true });
            }
        }
    }
    let fallback = Resolution { account: None, bound: false };
    if has_history {
        return Ok(fallback);
    }
    let candidates = [explicit.map(str::to_string), db.provider_account_default("", slug)?];
    for id in candidates.into_iter().flatten() {
        if let Some(account) = lookup(db, slug, &id)? {
            return Ok(Resolution { account, bound: false });
        }
    }
    Ok(fallback)
}

static APPLIED: std::sync::Mutex<Option<HashMap<String, (ProviderKind, String)>>> = std::sync::Mutex::new(None);

fn record_applied(thread_id: &str, provider: ProviderKind, account_id: &str) {
    if let Ok(mut map) = APPLIED.lock() {
        map.get_or_insert_with(HashMap::new)
            .insert(thread_id.to_string(), (provider, account_id.to_string()));
    }
}

fn forget_applied(thread_id: &str) {
    if let Ok(mut map) = APPLIED.lock() {
        if let Some(map) = map.as_mut() {
            map.remove(thread_id);
        }
    }
}

pub fn threads_on_account(account_id: &str) -> Vec<(ProviderKind, String)> {
    APPLIED
        .lock()
        .ok()
        .and_then(|map| {
            map.as_ref().map(|m| {
                m.iter()
                    .filter(|(_, (_, id))| id == account_id)
                    .map(|(thread, (provider, _))| (*provider, thread.clone()))
                    .collect()
            })
        })
        .unwrap_or_default()
}

pub fn still_on_account(db: &DatabaseStore, provider: ProviderKind, thread_id: &str, account_id: &str) -> bool {
    let applied = APPLIED.lock().ok().and_then(|m| m.as_ref().and_then(|m| m.get(thread_id).cloned()));
    applied.is_some_and(|(p, id)| p == provider && id == account_id)
        && db
            .get_agent_chat_session(thread_id)
            .is_none_or(|record| record.provider == provider_slug(provider))
}

#[derive(Default)]
struct Removed {
    natives: HashMap<String, HashSet<String>>,
    unbound: HashSet<(String, String)>,
}

static REMOVED: std::sync::Mutex<Option<Removed>> = std::sync::Mutex::new(None);

fn removed() -> std::sync::MutexGuard<'static, Option<Removed>> {
    REMOVED.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Removed {
    fn refuse(&mut self, thread_id: &str, native: String) {
        self.natives.entry(thread_id.to_string()).or_default().insert(native);
    }

    fn orphaned(&self, db: &DatabaseStore, provider: ProviderKind, thread_id: &str) -> bool {
        let slug = provider_slug(provider);
        self.unbound.contains(&(thread_id.to_string(), slug.to_string()))
            && db.provider_account_binding(thread_id, slug).ok().flatten().is_none()
    }

    fn usable(&mut self, db: &DatabaseStore, provider: ProviderKind, thread_id: &str, native: String) -> Option<String> {
        if self.orphaned(db, provider, thread_id) {
            self.refuse(thread_id, native);
            return None;
        }
        let stale = self.natives.get(thread_id).is_some_and(|ids| ids.contains(&native));
        (!stale).then_some(native)
    }

    fn inherit(&mut self, db: &DatabaseStore, provider: ProviderKind, from: &str, to: &str) {
        let stored = db.get_agent_chat_session(from).and_then(|record| record.sdk_session_id);
        if let Some(native) = stored.clone().filter(|_| self.orphaned(db, provider, from)) {
            self.refuse(from, native);
        }
        let refused: Vec<String> = self.natives.get(from).into_iter().flatten().cloned().collect();
        if stored.is_some_and(|native| refused.contains(&native)) {
            if let Err(error) = db.clear_agent_chat_sdk_session_id(from) {
                eprintln!("[codemux::provider_accounts] clearing {from}'s removed session: {error}");
            }
        }
        for native in refused {
            self.refuse(to, native);
        }
    }

    fn refuses_cursor(&mut self, db: &DatabaseStore, provider: ProviderKind, thread_id: &str, cursor: &serde_json::Value) -> bool {
        if self.orphaned(db, provider, thread_id) {
            if let Some(native) = crate::commands::agent_chat::extract_sdk_session_id(cursor) {
                self.refuse(thread_id, native);
            }
            return true;
        }
        self.natives
            .get(thread_id)
            .is_some_and(|stale| stale.iter().any(|id| cursor_mentions(cursor, id)))
    }
}

pub fn store_reported_native(db: &DatabaseStore, thread_id: &str, native: &str) -> Result<bool, String> {
    store_reported_native_with_catalog_key(db, thread_id, native, None)
}

pub fn store_reported_native_with_catalog_key(
    db: &DatabaseStore,
    thread_id: &str,
    native: &str,
    codex_tool_catalog_key: Option<&str>,
) -> Result<bool, String> {
    let mut removed = removed();
    let removed = removed.get_or_insert_with(Default::default);
    let provider = db
        .get_agent_chat_session(thread_id)
        .and_then(|record| serde_json::from_value::<ProviderKind>(serde_json::json!(record.provider)).ok())
        .filter(|provider| supports(*provider));
    if let Some(provider) = provider {
        if removed.orphaned(db, provider, thread_id) {
            removed.refuse(thread_id, native.to_string());
            return Ok(false);
        }
        if removed.natives.get(thread_id).is_some_and(|ids| ids.contains(native)) {
            return Ok(false);
        }
    }
    db.set_agent_chat_native_cursor(thread_id, native, codex_tool_catalog_key)?;
    Ok(true)
}

pub fn delete_account(db: &DatabaseStore, account_id: &str) -> Result<(), String> {
    let mut removed = removed();
    let gone = db.delete_provider_account(account_id)?;
    let removed = removed.get_or_insert_with(Default::default);
    for (thread, native) in gone.cleared {
        removed.refuse(&thread, native);
    }
    removed.unbound.extend(gone.unbound);
    Ok(())
}

fn cursor_mentions(cursor: &serde_json::Value, id: &str) -> bool {
    match cursor {
        serde_json::Value::String(s) => s == id,
        serde_json::Value::Array(items) => items.iter().any(|v| cursor_mentions(v, id)),
        serde_json::Value::Object(fields) => fields.values().any(|v| cursor_mentions(v, id)),
        _ => false,
    }
}

static SIDE_CHATS: std::sync::Mutex<Option<HashMap<String, String>>> = std::sync::Mutex::new(None);

pub fn note_side_chat(side_id: &str, env: &HashMap<String, String>) {
    let (Some(account), Ok(mut map)) = (env.get(SESSION_ACCOUNT_ENV), SIDE_CHATS.lock()) else {
        return;
    };
    map.get_or_insert_with(HashMap::new).insert(side_id.to_string(), account.clone());
}

pub fn side_chats_on_account(account_id: &str) -> Vec<String> {
    SIDE_CHATS
        .lock()
        .ok()
        .and_then(|map| {
            map.as_ref()
                .map(|m| m.iter().filter(|(_, id)| *id == account_id).map(|(side, _)| side.clone()).collect())
        })
        .unwrap_or_default()
}

pub fn apply_env(
    provider: ProviderKind,
    account: Option<&ProviderAccountRow>,
    env: Option<HashMap<String, String>>,
) -> Option<HashMap<String, String>> {
    let (Some(account), Some(key)) = (account, homes::home_env_key(provider)) else {
        return env;
    };
    let home = PathBuf::from(&account.home);
    if let Err(error) = homes::prepare_home(provider, &home) {
        eprintln!("[codemux::provider_accounts] preparing {}: {error}", home.display());
    }
    let mut env = env.unwrap_or_default();
    env.insert(key.to_string(), account.home.clone());
    env.insert(SESSION_ACCOUNT_ENV.to_string(), account.id.clone());
    Some(env)
}

pub fn prepare_start<R: Runtime>(
    app: &AppHandle<R>,
    provider: ProviderKind,
    input: &mut StartSessionInput,
    on_device: bool,
) {
    if !supports(provider) || on_device {
        forget_applied(&input.thread_id.0);
        return;
    }
    let Some(db) = app.try_state::<DatabaseStore>() else {
        return;
    };
    if let Err(error) = prepare_start_with(&db, provider, input) {
        eprintln!("[codemux::provider_accounts] start {}: {error}", input.thread_id.0);
    }
}

fn start_resolution(
    db: &DatabaseStore,
    provider: ProviderKind,
    input: &StartSessionInput,
) -> Result<Resolution, String> {
    let slug = provider_slug(provider);
    let extra = |key: &str| input.extra.get(key).and_then(serde_json::Value::as_str).map(str::to_string);
    let explicit = extra(START_EXTRA_KEY);
    let has_history = input.resume_cursor.is_some();
    let started = db
        .get_agent_chat_session(&input.thread_id.0)
        .is_some_and(|record| record.provider == slug);
    if started {
        return resolve(db, provider, Some(&input.thread_id.0), None, has_history);
    }
    if let Some(from) = extra(FROM_THREAD_EXTRA_KEY) {
        return resolve(db, provider, Some(&from), None, has_history);
    }
    resolve(db, provider, None, explicit.as_deref(), has_history)
}

fn prepare_start_with(
    db: &DatabaseStore,
    provider: ProviderKind,
    input: &mut StartSessionInput,
) -> Result<(), String> {
    let mut removed = removed();
    let removed = removed.get_or_insert_with(Default::default);
    let thread_id = input.thread_id.0.clone();
    let from = input
        .extra
        .get(FROM_THREAD_EXTRA_KEY)
        .and_then(serde_json::Value::as_str)
        .filter(|from| *from != thread_id)
        .map(str::to_string);
    if let Some(from) = from.as_deref() {
        removed.inherit(db, provider, from, &thread_id);
    }
    let refused = input.resume_cursor.as_ref().is_some_and(|cursor| {
        let refused_here = removed.refuses_cursor(db, provider, &thread_id, cursor);
        let refused_from = from
            .as_deref()
            .is_some_and(|from| removed.refuses_cursor(db, provider, from, cursor));
        if refused_from {
            if let Some(native) = crate::commands::agent_chat::extract_sdk_session_id(cursor) {
                removed.refuse(&thread_id, native);
            }
        }
        refused_here || refused_from
    });
    if refused {
        input.resume_cursor = None;
    }
    let resolution = start_resolution(db, provider, input)?;
    db.set_provider_account_binding(&input.thread_id.0, provider_slug(provider), resolution.account_id())?;
    record_applied(&input.thread_id.0, provider, resolution.account_id());
    input.env = apply_env(provider, resolution.account.as_ref(), input.env.take());
    Ok(())
}

pub fn claude_start_session_missing<R: Runtime>(
    app: &AppHandle<R>,
    input: &StartSessionInput,
    session_id: &str,
) -> bool {
    let account = app
        .try_state::<DatabaseStore>()
        .and_then(|db| start_resolution(&db, ProviderKind::Claude, input).ok())
        .and_then(|resolution| resolution.account);
    match account {
        Some(account) => homes::claude_transcript_missing(std::path::Path::new(&account.home), session_id),
        None => crate::commands::agent_chat::claude_session_file_missing(session_id),
    }
}

pub fn follow_thread<R: Runtime>(app: &AppHandle<R>, from: &str, to: &str) {
    let Some(db) = app.try_state::<DatabaseStore>() else { return };
    let _ = db.copy_provider_account_bindings(from, to);
    let applied = APPLIED.lock().ok().and_then(|m| m.as_ref().and_then(|m| m.get(from).cloned()));
    if let Some((provider, account)) = applied {
        record_applied(to, provider, &account);
    }
}

#[derive(Debug, PartialEq)]
pub struct Rebuild {
    pub env: Option<HashMap<String, String>>,
    pub native: Option<String>,
}

pub fn rebuild_env<R: Runtime>(
    app: &AppHandle<R>,
    provider: ProviderKind,
    thread_id: &str,
    native: Option<&str>,
    env: Option<HashMap<String, String>>,
    on_device: bool,
) -> Rebuild {
    let native = native.map(str::to_string);
    if !supports(provider) || on_device {
        forget_applied(thread_id);
        return Rebuild { env, native };
    }
    let Some(db) = app.try_state::<DatabaseStore>() else {
        return Rebuild { env, native };
    };
    let mut removed = removed();
    let native = native.and_then(|id| removed.get_or_insert_with(Default::default).usable(&db, provider, thread_id, id));
    let slug = provider_slug(provider);
    match resolve(&db, provider, Some(thread_id), None, native.is_some()) {
        Ok(resolution) => {
            if !resolution.bound {
                let _ = db.set_provider_account_binding(thread_id, slug, resolution.account_id());
            }
            record_applied(thread_id, provider, resolution.account_id());
            drop(removed);
            Rebuild { env: apply_env(provider, resolution.account.as_ref(), env), native }
        }
        Err(error) => {
            eprintln!("[codemux::provider_accounts] resolving {thread_id}: {error}");
            Rebuild { env, native }
        }
    }
}

pub fn claude_session_missing(env: Option<&HashMap<String, String>>, session_id: &str) -> bool {
    match env.and_then(|env| env.get("CLAUDE_CONFIG_DIR")) {
        Some(home) => homes::claude_transcript_missing(std::path::Path::new(home), session_id),
        None => crate::commands::agent_chat::claude_session_file_missing(session_id),
    }
}

pub fn session_env_for_thread<R: Runtime>(
    app: &AppHandle<R>,
    provider: ProviderKind,
    thread_id: &str,
) -> HashMap<String, String> {
    if !supports(provider) {
        return HashMap::new();
    }
    let Some(db) = app.try_state::<DatabaseStore>() else {
        return HashMap::new();
    };
    resolve(&db, provider, Some(thread_id), None, true)
        .ok()
        .and_then(|resolution| apply_env(provider, resolution.account.as_ref(), None))
        .unwrap_or_default()
}

pub fn on_chatgpt_route(provider: ProviderKind, env: &HashMap<String, String>, route_selected: bool) -> bool {
    provider == ProviderKind::Codex && route_selected && !env.contains_key(SESSION_ACCOUNT_ENV)
}

fn chatgpt_route_active(provider: ProviderKind) -> bool {
    provider == ProviderKind::Codex && crate::agent_provider::codex::chatgpt::owner().managed_selected_now()
}

pub fn history_roots(accounts: &[ProviderAccountRow]) -> Vec<(PathBuf, &'static str, Option<String>)> {
    accounts
        .iter()
        .filter_map(|account| {
            let home = PathBuf::from(&account.home);
            let (root, provider) = match account.provider.as_str() {
                "claude" => (home.join("projects"), "claude"),
                "codex" => (home.join("sessions"), "codex"),
                _ => return None,
            };
            Some((root, provider, Some(account.id.clone())))
        })
        .collect()
}

pub fn probe_targets(
    provider: ProviderKind,
    accounts: &[ProviderAccountRow],
) -> Vec<(String, HashMap<String, String>)> {
    let slug = provider_slug(provider);
    let mut targets = vec![(slug.to_string(), HashMap::new())];
    let Some(key) = homes::home_env_key(provider) else {
        return targets;
    };
    for account in accounts.iter().filter(|a| a.provider == slug) {
        let mut env = HashMap::new();
        env.insert(key.to_string(), account.home.clone());
        targets.push((quota_key(slug, Some(&account.id)), env));
    }
    targets
}

pub fn account_home(
    db: &DatabaseStore,
    provider: ProviderKind,
    account_id: Option<&str>,
) -> Result<Option<(String, PathBuf)>, String> {
    let Some(id) = account_id.filter(|id| *id != DEFAULT_ACCOUNT_ID) else {
        return Ok(None);
    };
    let account = lookup(db, provider_slug(provider), id)?
        .flatten()
        .ok_or_else(|| "That account no longer exists.".to_string())?;
    let home = PathBuf::from(&account.home);
    homes::prepare_home(provider, &home).map_err(|e| format!("Could not prepare the account folder: {e}"))?;
    Ok(Some((account.id, home)))
}

fn home_of(provider: ProviderKind, account: Option<&ProviderAccountRow>) -> Option<PathBuf> {
    match account {
        Some(account) => Some(PathBuf::from(&account.home)),
        None => homes::default_home(provider),
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SwitchOutcome {
    pub account_id: String,
    pub carried: bool,
}

static ACCOUNT_CHANGE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub async fn account_change_lock() -> tokio::sync::MutexGuard<'static, ()> {
    ACCOUNT_CHANGE.lock().await
}

pub async fn switch_thread<R: Runtime>(
    app: &AppHandle<R>,
    thread_id: &str,
    account_id: &str,
) -> Result<SwitchOutcome, String> {
    let _account_change = account_change_lock().await;
    let db = app.state::<DatabaseStore>();
    let record = db
        .get_agent_chat_session(thread_id)
        .ok_or_else(|| "Start the chat before choosing its account.".to_string())?;
    let provider = parse_provider(&record.provider)
        .ok_or_else(|| "This chat's provider has no accounts to switch between.".to_string())?;
    if workspace_on_device(app, &record.workspace_id) {
        return Err("This chat runs on another device, which uses its own sign-in.".into());
    }
    let slug = provider_slug(provider);
    let target = lookup(&db, slug, account_id)?
        .ok_or_else(|| "That account no longer exists.".to_string())?;
    let current = resolve(&db, provider, Some(thread_id), None, record.sdk_session_id.is_some())?;
    let target_id = target.as_ref().map(|a| a.id.clone()).unwrap_or_else(|| DEFAULT_ACCOUNT_ID.into());
    if current.account_id() == target_id {
        return Ok(SwitchOutcome { account_id: target_id, carried: true });
    }

    let thread = ThreadId(thread_id.to_string());
    let crosses_chatgpt_route =
        chatgpt_route_active(provider) && (current.account.is_none() || target.is_none());
    let from = home_of(provider, current.account.as_ref());
    let to = home_of(provider, target.as_ref());
    let native = record.sdk_session_id.clone();
    drop(db);
    let carried = crate::commands::agent_chat::restart_session_holding_gate(app, provider, &thread, async {
        let db = app.state::<DatabaseStore>();
        if let Err(error) = crate::commands::usage_import::usage_scan_provider_history(app.state()).await {
            eprintln!("[codemux::provider_accounts] usage scan before switch: {error}");
        }
        let carried = match (native.as_deref(), from.as_ref(), to.as_ref()) {
            (Some(native), Some(from), Some(to)) if !crosses_chatgpt_route => {
                if target.is_some() {
                    let _ = homes::prepare_home(provider, to);
                }
                homes::carry_transcript(provider, from, to, native).unwrap_or_else(|error| {
                    eprintln!("[codemux::provider_accounts] carrying {native}: {error}");
                    false
                })
            }
            _ => false,
        };
        if !carried && native.is_some() {
            db.clear_agent_chat_sdk_session_id(thread_id)?;
        }
        db.set_provider_account_binding(thread_id, slug, &target_id)?;
        Ok(carried)
    })
    .await?;
    persist_live_cursor(app, provider, &thread).await;
    Ok(SwitchOutcome { account_id: target_id, carried })
}

async fn persist_live_cursor<R: Runtime>(app: &AppHandle<R>, provider: ProviderKind, thread: &ThreadId) {
    let registry = app.state::<crate::commands::agent_chat::ProviderRegistry>();
    let Ok(provider_impl) = crate::commands::agent_chat::lookup_provider(&registry, provider).await else {
        return;
    };
    let Ok(sessions) = provider_impl.list_sessions().await else { return };
    let native = sessions
        .into_iter()
        .find(|s| &s.thread_id == thread)
        .and_then(|s| s.resume_cursor)
        .and_then(|cursor| crate::commands::agent_chat::extract_sdk_session_id(&cursor));
    if let Some(native) = native {
        let _ = app.state::<DatabaseStore>().set_agent_chat_sdk_session_id(&thread.0, &native);
    }
}

fn workspace_on_device<R: Runtime>(app: &AppHandle<R>, workspace_id: &str) -> bool {
    app.try_state::<crate::state::AppStateStore>().is_some_and(|state| {
        state
            .snapshot()
            .workspaces
            .iter()
            .any(|w| w.workspace_id.0 == workspace_id && w.host_id.is_some())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db_with(accounts: &[(&str, &str)]) -> DatabaseStore {
        let db = DatabaseStore::new_in_memory();
        for (i, (id, provider)) in accounts.iter().enumerate() {
            db.insert_provider_account(&ProviderAccountRow {
                id: (*id).into(),
                provider: (*provider).into(),
                label: (*id).into(),
                home: format!("/homes/{id}"),
                created_at_ms: i as i64,
            })
            .unwrap();
        }
        db
    }

    fn resolved(db: &DatabaseStore, thread: &str, explicit: Option<&str>, history: bool) -> String {
        resolve(db, ProviderKind::Claude, Some(thread), explicit, history)
            .unwrap()
            .account_id()
            .to_string()
    }

    #[test]
    fn resolution_order_is_binding_pick_global_cli() {
        let db = db_with(&[("work", "claude"), ("side", "claude"), ("cx", "codex")]);
        assert_eq!(resolved(&db, "t", None, false), "default");
        db.set_provider_account_default("", "claude", Some("work")).unwrap();
        assert_eq!(resolved(&db, "t", None, false), "work");
        assert_eq!(resolved(&db, "t", Some("side"), false), "side");
        assert_eq!(resolved(&db, "t", Some("default"), false), "default");
        assert_eq!(resolved(&db, "t", Some("cx"), false), "work");
        db.set_provider_account_binding("t", "claude", "work").unwrap();
        assert_eq!(resolved(&db, "t", Some("side"), false), "work");
    }

    #[test]
    fn a_stored_workspace_default_no_longer_applies() {
        let db = db_with(&[("work", "claude"), ("side", "claude")]);
        db.set_provider_account_default("", "claude", Some("work")).unwrap();
        db.set_provider_account_default("ws", "claude", Some("side")).unwrap();
        let mut start = input("t", false, serde_json::Value::Null);
        start.workspace_id = Some("ws".into());
        assert_eq!(start_resolution(&db, ProviderKind::Claude, &start).unwrap().account_id(), "work");
    }

    #[test]
    fn unbound_history_stays_on_the_cli_sign_in() {
        let db = db_with(&[("work", "claude")]);
        db.set_provider_account_default("", "claude", Some("work")).unwrap();
        assert_eq!(resolved(&db, "old", None, true), "default");
    }

    #[test]
    fn a_removed_account_falls_through() {
        let db = db_with(&[("work", "claude")]);
        db.set_provider_account_binding("t", "claude", "gone").unwrap();
        db.set_provider_account_default("", "claude", Some("work")).unwrap();
        assert_eq!(resolved(&db, "t", None, false), "work");
        db.set_provider_account_binding("t2", "codex", "work").unwrap();
        assert_eq!(resolved(&db, "t2", None, false), "work");
    }

    fn input(thread: &str, resume: bool, extra: serde_json::Value) -> StartSessionInput {
        StartSessionInput {
            thread_id: ThreadId(thread.into()),
            cwd: "/repo".into(),
            model: None,
            resume_cursor: resume.then(|| serde_json::json!({ "resume": "native-1" })),
            fresh_session: false,
            permission_mode: None,
            effort: None,
            context_window: None,
            fast_mode: false,
            service_tier: None,
            additional_directories: vec![],
            env: None,
            workspace_id: None,
            remote: None,
            extra,
            recorded_usage_baseline: None,
        }
    }

    #[test]
    fn a_binding_from_a_failed_first_start_does_not_pin_the_retry() {
        let db = db_with(&[("a", "claude"), ("b", "claude")]);
        db.set_provider_account_binding("draft", "claude", "a").unwrap();
        let pick_b = serde_json::json!({ START_EXTRA_KEY: "b" });
        let start = |extra| start_resolution(&db, ProviderKind::Claude, &input("draft", false, extra)).unwrap();
        assert_eq!(start(pick_b.clone()).account_id(), "b");
        db.upsert_agent_chat_session("draft", "ws", Some("/repo"), "claude").unwrap();
        assert_eq!(start(pick_b.clone()).account_id(), "a");
        db.set_provider_account_binding("draft", "codex", "x").unwrap();
        let codex = start_resolution(&db, ProviderKind::Codex, &input("draft", false, serde_json::Value::Null)).unwrap();
        assert_eq!(codex.account_id(), "default");
    }

    #[test]
    fn a_history_pick_resumes_on_the_account_that_holds_it() {
        let db = db_with(&[("work", "codex")]);
        db.set_provider_account_binding("old-thread", "codex", "work").unwrap();
        let extra = serde_json::json!({ FROM_THREAD_EXTRA_KEY: "old-thread" });
        let picked = start_resolution(&db, ProviderKind::Codex, &input("new-thread", true, extra)).unwrap();
        assert_eq!(picked.account_id(), "work");
        let unbound = start_resolution(&db, ProviderKind::Codex, &input("new-thread", true, serde_json::Value::Null)).unwrap();
        assert_eq!(unbound.account_id(), "default");
    }

    #[test]
    fn only_the_removed_native_session_is_dropped() {
        let db = DatabaseStore::new_in_memory();
        let mut removed = Removed::default();
        removed.refuse("stale-t", "native-1".into());
        let newer = serde_json::json!({ "resume": "native-2" });
        let gone = serde_json::json!({ "resume": "native-1" });
        let claude = ProviderKind::Claude;
        assert!(!removed.refuses_cursor(&db, claude, "stale-t", &newer));
        assert!(!removed.refuses_cursor(&db, claude, "other-t", &gone));
        assert!(removed.refuses_cursor(&db, claude, "stale-t", &gone));
        assert!(removed.refuses_cursor(&db, claude, "stale-t", &gone));
    }

    #[test]
    fn env_points_the_cli_at_the_account_home() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("work");
        let account = ProviderAccountRow {
            id: "work".into(),
            provider: "codex".into(),
            label: "Work".into(),
            home: home.to_string_lossy().into_owned(),
            created_at_ms: 0,
        };
        let env = apply_env(ProviderKind::Codex, Some(&account), None).unwrap();
        assert_eq!(env["CODEX_HOME"], account.home);
        assert_eq!(env[SESSION_ACCOUNT_ENV], "work");
        assert!(home.is_dir());
        assert_eq!(apply_env(ProviderKind::Codex, None, None), None);
    }

    #[test]
    fn only_the_cli_login_follows_the_chatgpt_route() {
        let cli = HashMap::new();
        let extra = HashMap::from([(SESSION_ACCOUNT_ENV.to_string(), "work".to_string())]);
        assert!(on_chatgpt_route(ProviderKind::Codex, &cli, true));
        assert!(!on_chatgpt_route(ProviderKind::Codex, &extra, true));
        assert!(!on_chatgpt_route(ProviderKind::Codex, &cli, false));
        assert!(!on_chatgpt_route(ProviderKind::Claude, &cli, true));
    }

    fn app_with(db: DatabaseStore) -> tauri::App<tauri::test::MockRuntime> {
        let app = tauri::test::mock_app();
        app.manage(db);
        app
    }

    fn rebuilt(app: &tauri::App<tauri::test::MockRuntime>, thread: &str, native: &str) -> (Option<String>, Option<String>) {
        let rebuild = rebuild_env(app.handle(), ProviderKind::Claude, thread, Some(native), None, false);
        (rebuild.env.and_then(|env| env.get(SESSION_ACCOUNT_ENV).cloned()), rebuild.native)
    }

    #[test]
    fn a_chat_whose_account_was_removed_rebuilds_on_the_next_default() {
        let db = db_with(&[("rm-work", "claude"), ("rm-personal", "claude"), ("rm-side", "claude")]);
        db.set_provider_account_default("", "claude", Some("rm-personal")).unwrap();
        db.set_provider_account_default("rm-ws", "claude", Some("rm-side")).unwrap();
        for (thread, ws) in [("rm-t", "ws"), ("rm-t-ws", "rm-ws")] {
            db.upsert_agent_chat_session(thread, ws, Some("/repo"), "claude").unwrap();
            db.set_agent_chat_sdk_session_id(thread, "native-1").unwrap();
            db.set_provider_account_binding(thread, "claude", "rm-work").unwrap();
        }
        for thread in ["rm-late", "rm-start"] {
            db.upsert_agent_chat_session(thread, "ws", Some("/repo"), "claude").unwrap();
            db.set_provider_account_binding(thread, "claude", "rm-work").unwrap();
        }
        delete_account(&db, "rm-work").unwrap();
        let app = app_with(db);
        let db = app.state::<DatabaseStore>();

        assert_eq!(rebuilt(&app, "rm-t", "native-1"), (Some("rm-personal".into()), None));
        assert_eq!(db.provider_account_binding("rm-t", "claude").unwrap().as_deref(), Some("rm-personal"));
        assert_eq!(rebuilt(&app, "rm-t-ws", "native-1").0.as_deref(), Some("rm-personal"));

        db.set_agent_chat_sdk_session_id("rm-late", "late-native").unwrap();
        assert_eq!(rebuilt(&app, "rm-late", "late-native"), (Some("rm-personal".into()), None));
        assert_eq!(rebuilt(&app, "rm-late", "late-native").1, None);
        assert_eq!(rebuilt(&app, "rm-late", "personal-native").1.as_deref(), Some("personal-native"));
        let mut start = input("rm-start", true, serde_json::Value::Null);
        prepare_start(app.handle(), ProviderKind::Claude, &mut start, false);
        assert_eq!(start.resume_cursor, None);
        assert_eq!(db.provider_account_binding("rm-start", "claude").unwrap().as_deref(), Some("rm-personal"));

        db.upsert_agent_chat_session("rm-legacy", "ws", Some("/repo"), "claude").unwrap();
        assert_eq!(rebuilt(&app, "rm-legacy", "native-2"), (None, Some("native-2".into())));
        assert_eq!(db.provider_account_binding("rm-legacy", "claude").unwrap().as_deref(), Some("default"));
    }

    #[test]
    fn reopening_a_chat_whose_account_was_removed_starts_fresh_on_the_next_default() {
        let db = db_with(&[("ro-work", "codex"), ("ro-personal", "codex")]);
        db.set_provider_account_default("", "codex", Some("ro-personal")).unwrap();
        db.upsert_agent_chat_session("ro-old", "ws", Some("/repo"), "codex").unwrap();
        db.set_agent_chat_sdk_session_id("ro-old", "native-1").unwrap();
        db.set_provider_account_binding("ro-old", "codex", "ro-work").unwrap();
        delete_account(&db, "ro-work").unwrap();
        let app = app_with(db);
        let db = app.state::<DatabaseStore>();

        let mut start = input("ro-new", true, serde_json::json!({ FROM_THREAD_EXTRA_KEY: "ro-old" }));
        prepare_start(app.handle(), ProviderKind::Codex, &mut start, false);
        assert_eq!(start.resume_cursor, None, "the removed account's session is not resumed");
        assert_eq!(db.provider_account_binding("ro-new", "codex").unwrap().as_deref(), Some("ro-personal"));
        let account = start.env.as_ref().and_then(|env| env.get(SESSION_ACCOUNT_ENV)).cloned();
        assert_eq!(account.as_deref(), Some("ro-personal"));
        let rebuild = rebuild_env(app.handle(), ProviderKind::Codex, "ro-new", Some("native-1"), None, false);
        assert_eq!(rebuild.native, None);

        let app2 = app_with(db_with(&[("rp-work", "claude"), ("rp-personal", "claude")]));
        let db2 = app2.state::<DatabaseStore>();
        db2.set_provider_account_default("", "claude", Some("rp-personal")).unwrap();
        db2.upsert_agent_chat_session("rp-old", "ws", Some("/repo"), "claude").unwrap();
        db2.set_provider_account_binding("rp-old", "claude", "rp-work").unwrap();
        delete_account(&db2, "rp-work").unwrap();
        db2.set_agent_chat_sdk_session_id("rp-old", "late-native").unwrap();
        let mut preflighted = input("rp-new", false, serde_json::json!({ FROM_THREAD_EXTRA_KEY: "rp-old" }));
        prepare_start(app2.handle(), ProviderKind::Claude, &mut preflighted, false);
        assert_eq!(db2.provider_account_binding("rp-new", "claude").unwrap().as_deref(), Some("rp-personal"));
        let rebuild = rebuild_env(app2.handle(), ProviderKind::Claude, "rp-new", Some("late-native"), None, false);
        assert_eq!(rebuild.native, None);
        assert!(!store_reported_native(&db2, "rp-old", "late-native").unwrap());
        assert_eq!(db2.get_agent_chat_session("rp-old").unwrap().sdk_session_id, None);
        db2.upsert_agent_chat_session("rp-new", "ws", Some("/repo"), "claude").unwrap();
        assert!(!store_reported_native(&db2, "rp-new", "late-native").unwrap());
        db2.merge_reopened_agent_chat_session("rp-old", "rp-new").unwrap();
        assert_eq!(db2.get_agent_chat_session("rp-new").unwrap().sdk_session_id, None);
        assert!(store_reported_native(&db2, "rp-new", "fresh-native").unwrap());
        assert_eq!(db2.get_agent_chat_session("rp-new").unwrap().sdk_session_id.as_deref(), Some("fresh-native"));

        db.upsert_agent_chat_session("ro-legacy", "ws", Some("/repo"), "codex").unwrap();
        let mut legacy = input("ro-legacy-new", true, serde_json::json!({ FROM_THREAD_EXTRA_KEY: "ro-legacy" }));
        prepare_start(app.handle(), ProviderKind::Codex, &mut legacy, false);
        assert!(legacy.resume_cursor.is_some());
        assert_eq!(db.provider_account_binding("ro-legacy-new", "codex").unwrap().as_deref(), Some("default"));
    }

    #[test]
    fn removing_an_account_leaves_a_chat_that_moved_to_another_provider() {
        let app = app_with(db_with(&[("mv-work", "codex")]));
        let db = app.state::<DatabaseStore>();
        let pick = serde_json::json!({ START_EXTRA_KEY: "mv-work" });
        for thread in ["mv-t", "mv-stay"] {
            prepare_start(app.handle(), ProviderKind::Codex, &mut input(thread, false, pick.clone()), false);
            db.upsert_agent_chat_session(thread, "ws", Some("/repo"), "codex").unwrap();
        }
        let mut on_work: Vec<_> = threads_on_account("mv-work").into_iter().map(|(_, thread)| thread).collect();
        on_work.sort();
        assert_eq!(on_work, ["mv-stay", "mv-t"]);
        assert!(still_on_account(&db, ProviderKind::Codex, "mv-t", "mv-work"));

        db.upsert_agent_chat_session("mv-t", "ws", Some("/repo"), "opencode").unwrap();
        prepare_start(app.handle(), ProviderKind::OpenCode, &mut input("mv-t", false, serde_json::Value::Null), false);
        assert_eq!(threads_on_account("mv-work"), [(ProviderKind::Codex, "mv-stay".to_string())]);

        record_applied("mv-t", ProviderKind::Codex, "mv-work");
        assert!(!still_on_account(&db, ProviderKind::Codex, "mv-t", "mv-work"));
        assert!(still_on_account(&db, ProviderKind::Codex, "mv-stay", "mv-work"));
        assert!(!still_on_account(&db, ProviderKind::Codex, "mv-stay", "other"));
    }

    #[test]
    fn model_discovery_finds_the_extra_accounts_own_home() {
        let tmp = tempfile::tempdir().unwrap();
        let db = DatabaseStore::new_in_memory();
        db.insert_provider_account(&ProviderAccountRow {
            id: "work".into(),
            provider: "codex".into(),
            label: "Work".into(),
            home: tmp.path().join("work").to_string_lossy().into_owned(),
            created_at_ms: 0,
        })
        .unwrap();
        assert_eq!(account_home(&db, ProviderKind::Codex, None).unwrap(), None);
        assert_eq!(account_home(&db, ProviderKind::Codex, Some("default")).unwrap(), None);
        let (id, home) = account_home(&db, ProviderKind::Codex, Some("work")).unwrap().unwrap();
        assert_eq!((id.as_str(), home.as_path()), ("work", tmp.path().join("work").as_path()));
        assert!(home.is_dir());
        assert!(account_home(&db, ProviderKind::Codex, Some("gone")).is_err());
        assert!(account_home(&db, ProviderKind::Claude, Some("work")).is_err());
    }

    #[test]
    fn quota_keys_keep_the_bare_provider_for_the_cli_sign_in() {
        assert_eq!(quota_key("claude", None), "claude");
        assert_eq!(quota_key("claude", Some("default")), "claude");
        assert_eq!(quota_key("codex", Some("work")), "codex@work");
    }
}
