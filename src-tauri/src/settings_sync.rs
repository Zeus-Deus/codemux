use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use tokio::sync::Notify;

#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
pub struct UserSettings {
    #[serde(default)]
    pub appearance: AppearanceSettings,
    #[serde(default)]
    pub editor: EditorSettings,
    #[serde(default)]
    pub terminal: TerminalSettings,
    #[serde(default)]
    pub git: GitSettings,
    #[serde(default)]
    pub source_control: SourceControlSettings,
    #[serde(default)]
    pub keyboard: KeyboardSettings,
    #[serde(default)]
    pub notifications: NotificationSettings,
    #[serde(default)]
    pub file_tree: FileTreeSettings,
    #[serde(default)]
    pub session_restore: SessionRestoreSettings,
    #[serde(default = "AgentChatSettings::legacy_defaults")]
    pub agent_chat: AgentChatSettings,
    #[serde(default)]
    pub browser: BrowserSettings,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SettingsPersistence {
    pub settings: UserSettings,
    pub synced: bool,
}

impl SettingsPersistence {
    pub fn synced(settings: UserSettings) -> Self {
        Self {
            settings,
            synced: true,
        }
    }

    pub fn queued(settings: UserSettings) -> Self {
        Self {
            settings,
            synced: false,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct BrowserSettings {
    #[serde(default)]
    pub default_viewport: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct AppearanceSettings {
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default)]
    pub custom_themes: Vec<serde_json::Value>,
    #[serde(default)]
    pub shell_font: Option<String>,
    #[serde(default = "default_typography_mode")]
    pub typography_mode: String,
    #[serde(default)]
    pub interface_font_family: Option<String>,
    #[serde(default = "default_interface_font_size")]
    pub interface_font_size: f32,
    #[serde(default)]
    pub conversation_font_family: Option<String>,
    #[serde(default = "default_conversation_font_size")]
    pub conversation_font_size: f32,
    #[serde(default)]
    pub code_font_family: Option<String>,
    #[serde(default)]
    pub code_font_size: Option<f32>,
    #[serde(default)]
    pub terminal_font_family: Option<String>,
    #[serde(default = "default_font_size")]
    pub terminal_font_size: f32,
    #[serde(default = "default_true")]
    pub show_resource_monitor: bool,
    #[serde(default = "default_backdrop")]
    pub backdrop: String,
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            custom_themes: Vec::new(),
            shell_font: None,
            typography_mode: default_typography_mode(),
            interface_font_family: None,
            interface_font_size: default_interface_font_size(),
            conversation_font_family: None,
            conversation_font_size: default_conversation_font_size(),
            code_font_family: None,
            code_font_size: Some(default_font_size()),
            terminal_font_family: None,
            terminal_font_size: default_font_size(),
            show_resource_monitor: true,
            backdrop: default_backdrop(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct EditorSettings {
    #[serde(default)]
    pub default_ide: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct TerminalSettings {
    #[serde(default = "default_scrollback")]
    pub scrollback_limit: u32,
    #[serde(default = "default_cursor")]
    pub cursor_style: String,
}

impl Default for TerminalSettings {
    fn default() -> Self {
        Self {
            scrollback_limit: default_scrollback(),
            cursor_style: default_cursor(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct GitSettings {
    #[serde(default = "default_base_branch")]
    pub default_base_branch: String,
}

impl Default for GitSettings {
    fn default() -> Self {
        Self {
            default_base_branch: default_base_branch(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct SourceControlSettings {
    #[serde(default)]
    pub custom_hosts: HashMap<String, String>,
    #[serde(default)]
    pub open_pr_links_in_browser: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct KeyboardSettings {
    #[serde(default)]
    pub shortcuts: HashMap<String, String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct NotificationSettings {
    #[serde(default = "default_true")]
    pub sound_enabled: bool,
    #[serde(default = "default_true")]
    pub desktop_enabled: bool,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            sound_enabled: true,
            desktop_enabled: true,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct FileTreeSettings {
    #[serde(default)]
    pub show_hidden_files: bool,
}

/// Agent-chat behavior knobs. With checkpoints enabled, Codemux snapshots
/// the workspace before supported turns so the conversation can be rewound
/// with or without restoring files. New installs enable checkpoints.
///
/// `background_browser_desktop_viewport` pins a GUI-mode background
/// browser's CDP viewport to a real desktop size (1280×800, matching
/// the `desktop` preset / `RESET_SPEC` in `browser_viewport.rs`) when
/// the peek popover (`BrowserPeekOverlay.tsx`) is showing it, instead
/// of shrinking the viewport to the tiny popover's pixel size — the
/// popover's canvas letterboxes the larger frame down to fit. Defaults
/// to ON — pages render at real desktop size out of the box and agents
/// don't have to re-send `viewport` each turn; blobs where the user
/// explicitly saved `false` keep the container-sync behavior.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct AgentChatSettings {
    #[serde(default)]
    pub checkpoints_enabled: bool,
    #[serde(default = "default_true")]
    pub background_browser_desktop_viewport: bool,
}

impl AgentChatSettings {
    fn legacy_defaults() -> Self {
        Self {
            checkpoints_enabled: false,
            ..Self::default()
        }
    }
}

impl Default for AgentChatSettings {
    fn default() -> Self {
        Self {
            checkpoints_enabled: true,
            background_browser_desktop_viewport: true,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SessionRestoreSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_scrollback_lines")]
    pub scrollback_lines: u32,
    #[serde(default = "default_max_total_mb")]
    pub max_total_mb: u32,
}

impl Default for SessionRestoreSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            scrollback_lines: default_scrollback_lines(),
            max_total_mb: default_max_total_mb(),
        }
    }
}

fn default_theme() -> String {
    "default".into()
}
fn default_typography_mode() -> String {
    "simple".into()
}
fn default_interface_font_size() -> f32 {
    16.0
}
fn default_conversation_font_size() -> f32 {
    14.0
}
fn default_font_size() -> f32 {
    13.0
}
fn default_scrollback() -> u32 {
    10_000
}
fn default_cursor() -> String {
    "bar".into()
}
fn default_base_branch() -> String {
    "main".into()
}
fn default_backdrop() -> String {
    "titan".into()
}
fn default_true() -> bool {
    true
}
fn default_scrollback_lines() -> u32 {
    10_000
}
fn default_max_total_mb() -> u32 {
    100
}

fn cache_dir() -> PathBuf {
    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".local/share"));
    data_dir.join(crate::APP_DIR_NAME)
}

fn cache_file_path() -> PathBuf {
    cache_dir().join("settings-cache.json")
}

fn dirty_flag_path() -> PathBuf {
    cache_dir().join("settings-dirty")
}

#[derive(Serialize, Deserialize)]
struct ScopedSettingsCache {
    user_id: Option<String>,
    settings: UserSettings,
}

static CACHE_OWNER: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));

static CACHE_WRITE_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CacheScope(Option<String>);

pub fn set_cache_owner(user_id: Option<&str>) {
    let next = user_id.map(str::to_owned);
    let changed = if let Ok(mut owner) = CACHE_OWNER.lock() {
        if *owner == next {
            false
        } else {
            *owner = next.clone();
            true
        }
    } else {
        false
    };
    if !changed {
        return;
    }

    CHECKPOINTS_ENABLED_CACHE.store(0, Ordering::Release);
    crate::git_provider::invalidate_detection_cache(None);

    let Some(owner) = next else {
        return;
    };
    let path = cache_file_path();
    let Some(legacy) = fs::read_to_string(&path)
        .ok()
        .as_deref()
        .and_then(parse_legacy_cache_data)
    else {
        return;
    };
    // The owner can change while the file is read (for example, an OAuth
    // callback racing sign-out). Re-check it at the write boundary so legacy
    // migration cannot overwrite the next account's cache.
    let _ = save_cache_for_scope(&legacy, &CacheScope(Some(owner)));
}

fn cache_owner() -> Option<String> {
    CACHE_OWNER.lock().ok().and_then(|owner| owner.clone())
}

fn cache_scope() -> CacheScope {
    CacheScope(cache_owner())
}

fn cache_scope_for_owner(user_id: &str) -> CacheScope {
    CacheScope(Some(user_id.to_owned()))
}

fn ensure_scope_current(scope: &CacheScope) -> Result<(), String> {
    let owner = CACHE_OWNER
        .lock()
        .map_err(|_| "settings cache owner lock poisoned".to_string())?;
    if scope.0 == *owner {
        Ok(())
    } else {
        Err("Settings account changed while request was in flight".into())
    }
}

static CHECKPOINTS_ENABLED_CACHE: AtomicU8 = AtomicU8::new(0);

fn set_cached_checkpoints_enabled(enabled: bool) {
    CHECKPOINTS_ENABLED_CACHE.store(if enabled { 2 } else { 1 }, Ordering::Release);
}

pub fn agent_chat_checkpoints_enabled() -> bool {
    match CHECKPOINTS_ENABLED_CACHE.load(Ordering::Acquire) {
        1 => false,
        2 => true,
        _ => {
            let enabled = load_cache()
                .map(|settings| settings.agent_chat.checkpoints_enabled)
                .unwrap_or_else(|| AgentChatSettings::default().checkpoints_enabled);
            set_cached_checkpoints_enabled(enabled);
            enabled
        }
    }
}

fn parse_legacy_cache_data(data: &str) -> Option<UserSettings> {
    let value: serde_json::Value = serde_json::from_str(data).ok()?;
    let object = value.as_object()?;
    if object.contains_key("user_id") || object.contains_key("settings") {
        return None;
    }
    serde_json::from_value(value).ok()
}

fn settings_from_cache_data(data: &str, owner: &Option<String>) -> Option<UserSettings> {
    if let Ok(scoped) = serde_json::from_str::<ScopedSettingsCache>(data) {
        return (scoped.user_id == *owner).then_some(scoped.settings);
    }
    if owner.is_some() {
        return None;
    }
    parse_legacy_cache_data(data)
}

fn save_cache_as_owner(settings: &UserSettings, owner: &Option<String>) -> Result<(), String> {
    let path = cache_file_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {e}"))?;
    }
    let host_mapping_changed = fs::read_to_string(&path)
        .ok()
        .and_then(|data| settings_from_cache_data(&data, owner))
        .map(|previous| previous.source_control != settings.source_control)
        .unwrap_or(true);

    let scoped = ScopedSettingsCache {
        user_id: owner.clone(),
        settings: settings.clone(),
    };
    let json = serde_json::to_string_pretty(&scoped).map_err(|e| format!("serialize: {e}"))?;
    fs::write(&path, json).map_err(|e| format!("write cache: {e}"))?;
    CACHE_WRITE_GENERATION.fetch_add(1, Ordering::AcqRel);
    set_cached_checkpoints_enabled(settings.agent_chat.checkpoints_enabled);

    if host_mapping_changed {
        crate::git_provider::invalidate_detection_cache(None);
    }
    Ok(())
}

pub fn save_cache(settings: &UserSettings) -> Result<(), String> {
    let owner = CACHE_OWNER
        .lock()
        .map_err(|_| "settings cache owner lock poisoned".to_string())?;
    save_cache_as_owner(settings, &owner)
}

pub fn save_cache_dirty(settings: &UserSettings) -> Result<(), String> {
    let owner = CACHE_OWNER
        .lock()
        .map_err(|_| "settings cache owner lock poisoned".to_string())?;
    save_cache_as_owner(settings, &owner)?;
    set_dirty(true);
    Ok(())
}

fn save_cache_for_scope(settings: &UserSettings, scope: &CacheScope) -> Result<bool, String> {
    let owner = CACHE_OWNER
        .lock()
        .map_err(|_| "settings cache owner lock poisoned".to_string())?;
    if scope.0 != *owner {
        return Ok(false);
    }
    save_cache_as_owner(settings, &owner)?;
    Ok(true)
}

fn save_dirty_cache_for_scope(settings: &UserSettings, scope: &CacheScope) -> Result<bool, String> {
    let owner = CACHE_OWNER
        .lock()
        .map_err(|_| "settings cache owner lock poisoned".to_string())?;
    if scope.0 != *owner {
        return Ok(false);
    }
    save_cache_as_owner(settings, &owner)?;
    set_dirty(true);
    Ok(true)
}

fn clear_dirty_for_scope(scope: &CacheScope) -> bool {
    let Ok(owner) = CACHE_OWNER.lock() else {
        return false;
    };
    if scope.0 != *owner {
        return false;
    }
    set_dirty(false);
    true
}

fn install_fetched_settings(
    settings: &UserSettings,
    scope: &CacheScope,
    observed_write_generation: u64,
) -> Result<bool, String> {
    let owner = CACHE_OWNER
        .lock()
        .map_err(|_| "settings cache owner lock poisoned".to_string())?;
    if scope.0 != *owner {
        return Err("Settings account changed while refresh was in flight".into());
    }
    if CACHE_WRITE_GENERATION.load(Ordering::Acquire) != observed_write_generation {
        return Ok(false);
    }
    save_cache_as_owner(settings, &owner)?;
    set_dirty(false);
    Ok(true)
}

pub fn load_cache() -> Option<UserSettings> {
    load_cache_at(&cache_dir())
}

pub(crate) fn load_cache_at(dir: &Path) -> Option<UserSettings> {
    let data = fs::read_to_string(dir.join("settings-cache.json")).ok()?;
    let owner = CACHE_OWNER.lock().ok()?;
    settings_from_cache_data(&data, &owner)
}

fn load_dirty_cache_for_scope(scope: &CacheScope) -> Result<(u64, Option<UserSettings>), String> {
    let owner = CACHE_OWNER
        .lock()
        .map_err(|_| "settings cache owner lock poisoned".to_string())?;
    if scope.0 != *owner {
        return Err("Settings account changed while request was in flight".into());
    }
    let write_generation = CACHE_WRITE_GENERATION.load(Ordering::Acquire);
    if !dirty_flag_path().exists() {
        return Ok((write_generation, None));
    }
    let Some(data) = fs::read_to_string(cache_file_path()).ok() else {
        return Ok((write_generation, None));
    };
    if let Some(settings) = settings_from_cache_data(&data, &owner) {
        return Ok((write_generation, Some(settings)));
    }
    if owner.is_some() {
        return Ok((write_generation, settings_from_cache_data(&data, &None)));
    }
    Ok((write_generation, None))
}

pub fn clear_cache() {
    clear_cache_at(&cache_dir());
}

pub(crate) fn clear_cache_at(dir: &Path) {
    let _ = fs::remove_file(dir.join("settings-cache.json"));
    let _ = fs::remove_file(dir.join("settings-dirty"));
    set_cached_checkpoints_enabled(AgentChatSettings::default().checkpoints_enabled);
}

pub fn set_dirty(dirty: bool) {
    let path = dirty_flag_path();
    if dirty {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(&path, "1");
    } else {
        let _ = fs::remove_file(&path);
    }
}

pub fn is_dirty() -> bool {
    dirty_flag_path().exists()
}

#[derive(Deserialize)]
struct ApiSettingsResponse {
    settings: serde_json::Value,
    #[serde(rename = "updatedAt")]
    #[allow(dead_code)]
    updated_at: Option<String>,
}

const SETTINGS_REMOTE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

fn settings_client(base: &str) -> Result<reqwest::Client, String> {
    crate::auth::api_client(base)
}

async fn fetch_settings_in_scope(
    token: &str,
    scope: &CacheScope,
    observed_write_generation: u64,
) -> Result<UserSettings, String> {
    ensure_scope_current(scope)?;
    let base = crate::auth::api_base_url()?;
    let client = settings_client(&base)?;
    let resp = client
        .get(format!("{base}/api/settings"))
        .header("Authorization", format!("Bearer {token}"))
        .timeout(SETTINGS_REMOTE_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("API error: {}", resp.status()));
    }

    let api_resp: ApiSettingsResponse = resp.json().await.map_err(|e| format!("Parse: {e}"))?;
    let settings: UserSettings = serde_json::from_value(api_resp.settings).unwrap_or_default();

    install_fetched_settings(&settings, scope, observed_write_generation)?;
    Ok(settings)
}

async fn push_settings_in_scope(
    token: &str,
    settings: &UserSettings,
    scope: &CacheScope,
    accept_offline_local_write: bool,
) -> Result<SettingsPersistence, String> {
    ensure_scope_current(scope)?;
    let base = crate::auth::api_base_url()?;
    let client = settings_client(&base)?;

    let body = serde_json::json!({ "settings": settings });
    let resp = client
        .put(format!("{base}/api/settings"))
        .header("Authorization", format!("Bearer {token}"))
        .json(&body)
        .timeout(SETTINGS_REMOTE_TIMEOUT)
        .send()
        .await;

    match resp {
        Ok(r) if r.status().is_success() => {
            let api_resp: ApiSettingsResponse =
                r.json().await.map_err(|e| format!("Parse: {e}"))?;
            let saved: UserSettings = serde_json::from_value(api_resp.settings).unwrap_or_default();
            if !save_cache_for_scope(&saved, scope)? {
                return Err("Settings account changed while update was in flight".into());
            }
            clear_dirty_for_scope(scope);
            Ok(SettingsPersistence::synced(saved))
        }
        Ok(r) => Err(format!("API error: {}", r.status())),
        Err(error) => {
            if !save_dirty_cache_for_scope(settings, scope)? {
                return Err("Settings account changed while update was in flight".into());
            }
            if accept_offline_local_write {
                Ok(SettingsPersistence::queued(settings.clone()))
            } else {
                Err(format!("Network error: {error}"))
            }
        }
    }
}

pub async fn push_settings_for_owner(
    token: &str,
    user_id: &str,
    settings: &UserSettings,
) -> Result<SettingsPersistence, String> {
    let scope = cache_scope_for_owner(user_id);
    push_settings_in_scope(token, settings, &scope, true).await
}

async fn patch_settings_in_scope(
    token: &str,
    partial: serde_json::Value,
    scope: &CacheScope,
) -> Result<UserSettings, String> {
    ensure_scope_current(scope)?;
    let base = crate::auth::api_base_url()?;
    let client = settings_client(&base)?;

    let body = serde_json::json!({ "settings": partial });
    let resp = client
        .patch(format!("{base}/api/settings"))
        .header("Authorization", format!("Bearer {token}"))
        .json(&body)
        .timeout(SETTINGS_REMOTE_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("API error: {}", resp.status()));
    }

    let api_resp: ApiSettingsResponse = resp.json().await.map_err(|e| format!("Parse: {e}"))?;
    let settings: UserSettings = serde_json::from_value(api_resp.settings).unwrap_or_default();

    if !save_cache_for_scope(&settings, scope)? {
        return Err("Settings account changed while update was in flight".into());
    }
    clear_dirty_for_scope(scope);
    Ok(settings)
}

pub async fn patch_settings_for_owner(
    token: &str,
    user_id: &str,
    partial: serde_json::Value,
) -> Result<UserSettings, String> {
    let scope = cache_scope_for_owner(user_id);
    patch_settings_in_scope(token, partial, &scope).await
}

async fn delete_settings_in_scope(token: &str, scope: &CacheScope) -> Result<UserSettings, String> {
    ensure_scope_current(scope)?;
    let base = crate::auth::api_base_url()?;
    let client = settings_client(&base)?;

    let resp = client
        .delete(format!("{base}/api/settings"))
        .header("Authorization", format!("Bearer {token}"))
        .timeout(SETTINGS_REMOTE_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("API error: {}", resp.status()));
    }

    let defaults = UserSettings::default();
    if !save_cache_for_scope(&defaults, scope)? {
        return Err("Settings account changed while reset was in flight".into());
    }
    clear_dirty_for_scope(scope);
    Ok(defaults)
}

pub async fn delete_settings_for_owner(token: &str, user_id: &str) -> Result<UserSettings, String> {
    let scope = cache_scope_for_owner(user_id);
    delete_settings_in_scope(token, &scope).await
}

#[derive(Default)]
struct SyncFlight {
    result: Mutex<Option<Result<UserSettings, String>>>,
    notify: Notify,
}

impl SyncFlight {
    fn result_snapshot(&self) -> Result<Option<Result<UserSettings, String>>, String> {
        let guard = match self.result.lock() {
            Ok(guard) => guard,
            Err(_) => return Err("settings sync result lock poisoned".to_string()),
        };
        let ready = guard.clone();
        drop(guard);
        Ok(ready)
    }

    async fn wait(&self) -> Result<UserSettings, String> {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let ready = self.result_snapshot()?;
            if let Some(result) = ready {
                return result;
            }
            notified.await;
        }
    }
}

type TokenKey = [u8; 32];
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SyncKey {
    token: TokenKey,
    scope: CacheScope,
}

static SYNC_FLIGHTS: LazyLock<Mutex<HashMap<SyncKey, (u64, Arc<SyncFlight>)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_SYNC_FLIGHT_ID: AtomicU64 = AtomicU64::new(1);

fn token_key(token: &str) -> TokenKey {
    Sha256::digest(token.as_bytes()).into()
}

async fn sync_settings_once(token: &str, scope: CacheScope) -> Result<UserSettings, String> {
    let (write_generation, dirty_snapshot) = load_dirty_cache_for_scope(&scope)?;

    let server_settings = fetch_settings_in_scope(token, &scope, write_generation).await?;

    let (_, post_fetch_dirty) = load_dirty_cache_for_scope(&scope)?;

    if let Some(local) = post_fetch_dirty.or(dirty_snapshot) {
        match push_settings_in_scope(token, &local, &scope, false).await {
            Ok(pushed) => return Ok(pushed.settings),
            Err(error) => {
                if !save_dirty_cache_for_scope(&local, &scope)? {
                    return Err("Settings account changed while sync was in flight".into());
                }
                return Err(format!("Flush dirty settings failed: {error}"));
            }
        }
    }

    Ok(server_settings)
}

async fn sync_settings_in_scope(token: &str, scope: CacheScope) -> Result<UserSettings, String> {
    ensure_scope_current(&scope)?;
    let key = SyncKey {
        token: token_key(token),
        scope,
    };
    let (flight_id, flight, created) = {
        let mut flights = SYNC_FLIGHTS
            .lock()
            .map_err(|_| "settings sync lock poisoned".to_string())?;
        if let Some((id, flight)) = flights.get(&key) {
            (*id, Arc::clone(flight), false)
        } else {
            let id = NEXT_SYNC_FLIGHT_ID.fetch_add(1, Ordering::Relaxed);
            let flight = Arc::new(SyncFlight::default());
            flights.insert(key.clone(), (id, Arc::clone(&flight)));
            (id, flight, true)
        }
    };

    if created {
        let owned_token = token.to_owned();
        let owned_flight = Arc::clone(&flight);
        let owned_scope = key.scope.clone();
        tauri::async_runtime::spawn(async move {
            let result = sync_settings_once(&owned_token, owned_scope).await;
            if let Ok(mut slot) = owned_flight.result.lock() {
                *slot = Some(result);
            }
            owned_flight.notify.notify_waiters();
            if let Ok(mut flights) = SYNC_FLIGHTS.lock() {
                if flights.get(&key).is_some_and(|(id, _)| *id == flight_id) {
                    flights.remove(&key);
                }
            }
        });
    }

    flight.wait().await
}

pub async fn sync_settings(token: &str) -> Result<UserSettings, String> {
    sync_settings_in_scope(token, cache_scope()).await
}

pub async fn sync_settings_for_owner(token: &str, user_id: &str) -> Result<UserSettings, String> {
    sync_settings_in_scope(token, cache_scope_for_owner(user_id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serial_test::serial;

    #[test]
    fn default_settings_have_expected_values() {
        let s = UserSettings::default();
        assert_eq!(s.appearance.theme, "default");
        assert_eq!(s.appearance.typography_mode, "simple");
        assert_eq!(s.appearance.interface_font_size, 16.0);
        assert_eq!(s.appearance.conversation_font_size, 14.0);
        assert_eq!(s.appearance.code_font_size, Some(13.0));
        assert_eq!(s.appearance.terminal_font_size, 13.0);
        assert_eq!(s.terminal.scrollback_limit, 10_000);
        assert_eq!(s.terminal.cursor_style, "bar");
        assert_eq!(s.git.default_base_branch, "main");
        assert!(s.notifications.sound_enabled);
        assert!(s.notifications.desktop_enabled);
        assert!(!s.file_tree.show_hidden_files);
    }

    #[test]
    fn deserialize_partial_json_fills_defaults() {
        let json = r#"{"appearance": {"theme": "dark"}}"#;
        let s: UserSettings = serde_json::from_str(json).unwrap();
        assert_eq!(s.appearance.theme, "dark");
        assert_eq!(s.appearance.typography_mode, "simple");
        assert_eq!(s.appearance.interface_font_size, 16.0);
        assert_eq!(s.appearance.conversation_font_size, 14.0);
        assert!(s.appearance.code_font_size.is_none());
        assert_eq!(s.appearance.terminal_font_size, 13.0);
        assert_eq!(s.terminal.scrollback_limit, 10_000);
        assert_eq!(s.git.default_base_branch, "main");
    }

    #[test]
    fn deserialize_empty_json_gives_defaults() {
        let s: UserSettings = serde_json::from_str("{}").unwrap();
        let mut expected = UserSettings::default();
        expected.agent_chat.checkpoints_enabled = false;
        assert_eq!(s, expected);
    }

    #[test]
    #[serial]
    fn cache_save_load_roundtrip() {
        clear_cache();

        let mut s = UserSettings::default();
        s.appearance.theme = "dark".into();
        s.notifications.sound_enabled = false;

        save_cache(&s).unwrap();
        let loaded = load_cache().unwrap();
        assert_eq!(s, loaded);

        clear_cache();
        assert!(load_cache().is_none());
    }

    #[test]
    #[serial]
    fn checkpoint_flag_cache_tracks_settings_writes_and_clear() {
        clear_cache();
        assert!(agent_chat_checkpoints_enabled());

        let mut settings = UserSettings::default();
        settings.agent_chat.checkpoints_enabled = true;
        save_cache(&settings).unwrap();
        assert!(agent_chat_checkpoints_enabled());

        settings.agent_chat.checkpoints_enabled = false;
        save_cache(&settings).unwrap();
        assert!(!agent_chat_checkpoints_enabled());

        settings.agent_chat.checkpoints_enabled = true;
        save_cache(&settings).unwrap();
        clear_cache();
        assert!(agent_chat_checkpoints_enabled());
    }

    #[test]
    #[serial]
    fn dirty_flag_toggles_and_clear_cache_resets_it() {
        clear_cache();
        assert!(!is_dirty());
        set_dirty(true);
        assert!(is_dirty());
        set_dirty(false);
        assert!(!is_dirty());
        set_dirty(true);
        clear_cache();
        assert!(!is_dirty());
    }

    #[test]
    #[serial]
    fn all_fields_roundtrip_through_serde() {
        clear_cache();
        let s = UserSettings {
            appearance: AppearanceSettings {
                theme: "dark".into(),
                custom_themes: Vec::new(),
                shell_font: Some("Fira Code".into()),
                typography_mode: "advanced".into(),
                interface_font_family: Some("Atkinson Hyperlegible".into()),
                interface_font_size: 17.0,
                conversation_font_family: Some("Source Sans 3".into()),
                conversation_font_size: 15.0,
                code_font_family: Some("Iosevka".into()),
                code_font_size: Some(14.0),
                terminal_font_family: Some("Berkeley Mono".into()),
                terminal_font_size: 18.5,
                show_resource_monitor: false,
                backdrop: "none".into(),
            },
            editor: EditorSettings {
                default_ide: Some("cursor".into()),
            },
            terminal: TerminalSettings {
                scrollback_limit: 2000,
                cursor_style: "underline".into(),
            },
            git: GitSettings {
                default_base_branch: "develop".into(),
            },
            source_control: SourceControlSettings {
                custom_hosts: HashMap::from([("git.acme.internal".into(), "gitlab".into())]),
                open_pr_links_in_browser: false,
            },
            keyboard: KeyboardSettings {
                shortcuts: {
                    let mut m = HashMap::new();
                    m.insert("ctrl+s".into(), "save".into());
                    m.insert("ctrl+p".into(), "palette".into());
                    m
                },
            },
            notifications: NotificationSettings {
                sound_enabled: false,
                desktop_enabled: false,
            },
            file_tree: FileTreeSettings {
                show_hidden_files: true,
            },
            session_restore: SessionRestoreSettings {
                enabled: false,
                scrollback_lines: 5000,
                max_total_mb: 50,
            },
            agent_chat: AgentChatSettings {
                checkpoints_enabled: true,
                background_browser_desktop_viewport: false,
            },
            browser: BrowserSettings {
                default_viewport: Some("2560x1440".into()),
            },
        };

        let json = serde_json::to_string(&s).unwrap();
        let back: UserSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(back, s);
    }

    #[test]
    fn legacy_blobs_fill_newer_sections_with_defaults() {
        let parse = |json: &str| serde_json::from_str::<UserSettings>(json).unwrap();
        let legacy = parse(r#"{"appearance":{"theme":"dark"}}"#);
        assert_eq!(legacy.browser.default_viewport, None);
        assert!(legacy.source_control.custom_hosts.is_empty());
        assert!(!legacy.agent_chat.checkpoints_enabled);
        assert!(legacy.agent_chat.background_browser_desktop_viewport);
        assert_eq!(legacy.appearance.backdrop, "titan");

        assert_eq!(
            parse(r#"{"browser":{"default_viewport":"1920x1080"}}"#).browser.default_viewport.as_deref(),
            Some("1920x1080")
        );
        assert_eq!(
            parse(r#"{"source_control":{"custom_hosts":{"git.acme.internal":"gitlab"}}}"#)
                .source_control
                .custom_hosts
                .get("git.acme.internal"),
            Some(&"gitlab".to_string())
        );
        let chat = parse(r#"{"agent_chat":{"checkpoints_enabled":true}}"#).agent_chat;
        assert!(chat.checkpoints_enabled && chat.background_browser_desktop_viewport);
        let explicit_off = parse(
            r#"{"agent_chat":{"checkpoints_enabled":true,"background_browser_desktop_viewport":false}}"#,
        );
        assert!(!explicit_off.agent_chat.background_browser_desktop_viewport);
        assert_eq!(parse(r#"{"appearance":{"theme":"ocean","backdrop":"none"}}"#).appearance.backdrop, "none");
    }

    #[test]
    #[serial]
    fn new_install_defaults_to_checkpoints_on_and_keeps_stored_values() {
        assert!(UserSettings::default().agent_chat.checkpoints_enabled);
        for stored in [
            r#"{"appearance":{"theme":"dark"}}"#,
            r#"{"agent_chat":{}}"#,
            r#"{"agent_chat":{"checkpoints_enabled":false}}"#,
        ] {
            let parsed: UserSettings = serde_json::from_str(stored).unwrap();
            assert!(!parsed.agent_chat.checkpoints_enabled);
            assert!(parsed.agent_chat.background_browser_desktop_viewport);
        }
    }

    #[test]
    #[serial]
    fn clear_cache_prevents_cross_user_leakage() {
        clear_cache();
        let mut user_a = UserSettings::default();
        user_a.appearance.theme = "dark".into();
        user_a.appearance.terminal_font_size = 20.0;
        user_a.notifications.sound_enabled = false;
        save_cache(&user_a).unwrap();
        set_dirty(true);

        let loaded = load_cache().unwrap();
        assert_eq!(loaded.appearance.terminal_font_size, 20.0);

        clear_cache();

        let user_b_settings = load_cache().unwrap_or_default();
        assert_eq!(user_b_settings.appearance.theme, "default");
        assert_eq!(user_b_settings.appearance.terminal_font_size, 13.0);
        assert!(user_b_settings.notifications.sound_enabled);
        assert!(!is_dirty());
    }

    #[test]
    #[serial]
    fn scoped_cache_rejects_another_accounts_settings() {
        clear_cache();
        set_cache_owner(Some("user-a"));
        let mut user_a = UserSettings::default();
        user_a.appearance.theme = "user-a-secret-theme".into();
        save_cache(&user_a).unwrap();
        assert_eq!(
            load_cache().unwrap().appearance.theme,
            "user-a-secret-theme"
        );

        set_cache_owner(Some("user-b"));
        assert!(load_cache().is_none());

        set_cache_owner(None);
        clear_cache();
    }

    #[test]
    #[serial]
    fn legacy_cache_is_claimed_by_a_concrete_identity_on_sign_in() {
        clear_cache();
        set_cache_owner(None);
        let mut legacy = UserSettings::default();
        legacy.appearance.theme = "legacy-private-theme".into();
        std::fs::create_dir_all(cache_dir()).unwrap();
        std::fs::write(cache_file_path(), serde_json::to_string(&legacy).unwrap()).unwrap();

        assert_eq!(
            load_cache().unwrap().appearance.theme,
            "legacy-private-theme"
        );
        assert!(
            serde_json::from_str::<ScopedSettingsCache>(
                &std::fs::read_to_string(cache_file_path()).unwrap()
            )
            .is_err(),
            "reading under the unowned scope must not rewrite the legacy file"
        );

        // A cached authenticated identity claims and rewrites it exactly once.
        set_cache_owner(Some("cached-user"));
        assert_eq!(
            load_cache().unwrap().appearance.theme,
            "legacy-private-theme"
        );
        let envelope: ScopedSettingsCache =
            serde_json::from_str(&std::fs::read_to_string(cache_file_path()).unwrap()).unwrap();
        assert_eq!(envelope.user_id.as_deref(), Some("cached-user"));

        set_cache_owner(None);
        assert!(load_cache().is_none());
        clear_cache();
    }

    fn write_legacy_cache(settings: &UserSettings) {
        std::fs::create_dir_all(cache_dir()).unwrap();
        std::fs::write(cache_file_path(), serde_json::to_string(settings).unwrap()).unwrap();
    }

    fn customized_legacy_settings() -> UserSettings {
        let mut legacy = UserSettings::default();
        legacy.appearance.theme = "legacy-theme".into();
        legacy.terminal.scrollback_limit = 4_321;
        legacy
            .keyboard
            .shortcuts
            .insert("ctrl+k".into(), "palette".into());
        legacy
            .source_control
            .custom_hosts
            .insert("git.acme.internal".into(), "gitlab".into());
        legacy.session_restore.max_total_mb = 42;
        legacy
    }

    #[test]
    #[serial]
    fn legacy_unscoped_cache_is_readable_when_signed_out() {
        clear_cache();
        set_cache_owner(None);
        let legacy = customized_legacy_settings();
        write_legacy_cache(&legacy);

        assert_eq!(load_cache(), Some(legacy.clone()));
        assert_eq!(
            settings_from_cache_data(&serde_json::to_string(&legacy).unwrap(), &None),
            Some(legacy)
        );
        clear_cache();
    }

    #[test]
    #[serial]
    fn legacy_unscoped_cache_is_not_readable_by_a_concrete_owner_without_claiming() {
        let legacy = customized_legacy_settings();
        let data = serde_json::to_string(&legacy).unwrap();
        assert_eq!(
            settings_from_cache_data(&data, &Some("user-a".into())),
            None
        );
    }

    /// The security property is unchanged: a cache scoped to one account is
    /// invisible to the unowned scope and to every other account.
    #[test]
    #[serial]
    fn scoped_cache_is_invisible_outside_its_owner() {
        clear_cache();
        set_cache_owner(Some("a"));
        let mut user_a = UserSettings::default();
        user_a.appearance.theme = "user-a-secret-theme".into();
        save_cache(&user_a).unwrap();
        let data = std::fs::read_to_string(cache_file_path()).unwrap();

        assert_eq!(
            settings_from_cache_data(&data, &Some("a".into())),
            Some(user_a)
        );
        assert_eq!(settings_from_cache_data(&data, &None), None);
        assert_eq!(settings_from_cache_data(&data, &Some("b".into())), None);

        set_cache_owner(None);
        assert!(load_cache().is_none());
        set_cache_owner(Some("b"));
        assert!(load_cache().is_none());

        set_cache_owner(None);
        clear_cache();
    }

    #[test]
    fn envelope_shaped_data_is_never_read_as_legacy() {
        assert_eq!(
            parse_legacy_cache_data(r#"{"user_id":"a","settings":{"appearance":{"theme":"x"}}}"#),
            None
        );
        assert_eq!(
            parse_legacy_cache_data(r#"{"user_id":"a","settings":"corrupt"}"#),
            None
        );
        assert_eq!(parse_legacy_cache_data(r#"{"user_id":"a"}"#), None);
        assert_eq!(parse_legacy_cache_data(r#"{"settings":{}}"#), None);
        assert_eq!(parse_legacy_cache_data("[]"), None);
        assert_eq!(parse_legacy_cache_data("not json"), None);
        assert_eq!(
            settings_from_cache_data(r#"{"user_id":"a","settings":"corrupt"}"#, &None),
            None
        );
        assert_eq!(
            parse_legacy_cache_data(r#"{"appearance":{"theme":"legacy"}}"#)
                .map(|s| s.appearance.theme),
            Some("legacy".into())
        );
    }

    #[test]
    #[serial]
    fn signed_out_write_over_legacy_cache_preserves_legacy_values() {
        clear_cache();
        set_cache_owner(None);
        let legacy = customized_legacy_settings();
        write_legacy_cache(&legacy);

        let mut merged = load_cache().unwrap_or_default();
        merged.appearance.theme = "edited-theme".into();
        save_cache_dirty(&merged).unwrap();

        let envelope: ScopedSettingsCache =
            serde_json::from_str(&std::fs::read_to_string(cache_file_path()).unwrap()).unwrap();
        assert_eq!(envelope.user_id, None);
        let loaded = load_cache().unwrap();
        assert_eq!(loaded.appearance.theme, "edited-theme");
        assert_eq!(loaded.terminal.scrollback_limit, 4_321);
        assert_eq!(
            loaded.keyboard.shortcuts.get("ctrl+k").map(String::as_str),
            Some("palette")
        );
        assert_eq!(
            loaded.source_control.custom_hosts.get("git.acme.internal"),
            Some(&"gitlab".to_string())
        );
        assert_eq!(loaded.session_restore.max_total_mb, 42);
        assert!(is_dirty());

        set_cache_owner(Some("later-user"));
        let (_, dirty) = load_dirty_cache_for_scope(&cache_scope()).unwrap();
        assert_eq!(
            dirty.map(|s| s.appearance.theme),
            Some("edited-theme".into())
        );

        set_cache_owner(None);
        clear_cache();
    }

    #[test]
    #[serial]
    fn stale_network_scope_cannot_commit_into_the_next_account() {
        clear_cache();
        set_cache_owner(Some("user-a"));
        let user_a_request = cache_scope();

        set_cache_owner(Some("user-b"));
        let mut stale = UserSettings::default();
        stale.appearance.theme = "user-a-private-theme".into();
        assert!(!save_cache_for_scope(&stale, &user_a_request).unwrap());
        assert!(load_cache().is_none());

        set_cache_owner(None);
        clear_cache();
    }

    #[tokio::test]
    #[serial]
    async fn token_owner_mismatch_is_rejected_before_the_settings_get() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();
        set_cache_owner(Some("user-b"));

        let fetch_mock = server
            .mock("GET", "/api/settings")
            .expect(0)
            .create_async()
            .await;

        let result = sync_settings_for_owner("user-a-token", "user-a").await;
        assert!(result.is_err());
        fetch_mock.assert_async().await;
        assert!(load_cache().is_none());

        set_cache_owner(None);
        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    fn mock_api_response(settings: &UserSettings) -> String {
        let val = serde_json::to_value(settings).unwrap();
        serde_json::json!({ "settings": val, "updatedAt": null }).to_string()
    }

    #[tokio::test]
    #[serial]
    async fn push_persistence_reports_online_success() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        set_cache_owner(None);
        clear_cache();
        let mut settings = UserSettings::default();
        settings.appearance.theme = "online-edit".into();
        let push = server
            .mock("PUT", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&settings))
            .create_async()
            .await;

        let result = push_settings_in_scope("token", &settings, &cache_scope(), true)
            .await
            .unwrap();
        assert_eq!(result.settings, settings);
        assert!(result.synced);
        assert!(!is_dirty());
        push.assert_async().await;
        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn push_persistence_reports_offline_queue_until_reconciliation() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let unavailable = listener.local_addr().unwrap();
        drop(listener);
        std::env::set_var("CODEMUX_API_URL", format!("http://{unavailable}"));
        set_cache_owner(None);
        clear_cache();
        let mut settings = UserSettings::default();
        settings.appearance.theme = "offline-edit".into();

        let result = push_settings_in_scope("token", &settings, &cache_scope(), true)
            .await
            .unwrap();
        assert_eq!(result.settings, settings);
        assert!(!result.synced);
        assert_eq!(load_cache(), Some(settings.clone()));
        assert!(is_dirty());

        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        let fetch = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&UserSettings::default()))
            .create_async()
            .await;
        let push = server
            .mock("PUT", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&settings))
            .create_async()
            .await;
        assert_eq!(sync_settings("token").await.unwrap(), settings);
        assert!(!is_dirty());
        fetch.assert_async().await;
        push.assert_async().await;
        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sync_flushes_dirty_after_fetch() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        let mut local = UserSettings::default();
        local.appearance.theme = "dark".into();
        save_cache(&local).unwrap();
        set_dirty(true);

        let server_defaults = UserSettings::default();
        let fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&server_defaults))
            .create_async()
            .await;

        let push_mock = server
            .mock("PUT", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&local))
            .create_async()
            .await;

        let result = sync_settings("test-token").await.unwrap();

        fetch_mock.assert_async().await;
        push_mock.assert_async().await;
        assert_eq!(result.appearance.theme, "dark");
        assert!(!is_dirty());

        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sync_no_flush_when_clean() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        let server_settings = UserSettings::default();
        let fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&server_settings))
            .create_async()
            .await;

        let push_mock = server
            .mock("PUT", "/api/settings")
            .expect(0)
            .create_async()
            .await;

        let result = sync_settings("test-token").await.unwrap();

        fetch_mock.assert_async().await;
        push_mock.assert_async().await;
        assert_eq!(result, server_settings);
        assert!(!is_dirty());

        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sync_flush_failure_leaves_dirty() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        let mut local = UserSettings::default();
        local.appearance.theme = "dark".into();
        save_cache(&local).unwrap();
        set_dirty(true);

        let server_defaults = UserSettings::default();
        let _fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&server_defaults))
            .create_async()
            .await;

        let _push_mock = server
            .mock("PUT", "/api/settings")
            .with_status(500)
            .with_body("Internal Server Error")
            .create_async()
            .await;

        let result = sync_settings("test-token").await;
        assert!(result.is_err());
        assert_eq!(load_cache().unwrap().appearance.theme, "dark");
        assert!(is_dirty());

        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sync_fetch_failure_skips_flush() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        let mut local = UserSettings::default();
        local.appearance.theme = "dark".into();
        save_cache(&local).unwrap();
        set_dirty(true);

        let _fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(503)
            .with_body("Service Unavailable")
            .create_async()
            .await;

        let push_mock = server
            .mock("PUT", "/api/settings")
            .expect(0)
            .create_async()
            .await;

        let result = sync_settings("test-token").await;
        assert!(result.is_err());
        push_mock.assert_async().await;

        assert!(is_dirty());

        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sync_fetch_before_flush_ordering() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        let mut local = UserSettings::default();
        local.appearance.theme = "dark".into();
        save_cache(&local).unwrap();
        set_dirty(true);

        let server_defaults = UserSettings::default();

        let fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&server_defaults))
            .expect(1)
            .create_async()
            .await;

        let push_mock = server
            .mock("PUT", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&local))
            .expect(1)
            .create_async()
            .await;

        let _ = sync_settings("test-token").await.unwrap();

        // Both endpoints hit exactly once — proves fetch-then-flush ordering
        fetch_mock.assert_async().await;
        push_mock.assert_async().await;

        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sync_concurrent_calls_only_flush_once() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        let mut local = UserSettings::default();
        local.appearance.theme = "dark".into();
        save_cache(&local).unwrap();
        set_dirty(true);

        let server_defaults = UserSettings::default();

        let fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&server_defaults))
            .expect(1)
            .create_async()
            .await;

        let push_mock = server
            .mock("PUT", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&local))
            .expect(1)
            .create_async()
            .await;

        let (r1, r2) = tokio::join!(sync_settings("test-token"), sync_settings("test-token"),);
        assert!(r1.is_ok());
        assert!(r2.is_ok());

        fetch_mock.assert_async().await;
        push_mock.assert_async().await;

        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sync_adopts_and_pushes_signed_out_dirty_edits_on_first_sign_in() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        set_cache_owner(None);
        let mut local = UserSettings::default();
        local.appearance.theme = "pre-account-theme".into();
        local
            .keyboard
            .shortcuts
            .insert("ctrl+k".into(), "palette".into());
        save_cache(&local).unwrap();
        set_dirty(true);

        set_cache_owner(Some("new-user"));

        let fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&UserSettings::default()))
            .expect(1)
            .create_async()
            .await;

        let push_mock = server
            .mock("PUT", "/api/settings")
            .match_body(mockito::Matcher::PartialJsonString(
                r#"{"settings":{"appearance":{"theme":"pre-account-theme"},"keyboard":{"shortcuts":{"ctrl+k":"palette"}}}}"#
                    .into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&local))
            .expect(1)
            .create_async()
            .await;

        let result = sync_settings_for_owner("test-token", "new-user")
            .await
            .unwrap();

        fetch_mock.assert_async().await;
        push_mock.assert_async().await;
        assert_eq!(result.appearance.theme, "pre-account-theme");
        assert_eq!(
            result.keyboard.shortcuts.get("ctrl+k").map(String::as_str),
            Some("palette")
        );
        assert_eq!(load_cache().unwrap().appearance.theme, "pre-account-theme");
        assert!(!is_dirty());

        set_cache_owner(None);
        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sync_server_wins_over_clean_unscoped_cache_on_sign_in() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        set_cache_owner(None);
        let mut local = UserSettings::default();
        local.appearance.theme = "stale-local-theme".into();
        save_cache(&local).unwrap();

        set_cache_owner(Some("new-user"));

        let mut server_settings = UserSettings::default();
        server_settings.appearance.theme = "server-theme".into();
        let fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&server_settings))
            .expect(1)
            .create_async()
            .await;
        let push_mock = server
            .mock("PUT", "/api/settings")
            .expect(0)
            .create_async()
            .await;

