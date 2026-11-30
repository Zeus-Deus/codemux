use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime};

use tauri::Manager;

use crate::commands::SyncStatus;
use crate::database::DatabaseStore;

// fs is used by machine_id() and token_file_path() (migration support)
use std::fs;

use aes_gcm::aead::{Aead, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Nonce};
use rand::RngCore;
use sha2::{Digest, Sha256};
use tauri::Emitter;

// ── Submodules ───────────────────────────────────────────────────

pub mod api;
/// Headless sign-in/out for the `codemux` CLI (`login` / `logout` /
/// `whoami`). Lives beside the storage helpers it drives so the CLI and
/// the GUI's Tauri commands persist the identical auth record.
pub mod cli_login;
pub mod derivation;

// Re-export the zero-knowledge auth derivation + API client at the
// module root so command handlers can write
// `crate::auth::{derive_auth_secret, login_email_api}` alongside the
// other auth helpers. API client helpers are `pub(crate)` — they're
// only meant for use inside this crate's Tauri commands and
// intentionally don't leak to consumers linking against codemux_lib.
pub(crate) use api::{login_email_api, signup_email_api, AuthApiError};
pub use derivation::{derive_auth_secret, derive_login_credentials, AuthSecret, EncryptionKey};

// ── Types ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthUser {
    pub id: String,
    pub email: String,
    pub name: Option<String>,
    pub image: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthResponse {
    pub user: AuthUser,
    pub token: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthStatePayload {
    pub authenticated: bool,
    pub user: Option<AuthUser>,
    #[serde(rename = "storageError", skip_serializing_if = "Option::is_none")]
    pub storage_error: Option<String>,
    #[serde(rename = "pendingVerification", skip_serializing_if = "Option::is_none")]
    pub pending_verification: Option<bool>,
}

/// What the API returns from /desktop/verify
#[derive(Debug, Deserialize)]
struct VerifyResponse {
    user: ApiUser,
    #[allow(dead_code)]
    session: ApiSession,
}

#[derive(Debug, Deserialize)]
struct ApiUser {
    id: String,
    name: Option<String>,
    email: String,
    image: Option<String>,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
struct ApiSession {
    #[serde(rename = "expiresAt")]
    expires_at: String,
}

/// Stored on disk (encrypted)
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct StoredAuth {
    pub(crate) token: String,
    pub(crate) expires_at: String,
    #[serde(default)]
    pub(crate) user: Option<AuthUser>,
    /// `"email"` or `"github"`. Persisted so a cold start can
    /// restore which signin path produced this session — the
    /// Settings → Sync section needs it to choose between the
    /// SetupSyncPasswordForm (OAuth-only user, never set up sync)
    /// and the ProvidePasswordForm (had sync, local key lost).
    /// Field is `Option` for backward compat with auth tokens
    /// written before this field existed; `#[serde(default)]`
    /// means a missing field deserializes to `None`.
    #[serde(default)]
    pub(crate) auth_method: Option<String>,
}

/// One persisted session and the exact bytes needed to conditionally update it.
pub(crate) struct AuthRecord {
    encrypted: Vec<u8>,
    pub(crate) stored: StoredAuth,
}

impl AuthRecord {
    pub(crate) fn encrypted(&self) -> &[u8] {
        &self.encrypted
    }

    fn new(
        token: &str,
        expires_at: &str,
        user: Option<&AuthUser>,
        method: Option<&str>,
    ) -> Result<Self, String> {
        let stored = StoredAuth {
            token: token.to_string(),
            expires_at: expires_at.to_string(),
            user: user.cloned(),
            auth_method: method.map(str::to_owned),
        };
        let encrypted = encode_record(&stored)?;
        Ok(Self { encrypted, stored })
    }

    pub(crate) fn is_current(&self, db: &DatabaseStore) -> bool {
        db.load_auth_token().as_deref() == Some(self.encrypted.as_slice())
    }

    pub(crate) fn save_verified_user(
        self,
        db: &DatabaseStore,
        user: &AuthUser,
    ) -> Result<Option<Self>, String> {
        let stored = StoredAuth {
            user: Some(user.clone()),
            ..self.stored
        };
        let encrypted = encode_record(&stored)?;
        if !db.save_auth_token_if_current(&self.encrypted, &encrypted, Some(&user.id))? {
            return Ok(None);
        }
        Ok(Some(Self { encrypted, stored }))
    }
}

// ── Auth State (managed by Tauri) ────────────────────────────────

pub(crate) const SIGN_IN_SESSION_CHANGED: &str =
    "Authentication changed during sign-in. Try signing in again.";

struct OAuthLaunch {
    generation: u64,
    revision: i64,
}

pub struct AuthState {
    /// CSRF state tokens keyed to their creation time and launching session
    /// version. Uses `SystemTime`
    /// rather than `Instant` because on Windows `Instant` is backed by
    /// `QueryPerformanceCounter`, and `Instant::now() - Duration::from_secs(600)`
    /// panics with "overflow when subtracting duration from instant" during
    /// the first ~10 minutes after VM boot (observed on GitHub Actions
    /// windows-latest runners when cargo test runs quickly after job setup).
    /// `SystemTime` is wall-clock and Unix-epoch-based, so subtracting 600s
    /// from current time (~56 years past epoch) never underflows. Tradeoff:
    /// `SystemTime` is not monotonic, so NTP adjustments or manual clock
    /// changes could briefly skew CSRF token validity — acceptable for a
    /// 10-minute OAuth state token.
    csrf_states: Mutex<HashMap<String, (SystemTime, OAuthLaunch)>>,
    callback_port: Mutex<Option<u16>>,
    /// Tracks which signin path produced the current session —
    /// `"email"` after email/password, `"github"` after OAuth, or
    /// `None` after a cold-start `check_auth` (the path is not
    /// persisted on disk; the frontend infers from sync state).
    /// Cleared on `sign_out`. Mirrors Vexis's `AuthStatus.authMethod`
    /// which drives the Settings → Sync section's UI fork.
    auth_method: Mutex<Option<String>>,
    /// Serializes local session replacement against after-paint verification.
    /// A remote response may arrive after sign-out or another account signs
    /// in; its generation must then be unable to rewrite that newer session.
    session_generation: Mutex<u64>,
    #[cfg(test)]
    test_settings_cache_dir: Option<PathBuf>,
}

impl Default for AuthState {
    fn default() -> Self {
        Self {
            csrf_states: Mutex::new(HashMap::new()),
            callback_port: Mutex::new(None),
            auth_method: Mutex::new(None),
            session_generation: Mutex::new(0),
            #[cfg(test)]
            test_settings_cache_dir: None,
        }
    }
}

impl AuthState {
    #[cfg(test)]
    pub(crate) fn with_test_settings_cache_dir(dir: PathBuf) -> Self {
        Self {
            test_settings_cache_dir: Some(dir),
            ..Self::default()
        }
    }

    /// Generate a CSRF state token and store it with a timestamp.
    pub fn generate_csrf_state(&self, db: &DatabaseStore) -> Result<(String, bool), String> {
        let mut bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut bytes);
        let state = base64_url_encode(&bytes);

        // Pair the callback with the session that launched it. Holding the
        // generation guard until the CSRF record is installed closes the gap
        // where sign-out could otherwise happen between those two actions.
        let generation = self.session_generation.lock().unwrap();
        let cleaned_rejection = db.settle_rejected_auth_before_sign_in()?;
        let launch = OAuthLaunch {
            generation: *generation,
            revision: db.auth_session_revision()?,
        };
        let mut states = self.csrf_states.lock().unwrap();
        // Clean up expired entries (older than 10 minutes). See the
        // csrf_states field comment for why this uses SystemTime.
        let cutoff = SystemTime::now() - std::time::Duration::from_secs(600);
        states.retain(|_, (created_at, _)| *created_at > cutoff);
        states.insert(state.clone(), (SystemTime::now(), launch));

        Ok((state, cleaned_rejection))
    }

    /// Validate and consume a CSRF state token (one-time use).
    pub fn validate_csrf_state(&self, state: &str) -> bool {
        self.consume_csrf_state(state).is_some()
    }

    /// Consume an OAuth state token and recover the version observed at launch.
    fn consume_csrf_state(&self, state: &str) -> Option<OAuthLaunch> {
        let mut states = self.csrf_states.lock().unwrap();
        let cutoff = SystemTime::now() - std::time::Duration::from_secs(600);
        let (created_at, launch) = states.remove(state)?;
        (created_at > cutoff).then_some(launch)
    }

    fn install_oauth_callback(
        &self,
        db: &DatabaseStore,
        launch: OAuthLaunch,
        token: &str,
        expires_at: &str,
    ) -> Result<Option<(u64, AuthRecord)>, String> {
        self.replace_session_if_current(launch.generation, || {
            let record =
                save_auth_at_revision(db, launch.revision, token, expires_at, None, "github")?;
            if let Some(record) = &record {
                // Hide the previous account's settings pending identity verification.
                self.set_local_session(Some(&record.stored));
            }
            Ok(record)
        })
    }

    pub fn set_callback_port(&self, port: u16) {
        *self.callback_port.lock().unwrap() = Some(port);
    }

    pub fn take_callback_port(&self) -> Option<u16> {
        self.callback_port.lock().unwrap().take()
    }

    pub fn set_auth_method(&self, method: Option<&str>) {
        *self.auth_method.lock().unwrap() = method.map(|m| m.to_string());
    }

    pub fn auth_method(&self) -> Option<String> {
        self.auth_method.lock().unwrap().clone()
    }

    /// Read session-backed state and its generation atomically with respect to
    /// [`Self::replace_session`] and [`Self::commit_if_session_current`].
    pub fn session_snapshot<T>(&self, read: impl FnOnce() -> T) -> (u64, T) {
        let generation = self.session_generation.lock().unwrap();
        (*generation, read())
    }

    /// Commit a remote result only while the session that launched it remains
    /// current. The closure runs under the same guard used by sign-in/out.
    pub fn commit_if_session_current<T>(
        &self,
        expected_generation: u64,
        commit: impl FnOnce() -> T,
    ) -> Option<T> {
        let generation = self.session_generation.lock().unwrap();
        (*generation == expected_generation).then(commit)
    }

    /// Install or clear an account as one ordered local session replacement.
    pub fn replace_session<T>(&self, replace: impl FnOnce() -> T) -> T {
        self.replace_session_with_generation(replace).1
    }

    /// Install or clear an account and return the generation assigned to that
    /// replacement. Callers that launch follow-up remote work must carry this
    /// exact generation rather than taking a later snapshot: a sign-out can
    /// otherwise land in the gap and make stale work look current again.
    pub fn replace_session_with_generation<T>(&self, replace: impl FnOnce() -> T) -> (u64, T) {
        let mut generation = self.session_generation.lock().unwrap();
        *generation = generation.saturating_add(1);
        let assigned_generation = *generation;
        (assigned_generation, replace())
    }

    /// Advance the generation only once the local replacement has succeeded.
    pub(crate) fn try_replace_session<T>(
        &self,
        replace: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let mut generation = self.session_generation.lock().unwrap();
        let result = replace()?;
        *generation = generation.saturating_add(1);
        Ok(result)
    }

    /// Advance the generation only if the expected session was replaced.
    pub(crate) fn replace_session_if_current<T>(
        &self,
        expected_generation: u64,
        replace: impl FnOnce() -> Result<Option<T>, String>,
    ) -> Result<Option<(u64, T)>, String> {
        let mut generation = self.session_generation.lock().unwrap();
        if *generation != expected_generation {
            return Ok(None);
        }
        let Some(result) = replace()? else {
            return Ok(None);
        };
        *generation = generation.saturating_add(1);
        Ok(Some((*generation, result)))
    }

    pub(crate) fn clear_local_session(&self) {
        #[cfg(test)]
        if let Some(dir) = self.test_settings_cache_dir.as_deref() {
            crate::settings_sync::clear_cache_at(dir);
        } else {
            crate::settings_sync::clear_cache();
        }
        #[cfg(not(test))]
        crate::settings_sync::clear_cache();
        self.set_local_session(None);
    }

    pub(crate) fn cached_settings(&self) -> Option<crate::settings_sync::UserSettings> {
        #[cfg(test)]
        if let Some(dir) = self.test_settings_cache_dir.as_deref() {
            return crate::settings_sync::load_cache_at(dir);
        }
        crate::settings_sync::load_cache()
    }

    pub(crate) fn set_local_session(&self, stored: Option<&StoredAuth>) {
        #[cfg(test)]
        if self.test_settings_cache_dir.is_some() {
            self.set_auth_method(stored.and_then(|stored| stored.auth_method.as_deref()));
            return;
        }
        let user = stored.and_then(|stored| stored.user.as_ref());
        crate::settings_sync::set_cache_owner(user.map(|user| user.id.as_str()));
        self.set_auth_method(stored.and_then(|stored| stored.auth_method.as_deref()));
    }

    pub(crate) fn clear_session_if_current(
        &self,
        db: &DatabaseStore,
        generation: u64,
        record: &AuthRecord,
        on_clear: impl FnOnce(),
    ) -> Result<bool, String> {
        self.replace_session_if_current(generation, || {
            if !db.clear_auth_token_if_current(&record.encrypted)? {
                return Ok(None);
            }
            self.clear_local_session();
            on_clear();
            Ok(Some(()))
        })
        .map(|cleared| cleared.is_some())
    }
}

// ── API base URL ─────────────────────────────────────────────────

pub(crate) fn validate_api_base_url(raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_whitespace)
        || raw.chars().any(char::is_control)
        || raw.contains('\\')
    {
        return Err("CODEMUX_API_URL must not contain whitespace, controls, or backslashes".into());
    }
    let url =
        url::Url::parse(raw).map_err(|_| "CODEMUX_API_URL must be a valid URL".to_string())?;
    if url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "CODEMUX_API_URL must not contain credentials, a query, or a fragment".into(),
        );
    }

    let loopback = match url.host() {
        Some(url::Host::Domain("localhost")) => true,
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        _ => false,
    };
    if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
        return Err("CODEMUX_API_URL requires HTTPS except for loopback HTTP".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

/// Resolve the credential-bearing API origin before building any request.
pub fn api_base_url() -> Result<String, String> {
    Ok(api_base_url_override()?.unwrap_or_else(|| "https://api.codemux.org".into()))
}

/// Capture an explicit API override once so a caller can validate it before
/// side effects and pass the exact accepted value to a child process.
pub(crate) fn api_base_url_override() -> Result<Option<String>, String> {
    match std::env::var("CODEMUX_API_URL") {
        Ok(raw) => validate_api_base_url(&raw).map(Some),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err("CODEMUX_API_URL must be UTF-8".into()),
    }
}

enum ApiTransport {
    Https,
    LoopbackIp,
    Localhost,
}

fn localhost_loopback_addrs() -> [std::net::SocketAddr; 2] {
    [
        std::net::SocketAddr::from(([127, 0, 0, 1], 0)),
        std::net::SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], 0)),
    ]
}

