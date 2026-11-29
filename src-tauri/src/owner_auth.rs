//! The optional owner lock: a passphrase that a separate `codemux` process
//! must supply before the control socket gives it the owner's write and
//! administration access.
//!
//! With no passphrase set (the default) a same-user process that is not
//! identified as an agent gets the owner's access, as it always has. Setting
//! one closes the gap left by processes that escape agent identification (for
//! example a Git hook that outlives Git): every external caller is then
//! read-only unless its request carries the passphrase.
//!
//! Agents run as the owner's OS user and can read any file or environment
//! variable the owner can, so the passphrase is never stored, cached, or read
//! from a file, an argument, an environment variable or piped stdin. Only an
//! argon2id verifier is kept, in an owner-only file. The `codemux` CLI asks
//! for the passphrase at a hidden terminal prompt, once per command, and the
//! server checks it per request with a throttle on failures.
//!
//! The running server keeps the verifier it loaded at start, and changes it
//! only through an owner-authenticated request. Editing or deleting the file
//! while Codemux runs does not change the lock until the next start.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use serde::{Deserialize, Serialize};

use crate::agent_control::{ControlError, ErrorCode};

/// The shortest passphrase accepted, in characters. An agent can read the
/// verifier, so it must survive offline guessing at the argon2 cost below.
pub(crate) const MIN_PASSPHRASE_CHARS: usize = 12;
/// Bounds the argon2 input a socket peer can make the server hash.
pub(crate) const MAX_PASSPHRASE_BYTES: usize = 1024;

// argon2id at 64 MiB and 3 passes, as the account key derivation uses. The
// server verifies with the parameters stored in the verifier, and refuses a
// verifier sent over the socket that is weaker than this.
const M_COST_KIB: u32 = 65_536;
const T_COST: u32 = 3;
const P_COST: u32 = 1;

/// Failures before the throttle starts. After that each failure doubles the
/// wait before the next attempt, from 1 s up to [`MAX_WAIT`].
const FREE_FAILURES: u32 = 5;
const MAX_WAIT: Duration = Duration::from_secs(300);

const DIR_NAME: &str = "owner";
const FILE_NAME: &str = "verifier";

/// The passphrase as it travels in one control request. Never logged: its
/// `Debug` is redacted, and nothing stores it.
#[derive(Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct OwnerProof(String);

impl OwnerProof {
    pub(crate) fn new(passphrase: String) -> Self {
        Self(passphrase)
    }
}

impl std::fmt::Debug for OwnerProof {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OwnerProof(<redacted>)")
    }
}

// ── Verifier ─────────────────────────────────────────────────────────

fn argon2() -> Argon2<'static> {
    let params = Params::new(M_COST_KIB, T_COST, P_COST, None).expect("static argon2 parameters are valid");
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
}

/// Rejects a passphrase too short to resist offline guessing, or too long to
/// hash cheaply. Counts characters, not bytes.
pub(crate) fn check_new_passphrase(passphrase: &str) -> Result<(), String> {
    if passphrase.len() > MAX_PASSPHRASE_BYTES {
        return Err(format!("The passphrase is longer than {MAX_PASSPHRASE_BYTES} bytes."));
    }
    if passphrase.trim().chars().count() < MIN_PASSPHRASE_CHARS {
        return Err(format!(
            "Use at least {MIN_PASSPHRASE_CHARS} characters. A few unrelated words make a good owner passphrase."
        ));
    }
    Ok(())
}

/// A salted argon2id verifier (PHC string) for `passphrase`.
pub(crate) fn hash_passphrase(passphrase: &str) -> Result<String, String> {
    check_new_passphrase(passphrase)?;
    let mut salt = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut salt);
    let salt = SaltString::encode_b64(&salt).map_err(|error| format!("Could not encode the salt: {error}"))?;
    argon2()
        .hash_password(passphrase.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|error| format!("Could not hash the passphrase: {error}"))
}