        let result = sync_settings_for_owner("test-token", "new-user")
            .await
            .unwrap();

        fetch_mock.assert_async().await;
        push_mock.assert_async().await;
        assert_eq!(result.appearance.theme, "server-theme");
        assert_eq!(load_cache().unwrap().appearance.theme, "server-theme");
        assert!(!is_dirty());

        set_cache_owner(None);
        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[tokio::test]
    #[serial]
    async fn sign_in_flush_failure_keeps_signed_out_edits_dirty() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();

        set_cache_owner(None);
        let mut local = UserSettings::default();
        local.appearance.theme = "pre-account-theme".into();
        save_cache(&local).unwrap();
        set_dirty(true);

        set_cache_owner(Some("new-user"));

        let _fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&UserSettings::default()))
            .create_async()
            .await;
        let _push_mock = server
            .mock("PUT", "/api/settings")
            .with_status(500)
            .with_body("Internal Server Error")
            .create_async()
            .await;

        let result = sync_settings_for_owner("test-token", "new-user").await;
        assert!(result.is_err());
        assert_eq!(load_cache().unwrap().appearance.theme, "pre-account-theme");
        assert!(is_dirty());

        set_cache_owner(None);
        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }

    #[test]
    #[serial]
    fn fetch_install_stands_down_for_an_edit_committed_after_capture() {
        clear_cache();
        set_cache_owner(Some("race-user"));
        clear_cache();
        let scope = cache_scope();
        let (observed, dirty) = load_dirty_cache_for_scope(&scope).unwrap();
        assert!(dirty.is_none());

        let mut edit = UserSettings::default();
        edit.appearance.theme = "raced-edit-theme".into();
        save_cache_dirty(&edit).unwrap();

        let mut server_settings = UserSettings::default();
        server_settings.appearance.theme = "server-theme".into();
        assert!(!install_fetched_settings(&server_settings, &scope, observed).unwrap());
        assert_eq!(load_cache().unwrap().appearance.theme, "raced-edit-theme");
        assert!(is_dirty(), "the raced edit must stay queued for a push");

        let (observed, dirty) = load_dirty_cache_for_scope(&scope).unwrap();
        assert_eq!(dirty.unwrap().appearance.theme, "raced-edit-theme");
        assert!(install_fetched_settings(&server_settings, &scope, observed).unwrap());
        assert_eq!(load_cache().unwrap().appearance.theme, "server-theme");
        assert!(!is_dirty());

        set_cache_owner(None);
        clear_cache();
    }

    #[tokio::test]
    #[serial]
    async fn sync_pushes_an_edit_committed_while_the_fetch_was_in_flight() {
        let mut server = mockito::Server::new_async().await;
        std::env::set_var("CODEMUX_API_URL", server.url());
        clear_cache();
        set_cache_owner(Some("race-user"));
        clear_cache();

        let mut edit = UserSettings::default();
        edit.appearance.theme = "raced-edit-theme".into();

        let edit_during_get = edit.clone();
        let fetch_mock = server
            .mock("GET", "/api/settings")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body_from_request(move |_| {
                save_cache_dirty(&edit_during_get).unwrap();
                mock_api_response(&UserSettings::default()).into_bytes()
            })
            .expect(1)
            .create_async()
            .await;

        let push_mock = server
            .mock("PUT", "/api/settings")
            .match_body(mockito::Matcher::PartialJsonString(
                r#"{"settings":{"appearance":{"theme":"raced-edit-theme"}}}"#.into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(mock_api_response(&edit))
            .expect(1)
            .create_async()
            .await;

        let result = sync_settings_for_owner("test-token", "race-user")
            .await
            .unwrap();

        fetch_mock.assert_async().await;
        push_mock.assert_async().await;
        assert_eq!(result.appearance.theme, "raced-edit-theme");
        assert_eq!(load_cache().unwrap().appearance.theme, "raced-edit-theme");
        assert!(!is_dirty(), "the push flushed the edit, nothing is pending");

        set_cache_owner(None);
        clear_cache();
        std::env::remove_var("CODEMUX_API_URL");
    }
}