fn api_transport(base: &str) -> Result<ApiTransport, String> {
    let validated = validate_api_base_url(base)?;
    let url = url::Url::parse(&validated)
        .map_err(|_| "CODEMUX_API_URL must be a valid URL".to_string())?;
    if url.scheme() == "https" {
        Ok(ApiTransport::Https)
    } else if url.host_str() == Some("localhost") {
        Ok(ApiTransport::Localhost)
    } else {
        Ok(ApiTransport::LoopbackIp)
    }
}

/// Build a client for account credentials and bearer tokens. Loopback HTTP
/// must connect directly: an inherited proxy could otherwise see the secret.
/// Pin `localhost` to loopback addresses so name resolution cannot change that.
/// Redirects are disabled because a later hop has not passed the URL policy.
pub(crate) fn api_client(base: &str) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
    match api_transport(base)? {
        ApiTransport::Https => {}
        ApiTransport::LoopbackIp => builder = builder.no_proxy(),
        ApiTransport::Localhost => {
            builder = builder
                .no_proxy()
                .resolve_to_addrs("localhost", &localhost_loopback_addrs());
        }
    }
    builder.build().map_err(|e| format!("HTTP client: {e}"))
}

fn blocking_api_client(base: &str) -> Result<reqwest::blocking::Client, String> {
    let mut builder =
        reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none());
    match api_transport(base)? {
        ApiTransport::Https => {}
        ApiTransport::LoopbackIp => builder = builder.no_proxy(),
        ApiTransport::Localhost => {
            builder = builder
                .no_proxy()
                .resolve_to_addrs("localhost", &localhost_loopback_addrs());
        }
    }
    builder.build().map_err(|e| format!("HTTP client: {e}"))
}