/// A verifier is an argon2id PHC string with a salt and a hash.
fn parse_verifier(verifier: &str) -> Result<PasswordHash<'_>, String> {
    let hash = PasswordHash::new(verifier.trim()).map_err(|_| "not an argon2 verifier".to_string())?;
    if hash.algorithm != Algorithm::Argon2id.ident() || hash.salt.is_none() || hash.hash.is_none() {
        return Err("not a salted argon2id verifier".into());
    }
    Params::try_from(&hash).map_err(|error| format!("invalid argon2 parameters: {error}"))?;
    Ok(hash)
}

/// A verifier a client asks the server to store must be at least as costly
/// as one this module makes.
fn check_new_verifier(verifier: &str) -> Result<(), String> {
    let hash = parse_verifier(verifier)?;
    let params = Params::try_from(&hash).map_err(|error| error.to_string())?;
    if params.m_cost() < M_COST_KIB || params.t_cost() < T_COST {
        return Err("the verifier's argon2 parameters are weaker than Codemux uses".into());
    }
    Ok(())
}

fn matches(verifier: &str, passphrase: &str) -> bool {
    if passphrase.is_empty() || passphrase.len() > MAX_PASSPHRASE_BYTES {
        return false;
    }
    parse_verifier(verifier).is_ok_and(|hash| Argon2::default().verify_password(passphrase.as_bytes(), &hash).is_ok())
}

// ── Storage ──────────────────────────────────────────────────────────

/// What the verifier file holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Stored {
    /// No file: the lock is off.
    Off,
    Verifier(String),
    /// A file that is not a usable owner-only verifier. The lock stays on
    /// and nothing can unlock it until the file is replaced or removed.
    Damaged(String),
}

#[cfg(not(test))]
fn data_root() -> Result<PathBuf, String> {
    dirs::data_dir().ok_or_else(|| "Could not determine the data directory".to_string())
}

/// Unit tests never touch the developer's data directory.
#[cfg(test)]
fn data_root() -> Result<PathBuf, String> {
    Ok(std::env::temp_dir().join(format!("codemux-test-owner-lock-{}", std::process::id())))
}

/// `<data>/<app>/owner`, created owner-only.
fn lock_dir() -> Result<PathBuf, String> {
    let root = data_root()?;
    std::fs::create_dir_all(&root).map_err(|error| format!("Could not create {}: {error}", root.display()))?;
    crate::private_dir::ensure_private_dir(&root.join(crate::APP_DIR_NAME), DIR_NAME)
        .map_err(|error| format!("Could not prepare the owner lock directory: {error}"))
}

/// Where the verifier lives, for messages.
pub(crate) fn verifier_path() -> Result<PathBuf, String> {
    Ok(lock_dir()?.join(FILE_NAME))
}

pub(crate) fn read_stored() -> Stored {
    match lock_dir() {
        Ok(dir) => read_stored_in(&dir),
        Err(error) => Stored::Damaged(error),
    }
}

pub(crate) fn read_stored_in(dir: &Path) -> Stored {
    let path = dir.join(FILE_NAME);
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Stored::Off,
        Err(error) => return Stored::Damaged(format!("{} cannot be read: {error}", path.display())),
    };
    if !meta.is_file() {
        return Stored::Damaged(format!("{} is not a regular file", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // SAFETY: geteuid takes no arguments and returns the effective UID.
        if meta.uid() != unsafe { libc::geteuid() } {
            return Stored::Damaged(format!("{} is owned by another user", path.display()));
        }
        // Tighten a file whose mode was widened since it was written.
        if meta.mode() & 0o077 != 0 {
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
    }
    match std::fs::read_to_string(&path) {
        Ok(text) => match parse_verifier(&text) {
            Ok(_) => Stored::Verifier(text.trim().to_string()),
            Err(error) => Stored::Damaged(format!("{} is damaged: {error}", path.display())),
        },
        Err(error) => Stored::Damaged(format!("{} cannot be read: {error}", path.display())),
    }
}

/// Replace the verifier atomically with an owner-only file.
pub(crate) fn write_verifier_in(dir: &Path, verifier: &str) -> Result<(), String> {
    use std::io::Write;
    let mut suffix = [0u8; 8];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut suffix);
    let temp = dir.join(format!(".{FILE_NAME}.{}.tmp", suffix.iter().map(|b| format!("{b:02x}")).collect::<String>()));
    let written = crate::private_dir::create_private_file(&temp)
        .and_then(|mut file| {
            file.write_all(verifier.as_bytes())?;
            file.write_all(b"\n")?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&temp, dir.join(FILE_NAME)));
    if let Err(error) = written {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("Could not save the owner lock: {error}"));
    }
    Ok(())
}

