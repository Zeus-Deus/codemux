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
        // Tighten a file whose mode was widened since it was written. One
        // that cannot be made owner-only again is not trusted.
        if meta.mode() & 0o077 != 0 {
            if let Err(error) = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)) {
                return Stored::Damaged(format!("{} is readable by others and cannot be made owner-only: {error}", path.display()));
            }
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

/// What a request's owner access rests on, captured when the request is
/// authorized. A lock change re-checks it under the same guard that applies
/// the change, so authorization from a lock state that has since changed
/// cannot overwrite or remove a newer verifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OwnerGrant {
    /// No owner access from the lock (an agent, or no valid proof).
    None,
    /// This app process itself, or a trusted in-process caller.
    App,
    /// The lock was off at this generation.
    Unlocked(u64),
    /// A proof matched the verifier of this generation.
    Proven(u64),
}

/// How a socket request stands against the lock, from one snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Authorized {
    /// The lock is on and the request carried no usable proof.
    pub(crate) unproven: bool,
    pub(crate) grant: OwnerGrant,
}

const LOCK_CHANGED: &str = "invalid_arguments: The owner lock changed while this request was checked; try again";

struct ServerLock {
    stored: Stored,
    /// Bumped by every committed change, and by each load.
    generation: u64,
    failures: u32,
    retry_at: Option<Instant>,
}

impl ServerLock {
    fn loaded(generation: u64) -> Self {
        Self { stored: read_stored(), generation, failures: 0, retry_at: None }
    }