// ── Encrypted token storage ──────────────────────────────────────

const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
// AES-GCM tag is appended by the aes-gcm crate inside the ciphertext

pub(crate) fn token_file_path() -> PathBuf {
    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".local/share"));
    data_dir.join(crate::APP_DIR_NAME).join("auth-token.enc")
}

/// The database transaction revokes account browser sessions and marks the
/// legacy import handled. A failed cleanup must not leave sign-out incomplete.
pub(crate) fn clear_token_for_sign_out(db: &DatabaseStore) -> Result<(), String> {
    clear_token_for_sign_out_at(db, &token_file_path())
}

fn clear_token_for_sign_out_at(db: &DatabaseStore, path: &Path) -> Result<(), String> {
    db.require_persistent_auth_storage()?;
    clear_token(db)?;
    if let Err(error) = remove_legacy_token_file_at(path) {
        eprintln!("[auth] Signed out, but could not remove legacy token file: {error}");
    }
    Ok(())
}

fn remove_legacy_token_file_at(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Failed to remove legacy auth token: {error}")),
    }
}

fn machine_id() -> &'static [u8] {
    static MACHINE_ID: OnceLock<Vec<u8>> = OnceLock::new();
    MACHINE_ID.get_or_init(read_machine_id)
}

fn read_machine_id() -> Vec<u8> {
    // Try /etc/machine-id (Linux), then fallback to hostname
    if let Ok(id) = fs::read_to_string("/etc/machine-id") {
        return id.trim().as_bytes().to_vec();
    }
    if let Ok(id) = fs::read_to_string("/var/lib/dbus/machine-id") {
        return id.trim().as_bytes().to_vec();
    }
    // macOS: use IOPlatformUUID via sysctl or hostname
    if let Ok(output) = std::process::Command::new("sysctl")
        .args(["-n", "kern.uuid"])
        .output()
    {
        if output.status.success() {
            return String::from_utf8_lossy(&output.stdout)
                .trim()
                .as_bytes()
                .to_vec();
        }
    }
    // Last resort: hostname
    hostname::get()
        .map(|h| h.to_string_lossy().as_bytes().to_vec())
        .unwrap_or_else(|_| b"codemux-fallback-key".to_vec())
}

fn derive_key(salt: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(machine_id());
    hasher.update(salt);
    hasher.finalize().into()
}

/// Machine-guarded symmetric encryption (AES-256-GCM, key derived from the
/// machine id + a random per-blob salt). Used for the encrypted auth-token
/// blob and reused by `web_remote::iroh` to seal the desktop's stable iroh
/// identity key at rest, so both device secrets share one machine-guard.
pub(crate) fn encrypt_data(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let mut salt = [0u8; SALT_LEN];
    OsRng.fill_bytes(&mut salt);

    let key = derive_key(&salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("cipher init: {e}"))?;

    let mut nonce_bytes = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, plaintext)
        .map_err(|e| format!("encrypt: {e}"))?;

    // Format: salt (16) + nonce (12) + ciphertext (includes 16-byte tag)
    let mut out = Vec::with_capacity(SALT_LEN + NONCE_LEN + ciphertext.len());
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

pub(crate) fn decrypt_data(data: &[u8]) -> Result<Vec<u8>, String> {
    let min_len = SALT_LEN + NONCE_LEN + 16 + 1; // salt + nonce + tag + at least 1 byte
    if data.len() < min_len {
        return Err("data too short".into());
    }

    let salt = &data[..SALT_LEN];
    let nonce_bytes = &data[SALT_LEN..SALT_LEN + NONCE_LEN];
    let ciphertext = &data[SALT_LEN + NONCE_LEN..];

    let key = derive_key(salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("cipher init: {e}"))?;
    let nonce = Nonce::from_slice(nonce_bytes);

    cipher
        .decrypt(nonce, ciphertext)
        .map_err(|e| format!("decrypt: {e}"))
}

pub fn save_token(db: &DatabaseStore, token: &str, expires_at: &str) -> Result<(), String> {
    save_auth(db, token, expires_at, None)
}

pub fn save_auth(
    db: &DatabaseStore,
    token: &str,
    expires_at: &str,
    user: Option<&AuthUser>,
) -> Result<(), String> {
    let method = load_stored_auth_method(db);
    save_auth_with_method(db, token, expires_at, user, method.as_deref()).map(|_| ())
}

pub(crate) fn save_auth_with_method(
    db: &DatabaseStore,
    token: &str,
    expires_at: &str,
    user: Option<&AuthUser>,
    method: Option<&str>,
) -> Result<AuthRecord, String> {
    let record = AuthRecord::new(token, expires_at, user, method)?;
    match user {
        Some(_) => db.save_auth_token_for_account(&record.encrypted)?,
        None => db.save_auth_token(&record.encrypted)?,
    }
    Ok(record)
}

pub(crate) fn save_auth_at_revision(
    db: &DatabaseStore,
    expected_revision: i64,
    token: &str,
    expires_at: &str,
    user: Option<&AuthUser>,
    method: &str,
) -> Result<Option<AuthRecord>, String> {
    let record = AuthRecord::new(token, expires_at, user, Some(method))?;
    let account_id = user.map(|user| user.id.as_str());
    let saved = db.save_auth_token_if_revision(&record.encrypted, account_id, expected_revision)?;
    Ok(saved.then_some(record))
}

/// [`save_auth_at_revision`] that also writes one settings row in the same
/// database transaction, so the session and that setting land together or
/// not at all.
pub(crate) fn save_auth_and_setting_at_revision(
    db: &DatabaseStore,
    expected_revision: i64,
    token: &str,
    expires_at: &str,
    user: Option<&AuthUser>,
    method: &str,
    setting: (&str, &str),
) -> Result<Option<AuthRecord>, String> {
    let record = AuthRecord::new(token, expires_at, user, Some(method))?;
    let account_id = user.map(|user| user.id.as_str());
    let saved = db.save_auth_token_and_setting_if_revision(&record.encrypted, account_id, expected_revision, setting)?;
    Ok(saved.then_some(record))
}

fn encode_record(stored: &StoredAuth) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(stored).map_err(|e| format!("serialize: {e}"))?;
    encrypt_data(&json)
}

fn decode_record(encrypted: &[u8]) -> Option<StoredAuth> {
    let decrypted = decrypt_data(encrypted).ok()?;
    serde_json::from_slice(&decrypted).ok()
}

pub(crate) fn load_auth_record(db: &DatabaseStore) -> Option<AuthRecord> {
    let encrypted = db.load_auth_token()?;
    let stored = decode_record(&encrypted)?;
    Some(AuthRecord { encrypted, stored })
}

/// Dev/test-only: seed an offline auth session so an automated end-to-end
/// harness can drive the app without a real Codemux account or any network
/// access.
///
/// Compiled **only into debug builds** (the `debug_assertions` gate) and, even
/// there, dormant unless `CODEMUX_DEV_OFFLINE_LOGIN=1` is set — so it can never
/// affect a shipped release. It writes a cached local user via the normal
/// [`save_auth`] path; combined with pointing `CODEMUX_API_URL` at an
/// unreachable endpoint, `check_auth` returns this user through its existing
/// offline/network-error fallback branch (`Ok(load_cached_user(..))`). No-ops
/// when a real session is already stored so it never clobbers a genuine login.
#[cfg(debug_assertions)]
pub fn seed_dev_offline_login(db: &DatabaseStore) {
    if std::env::var("CODEMUX_DEV_OFFLINE_LOGIN").ok().as_deref() != Some("1") {
        return;
    }
    if load_token(db).is_some() {
        return;
    }
    let user = AuthUser {
        id: "dev-offline".to_string(),
        email: "dev@localhost".to_string(),
        name: Some("Dev Mode".to_string()),
        image: None,
    };
    let expires_at = (chrono::Utc::now() + chrono::Duration::days(3650)).to_rfc3339();
    match save_auth(db, "dev-offline-token", &expires_at, Some(&user)) {
        Ok(()) => eprintln!("[codemux::auth] seeded offline dev login (debug/e2e affordance)"),
        Err(e) => eprintln!("[codemux::auth] seed_dev_offline_login failed: {e}"),
    }
}