/// Remove the verifier. `false` when there was none.
pub(crate) fn remove_verifier_in(dir: &Path) -> Result<bool, String> {
    match std::fs::remove_file(dir.join(FILE_NAME)) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("Could not remove the owner lock: {error}")),
    }
}

// ── Server state ─────────────────────────────────────────────────────

struct ServerLock {
    stored: Stored,
    failures: u32,
    retry_at: Option<Instant>,
}

impl ServerLock {
    fn loaded() -> Self {
        Self { stored: read_stored(), failures: 0, retry_at: None }
    }

    /// Check one proof, counting failures.
    fn verify(&mut self, proof: &OwnerProof, now: Instant) -> Result<(), ControlError> {
        if let Some(retry_at) = self.retry_at.filter(|at| *at > now) {
            let wait = (retry_at - now).as_secs().max(1);
            return Err(ControlError::new(
                ErrorCode::OwnerProofRejected,
                format!("Too many incorrect owner passphrases. Try again in {wait} s."),
            ));
        }
        let verifier = match &self.stored {
            Stored::Verifier(verifier) => verifier,
            Stored::Damaged(reason) => {
                return Err(ControlError::new(
                    ErrorCode::OwnerProofRejected,
                    format!("The owner lock cannot be checked: {reason}. Stop Codemux, then remove that file to turn the lock off."),
                ));
            }
            Stored::Off => return Ok(()),
        };
        if matches(verifier, &proof.0) {
            self.failures = 0;
            self.retry_at = None;
            return Ok(());
        }
        self.failures = self.failures.saturating_add(1);
        if self.failures >= FREE_FAILURES {
            let doublings = (self.failures - FREE_FAILURES).min(16);
            self.retry_at = Some(now + Duration::from_secs(1u64 << doublings).min(MAX_WAIT));
        }
        Err(ControlError::new(ErrorCode::OwnerProofRejected, "The owner passphrase is incorrect."))
    }
}

/// `None` until the control server starts or first asks.
static SERVER: Mutex<Option<ServerLock>> = Mutex::new(None);

fn with_server<T>(f: impl FnOnce(&mut ServerLock) -> T) -> T {
    let mut guard = SERVER.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    f(guard.get_or_insert_with(ServerLock::loaded))
}

/// Load the lock as the control server starts listening. Later changes to
/// the file are not picked up until the next start.
pub(crate) fn load_for_server() {
    let mut guard = SERVER.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard = Some(ServerLock::loaded());
}

/// Whether the running server requires owner proof from external callers.
pub(crate) fn lock_enabled() -> bool {
    with_server(|lock| lock.stored != Stored::Off)
}

/// Check a request's proof (blocking: argon2 runs here). Concurrent checks
/// wait for each other, so the throttle bounds the guessing rate.
pub(crate) fn verify_proof(proof: &OwnerProof) -> Result<(), ControlError> {
    with_server(|lock| lock.verify(proof, Instant::now()))
}

/// Status for `owner_lock_status`.
pub(crate) fn server_status() -> serde_json::Value {
    with_server(|lock| match &lock.stored {
        Stored::Off => serde_json::json!({ "enabled": false }),
        Stored::Verifier(_) => serde_json::json!({ "enabled": true }),
        Stored::Damaged(reason) => serde_json::json!({ "enabled": true, "damaged": reason }),
    })
}