    /// Decide a request's standing from the current state: off, or a proof
    /// checked now. A wrong or throttled proof refuses the request.
    fn authorize(&mut self, proof: Option<&OwnerProof>, now: Instant) -> Result<Authorized, ControlError> {
        if self.stored == Stored::Off {
            return Ok(Authorized { unproven: false, grant: OwnerGrant::Unlocked(self.generation) });
        }
        match proof {
            Some(proof) => {
                self.verify(proof, now)?;
                Ok(Authorized { unproven: false, grant: OwnerGrant::Proven(self.generation) })
            }
            None => Ok(Authorized { unproven: true, grant: OwnerGrant::None }),
        }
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

    /// The grant must come from the state as it is now.
    fn check_grant(&self, grant: OwnerGrant) -> Result<(), String> {
        match grant {
            OwnerGrant::App => Ok(()),
            OwnerGrant::Unlocked(generation) | OwnerGrant::Proven(generation) if generation == self.generation => Ok(()),
            OwnerGrant::Unlocked(_) | OwnerGrant::Proven(_) => Err(LOCK_CHANGED.into()),
            OwnerGrant::None => Err("access_denied: Changing the owner lock needs the owner's access".into()),
        }
    }

    /// Write the file, then the memory, under the caller's guard: a failed
    /// write leaves both as they were.
    fn set(&mut self, dir: &Path, verifier: &str, replace: bool, grant: OwnerGrant) -> Result<serde_json::Value, String> {
        check_new_verifier(verifier).map_err(|error| format!("invalid_arguments: {error}"))?;
        self.check_grant(grant)?;
        if self.stored != Stored::Off && !replace {
            return Err("invalid_arguments: An owner passphrase is already set; use `codemux owner passphrase change`".to_string());
        }
        if self.stored == Stored::Off && replace {
            return Err("invalid_arguments: No owner passphrase is set; use `codemux owner passphrase set`".to_string());
        }
        write_verifier_in(dir, verifier.trim())?;
        self.stored = Stored::Verifier(verifier.trim().to_string());
        self.committed();
        Ok(serde_json::json!({ "enabled": true }))
    }

    fn clear(&mut self, dir: &Path, grant: OwnerGrant) -> Result<serde_json::Value, String> {
        self.check_grant(grant)?;
        let removed = remove_verifier_in(dir)?;
        self.stored = Stored::Off;
        self.committed();
        Ok(serde_json::json!({ "enabled": false, "removed": removed }))
    }

    fn committed(&mut self) {
        self.generation += 1;
        self.failures = 0;
        self.retry_at = None;
    }
}

/// `None` until the control server starts or first asks.
static SERVER: Mutex<Option<ServerLock>> = Mutex::new(None);

fn with_server<T>(f: impl FnOnce(&mut ServerLock) -> T) -> T {
    let mut guard = SERVER.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    f(guard.get_or_insert_with(|| ServerLock::loaded(0)))
}

/// Load the lock as the control server starts listening. Later changes to
/// the file are not picked up until the next start.
pub(crate) fn load_for_server() {
    let mut guard = SERVER.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let generation = guard.as_ref().map_or(0, |lock| lock.generation + 1);
    *guard = Some(ServerLock::loaded(generation));
}

/// Whether the running server requires owner proof from external callers.
pub(crate) fn lock_enabled() -> bool {
    with_server(|lock| lock.stored != Stored::Off)
}

/// A socket request's standing against the lock (blocking: argon2 runs
/// here). Concurrent checks wait for each other, so the throttle bounds the
/// guessing rate.
pub(crate) fn authorize(proof: Option<&OwnerProof>) -> Result<Authorized, ControlError> {
    with_server(|lock| lock.authorize(proof, Instant::now()))
}

/// Status for `owner_lock_status`.
pub(crate) fn server_status() -> serde_json::Value {
    with_server(|lock| match &lock.stored {
        Stored::Off => serde_json::json!({ "enabled": false }),
        Stored::Verifier(_) => serde_json::json!({ "enabled": true }),
        Stored::Damaged(reason) => serde_json::json!({ "enabled": true, "damaged": reason }),
    })
}

/// `owner_lock_set`: store a client-made verifier, if `grant` still matches
/// the lock. Replacing needs `replace`, setting a first one must not have it.
pub(crate) fn server_set(verifier: &str, replace: bool, grant: OwnerGrant) -> Result<serde_json::Value, String> {
    with_server(|lock| lock.set(&lock_dir()?, verifier, replace, grant))
}

/// `owner_lock_clear`: turn the lock off, if `grant` still matches it.
pub(crate) fn server_clear(grant: OwnerGrant) -> Result<serde_json::Value, String> {
    with_server(|lock| lock.clear(&lock_dir()?, grant))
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

pub(crate) const OFFLINE_LOCK_CHANGED: &str = "The owner lock changed while this command ran; nothing was changed. Run it again.";

/// Replace the stored verifier with `next` (or remove it with `None`), only
/// if the file still holds exactly `expected`, the state the command checked
/// before its prompts. The caller holds the layout lock, which every offline
/// lock change takes, so nothing else changes the file between this read and
/// the write.
pub(crate) fn offline_replace(expected: &Stored, next: Option<&str>) -> Result<(), String> {
    offline_replace_in(&lock_dir()?, expected, next)
}

fn offline_replace_in(dir: &Path, expected: &Stored, next: Option<&str>) -> Result<(), String> {
    if &read_stored_in(dir) != expected {
        return Err(OFFLINE_LOCK_CHANGED.into());
    }
    match next {
        Some(verifier) => write_verifier_in(dir, verifier),
        None => remove_verifier_in(dir).map(|_| ()),
    }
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
            generation: 0,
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
        let mut lock = ServerLock { stored: Stored::Damaged("x".into()), generation: 0, failures: 0, retry_at: None };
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

    /// A verifier with production parameters that nothing needs to match:
    /// these tests only store it.
    fn stored_verifier(salt: &str) -> String {
        format!("$argon2id$v=19$m=65536,t=3,p=1${salt}$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g")
    }

    fn server_in(dir: &Path, stored: Stored) -> ServerLock {
        if let Stored::Verifier(verifier) = &stored {
            write_verifier_in(dir, verifier).unwrap();
        }
        ServerLock { stored, generation: 7, failures: 0, retry_at: None }
    }

    fn private_dir() -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let dir = crate::private_dir::ensure_private_dir(root.path(), "owner").unwrap();
        (root, dir)
    }

    const RIGHT: &str = "correct horse battery";

    #[test]
    fn two_sets_authorized_with_the_lock_off_let_exactly_one_win() {
        let (_root, dir) = private_dir();
        let mut lock = server_in(&dir, Stored::Off);
        let first = lock.authorize(None, Instant::now()).unwrap();
        let second = lock.authorize(None, Instant::now()).unwrap();
        assert_eq!(first.grant, OwnerGrant::Unlocked(7));
        assert!(!first.unproven);
        lock.set(&dir, &stored_verifier("Zmlyc3RzYWx0"), false, first.grant).unwrap();
        let lost = lock.set(&dir, &stored_verifier("c2Vjb25kc2FsdA"), false, second.grant).unwrap_err();
        assert_eq!(lost, LOCK_CHANGED);
        assert_eq!(read_stored_in(&dir), Stored::Verifier(stored_verifier("Zmlyc3RzYWx0")));
        assert_eq!(lock.stored, read_stored_in(&dir), "memory and file agree");
        // And with the lock now on, a request without a proof gets no grant.
        let after = lock.authorize(None, Instant::now()).unwrap();
        assert!(after.unproven);
        assert_eq!(lock.set(&dir, &stored_verifier("dGhpcmQ"), true, after.grant).unwrap_err(),
            "access_denied: Changing the owner lock needs the owner's access");
    }

    #[test]
    fn a_change_authorized_before_another_change_or_clear_fails() {
        for first_is_clear in [false, true] {
            let (_root, dir) = private_dir();
            let mut lock = server_in(&dir, Stored::Verifier(weak_verifier(RIGHT)));
            let proof = OwnerProof::new(RIGHT.into());
            let first = lock.authorize(Some(&proof), Instant::now()).unwrap().grant;
            let second = lock.authorize(Some(&proof), Instant::now()).unwrap().grant;
            assert_eq!((first, second), (OwnerGrant::Proven(7), OwnerGrant::Proven(7)));
            if first_is_clear {
                lock.clear(&dir, first).unwrap();
            } else {
                lock.set(&dir, &stored_verifier("bmV3ZXI"), true, first).unwrap();
            }
            let committed = read_stored_in(&dir);
            let stale_change = lock.set(&dir, &stored_verifier("c3RhbGU"), true, second).unwrap_err();
            assert_eq!(stale_change, LOCK_CHANGED, "first_is_clear={first_is_clear}");
            assert_eq!(lock.clear(&dir, second).unwrap_err(), LOCK_CHANGED);
            assert_eq!(read_stored_in(&dir), committed, "the newer state stays");
            assert_eq!(lock.stored, committed, "memory and file agree");
            assert_eq!(lock.generation, 8);
        }
    }

    #[test]
    fn concurrent_lock_changes_commit_one_at_a_time() {
        use std::sync::{Arc, Barrier};
        let (_root, dir) = private_dir();
        let lock = Arc::new(Mutex::new(server_in(&dir, Stored::Off)));
        let barrier = Arc::new(Barrier::new(8));
        let results: Vec<Result<serde_json::Value, String>> = (0..8)
            .map(|n| {
                let (lock, barrier, dir) = (lock.clone(), barrier.clone(), dir.clone());
                std::thread::spawn(move || {
                    // Each is authorized against the same state, as eight
                    // requests arriving together would be.
                    let grant = lock.lock().unwrap().authorize(None, Instant::now()).unwrap().grant;
                    barrier.wait();
                    let salt = format!("c2FsdC{n}");
                    lock.lock().unwrap().set(&dir, &stored_verifier(&salt), false, grant)
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1, "{results:?}");
        assert!(results.iter().filter_map(|result| result.as_ref().err()).all(|error| error == LOCK_CHANGED));
        let lock = lock.lock().unwrap();
        assert_eq!(lock.stored, read_stored_in(&dir));
    }

    #[test]
    fn the_app_itself_may_change_the_lock_in_any_state() {
        let (_root, dir) = private_dir();
        let mut lock = server_in(&dir, Stored::Verifier(weak_verifier(RIGHT)));
        lock.set(&dir, &stored_verifier("YXBw"), true, OwnerGrant::App).unwrap();
        lock.clear(&dir, OwnerGrant::App).unwrap();
        assert_eq!(read_stored_in(&dir), Stored::Off);
        assert!(lock.set(&dir, &stored_verifier("YXBw"), true, OwnerGrant::App).is_err(), "nothing to replace");
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_write_leaves_the_file_and_the_server_unchanged() {
        use std::os::unix::fs::PermissionsExt;
        let (_root, dir) = private_dir();
        let before = Stored::Verifier(weak_verifier(RIGHT));
        let mut lock = server_in(&dir, before.clone());
        let grant = lock.authorize(Some(&OwnerProof::new(RIGHT.into())), Instant::now()).unwrap().grant;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let failed = lock.set(&dir, &stored_verifier("ZmFpbA"), true, grant);
        let removal = lock.clear(&dir, grant);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(failed.is_err() && removal.is_err(), "{failed:?} {removal:?}");
        assert_eq!(lock.stored, before);
        assert_eq!(read_stored_in(&dir), before);
        assert_eq!(lock.generation, 7, "nothing was committed");
        lock.set(&dir, &stored_verifier("b2theQ"), true, grant).expect("the same grant still works");
    }

    #[test]
    fn offline_changes_apply_only_to_the_verifier_that_was_checked() {
        let (_root, dir) = private_dir();
        let checked = Stored::Verifier(weak_verifier(RIGHT));
        write_verifier_in(&dir, &weak_verifier(RIGHT)).unwrap();
        // Another offline command replaces it while this one prompts.
        write_verifier_in(&dir, &weak_verifier("another horse battery")).unwrap();
        let newer = read_stored_in(&dir);
        assert_eq!(offline_replace_in(&dir, &checked, Some(&stored_verifier("bWluZQ"))).unwrap_err(), OFFLINE_LOCK_CHANGED);
        assert_eq!(offline_replace_in(&dir, &checked, None).unwrap_err(), OFFLINE_LOCK_CHANGED);
        assert_eq!(read_stored_in(&dir), newer, "the newer verifier stays");
        assert_eq!(offline_replace_in(&dir, &Stored::Off, Some(&stored_verifier("bWluZQ"))).unwrap_err(), OFFLINE_LOCK_CHANGED,
            "a set checked against no lock fails once one exists");
        offline_replace_in(&dir, &newer, None).unwrap();
        assert_eq!(read_stored_in(&dir), Stored::Off);
        offline_replace_in(&dir, &Stored::Off, Some(&stored_verifier("bWluZQ"))).unwrap();
        assert_eq!(read_stored_in(&dir), Stored::Verifier(stored_verifier("bWluZQ")));
    }
}