/// Update the sign-in method without modifying a concurrent replacement.
pub fn save_stored_auth_method(db: &DatabaseStore, method: Option<&str>) -> Result<(), String> {
    let mut record = load_auth_record(db).ok_or_else(|| "No stored session".to_string())?;
    record.stored.auth_method = method.map(str::to_owned);
    let encrypted = encode_record(&record.stored)?;
    if db.save_auth_token_if_current(&record.encrypted, &encrypted, None)? {
        Ok(())
    } else {
        Err("Authentication changed before the sign-in method update".into())
    }
}

pub fn load_token(db: &DatabaseStore) -> Option<(String, String)> {
    let stored = load_auth_record(db)?.stored;
    Some((stored.token, stored.expires_at))
}

pub fn load_cached_user(db: &DatabaseStore) -> Option<AuthUser> {
    load_auth_record(db)?.stored.user
}

/// Identity eligible to admit account-based remote sessions.
pub(crate) fn active_account_id_from_record(record: &[u8]) -> Option<String> {
    let stored = decode_record(record)?;
    (!is_token_expired(&stored.expires_at)).then_some(stored.user?.id)
}

pub fn load_stored_auth_method(db: &DatabaseStore) -> Option<String> {
    load_auth_record(db)?.stored.auth_method
}

pub fn clear_token(db: &DatabaseStore) -> Result<(), String> {
    db.clear_auth_token()
}

pub fn is_token_expired(expires_at: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(expires_at)
        .map(|dt| dt < chrono::Utc::now())
        .unwrap_or(true)
}

// ── Localhost callback server ────────────────────────────────────

pub fn start_callback_server<R: tauri::Runtime>(
    app_handle: tauri::AppHandle<R>,
) -> Result<u16, String> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();

    let handle_clone = app_handle.clone();

    std::thread::spawn(move || {
        // Accept one connection (or timeout after 5 minutes)
        listener
            .set_nonblocking(false)
            .expect("set_nonblocking failed");
        let _ = listener.set_ttl(300);

        let deadline = Instant::now() + std::time::Duration::from_secs(300);

        loop {
            if Instant::now() > deadline {
                eprintln!("[auth] Callback server timed out after 5 minutes");
                break;
            }

            // Use a short accept timeout via SO_RCVTIMEO
            #[cfg(unix)]
            {
                use std::os::unix::io::AsRawFd;
                let fd = listener.as_raw_fd();
                let timeout = libc::timeval {
                    tv_sec: 5,
                    tv_usec: 0,
                };
                unsafe {
                    libc::setsockopt(
                        fd,
                        libc::SOL_SOCKET,
                        libc::SO_RCVTIMEO,
                        &timeout as *const _ as *const libc::c_void,
                        std::mem::size_of::<libc::timeval>() as libc::socklen_t,
                    );
                }
            }

            match listener.accept() {
                Ok((mut stream, _)) => {
                    use std::io::{Read, Write};
                    let mut buf = [0u8; 4096];
                    let n = match stream.read(&mut buf) {
                        Ok(n) => n,
                        Err(_) => continue,
                    };
                    let request = String::from_utf8_lossy(&buf[..n]);

                    // Parse GET /auth/callback?token=...&expiresAt=...&state=...
                    let first_line = request.lines().next().unwrap_or("");
                    if !first_line.starts_with("GET /auth/callback?") {
                        let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes());
                        continue;
                    }

                    let path = first_line.split_whitespace().nth(1).unwrap_or("");
                    let url_str = format!("http://127.0.0.1{path}");
                    let parsed = match url::Url::parse(&url_str) {
                        Ok(u) => u,
                        Err(_) => continue,
                    };

                    let params: HashMap<String, String> = parsed
                        .query_pairs()
                        .map(|(k, v)| (k.to_string(), v.to_string()))
                        .collect();

                    let token = params.get("token");
                    let expires_at = params.get("expiresAt");
                    let state = params.get("state");

                    if let (Some(token), Some(expires_at), Some(state)) = (token, expires_at, state)
                    {
                        let auth_state_local: tauri::State<'_, AuthState> = handle_clone.state();
                        let Some(launch) = auth_state_local.consume_csrf_state(state) else {
                            let body = r#"{"error":"Invalid or expired auth session"}"#;
                            let resp = format!(
                                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = stream.write_all(resp.as_bytes());
                            continue;
                        };

                        let db: tauri::State<'_, DatabaseStore> = handle_clone.state();
                        let replacement =
                            auth_state_local.install_oauth_callback(&db, launch, token, expires_at);
                        let (oauth_generation, record) = match replacement {
                            Ok(Some(replacement)) => replacement,
                            Ok(None) => {
                                let body = r#"{"error":"Authentication changed before callback"}"#;
                                let resp = format!(
                                    "HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                let _ = stream.write_all(resp.as_bytes());
                                break;
                            }
                            Err(e) => {
                                eprintln!("[auth] Failed to persist OAuth callback: {e}");
                                let body = r#"{"error":"Failed to persist session"}"#;
                                let resp = format!(
                                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                let _ = stream.write_all(resp.as_bytes());
                                continue;
                            }
                        };

                        let completion = emit_auth_state(&handle_clone, record, oauth_generation);
                        let (status, content_type, body) = completion.response();
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len(),
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        break; // The one-time callback has been consumed.
                    } else {
                        let body = r#"{"error":"Missing auth params"}"#;
                        let resp = format!(
                            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                    }
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    // Timeout — loop and check deadline
                    continue;
                }
                Err(_) => {
                    // Accept error — loop
                    continue;
                }
            }
        }
    });

    Ok(port)
}

enum CallbackVerifyOutcome {
    Verified(AuthUser),
    Unauthorized,
    Offline,
}

#[derive(Debug, PartialEq, Eq)]
enum CallbackCompletion {
    Accepted,
    Rejected,
    Stale,
    Failed,
}

impl CallbackCompletion {
    fn response(&self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Accepted => ("200 OK", "text/html", SUCCESS_HTML),
            Self::Rejected => (
                "401 Unauthorized",
                "application/json",
                r#"{"error":"Account verification rejected this session"}"#,
            ),
            Self::Stale => (
                "409 Conflict",
                "application/json",
                r#"{"error":"Authentication changed before callback"}"#,
            ),
            Self::Failed => (
                "500 Internal Server Error",
                "application/json",
                r#"{"error":"Failed to complete sign-in"}"#,
            ),
        }
    }
}

fn classify_callback_verify(
    status: reqwest::StatusCode,
    user: Option<AuthUser>,
) -> CallbackVerifyOutcome {
    if status == reqwest::StatusCode::UNAUTHORIZED {
        CallbackVerifyOutcome::Unauthorized
    } else if status.is_success() {
        user.map_or(
            CallbackVerifyOutcome::Offline,
            CallbackVerifyOutcome::Verified,
        )
    } else {
        CallbackVerifyOutcome::Offline
    }
}

fn emit_callback_auth_state<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    user: Option<AuthUser>,
    auth_method: Option<String>,
    pending_verification: bool,
) {
    let authenticated = user.is_some();
    let _ = app.emit(
        "auth-state-changed",
        &AuthStatePayload {
            authenticated,
            user,
            storage_error: None,
            pending_verification: pending_verification.then_some(true),
        },
    );
    let _ = app.emit(
        "sync-state-changed",
        &SyncStatus {
            sync_available: authenticated,
            auth_method,
        },
    );
}

fn emit_auth_state<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    record: AuthRecord,
    session_generation: u64,
) -> CallbackCompletion {
    let token = &record.stored.token;
    // Fetch user data from API to populate the event
    let outcome = match api_base_url() {
        Ok(base) => {
            let url = format!("{base}/api/auth/desktop/verify");
            match blocking_api_client(&base) {
                Ok(client) => match client
                    .get(&url)
                    .header("Authorization", format!("Bearer {token}"))
                    .timeout(std::time::Duration::from_secs(5))
                    .send()
                {
                    Ok(response) => {
                        let status = response.status();
                        let user = if status.is_success() {
                            response
                                .json::<VerifyResponse>()
                                .ok()
                                .map(|verified| AuthUser {
                                    id: verified.user.id,
                                    email: verified.user.email,
                                    name: verified.user.name,
                                    image: verified.user.image,
                                })
                        } else {
                            None
                        };
                        classify_callback_verify(status, user)
                    }
                    Err(_) => CallbackVerifyOutcome::Offline,
                },
                Err(_) => CallbackVerifyOutcome::Offline,
            }
        }
        Err(_) => CallbackVerifyOutcome::Offline,
    };

    complete_callback_verification(app, record, session_generation, outcome)
}