/// `owner_lock_set`: store a client-made verifier. Replacing an existing one
/// needs `replace`, which the caller only sends with a valid proof.
pub(crate) fn server_set(verifier: &str, replace: bool) -> Result<serde_json::Value, String> {
    check_new_verifier(verifier).map_err(|error| format!("invalid_arguments: {error}"))?;
    with_server(|lock| {
        if lock.stored != Stored::Off && !replace {
            return Err("invalid_arguments: An owner passphrase is already set; use `codemux owner passphrase change`".to_string());
        }
        write_verifier_in(&lock_dir()?, verifier.trim())?;
        lock.stored = Stored::Verifier(verifier.trim().to_string());
        lock.failures = 0;
        lock.retry_at = None;
        Ok(serde_json::json!({ "enabled": true }))
    })
}

/// `owner_lock_clear`: turn the lock off.
pub(crate) fn server_clear() -> Result<serde_json::Value, String> {
    with_server(|lock| {
        let removed = remove_verifier_in(&lock_dir()?)?;
        lock.stored = Stored::Off;
        lock.failures = 0;
        lock.retry_at = None;
        Ok(serde_json::json!({ "enabled": false, "removed": removed }))
    })
}

// ── Offline management (no backend running) ─────────────────────────

/// Check `passphrase` against a stored verifier without a server, for the
/// offline `change` and `clear` paths.
pub(crate) fn offline_matches(stored: &Stored, passphrase: &str) -> Result<(), String> {
    match stored {
        Stored::Off => Err("No owner passphrase is set.".into()),
        Stored::Damaged(reason) => Err(format!("The owner lock cannot be checked: {reason}")),
        Stored::Verifier(verifier) if matches(verifier, passphrase) => Ok(()),
        Stored::Verifier(_) => Err("The owner passphrase is incorrect.".into()),
    }
}

pub(crate) fn offline_write(verifier: &str) -> Result<(), String> {
    write_verifier_in(&lock_dir()?, verifier)
}

pub(crate) fn offline_remove() -> Result<bool, String> {
    remove_verifier_in(&lock_dir()?)
}

// ── Prompt ───────────────────────────────────────────────────────────

/// Whether a person can answer a hidden prompt here: stdin and stderr are
/// both a terminal. Scripts and pipes cannot supply the passphrase.
pub(crate) fn can_prompt() -> bool {
    use std::io::IsTerminal;
    std::io::stdin().is_terminal() && std::io::stderr().is_terminal()
}

/// Ask for the passphrase without echo. Never reads piped input.
pub(crate) fn prompt(label: &str) -> Result<String, String> {
    if !can_prompt() {
        return Err(NO_TERMINAL.into());
    }
    rpassword::prompt_password(label).map_err(|error| format!("Could not read the passphrase: {error}"))
}

pub(crate) const NO_TERMINAL: &str = "The owner lock is on. This command needs the owner passphrase, which Codemux reads only at an interactive terminal prompt; run it from a terminal, not a script or pipe.";

/// A cheap verifier, so tests do not spend seconds in debug argon2. The
/// server checks a stored verifier with its own parameters.
#[cfg(test)]
pub(crate) fn test_weak_verifier(passphrase: &str) -> String {
    let params = Params::new(8, 1, 1, None).unwrap();
    let salt = SaltString::encode_b64(b"0123456789abcdef").unwrap();
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password(passphrase.as_bytes(), &salt)
        .unwrap()
        .to_string()
}