fn complete_callback_verification<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    record: AuthRecord,
    session_generation: u64,
    outcome: CallbackVerifyOutcome,
) -> CallbackCompletion {
    let auth_state: tauri::State<'_, AuthState> = app.state();
    let db: tauri::State<'_, DatabaseStore> = app.state();

    // The generation orders callbacks and sign-out in this process. SQLite
    // also checks the record so CLI changes invalidate outstanding callbacks.
    match outcome {
        CallbackVerifyOutcome::Verified(user) => auth_state
            .commit_if_session_current(session_generation, || {
                let Some(saved) = record.save_verified_user(&db, &user)? else {
                    return Ok(false);
                };
                if !saved.is_current(&db) {
                    return Ok(false);
                }
                auth_state.set_local_session(Some(&saved.stored));
                emit_callback_auth_state(app, Some(user), saved.stored.auth_method, false);
                Ok(true)
            })
            .unwrap_or(Ok(false))
            .map_or_else(
                |error: String| {
                    eprintln!("[auth] Failed to persist OAuth verification result: {error}");
                    CallbackCompletion::Failed
                },
                |committed| if committed { CallbackCompletion::Accepted } else { CallbackCompletion::Stale },
            ),
        CallbackVerifyOutcome::Unauthorized => match auth_state.clear_session_if_current(
            &db, session_generation, &record, || {
                emit_callback_auth_state(app, None, None, false)
            },
        ) {
            Ok(true) => CallbackCompletion::Rejected,
            Ok(false) => CallbackCompletion::Stale,
            Err(error) => {
                log::warn!("[auth] Could not persist rejected OAuth session cleanup: {error}");
                match crate::commands::auth::start_rejected_auth_cleanup_retry(
                    app,
                    &db,
                    &auth_state,
                    session_generation,
                    record.encrypted().to_vec(),
                ) {
                    Ok(Some(_)) => CallbackCompletion::Rejected,
                    Ok(None) => CallbackCompletion::Stale,
                    Err(inspect_error) => {
                        log::warn!("[auth] Could not finish rejected OAuth sign-out: {inspect_error}");
                        CallbackCompletion::Failed
                    }
                }
            }
        },
        CallbackVerifyOutcome::Offline => {
            if auth_state
            .commit_if_session_current(session_generation, || {
                if !record.is_current(&db) {
                    return false;
                }
                // Report pending identity so the frontend can retry remotely.
                auth_state.set_local_session(Some(&record.stored));
                emit_callback_auth_state(app, None, record.stored.auth_method, true);
                true
            })
            .unwrap_or(false) {
                CallbackCompletion::Accepted
            } else {
                CallbackCompletion::Stale
            }
        }
    }
}

fn base64_url_encode(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data)
}

const SUCCESS_HTML: &str = r#"<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Codemux</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#0a0a0a;color:#fafafa}
.c{text-align:center;max-width:400px;padding:2rem}
h2{margin-bottom:.5rem;font-size:1.25rem}
p{opacity:.6;font-size:.9rem}
</style>
</head><body>
<div class="c">
<h2>Signed in successfully</h2>
<p>You can close this tab and return to the desktop app.</p>
</div>
</body></html>"#;

// Zero-knowledge auth credential derivation now lives in
// `auth/derivation.rs` (re-exported above). The Step 10 — Skills
// Sync inline copy that used to live here — `AuthSecret`,
// `EncryptionKey`, `derive_login_credentials`, the cross-product
// hex pin tests — was relocated when this branch absorbed main's
// `auth.rs` → `auth/{api,derivation,mod}.rs` refactor.