/// Turn the lock on for this test process's server. Only for tests that run
/// in their own process (`test_isolation::isolated`): the lock is global.
#[cfg(test)]
pub(crate) fn test_lock_with(passphrase: &str) {
    write_verifier_in(&lock_dir().unwrap(), &test_weak_verifier(passphrase)).unwrap();
    load_for_server();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn weak_verifier(passphrase: &str) -> String {
        test_weak_verifier(passphrase)
    }

    #[test]
    fn short_or_huge_passphrases_are_refused() {
        assert!(check_new_passphrase("short").is_err());
        assert!(check_new_passphrase("   short  one   ").is_err(), "surrounding spaces do not count");
        assert!(check_new_passphrase("correct horse battery").is_ok());
        assert!(check_new_passphrase(&"x".repeat(MAX_PASSPHRASE_BYTES + 1)).is_err());
        assert!(check_new_passphrase("ééééééééééé").is_err(), "characters, not bytes");
    }

    #[test]
    fn verifier_round_trips_and_is_salted() {
        let verifier = weak_verifier("correct horse battery");
        assert!(matches(&verifier, "correct horse battery"));
        assert!(!matches(&verifier, "correct horse batterY"));
        assert!(!matches(&verifier, ""));
        assert!(!verifier.contains("correct horse"));
        assert!(check_new_verifier(&verifier).is_err(), "weak parameters cannot be set over the socket");
        assert!(parse_verifier("$pbkdf2-sha256$i=1$c2FsdA$aGFzaA").is_err());
        assert!(parse_verifier("plain text").is_err());
    }

    #[test]
    fn hashed_passphrase_uses_production_parameters() {
        let verifier = hash_passphrase("correct horse battery").unwrap();
        assert!(verifier.starts_with("$argon2id$v=19$m=65536,t=3,p=1$"), "{verifier}");
        check_new_verifier(&verifier).unwrap();
        assert_ne!(verifier, hash_passphrase("correct horse battery").unwrap(), "each verifier has its own salt");
    }

    #[test]
    fn verifier_file_is_owner_only_and_never_holds_the_passphrase() {
        let root = tempfile::tempdir().unwrap();
        let dir = crate::private_dir::ensure_private_dir(root.path(), "owner").unwrap();
        assert_eq!(read_stored_in(&dir), Stored::Off);
        let verifier = weak_verifier("correct horse battery");
        write_verifier_in(&dir, &verifier).unwrap();
        let path = dir.join(FILE_NAME);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("correct horse battery"));
        assert_eq!(read_stored_in(&dir), Stored::Verifier(verifier.clone()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(read_stored_in(&dir), Stored::Verifier(verifier));
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600, "a widened file is tightened");
        }
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no temporary file is left behind");
        std::fs::write(&path, "garbage").unwrap();
        assert!(matches!(read_stored_in(&dir), Stored::Damaged(_)), "a damaged file keeps the lock on");
        assert!(remove_verifier_in(&dir).unwrap());
        assert!(!remove_verifier_in(&dir).unwrap());
        assert_eq!(read_stored_in(&dir), Stored::Off);
    }

    #[test]
    fn failures_are_throttled_and_success_resets() {
        let mut lock = ServerLock {
            stored: Stored::Verifier(weak_verifier("correct horse battery")),
            failures: 0,
            retry_at: None,
        };
        let right = OwnerProof::new("correct horse battery".into());
        let wrong = OwnerProof::new("wrong horse battery".into());
        let start = Instant::now();
        lock.verify(&right, start).unwrap();
        for _ in 0..FREE_FAILURES {
            let error = lock.verify(&wrong, start).unwrap_err();
            assert_eq!(error.code, ErrorCode::OwnerProofRejected);
            assert!(error.message.contains("incorrect"), "{error}");
        }
        let throttled = lock.verify(&right, start).unwrap_err();
        assert!(throttled.message.contains("Too many"), "even the right passphrase waits: {throttled}");
        lock.verify(&right, start + Duration::from_secs(1)).unwrap();
        assert_eq!(lock.failures, 0);
        // The wait doubles while failures continue, up to the cap.
        lock.failures = FREE_FAILURES + 20;
        let _ = lock.verify(&wrong, start);
        assert_eq!(lock.retry_at, Some(start + MAX_WAIT));
    }

    #[test]
    fn a_damaged_lock_refuses_every_proof() {
        let mut lock = ServerLock { stored: Stored::Damaged("x".into()), failures: 0, retry_at: None };
        let error = lock.verify(&OwnerProof::new("anything at all".into()), Instant::now()).unwrap_err();
        assert_eq!(error.code, ErrorCode::OwnerProofRejected);
        assert_eq!(lock.failures, 0, "not a guess");
    }

    #[test]
    fn proof_debug_is_redacted() {
        let proof = OwnerProof::new("correct horse battery".into());
        assert_eq!(format!("{proof:?}"), "OwnerProof(<redacted>)");
        assert_eq!(serde_json::to_value(&proof).unwrap(), serde_json::json!("correct horse battery"));
    }
}