// ── Tests ────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_url_accepts_https_and_loopback_http() {
        assert_eq!(
            validate_api_base_url("https://api.example.test:8443/").unwrap(),
            "https://api.example.test:8443"
        );
        assert_eq!(
            validate_api_base_url("https://api.example.test/prefix/").unwrap(),
            "https://api.example.test/prefix"
        );
        for url in [
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://127.0.0.2:3000",
            "http://[::1]:3000",
        ] {
            assert_eq!(validate_api_base_url(url).unwrap(), url);
        }
    }

    #[test]
    fn api_url_rejects_insecure_or_ambiguous_overrides() {
        for url in [
            "http://api.example.test",
            "http://192.168.1.5:3000",
            "http://mock-api:8787",
            "http://localhost.example.test:3000",
            "file:///tmp/api",
            "https://user:password@api.example.test",
            "https://api.example.test?target=other",
            "https://api.example.test#fragment",
            "https://api.example.test\nOther-Header: value",
            "https://api.example.test\\@other.example.test",
            "",
        ] {
            assert!(validate_api_base_url(url).is_err(), "accepted {url:?}");
        }
    }

    #[test]
    fn api_client_sends_loopback_credentials_directly() {
        const TEST: &str = "auth::tests::api_client_sends_loopback_credentials_directly";
        if crate::test_isolation::isolated(TEST) {
            return;
        }

        let mut server = mockito::Server::new();
        let mock = server
            .mock("POST", "/signin")
            .match_header("authorization", "Bearer private-test-token")
            .match_body("derived-secret")
            .with_status(204)
            .expect(2)
            .create();
        let proxy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://{}", proxy.local_addr().unwrap());
        for key in ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
            std::env::set_var(key, &proxy_url);
        }
        for key in ["NO_PROXY", "no_proxy"] {
            std::env::set_var(key, "");
        }

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let numeric_url = server.url();
        let localhost_url = numeric_url.replace("127.0.0.1", "localhost");
        assert_ne!(numeric_url, localhost_url);
        for base in [&numeric_url, &localhost_url] {
            let response = runtime
                .block_on(async {
                    api_client(base)
                        .unwrap()
                        .post(format!("{base}/signin"))
                        .bearer_auth("private-test-token")
                        .body("derived-secret")
                        .timeout(std::time::Duration::from_secs(2))
                        .send()
                        .await
                })
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::NO_CONTENT);
        }
        mock.assert();
        proxy.set_nonblocking(true).unwrap();
        assert_eq!(
            proxy.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn api_client_does_not_follow_credential_redirects() {
        const TEST: &str = "auth::tests::api_client_does_not_follow_credential_redirects";
        if crate::test_isolation::isolated(TEST) {
            return;
        }

        let mut destination = mockito::Server::new();
        let no_leak = destination.mock("POST", "/leak").expect(0).create();
        let mut server = mockito::Server::new();
        let redirect = server
            .mock("POST", "/signin")
            .match_body("derived-secret")
            .with_status(307)
            .with_header("location", &format!("{}/leak", destination.url()))
            .create();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let response = runtime
            .block_on(async {
                api_client(&server.url())
                    .unwrap()
                    .post(format!("{}/signin", server.url()))
                    .body("derived-secret")
                    .send()
                    .await
            })
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::TEMPORARY_REDIRECT);
        redirect.assert();
        no_leak.assert();
    }

    #[test]
    fn api_client_keeps_https_proxy_support() {
        const TEST: &str = "auth::tests::api_client_keeps_https_proxy_support";
        if crate::test_isolation::isolated(TEST) {
            return;
        }

        let proxy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://{}", proxy.local_addr().unwrap());
        for key in ["HTTPS_PROXY", "https_proxy"] {
            std::env::set_var(key, &proxy_url);
        }
        for key in ["NO_PROXY", "no_proxy"] {
            std::env::set_var(key, "");
        }
        proxy.set_nonblocking(true).unwrap();
        let capture = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            loop {
                match proxy.accept() {
                    Ok((mut stream, _)) => {
                        use std::io::{Read, Write};
                        stream
                            .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                            .unwrap();
                        let mut bytes = [0; 512];
                        let size = stream.read(&mut bytes).unwrap();
                        stream
                            .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                            .unwrap();
                        return Some(String::from_utf8_lossy(&bytes[..size]).into_owned());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if std::time::Instant::now() >= deadline {
                            return None;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(error) => panic!("proxy accept failed: {error}"),
                }
            }
        });
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let _ = runtime.block_on(async {
            api_client("https://example.invalid")
                .unwrap()
                .get("https://example.invalid/secret")
                .bearer_auth("private-test-token")
                .timeout(std::time::Duration::from_secs(2))
                .send()
                .await
        });
        let connect = capture
            .join()
            .unwrap()
            .expect("HTTPS request used the proxy");
        assert!(
            connect.starts_with("CONNECT example.invalid:443 HTTP/1.1"),
            "{connect}"
        );
        assert!(!connect.contains("private-test-token"), "{connect}");
    }

    fn test_db() -> DatabaseStore {
        DatabaseStore::new_in_memory()
    }

    #[test]
    fn encrypt_decrypt_roundtrip() {
        let plaintext = b"hello world token data";
        let encrypted = encrypt_data(plaintext).unwrap();
        let decrypted = decrypt_data(&encrypted).unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn encrypted_data_is_not_plaintext() {
        let plaintext = b"secret-token-value-12345";
        let encrypted = encrypt_data(plaintext).unwrap();
        let plaintext_str = std::str::from_utf8(plaintext).unwrap();
        let encrypted_str = String::from_utf8_lossy(&encrypted);
        assert!(!encrypted_str.contains(plaintext_str));
        assert!(encrypted.windows(plaintext.len()).all(|w| w != plaintext));
    }

    #[test]
    fn decrypt_with_wrong_key_returns_error() {
        let plaintext = b"some secret data";
        let mut encrypted = encrypt_data(plaintext).unwrap();
        encrypted[0] ^= 0xff;
        encrypted[1] ^= 0xff;
        assert!(decrypt_data(&encrypted).is_err());
    }

    #[test]
    fn corrupted_data_returns_error() {
        assert!(decrypt_data(&[0u8; 10]).is_err());
        let garbage = vec![0xdeu8; 100];
        assert!(decrypt_data(&garbage).is_err());
        assert!(decrypt_data(&[]).is_err());
    }

    #[test]
    fn legacy_token_cleanup_reports_failures() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth-token.enc");
        fs::write(&path, b"old token").unwrap();
        remove_legacy_token_file_at(&path).unwrap();
        assert!(!path.exists());
        remove_legacy_token_file_at(&path).unwrap();

        fs::create_dir(&path).unwrap();
        assert!(remove_legacy_token_file_at(&path).is_err());
    }

    #[test]
    fn legacy_cleanup_failure_does_not_keep_account_sessions_active() {
        let dir = tempfile::tempdir().unwrap();
        let db = DatabaseStore::test_file(&dir.path().join("auth.sqlite"));
        db.save_auth_token(b"cached session").unwrap();
        db.web_remote_insert_account_session(
            "account-browser",
            None,
            None,
            "hash",
            true,
            "account-1",
        )
        .unwrap();
        let path = dir.path().join("auth-token.enc");
        fs::create_dir(&path).unwrap();

        clear_token_for_sign_out_at(&db, &path).unwrap();
        assert!(db.load_auth_token().is_none());
        assert!(db.web_remote_get_session("account-browser").unwrap().revoked);
    }

    #[test]
    fn in_memory_fallback_cannot_claim_durable_sign_out() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("auth.sqlite");
        let disk = DatabaseStore::test_file(&db_path);
        disk.save_auth_token(b"disk session").unwrap();
        disk.web_remote_insert_account_session(
            "account-browser", None, None, "hash", true, "account-1",
        ).unwrap();
        drop(disk);

        let fallback = DatabaseStore::new_in_memory();
        let legacy_path = dir.path().join("auth-token.enc");
        assert!(clear_token_for_sign_out_at(&fallback, &legacy_path).is_err());

        let disk = DatabaseStore::test_file(&db_path);
        assert_eq!(disk.load_auth_token().as_deref(), Some(&b"disk session"[..]));
        assert!(!disk.web_remote_get_session("account-browser").unwrap().revoked);
    }

    #[test]
    fn unauthorized_clear_write_failure_keeps_the_session_active() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("auth.sqlite");
        let db = DatabaseStore::test_file(&db_path);
        let user = AuthUser {
            id: "account-1".into(),
            email: "test@example.com".into(),
            name: None,
            image: None,
        };
        let record = save_auth_with_method(
            &db, "invalid-token", "2099-01-01T00:00:00Z", Some(&user), Some("email"),
        ).unwrap();
        let browser_token = "browser-token";
        let browser_hash = crate::web_remote::auth::sha256_hex(browser_token);
        db.web_remote_insert_account_session(
            "account-browser", None, None, &browser_hash, true, &user.id,
        ).unwrap();
        assert!(crate::web_remote::auth::authenticate(&db, browser_token).is_some());
        rusqlite::Connection::open(&db_path).unwrap().execute_batch(
            "CREATE TRIGGER reject_auth_clear BEFORE DELETE ON auth_tokens
             BEGIN SELECT RAISE(ABORT, 'fixture rejected clear'); END;",
        ).unwrap();

        let state = AuthState::default();
        state.set_local_session(Some(&record.stored));
        let (generation, _) = state.session_snapshot(|| ());
        let mut emitted_signed_out = false;
        let error = state.clear_session_if_current(&db, generation, &record, || {
            emitted_signed_out = true;
        }).unwrap_err();

        assert!(error.contains("fixture rejected clear"));
        assert!(!emitted_signed_out);
        assert_eq!(state.session_snapshot(|| ()).0, generation);
        assert_eq!(state.auth_method().as_deref(), Some("email"));
        assert!(load_token(&db).is_none());
        assert!(crate::web_remote::auth::authenticate(&db, browser_token).is_none());
        assert!(!db.web_remote_insert_account_session_if_unchanged(
            "new-browser", None, None, "new-hash", true, &user.id, &record.encrypted,
        ).unwrap());
        let persisted: Vec<u8> = rusqlite::Connection::open(&db_path).unwrap().query_row(
            "SELECT encrypted_data FROM auth_tokens WHERE id = 1", [], |row| row.get(0),
        ).unwrap();
        assert_eq!(persisted, record.encrypted);
        assert!(!db.web_remote_get_session("account-browser").unwrap().revoked);

        rusqlite::Connection::open(&db_path).unwrap()
            .execute_batch("DROP TRIGGER reject_auth_clear")
            .unwrap();
        save_auth_with_method(
            &db, "new-token", "2099-01-01T00:00:00Z", Some(&user), Some("email"),
        ).unwrap();
        assert_eq!(load_token(&db).unwrap().0, "new-token");
        assert!(db.web_remote_get_session("account-browser").unwrap().revoked);
    }

    #[test]
    fn failed_unauthorized_clear_stays_suspended_after_reopen_until_retry_commits() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("auth.sqlite");
        let user = AuthUser {
            id: "account-1".into(),
            email: "test@example.com".into(),
            name: None,
            image: None,
        };
        let db = DatabaseStore::test_file(&db_path);
        let record = save_auth_with_method(
            &db, "invalid-token", "2099-01-01T00:00:00Z", Some(&user), Some("email"),
        ).unwrap();
        let browser_token = "browser-token";
        let browser_hash = crate::web_remote::auth::sha256_hex(browser_token);
        db.web_remote_insert_account_session(
            "account-browser", None, None, &browser_hash, true, &user.id,
        ).unwrap();
        rusqlite::Connection::open(&db_path).unwrap().execute_batch(
            "CREATE TRIGGER reject_auth_clear BEFORE DELETE ON auth_tokens
             BEGIN SELECT RAISE(ABORT, 'fixture rejected clear'); END;",
        ).unwrap();
        assert!(db.clear_auth_token_if_current(&record.encrypted).is_err());
        assert!(crate::web_remote::auth::authenticate(&db, browser_token).is_none());
        drop(db);

        let reopened = DatabaseStore::test_file(&db_path);
        assert!(!reopened.web_remote_get_session("account-browser").unwrap().revoked);
        assert!(crate::web_remote::auth::authenticate(&reopened, browser_token).is_none());
        assert!(!reopened.web_remote_insert_account_session_if_unchanged(
            "new-browser", None, None, "new-hash", true, &user.id, &record.encrypted,
        ).unwrap());

        rusqlite::Connection::open(&db_path).unwrap()
            .execute_batch("DROP TRIGGER reject_auth_clear")
            .unwrap();
        assert!(reopened.clear_auth_token_if_current(&record.encrypted).unwrap());
        drop(reopened);

        let recovered = DatabaseStore::test_file(&db_path);
        assert!(recovered.load_auth_token().is_none());
        assert!(recovered.web_remote_get_session("account-browser").unwrap().revoked);
        assert!(crate::web_remote::auth::authenticate(&recovered, browser_token).is_none());
    }

    #[test]
    fn token_save_load_roundtrip() {
        let db = test_db();
        let token = "test-token-abc123";
        let expires = "2099-01-01T00:00:00Z";
        save_token(&db, token, expires).unwrap();

        let loaded = load_token(&db);
        assert!(loaded.is_some());
        let (t, e) = loaded.unwrap();
        assert_eq!(t, token);
        assert_eq!(e, expires);

        clear_token(&db).unwrap();
        assert!(load_token(&db).is_none());
    }

    #[test]
    fn auth_method_persists_across_load() {
        // Setup-state bug regression: an OAuth callback persists
        // auth_method="github" so a cold-start `check_auth` can
        // restore it. Without persistence, `Settings → Sync` falls
        // through to ProvidePasswordForm for a brand-new OAuth user
        // who has never set up sync.
        let db = test_db();
        let pending =
            save_auth_with_method(&db, "tok-1", "2099-01-01T00:00:00Z", None, Some("github"))
                .unwrap();
        assert_eq!(load_stored_auth_method(&db).as_deref(), Some("github"));

        let user = AuthUser {
            id: "u1".into(),
            email: "u1@example.com".into(),
            name: None,
            image: None,
        };
        let verified = pending.save_verified_user(&db, &user).unwrap().unwrap();
        assert!(verified.is_current(&db));
        assert_eq!(load_stored_auth_method(&db).as_deref(), Some("github"));

        save_stored_auth_method(&db, Some("email")).unwrap();
        assert_eq!(load_stored_auth_method(&db).as_deref(), Some("email"));

        // Clearing the token wipes everything including auth_method.
        clear_token(&db).unwrap();
        assert!(load_stored_auth_method(&db).is_none());
    }

    #[test]
    fn stale_auth_verification_cannot_recreate_a_cleared_record_or_clear_a_replacement() {
        let db = test_db();
        let state = AuthState::default();
        let (generation, ()) = state.session_snapshot(|| ());
        let expiry = "2099-01-01T00:00:00Z";
        let user = AuthUser {
            id: "old-account".into(),
            email: "old@example.test".into(),
            name: None,
            image: None,
        };
        let pending = save_auth_with_method(&db, "old", expiry, None, Some("github")).unwrap();
        let stale = load_auth_record(&db).unwrap();
        clear_token(&db).unwrap();
        assert!(pending.save_verified_user(&db, &user).unwrap().is_none());
        assert!(db.load_auth_token().is_none());

        let replacement = save_auth_with_method(&db, "new", expiry, None, Some("email")).unwrap();
        assert!(!state
            .clear_session_if_current(&db, generation, &stale, || {
                panic!("stale verification must not publish sign-out");
            })
            .unwrap());
        assert!(replacement.is_current(&db));
        assert_eq!(load_stored_auth_method(&db).as_deref(), Some("email"));
        assert_eq!(state.session_snapshot(|| ()).0, generation);
    }

    #[test]
    fn csrf_state_generate_and_validate() {
        let state = AuthState::default();
        let (token, _) = state.generate_csrf_state(&test_db()).unwrap();
        assert!(!token.is_empty());
        assert!(state.validate_csrf_state(&token));
        assert!(!state.validate_csrf_state(&token));
    }

    #[test]
    fn csrf_state_invalid_token_fails() {
        let state = AuthState::default();
        assert!(!state.validate_csrf_state("nonexistent-state"));
    }

    #[test]
    fn oauth_state_cannot_replace_a_session_that_changed_after_launch() {
        let state = AuthState::default();
        let (token, _) = state.generate_csrf_state(&test_db()).unwrap();
        state.replace_session(|| "explicit-sign-out");

        let launch = state
            .consume_csrf_state(&token)
            .expect("the CSRF state itself remains valid");
        assert!(state
            .replace_session_if_current(launch.generation, || Ok(Some("stale-oauth-callback")))
            .unwrap()
            .is_none());
    }

    #[test]
    fn pending_oauth_rejects_cross_process_logout_and_replacement() {
        if crate::test_isolation::isolated(
            "auth::tests::pending_oauth_rejects_cross_process_logout_and_replacement",
        ) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        let desktop = DatabaseStore::test_file(&path);
        let cli = DatabaseStore::test_file(&path);
        let state = AuthState::default();
        let expiry = "2099-01-01T00:00:00Z";

        assert!(desktop.load_auth_token().is_none());
        let (csrf, _) = state.generate_csrf_state(&desktop).unwrap();
        clear_token(&cli).unwrap();
        let launch = state.consume_csrf_state(&csrf).unwrap();
        assert!(state
            .install_oauth_callback(&desktop, launch, "stale", expiry)
            .unwrap()
            .is_none());
        assert!(desktop.load_auth_token().is_none());

        let (csrf, _) = state.generate_csrf_state(&desktop).unwrap();
        let user = AuthUser {
            id: "different-account".into(),
            email: "fixture@example.test".into(),
            name: None,
            image: None,
        };
        let replacement =
            save_auth_with_method(&cli, "new", expiry, Some(&user), Some("email")).unwrap();
        let launch = state.consume_csrf_state(&csrf).unwrap();
        assert!(state
            .install_oauth_callback(&desktop, launch, "stale", expiry)
            .unwrap()
            .is_none());
        assert!(replacement.is_current(&desktop));

        let (csrf, _) = state.generate_csrf_state(&desktop).unwrap();
        let launch = state.consume_csrf_state(&csrf).unwrap();
        // In-place verification may update ciphertext while OAuth is pending.
        let verified = replacement
            .save_verified_user(&cli, &user)
            .unwrap()
            .unwrap();
        assert!(verified.is_current(&desktop));
        let (_, saved) = state
            .install_oauth_callback(&desktop, launch, "fresh", expiry)
            .unwrap()
            .unwrap();
        assert!(saved.is_current(&cli));
        assert_eq!(saved.stored.token, "fresh");
        assert_eq!(saved.stored.auth_method.as_deref(), Some("github"));
        assert!(state.consume_csrf_state(&csrf).is_none());
    }

    #[test]
    fn oauth_launch_waits_for_rejected_cleanup_and_callback_installs_after_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let db = DatabaseStore::test_file(&dir.path().join("auth.sqlite"));
        let state = AuthState::default();
        let old = save_auth_with_method(
            &db, "rejected", "2099-01-01T00:00:00Z", None, Some("github"),
        ).unwrap();
        let old_revision = db.auth_session_revision().unwrap();
        db.test_set_query_only(true);
        assert!(db.clear_auth_token_if_current(old.encrypted()).is_err());
        assert!(state.generate_csrf_state(&db).unwrap_err().contains("cleanup is saved"));
        assert_eq!(db.auth_session_revision().unwrap(), old_revision);

        db.test_set_query_only(false);
        let (csrf, cleaned_rejection) = state.generate_csrf_state(&db).unwrap();
        assert!(cleaned_rejection);
        let launch_revision = db.auth_session_revision().unwrap();
        assert_eq!(launch_revision, old_revision);
        assert!(db.load_raw_auth_token().unwrap().is_none());
        // A retry that already observed the old row cannot clear a later
        // callback's new session once this cleanup has committed.
        assert!(!db.clear_auth_token_if_current(old.encrypted()).unwrap());
        assert_eq!(db.auth_session_revision().unwrap(), launch_revision);

        let launch = state.consume_csrf_state(&csrf).unwrap();
        let installed = state.install_oauth_callback(
            &db, launch, "fresh", "2099-01-01T00:00:00Z",
        ).unwrap();
        assert!(installed.is_some());
        assert_eq!(load_token(&db).unwrap().0, "fresh");
    }

    #[test]
    fn oauth_callback_distinguishes_unauthorized_from_offline() {
        assert!(matches!(
            classify_callback_verify(reqwest::StatusCode::UNAUTHORIZED, None),
            CallbackVerifyOutcome::Unauthorized
        ));
        assert!(matches!(
            classify_callback_verify(reqwest::StatusCode::SERVICE_UNAVAILABLE, None),
            CallbackVerifyOutcome::Offline
        ));
        assert!(matches!(
            classify_callback_verify(reqwest::StatusCode::OK, None),
            CallbackVerifyOutcome::Offline
        ));

        let user = AuthUser {
            id: "oauth-user".into(),
            email: "oauth@example.test".into(),
            name: None,
            image: None,
        };
        assert!(matches!(
            classify_callback_verify(reqwest::StatusCode::OK, Some(user)),
            CallbackVerifyOutcome::Verified(_)
        ));
    }

    #[tokio::test]
    async fn rejected_oauth_callback_signs_out_and_retries_failed_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let app = tauri::test::mock_app();
        assert!(app.manage(DatabaseStore::test_file(&dir.path().join("auth.sqlite"))));
        assert!(app.manage(AuthState::with_test_settings_cache_dir(dir.path().join("settings"))));
        let db = app.state::<DatabaseStore>();
        let auth_state = app.state::<AuthState>();
        let record = save_auth_with_method(
            &db, "rejected-oauth-token", "2099-01-01T00:00:00Z", None, Some("github"),
        ).unwrap();
        auth_state.set_local_session(Some(&record.stored));
        let (generation, ()) = auth_state.session_snapshot(|| ());
        db.web_remote_insert_account_session(
            "account-browser", None, None, "account-browser-hash", true, "owner",
        ).unwrap();

        db.test_set_query_only(true);
        let completion = complete_callback_verification(
            app.handle(), record, generation, CallbackVerifyOutcome::Unauthorized,
        );
        assert_eq!(completion, CallbackCompletion::Rejected);
        assert_eq!(completion.response().0, "401 Unauthorized");
        assert!(auth_state.auth_method().is_none());
        assert_eq!(auth_state.session_snapshot(|| ()).0, generation + 1);
        assert!(db.load_auth_token().is_none());
        assert!(db.load_raw_auth_token().unwrap().is_some());
        assert!(!db.web_remote_get_session("account-browser").unwrap().revoked);

        db.test_set_query_only(false);
        tokio::time::timeout(std::time::Duration::from_secs(12), async {
            loop {
                if db.load_raw_auth_token().unwrap().is_none() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        }).await.expect("callback cleanup should retry after storage recovers");
        assert!(db.web_remote_get_session("account-browser").unwrap().revoked);
        assert_eq!(auth_state.session_snapshot(|| ()).0, generation + 1);
    }

    #[test]
    fn stale_session_generation_cannot_commit_after_account_replacement() {
        let state = AuthState::default();
        let (generation, value) = state.session_snapshot(|| "user-a");
        assert_eq!(value, "user-a");

        let (replacement_generation, replacement) =
            state.replace_session_with_generation(|| "user-b-installed");
        assert_eq!(replacement, "user-b-installed");
        assert_eq!(replacement_generation, generation + 1);
        assert!(state
            .commit_if_session_current(generation, || "stale-user-a")
            .is_none());
        assert_eq!(
            state.commit_if_session_current(replacement_generation, || "user-b"),
            Some("user-b")
        );

        let (cleared_generation, cleared) = state
            .replace_session_if_current(replacement_generation, || Ok(Some("signed-out")))
            .unwrap()
            .expect("the current session can be definitively cleared");
        assert_eq!(cleared, "signed-out");
        assert_eq!(cleared_generation, replacement_generation + 1);
        assert!(state
            .commit_if_session_current(replacement_generation, || "late-user-b")
            .is_none());

        let (current_generation, ()) = state.session_snapshot(|| ());
        assert_eq!(
            state.commit_if_session_current(current_generation, || "user-b"),
            Some("user-b")
        );
    }

    #[test]
    fn csrf_state_expired_token_fails() {
        let state = AuthState::default();
        {
            let mut states = state.csrf_states.lock().unwrap();
            // 660s > the 600s cutoff used by validate_csrf_state, so this
            // entry must be treated as expired. SystemTime subtraction is
            // safe here because current wall-clock time is ~56 years past
            // the Unix epoch — 660s subtraction never underflows.
            let expired = SystemTime::now() - std::time::Duration::from_secs(660);
            states.insert(
                "expired-state".into(),
                (
                    expired,
                    OAuthLaunch {
                        generation: 0,
                        revision: 0,
                    },
                ),
            );
        }
        assert!(!state.validate_csrf_state("expired-state"));
    }

    #[test]
    fn token_expiry_check() {
        assert!(!is_token_expired("2099-12-31T23:59:59Z"));
        assert!(is_token_expired("2000-01-01T00:00:00Z"));
        assert!(is_token_expired("not-a-date"));
    }

    // ── Security tests for cached user data ─────────────────────────

    fn test_user() -> AuthUser {
        AuthUser {
            id: "usr-sec-test-9283".into(),
            email: "sectest@example.com".into(),
            name: Some("Security Test User".into()),
            image: None,
        }
    }

    #[test]
    fn encryption_integrity_with_user_data() {
        let db = test_db();
        let token = "sec-token-integrity-xK9mZ";
        let expires = "2099-01-01T00:00:00Z";
        let user = test_user();
        save_auth(&db, token, expires, Some(&user)).unwrap();

        // Read raw encrypted bytes from SQLite — must NOT be valid JSON
        let raw = db.load_auth_token().unwrap();
        assert!(
            serde_json::from_slice::<serde_json::Value>(&raw).is_err(),
            "raw encrypted bytes must not be valid JSON"
        );
    }

    #[test]
    fn no_plaintext_leakage_in_encrypted_data() {
        let db = test_db();
        let token = "sec-token-leakcheck-Qw7pR";
        let expires = "2099-01-01T00:00:00Z";
        let user = test_user();
        save_auth(&db, token, expires, Some(&user)).unwrap();

        let raw = db.load_auth_token().unwrap();

        let sensitive = [
            token.as_bytes(),
            user.email.as_bytes(),
            user.name.as_ref().unwrap().as_bytes(),
            user.id.as_bytes(),
        ];
        for secret in &sensitive {
            assert!(
                raw.windows(secret.len()).all(|w| w != *secret),
                "plaintext leaked in encrypted data: {:?}",
                std::str::from_utf8(secret).unwrap()
            );
        }
    }

    #[test]
    fn decryption_roundtrip_with_user() {
        let db = test_db();
        let token = "sec-token-roundtrip-Lm3nB";
        let expires = "2099-06-15T12:00:00Z";
        let user = test_user();
        save_auth(&db, token, expires, Some(&user)).unwrap();

        let (t, e) = load_token(&db).unwrap();
        assert_eq!(t, token);
        assert_eq!(e, expires);

        let cached = load_cached_user(&db).unwrap();
        assert_eq!(cached.id, user.id);
        assert_eq!(cached.email, user.email);
        assert_eq!(cached.name, user.name);
        assert_eq!(cached.image, user.image);
    }

    #[test]
    fn save_token_without_user() {
        let db = test_db();
        let token = "sec-token-compat-Hj8kW";
        let expires = "2099-01-01T00:00:00Z";

        save_token(&db, token, expires).unwrap();

        let (t, e) = load_token(&db).unwrap();
        assert_eq!(t, token);
        assert_eq!(e, expires);

        // No user was saved
        assert!(load_cached_user(&db).is_none());
    }

    #[test]
    fn corrupted_data_returns_none_gracefully() {
        let db = test_db();

        // Write garbage bytes directly into SQLite
        let garbage: Vec<u8> = (0u32..300).map(|i| (i.wrapping_mul(0xDE)) as u8).collect();
        db.save_auth_token(&garbage).unwrap();

        assert!(load_token(&db).is_none());
        assert!(load_cached_user(&db).is_none());
    }

    #[test]
    fn missing_data_returns_none_gracefully() {
        let db = test_db();

        // Empty database — no token stored
        assert!(load_token(&db).is_none());
        assert!(load_cached_user(&db).is_none());
    }

    // The cross-product derivation pin tests live in
    // `auth/derivation.rs::tests` — that's the file the algorithm
    // itself lives in, and the canary belongs next to the code.
}
