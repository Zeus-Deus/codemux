//! Headless account sign-in for the `codemux` CLI.
//!
//! Until this existed, signing a machine into a Codemux account was only
//! possible from the desktop GUI (the `signin_email` / `start_oauth_flow`
//! Tauri commands). That made relay-mode a chicken-and-egg problem on a
//! VPS reached over SSH: device registration needs a signed-in account,
//! but signing in needed a display. `codemux login` closes that loop —
//! it runs standalone (no GUI, no running instance, no control socket)
//! and writes **exactly** the state a GUI sign-in writes, so
//! `build_headless_app()`, `codemux serve`, and a later GUI launch all
//! read the session back through the ordinary `load_token` /
//! `load_cached_user` path.
//!
//! Persisted-state parity with `commands::auth::signin_email`:
//!
//! | step                                    | GUI | CLI |
//! |-----------------------------------------|-----|-----|
//! | `derive_auth_secret(password, email)`   | yes | yes |
//! | POST `/api/auth/desktop/signin`         | yes | yes |
//! | Persist token, cached user, and auth method | yes | yes |
//! | `AuthState::set_auth_method` (in-memory)| yes | n/a — no live app |
//! | `auth-state-changed` / `sync-state-changed` events | yes | n/a — no webview |
//!
//! The two GUI-only steps are process-local (a `Mutex<Option<String>>` in
//! the running app and two webview events); neither is persisted, and the
//! persisted `auth_method` written here is what a cold-start `refresh_session`
//! restores anyway. So the on-disk result is byte-for-byte the same record.
//!
//! Everything the raw password touches is confined to
//! [`resolve_password`] and [`verify_email_sign_in`], which immediately stretch it into
//! an [`AuthSecret`](crate::auth::AuthSecret) and drop the original — the
//! typed boundary in `auth/api.rs` makes it a compile error to send the
//! raw value to the server.

use std::io::{BufRead, IsTerminal, Write};

use serde::{Deserialize, Serialize};

use crate::auth::{
    api_base_url, api_client, derive_auth_secret, is_token_expired, load_auth_record,
    login_email_api, save_auth_at_revision, AuthApiError, AuthUser, SIGN_IN_SESSION_CHANGED,
};
#[cfg(test)]
use crate::auth::{
    clear_token, load_cached_user, load_stored_auth_method, load_token, save_auth,
    save_auth_with_method,
};
use crate::database::DatabaseStore;

/// Environment variable accepted in place of an interactive prompt. Meant
/// for container / CI harnesses that have no TTY; always warns, because a
/// password in the environment is visible to anything that can read
/// `/proc/<pid>/environ` and tends to end up in shell history.
pub const PASSWORD_ENV: &str = "CODEMUX_PASSWORD";

// ── Errors ───────────────────────────────────────────────────────

/// Why a CLI sign-in failed. Kept as a small enum (rather than a bare
/// `String`) so the *non-enumerating* mapping is testable: every
/// server-side rejection — wrong password, unknown address, unverified
/// address — collapses into the single [`LoginError::Credentials`]
/// message. Mirroring the API's stance matters because `codemux login`
/// is reachable from any shell, so a chatty error would turn the CLI
/// into an account-existence oracle.
#[derive(Debug)]
pub(crate) enum LoginError {
    /// The API was unreachable / the request never completed.
    Network(String),
    /// The API rejected the credentials. Deliberately carries no detail.
    Credentials,
    /// The API rejected a pasted bearer (`--token`). Like
    /// [`LoginError::Credentials`], carries no server detail — expired and
    /// invalid must be indistinguishable from the outside.
    Token,
    /// The local API URL policy rejected the configured origin before a request.
    Config(String),
    /// Something local went wrong (no TTY, derivation failure, DB write).
    Local(String),
}

impl LoginError {
    pub(crate) fn user_message(&self) -> String {
        match self {
            LoginError::Network(detail) => format!(
                "Could not reach the Codemux API at {base} ({detail}). \
                 Check the network connection, or set CODEMUX_API_URL if \
                 you are pointing at a different server.",
                base =
                    crate::auth::api_base_url().unwrap_or_else(|_| "the configured server".into()),
            ),
            LoginError::Credentials => "Sign-in failed. Check the email address \
                 and password, and make sure the address has been verified."
                .to_string(),
            LoginError::Token => "That token was not accepted. Copy the session \
                 token again from a machine that is signed in — tokens expire, \
                 and a truncated paste looks the same as an invalid one."
                .to_string(),
            LoginError::Config(detail) => detail.clone(),
            LoginError::Local(detail) => detail.clone(),
        }
    }
}

/// Map a typed `auth::api` error onto a [`LoginError`].
///
/// Only a transport or local configuration error is safe to describe. The
/// server's rejection message is not,
/// because Better Auth distinguishes "email not verified" from "invalid
/// credentials" and repeating that would leak whether an account exists.
pub(crate) fn classify_api_error(error: AuthApiError) -> LoginError {
    match error {
        AuthApiError::Transport(detail) => LoginError::Network(detail),
        AuthApiError::Redirect => LoginError::Config(
            "The authentication endpoint redirected the request. Check CODEMUX_API_URL or your proxy configuration."
                .into(),
        ),
        AuthApiError::Config(detail) => LoginError::Config(detail),
        AuthApiError::Client(detail) => LoginError::Local(detail),
        AuthApiError::Parse(detail) => LoginError::Local(format!(
            "The Codemux API returned an unexpected response ({detail})."
        )),
        AuthApiError::Rejected(_) => LoginError::Credentials,
    }
}

// ── Sign-in ──────────────────────────────────────────────────────

/// An API-verified email session waiting for a local settings write. `connect`
/// can hold this across its ownership check without keeping the layout lock
/// across the network request. `revision` is the saved-session revision read
/// before verification, so a sign-in that completes elsewhere in between is
/// not overwritten. With an instance running, `connect` hands it to that
/// instance inside its owner-gated request, which saves it only after the
/// request is authorized. It holds a session token: never log it.
#[derive(Serialize, Deserialize)]
pub(crate) struct VerifiedEmailSignIn {
    revision: i64,
    token: String,
    expires_at: String,
    user: AuthUser,
}

/// Validate credentials with the API without changing the local account.
/// Takes the password by value and drops it as soon as the `AuthSecret` is
/// derived, exactly like `commands::auth::signin_email`.
async fn verify_email_sign_in(
    db: &DatabaseStore,
    email: &str,
    password: String,
) -> Result<VerifiedEmailSignIn, LoginError> {
    let email = email.trim();
    if email.is_empty() || password.is_empty() {
        return Err(LoginError::Local(
            "Email and password are required.".to_string(),
        ));
    }
    // A local URL policy error must not be classified as a server-side
    // rejection of the user's credentials.
    api_base_url().map_err(LoginError::Config)?;

    let revision = db.auth_session_revision().map_err(LoginError::Local)?;

    // Same zero-knowledge derivation the GUI runs: the server only ever
    // sees the stretched secret. `login_email_api` takes `&AuthSecret`,
    // so the compiler refuses to let the raw password past this line.
    let auth_secret = derive_auth_secret(&password, email)
        .map_err(|e| LoginError::Local(format!("Could not derive the auth secret: {e}")))?;
    drop(password);

    let api_resp = login_email_api(email, &auth_secret)
        .await
        .map_err(classify_api_error)?;

    Ok(VerifiedEmailSignIn {
        revision,
        token: api_resp.token,
        expires_at: api_resp.expires_at,
        user: AuthUser {
            id: api_resp.user.id,
            email: api_resp.user.email,
            name: api_resp.user.name,
            image: api_resp.user.image,
        },
    })
}

/// Persist a verified session through the same path as desktop sign-in,
/// refusing it if the saved session changed since verification began.
fn persist_email_sign_in(db: &DatabaseStore, verified: VerifiedEmailSignIn) -> Result<AuthUser, LoginError> {
    save_auth_at_revision(
        db,
        verified.revision,
        &verified.token,
        &verified.expires_at,
        Some(&verified.user),
        "email",
    )
    .map_err(|e| LoginError::Local(format!("Could not persist the session: {e}")))?
    .ok_or_else(|| LoginError::Local(SIGN_IN_SESSION_CHANGED.into()))?;

    Ok(verified.user)
}

/// Sign in against `db`, persisting the same record the GUI persists.
pub(crate) async fn sign_in(
    db: &DatabaseStore,
    email: &str,
    password: String,
) -> Result<AuthUser, LoginError> {
    let verified = verify_email_sign_in(db, email, password).await?;
    persist_email_sign_in(db, verified)
}

// ── Bearer-token sign-in ─────────────────────────────────────────
//
// The escape hatch for an account that has no password at all: a
// GitHub-OAuth-only user cannot complete the email/password flow above,
// and the OAuth flow itself needs a browser + a loopback callback, which
// a headless VPS reached over SSH has neither of. `codemux login --token`
// closes that gap — sign in on a machine that *does* have a browser, copy
// the session bearer, and paste it at the hidden prompt (or pipe it in).
//
// The token is not trusted on faith: it is verified against
// `/api/auth/desktop/verify` (the same endpoint a cold-start `refresh_session`
// uses) before anything is written, so a typo'd or expired paste fails
// loudly instead of leaving a session that only breaks later. The verify
// response is also where the profile and the real expiry come from — the
// user is never asked to supply either.

/// The `GET /api/auth/desktop/verify` response. Deliberately a local
/// shape rather than a re-export: `auth::mod`'s equivalent is private and
/// its only caller is the blocking OAuth-callback path, whose client
/// cannot be used from async code.
#[derive(Debug, Deserialize)]
struct VerifyResponse {
    user: VerifyUser,
    session: VerifySession,
}

#[derive(Debug, Deserialize)]
struct VerifyUser {
    id: String,
    email: String,
    name: Option<String>,
    image: Option<String>,
}

#[derive(Debug, Deserialize)]
struct VerifySession {
    #[serde(rename = "expiresAt")]
    expires_at: String,
}

/// Verify a pasted bearer and return the account it belongs to plus the
/// session's real expiry. Errors mirror [`classify_api_error`]'s stance:
/// transport problems are echoed, a rejected token is not (the CLI must
/// not become an oracle for which tokens are live).
async fn verify_bearer(token: &str) -> Result<(AuthUser, String), LoginError> {
    let base = api_base_url().map_err(LoginError::Config)?;
    let url = format!("{base}/api/auth/desktop/verify");
    let resp = api_client(&base)
        .map_err(LoginError::Config)?
        .get(&url)
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| LoginError::Network(e.to_string()))?;

    if resp.status().is_redirection() {
        return Err(LoginError::Config(
            "The token verification endpoint redirected. Check CODEMUX_API_URL or your proxy configuration."
                .into(),
        ));
    }
    if !resp.status().is_success() {
        return Err(LoginError::Token);
    }

    let verify: VerifyResponse = resp.json().await.map_err(|e| {
        LoginError::Local(format!(
            "The Codemux API returned an unexpected response ({e})."
        ))
    })?;
    Ok((
        AuthUser {
            id: verify.user.id,
            email: verify.user.email,
            name: verify.user.name,
            image: verify.user.image,
        },
        verify.session.expires_at,
    ))
}

/// Sign in with an already-issued bearer. Persists exactly what
/// [`sign_in`] persists — same `save_auth` record, same cached profile —
/// so the rest of the app cannot tell the two apart.
pub(crate) async fn sign_in_with_token(
    db: &DatabaseStore,
    token: &str,
) -> Result<AuthUser, LoginError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(LoginError::Local("A token is required.".to_string()));
    }

    let revision = db.auth_session_revision().map_err(LoginError::Local)?;
    let (user, expires_at) = verify_bearer(token).await?;

    save_auth_at_revision(db, revision, token, &expires_at, Some(&user), "token")
        .map_err(|e| LoginError::Local(format!("Could not persist the session: {e}")))?
        .ok_or_else(|| LoginError::Local(SIGN_IN_SESSION_CHANGED.into()))?;

    Ok(user)
}

// ── Status ───────────────────────────────────────────────────────

/// What the cached auth record says about this machine.
#[derive(Debug)]
pub(crate) enum AuthStatusReport {
    /// No stored session (or a corrupt/undecryptable one).
    SignedOut,
    /// A session exists but its expiry has passed.
    Expired { expires_at: String },
    SignedIn {
        /// `None` for a record written by [`crate::auth::save_token`],
        /// which stores no profile. Rare, but possible on old records.
        user: Option<AuthUser>,
        expires_at: String,
        method: Option<String>,
    },
}

pub(crate) fn auth_status(db: &DatabaseStore) -> AuthStatusReport {
    let Some(record) = load_auth_record(db) else {
        return AuthStatusReport::SignedOut;
    };
    let stored = record.stored;
    if is_token_expired(&stored.expires_at) {
        return AuthStatusReport::Expired {
            expires_at: stored.expires_at,
        };
    }
    AuthStatusReport::SignedIn {
        user: stored.user,
        expires_at: stored.expires_at,
        method: stored.auth_method,
    }
}

/// Render a status report for a human at a terminal. Kept separate from
/// the printing so tests can assert on the exact text without capturing
/// stdout.
pub(crate) fn format_status(report: &AuthStatusReport) -> String {
    match report {
        AuthStatusReport::SignedOut => "Not signed in".to_string(),
        AuthStatusReport::Expired { expires_at } => format!(
            "Not signed in — the stored session expired at {expires_at}.\n\
             Run `codemux login` to sign in again."
        ),
        AuthStatusReport::SignedIn {
            user,
            expires_at,
            method,
        } => {
            let mut out = match user {
                Some(u) => format!("Signed in as {}\n", u.email),
                None => "Signed in (no cached profile on this machine)\n".to_string(),
            };
            if let Some(u) = user {
                out.push_str(&format!("User ID:  {}\n", u.id));
                if let Some(name) = u.name.as_deref().filter(|n| !n.is_empty()) {
                    out.push_str(&format!("Name:     {name}\n"));
                }
            }
            out.push_str(&format!(
                "Method:   {}\n",
                method.as_deref().unwrap_or("unknown")
            ));
            out.push_str(&format!("Expires:  {expires_at}"));
            out
        }
    }
}

/// Exit code for `codemux whoami` / `codemux login --status`: 0 only when
/// a live session exists, so shell scripts can branch on it.
pub(crate) fn status_exit_code(report: &AuthStatusReport) -> i32 {
    match report {
        AuthStatusReport::SignedIn { .. } => 0,
        _ => 1,
    }
}

// ── Sign-out ─────────────────────────────────────────────────────

/// Drop the encrypted auth record, reporting whether there was one.
///
/// Split out from [`sign_out`] so tests can exercise the part that owns
/// state without also deleting the *real* settings-sync cache: that path
/// resolves through `dirs::data_dir()` with no test seam, so calling it
/// from a unit test would clobber the running developer's cache.
pub(crate) fn clear_session_record(db: &DatabaseStore) -> Result<bool, String> {
    clear_session_record_at(db, &crate::auth::token_file_path())
}

fn clear_session_record_at(
    db: &DatabaseStore,
    legacy_token_path: &std::path::Path,
) -> Result<bool, String> {
    let had_session = db.load_auth_token().is_some();
    crate::auth::clear_token_for_sign_out_at(db, legacy_token_path)?;
    Ok(had_session)
}

/// Clear the cached session. Mirrors `commands::auth::sign_out`'s
/// persistent half — the encrypted auth record plus the settings-sync
/// cache. (The GUI additionally resets its in-memory `AuthState` and
/// emits two webview events; neither exists in a CLI process, and
/// neither is persisted.)
///
/// Returns `true` when there was something to clear, so the command can
/// say "Signed out" versus "Already signed out" without a second read.
pub(crate) fn sign_out(db: &DatabaseStore) -> Result<bool, String> {
    let had_session = clear_session_record(db)?;
    crate::settings_sync::clear_cache();
    Ok(had_session)
}

// ── Terminal input ───────────────────────────────────────────────

/// Where the password came from. Surfaced so the caller can warn about
/// the environment-variable path exactly once.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum PasswordSource {
    Env,
    Tty,
    PipedStdin,
}

/// Decide where the password should be read from, given whether the env
/// var is set and whether stdin is a terminal. Split out from the actual
/// reading so the precedence rules are unit-testable without a TTY.
pub(crate) fn password_source(env_set: bool, stdin_is_tty: bool) -> PasswordSource {
    if env_set {
        PasswordSource::Env
    } else if stdin_is_tty {
        PasswordSource::Tty
    } else {
        PasswordSource::PipedStdin
    }
}

fn read_line_from_stdin() -> Result<String, String> {
    let mut line = String::new();
    let read = std::io::stdin()
        .lock()
        .read_line(&mut line)
        .map_err(|e| format!("Could not read from stdin: {e}"))?;
    if read == 0 {
        return Err("Unexpected end of input.".to_string());
    }
    Ok(line.trim_end_matches(['\n', '\r']).to_string())
}

/// Prompt for the email address. Prompts go to stderr so that
/// `codemux login` can still have its stdout piped somewhere useful.
fn prompt_email() -> Result<String, String> {
    if !std::io::stdin().is_terminal() {
        return Err(
            "No terminal to prompt on — pass --email <address> (and supply the \
             password via CODEMUX_PASSWORD or on stdin)."
                .to_string(),
        );
    }
    eprint!("Email: ");
    let _ = std::io::stderr().flush();
    read_line_from_stdin()
}

/// Read the password without echoing it, or take it from the environment
/// / a pipe when there is no terminal.
fn resolve_password() -> Result<String, String> {
    let from_env = std::env::var(PASSWORD_ENV).ok().filter(|v| !v.is_empty());
    match password_source(from_env.is_some(), std::io::stdin().is_terminal()) {
        PasswordSource::Env => {
            eprintln!(
                "warning: using the password from ${PASSWORD_ENV}. Anything that \
                 can read this process's environment can read it — prefer the \
                 interactive prompt outside of automated runs."
            );
            Ok(from_env.unwrap_or_default())
        }
        PasswordSource::Tty => {
            eprint!("Password: ");
            let _ = std::io::stderr().flush();
            // ECHO off for the duration of the read, restored by rpassword
            // even if the read fails. The trailing newline the user typed
            // is not echoed either, hence the explicit one below.
            let password = rpassword::read_password()
                .map_err(|e| format!("Could not read the password: {e}"))?;
            eprintln!();
            Ok(password)
        }
        PasswordSource::PipedStdin => read_line_from_stdin(),
    }
}

/// The `--token` value meaning "read the token from stdin". Also what a
/// bare `--token` parses to, so the token never has to sit in argv, where
/// any local user can read it from `/proc/<pid>/cmdline`.
pub(crate) const TOKEN_FROM_STDIN: &str = "-";

/// A session token is a few hundred bytes; cap a mistaken pipe.
const MAX_TOKEN_INPUT: u64 = 8 * 1024;

/// Where the session token comes from.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum TokenSource {
    /// A literal `--token <value>`: still accepted, with a warning.
    Argv,
    Tty,
    PipedStdin,
}

pub(crate) fn token_source(arg: &str, stdin_is_tty: bool) -> TokenSource {
    if arg != TOKEN_FROM_STDIN {
        TokenSource::Argv
    } else if stdin_is_tty {
        TokenSource::Tty
    } else {
        TokenSource::PipedStdin
    }
}

/// Read one line of token from piped input, capped and trimmed. An empty
/// read fails here, before any network call.
fn read_token_from(reader: impl std::io::Read) -> Result<String, String> {
    let mut line = String::new();
    std::io::BufReader::new(reader.take(MAX_TOKEN_INPUT))
        .read_line(&mut line)
        .map_err(|e| format!("Could not read the token from stdin: {e}"))?;
    let token = line.trim();
    if token.is_empty() {
        return Err("No token on stdin. Pipe the session token in, for example \
                    `codemux login --token < token.txt`."
            .to_string());
    }
    Ok(token.to_string())
}

/// Resolve `--token`: a hidden prompt on a terminal, one line from piped
/// stdin, or (deprecated) the literal value from argv.
fn resolve_token(arg: String) -> Result<String, String> {
    match token_source(&arg, std::io::stdin().is_terminal()) {
        TokenSource::Argv => {
            eprintln!(
                "warning: a token passed on the command line is visible to other users \
                 on this machine and is saved in shell history. Run `codemux login --token` \
                 and paste it at the prompt, or pipe it in, instead."
            );
            Ok(arg)
        }
        TokenSource::Tty => {
            eprint!("Session token: ");
            let _ = std::io::stderr().flush();
            let token =
                rpassword::read_password().map_err(|e| format!("Could not read the token: {e}"))?;
            eprintln!();
            Ok(token)
        }
        TokenSource::PipedStdin => read_token_from(std::io::stdin().lock()),
    }
}

// ── Command entry points ─────────────────────────────────────────

/// Open the same SQLite store the desktop app and `codemux serve` use.
/// Deliberately not the control socket: `login` must work with nothing
/// else running. When an instance *is* running, SQLite's WAL mode makes
/// this a normal concurrent writer.
fn open_db() -> Result<DatabaseStore, String> {
    crate::database::init_database()
}

/// `codemux login [--email <addr>] [--token [-]] [--status]`.
pub async fn run_login(
    email: Option<String>,
    token: Option<String>,
    status: bool,
) -> Result<(), String> {
    let db = open_db()?;

    if status {
        return print_status(&db);
    }

    let user = match token {
        Some(token) => sign_in_with_token(&db, &resolve_token(token)?)
            .await
            .map_err(|e| e.user_message())?,
        None => {
            let email = match email {
                Some(e) if !e.trim().is_empty() => e.trim().to_string(),
                _ => prompt_email()?,
            };
            if email.is_empty() {
                return Err("An email address is required.".to_string());
            }

            let password = resolve_password()?;

            sign_in(&db, &email, password)
                .await
                .map_err(|e| e.user_message())?
        }
    };

    println!("✓ Signed in as {}", user.email);

    // A GUI / `serve` process reads the account bearer and cached user
    // straight from SQLite on each use (`web_remote::registration`,
    // `web_remote::status`), so a live instance picks this session up for
    // relay registration without a restart. Its *webview* auth store,
    // though, is only hydrated by `refresh_session` at startup — so say so
    // rather than let the window look signed-out. There is no control
    // command to push an auth refresh into a running instance today.
    if crate::control::control_server_reachable() {
        println!(
            "Note: a Codemux instance is already running on this machine. It will \
             use this session for account/relay features immediately; restart it \
             to refresh the signed-in state shown in its UI."
        );
    }

    Ok(())
}

/// Whether step 1 of `codemux connect` had anything to do.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SignInOutcome {
    /// A live session already existed; the account is named for confirmation.
    AlreadySignedIn(String),
    /// Credentials were collected and a session was created.
    SignedIn(String),
}

impl SignInOutcome {
    /// The account label either way — what the caller prints.
    pub(crate) fn identity(&self) -> &str {
        match self {
            SignInOutcome::AlreadySignedIn(email) | SignInOutcome::SignedIn(email) => email,
        }
    }
}

/// A `connect` sign-in prepared without changing the saved account.
pub(crate) enum PreparedConnectSignIn {
    AlreadySignedIn,
    Verified(VerifiedEmailSignIn),
}

impl PreparedConnectSignIn {
    /// The `session` field of a running instance's `web_remote_connect`
    /// request: the verified session to save, or null when one already
    /// existed.
    pub(crate) fn into_request(self) -> Result<serde_json::Value, String> {
        match self {
            Self::AlreadySignedIn => Ok(serde_json::Value::Null),
            Self::Verified(verified) => serde_json::to_value(verified).map_err(|error| error.to_string()),
        }
    }

    /// The other end of [`Self::into_request`], in the running instance.
    pub(crate) fn from_request(session: serde_json::Value) -> Result<Self, String> {
        if session.is_null() {
            return Ok(Self::AlreadySignedIn);
        }
        serde_json::from_value(session)
            .map(Self::Verified)
            .map_err(|error| format!("invalid_arguments: invalid connect session: {error}"))
    }
}

/// Step 1 of `codemux connect`: collect and verify credentials only when no
/// live session exists. Nothing is persisted before the caller reacquires
/// layout ownership.
///
/// Takes the caller's `DatabaseStore` rather than opening its own — `connect`
/// already holds one for the config write, and two handles to the same SQLite
/// file for one logical operation is a needless invitation to a lock. The
/// prompting, the `CODEMUX_PASSWORD` affordance, and the non-enumerating error
/// mapping are all the same code `codemux login` runs.
pub(crate) async fn prepare_connect_sign_in(
    db: &DatabaseStore,
    email: Option<String>,
) -> Result<PreparedConnectSignIn, String> {
    if matches!(auth_status(db), AuthStatusReport::SignedIn { .. }) {
        return Ok(PreparedConnectSignIn::AlreadySignedIn);
    }

    let email = match email {
        Some(e) if !e.trim().is_empty() => e.trim().to_string(),
        // An OAuth-only account has no password to prompt for, so name the
        // escape hatch here rather than after a failed attempt.
        _ => prompt_email().map_err(|e| {
            format!(
                "{e}\nFor an account with no password, run `codemux login --token` first \
                 and paste the session token at the prompt."
            )
        })?,
    };
    let password = resolve_password()?;
    let verified = verify_email_sign_in(db, &email, password)
        .await
        .map_err(|e| e.user_message())?;
    Ok(PreparedConnectSignIn::Verified(verified))
}

/// Finish `connect` sign-in while the caller holds layout ownership (no
/// backend running). Re-read the account in case another login completed
/// while credentials were checked; the save is bound to the session revision
/// read before verification. A running instance uses
/// [`commit_connect_sign_in_with_setting`] instead.
pub(crate) fn commit_connect_sign_in(
    db: &DatabaseStore,
    prepared: PreparedConnectSignIn,
) -> Result<SignInOutcome, String> {
    if let AuthStatusReport::SignedIn { user, .. } = auth_status(db) {
        // `save_token` may store a live session without a cached profile.
        let label = user
            .map(|u| u.email)
            .unwrap_or_else(|| "the account stored on this machine".to_string());
        return Ok(SignInOutcome::AlreadySignedIn(label));
    }
    let PreparedConnectSignIn::Verified(verified) = prepared else {
        return Err("The saved account changed during setup. Run `codemux connect` again.".into());
    };
    let user = persist_email_sign_in(db, verified).map_err(|e| e.user_message())?;
    Ok(SignInOutcome::SignedIn(user.email))
}

/// [`commit_connect_sign_in`] for a running instance: the verified session
/// and the remote-access settings row (`setting`) are saved in one database
/// transaction, at the session revision read before verification. With an
/// account already saved, only the setting is written. On any error nothing
/// is saved.
pub(crate) fn commit_connect_sign_in_with_setting(
    db: &DatabaseStore,
    prepared: PreparedConnectSignIn,
    setting: (&str, &str),
) -> Result<SignInOutcome, String> {
    if let AuthStatusReport::SignedIn { user, .. } = auth_status(db) {
        db.set_setting(setting.0, setting.1)?;
        let label = user
            .map(|u| u.email)
            .unwrap_or_else(|| "the account stored on this machine".to_string());
        return Ok(SignInOutcome::AlreadySignedIn(label));
    }
    let PreparedConnectSignIn::Verified(verified) = prepared else {
        return Err("The saved account changed during setup. Run `codemux connect` again.".into());
    };
    crate::auth::save_auth_and_setting_at_revision(
        db,
        verified.revision,
        &verified.token,
        &verified.expires_at,
        Some(&verified.user),
        "email",
        setting,
    )
    .map_err(|e| format!("Could not save the session and settings: {e}"))?
    .ok_or_else(|| SIGN_IN_SESSION_CHANGED.to_string())?;
    Ok(SignInOutcome::SignedIn(verified.user.email))
}

/// `codemux logout`.
pub fn run_logout() -> Result<(), String> {
    let db = open_db()?;
    if sign_out(&db)? {
        println!("✓ Signed out. The cached session on this machine was cleared.");
    } else {
        println!("Already signed out — no cached session on this machine.");
    }
    Ok(())
}

/// `codemux whoami`. Exits 1 (without the generic CLI error prefix) when
/// there is no live session, so scripts can test it directly.
pub fn run_whoami() -> Result<(), String> {
    let db = open_db()?;
    print_status(&db)
}

fn print_status(db: &DatabaseStore) -> Result<(), String> {
    let report = auth_status(db);
    let text = format_status(&report);
    let code = status_exit_code(&report);
    if code == 0 {
        println!("{text}");
        Ok(())
    } else {
        eprintln!("{text}");
        let _ = std::io::stdout().flush();
        let _ = std::io::stderr().flush();
        std::process::exit(code);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_db() -> DatabaseStore {
        DatabaseStore::new_in_memory()
    }

    fn signin_mock_body(email: &str) -> String {
        serde_json::json!({
            "token": "cli-token-abc123",
            "expiresAt": "2099-01-01T00:00:00Z",
            "user": {
                "id": "usr_cli_1",
                "email": email,
                "name": "CLI Tester",
                "image": null,
            }
        })
        .to_string()
    }

    /// Point `api_base_url()` at a mock for the duration of a test and
    /// restore whatever was there before. Callers must be `#[serial]`
    /// (the `mockserver` group) because this mutates process env.
    struct ApiUrlGuard(Option<String>);
    impl ApiUrlGuard {
        fn set(url: &str) -> Self {
            let prev = std::env::var("CODEMUX_API_URL").ok();
            std::env::set_var("CODEMUX_API_URL", url);
            Self(prev)
        }
    }
    impl Drop for ApiUrlGuard {
        fn drop(&mut self) {
            match self.0.take() {
                Some(v) => std::env::set_var("CODEMUX_API_URL", v),
                None => std::env::remove_var("CODEMUX_API_URL"),
            }
        }
    }

    // ── Persisted-state parity ───────────────────────────────────

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn login_persists_a_session_the_app_can_load_back() {
        let email = "cli-login@example.com";
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("POST", "/api/auth/desktop/signin")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(signin_mock_body(email))
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let db = test_db();
        let user = sign_in(&db, email, "correct horse battery".to_string())
            .await
            .expect("mocked signin succeeds");
        mock.assert_async().await;

        assert_eq!(user.email, email);

        // Everything the GUI's `signin_email` persists, read back through
        // the very functions `refresh_session` / `serve` use.
        let (token, expires_at) = load_token(&db).expect("token stored");
        assert_eq!(token, "cli-token-abc123");
        assert_eq!(expires_at, "2099-01-01T00:00:00Z");

        let cached = load_cached_user(&db).expect("profile cached");
        assert_eq!(cached.id, "usr_cli_1");
        assert_eq!(cached.email, email);
        assert_eq!(cached.name.as_deref(), Some("CLI Tester"));
        assert_eq!(cached.image, None);

        assert_eq!(
            load_stored_auth_method(&db).as_deref(),
            Some("email"),
            "CLI login must stamp auth_method exactly like the GUI signin"
        );
    }

    #[tokio::test]
    async fn pending_email_login_cannot_undo_empty_session_logout() {
        if crate::test_isolation::isolated(
            "auth::cli_login::tests::pending_email_login_cannot_undo_empty_session_logout",
        ) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        let db = DatabaseStore::test_file(&path);
        let other = DatabaseStore::test_file(&path);
        let email = "pending@example.test";
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("POST", "/api/auth/desktop/signin")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body_from_request(move |_| {
                assert!(other.load_auth_token().is_none());
                clear_token(&other).unwrap();
                signin_mock_body(email).into_bytes()
            })
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let error = sign_in(&db, email, "fixture-password".into())
            .await
            .unwrap_err();
        mock.assert_async().await;
        assert_eq!(error.user_message(), SIGN_IN_SESSION_CHANGED);
        assert!(db.load_auth_token().is_none());
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn login_sends_the_derived_secret_not_the_raw_password() {
        // Complements the structural leak tests in `auth/api.rs` by
        // pinning the CLI's own call path: the mock only answers a body
        // whose `password` is exactly `derive_auth_secret(password,
        // email)`. Sending the raw password — or deriving with the
        // arguments swapped — leaves the request unmatched, mockito
        // answers 501, and `sign_in` fails.
        let email = "cli-derive@example.com";
        let password = "distinctive-cli-password-9182";
        let expected = derive_auth_secret(password, email).unwrap();

        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("POST", "/api/auth/desktop/signin")
            .match_body(mockito::Matcher::Json(serde_json::json!({
                "email": email,
                "password": expected.as_str(),
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(signin_mock_body(email))
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let db = test_db();
        sign_in(&db, email, password.to_string())
            .await
            .expect("request body matches the derived AuthSecret");
        mock.assert_async().await;
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn rejected_credentials_do_not_reveal_whether_the_email_exists() {
        let mut server = mockito::Server::new_async().await;
        // Deliberately the *enumerating* server message; the CLI must not
        // pass it through.
        let mock = server
            .mock("POST", "/api/auth/desktop/signin")
            .with_status(403)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":"Email not verified for user 42"}"#)
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let db = test_db();
        let err = sign_in(&db, "ghost@example.com", "pw".to_string())
            .await
            .expect_err("403 is an error");
        mock.assert_async().await;

        assert!(matches!(err, LoginError::Credentials));
        let msg = err.user_message();
        assert!(!msg.contains("not verified"), "leaked server detail: {msg}");
        assert!(!msg.contains("42"), "leaked server detail: {msg}");
        assert!(msg.starts_with("Sign-in failed."), "unexpected copy: {msg}");

        // A failed sign-in must not leave a half-written session behind.
        assert!(load_token(&db).is_none());
        assert!(load_cached_user(&db).is_none());
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn unreachable_api_reports_a_network_error() {
        // Point at a closed port on loopback: connect fails immediately.
        let _guard = ApiUrlGuard::set("http://127.0.0.1:1");
        let db = test_db();
        let err = sign_in(&db, "someone@example.com", "pw".to_string())
            .await
            .expect_err("connection refused");
        assert!(matches!(err, LoginError::Network(_)), "got {err:?}");
        assert!(err
            .user_message()
            .contains("Could not reach the Codemux API"));
        assert!(load_token(&db).is_none());
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn invalid_api_url_reports_local_configuration_error() {
        let _guard = ApiUrlGuard::set("http://example.com");
        let db = test_db();
        let err = sign_in(&db, "someone@example.com", "pw".to_string())
            .await
            .expect_err("nonloopback HTTP must be refused before the request");
        assert!(matches!(err, LoginError::Config(_)), "got {err:?}");
        let message = err.user_message();
        assert!(message.contains("CODEMUX_API_URL requires HTTPS"), "{message}");
        assert!(!message.contains("Check the email address"), "{message}");
        assert!(load_token(&db).is_none());
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn redirected_signin_reports_endpoint_configuration_not_bad_password() {
        let mut origin = mockito::Server::new_async().await;
        let mut destination = mockito::Server::new_async().await;
        let leaked = destination
            .mock("POST", "/capture")
            .expect(0)
            .create_async()
            .await;
        let redirect_target = format!("{}/capture", destination.url());
        let redirect = origin
            .mock("POST", "/api/auth/desktop/signin")
            .with_status(307)
            .with_header("location", &redirect_target)
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&origin.url());

        let db = test_db();
        let error = sign_in(&db, "someone@example.com", "pw".into())
            .await
            .expect_err("redirects must be refused");
        assert!(matches!(error, LoginError::Config(_)), "{error:?}");
        let message = error.user_message();
        assert!(message.contains("CODEMUX_API_URL"), "{message}");
        assert!(message.contains("proxy"), "{message}");
        assert!(!message.contains("Check the email address"), "{message}");
        assert!(load_token(&db).is_none());
        redirect.assert_async().await;
        leaked.assert_async().await;
    }

    #[test]
    fn error_classification_splits_transport_from_credentials() {
        assert!(matches!(
            classify_api_error(AuthApiError::Transport("error sending request".into())),
            LoginError::Network(_)
        ));
        assert!(matches!(
            classify_api_error(AuthApiError::Parse("missing field `token`".into())),
            LoginError::Local(_)
        ));
        for server_msg in [
            "Invalid email or password",
            "Email not verified",
            "User not found",
            "Authentication failed",
        ] {
            assert!(
                matches!(classify_api_error(AuthApiError::Rejected(server_msg.into())), LoginError::Credentials),
                "{server_msg} should collapse into the generic credential error"
            );
        }
        let redirect = classify_api_error(AuthApiError::Redirect).user_message();
        assert!(redirect.contains("CODEMUX_API_URL"), "{redirect}");
        assert!(redirect.contains("proxy"), "{redirect}");
        assert!(!redirect.contains("Check the email address"), "{redirect}");
    }

    #[tokio::test]
    async fn empty_inputs_fail_before_any_network_call() {
        let db = test_db();
        // No ApiUrlGuard on purpose — if this hit the network it would
        // reach the real API, so the assertion doubles as a guard.
        assert!(matches!(
            sign_in(&db, "  ", "pw".to_string()).await,
            Err(LoginError::Local(_))
        ));
        assert!(matches!(
            sign_in(&db, "a@b.c", String::new()).await,
            Err(LoginError::Local(_))
        ));
    }

    // ── Bearer-token sign-in (--token) ───────────────────────────

    fn verify_mock_body(email: &str) -> String {
        serde_json::json!({
            "user": {
                "id": "usr_token_1",
                "email": email,
                "name": "Token Tester",
                "image": null,
            },
            "session": { "expiresAt": "2099-06-07T08:09:10Z" }
        })
        .to_string()
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn token_login_verifies_before_it_persists_anything() {
        let email = "oauth-only@example.com";
        let mut server = mockito::Server::new_async().await;
        // The token must ride as a bearer on the same endpoint a cold-start
        // `refresh_session` uses — otherwise a token this CLI accepts could still
        // be one the app rejects on its next launch.
        let mock = server
            .mock("GET", "/api/auth/desktop/verify")
            .match_header("authorization", "Bearer sess_pasted_token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(verify_mock_body(email))
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let db = test_db();
        let user = sign_in_with_token(&db, "sess_pasted_token")
            .await
            .expect("a verified token signs in");
        mock.assert_async().await;

        assert_eq!(user.email, email);
        // The persisted record is the one the app reads back, and the expiry
        // comes from the server's session, never from the user.
        let (token, expires_at) = load_token(&db).expect("token stored");
        assert_eq!(token, "sess_pasted_token");
        assert_eq!(expires_at, "2099-06-07T08:09:10Z");
        assert_eq!(
            load_cached_user(&db).map(|u| u.id).as_deref(),
            Some("usr_token_1")
        );
        assert_eq!(load_stored_auth_method(&db).as_deref(), Some("token"));
        // And it reads as a live session to `whoami` / `connect`.
        assert!(matches!(
            auth_status(&db),
            AuthStatusReport::SignedIn { .. }
        ));
    }

    #[tokio::test]
    async fn pending_token_login_cannot_replace_a_newer_session() {
        if crate::test_isolation::isolated(
            "auth::cli_login::tests::pending_token_login_cannot_replace_a_newer_session",
        ) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        let db = DatabaseStore::test_file(&path);
        let other = DatabaseStore::test_file(&path);
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/api/auth/desktop/verify")
            .match_header("authorization", "Bearer pending-token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body_from_request(move |_| {
                let user = AuthUser {
                    id: "new-account".into(),
                    email: "new@example.test".into(),
                    name: None,
                    image: None,
                };
                save_auth_with_method(
                    &other,
                    "new-token",
                    "2099-01-01T00:00:00Z",
                    Some(&user),
                    Some("email"),
                )
                .unwrap();
                verify_mock_body("pending@example.test").into_bytes()
            })
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let error = sign_in_with_token(&db, "pending-token").await.unwrap_err();
        mock.assert_async().await;
        assert_eq!(error.user_message(), SIGN_IN_SESSION_CHANGED);
        assert_eq!(load_token(&db).unwrap().0, "new-token");
        assert_eq!(load_cached_user(&db).unwrap().id, "new-account");
        assert_eq!(load_stored_auth_method(&db).as_deref(), Some("email"));
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn token_login_surrounding_whitespace_is_trimmed() {
        // Pasting a token into a terminal routinely brings a trailing newline
        // or a leading space; sending that verbatim would 401 for no visible
        // reason.
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/api/auth/desktop/verify")
            .match_header("authorization", "Bearer sess_clean")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(verify_mock_body("a@b.co"))
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let db = test_db();
        sign_in_with_token(&db, "  sess_clean\n").await.unwrap();
        mock.assert_async().await;
        assert_eq!(load_token(&db).unwrap().0, "sess_clean");
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn a_rejected_token_persists_nothing_and_reveals_nothing() {
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/api/auth/desktop/verify")
            .with_status(401)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":"Session expired for user 42"}"#)
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let db = test_db();
        let err = sign_in_with_token(&db, "sess_stale")
            .await
            .expect_err("a 401 is an error");
        mock.assert_async().await;

        assert!(matches!(err, LoginError::Token));
        let msg = err.user_message();
        assert!(!msg.contains("42"), "leaked server detail: {msg}");
        assert!(!msg.contains("expired for"), "leaked server detail: {msg}");
        assert!(msg.contains("not accepted"), "unexpected copy: {msg}");
        // No half-written session.
        assert!(load_token(&db).is_none());
        assert!(load_stored_auth_method(&db).is_none());
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn a_redirected_token_endpoint_reports_configuration_not_token_rejection() {
        let mut destination = mockito::Server::new_async().await;
        let forwarded = destination
            .mock("GET", "/api/auth/desktop/verify")
            .expect(0)
            .create_async()
            .await;
        let mut server = mockito::Server::new_async().await;
        let redirect = server
            .mock("GET", "/api/auth/desktop/verify")
            .with_status(302)
            .with_header(
                "location",
                &format!("{}/api/auth/desktop/verify", destination.url()),
            )
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let db = test_db();
        let err = sign_in_with_token(&db, "sess_private")
            .await
            .expect_err("the token endpoint must not redirect");
        assert!(matches!(err, LoginError::Config(_)), "got {err:?}");
        let message = err.user_message();
        assert!(message.contains("CODEMUX_API_URL"), "{message}");
        assert!(!message.contains("sess_private"), "{message}");
        assert!(!message.contains("not accepted"), "{message}");
        assert!(load_token(&db).is_none());
        redirect.assert_async().await;
        forwarded.assert_async().await;
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn a_malformed_verify_response_is_a_local_error_not_a_session() {
        // A 200 whose body doesn't carry the session expiry must NOT be
        // stored: `refresh_session` treats an unparseable expiry as expired and
        // would silently sign the machine back out on its next launch.
        let mut server = mockito::Server::new_async().await;
        let _mock = server
            .mock("GET", "/api/auth/desktop/verify")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"user":{"id":"u","email":"a@b.co"}}"#)
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let db = test_db();
        let err = sign_in_with_token(&db, "sess_weird")
            .await
            .expect_err("a body without a session is not a sign-in");
        assert!(matches!(err, LoginError::Local(_)), "got {err:?}");
        assert!(load_token(&db).is_none());
    }

    #[tokio::test]
    async fn an_empty_token_fails_before_any_network_call() {
        // No ApiUrlGuard: reaching the network here would hit the real API,
        // so the assertion doubles as a guard.
        let db = test_db();
        assert!(matches!(
            sign_in_with_token(&db, "   ").await,
            Err(LoginError::Local(_))
        ));
        assert!(load_token(&db).is_none());
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn an_unreachable_api_reports_a_network_error_for_tokens_too() {
        let _guard = ApiUrlGuard::set("http://127.0.0.1:1");
        let db = test_db();
        let err = sign_in_with_token(&db, "sess_any")
            .await
            .expect_err("connection refused");
        assert!(matches!(err, LoginError::Network(_)), "got {err:?}");
        assert!(err
            .user_message()
            .contains("Could not reach the Codemux API"));
    }

    // ── connect's step 1 ─────────────────────────────────────────

    #[tokio::test]
    async fn connect_sign_in_is_a_no_op_when_a_session_exists() {
        // `codemux connect` on an already-signed-in box must not prompt —
        // it has to be safe to re-run from a script.
        let db = test_db();
        let user = AuthUser {
            id: "usr_c".to_string(),
            email: "connect@example.com".to_string(),
            name: None,
            image: None,
        };
        save_auth(&db, "tok", "2099-01-01T00:00:00Z", Some(&user)).unwrap();

        let prepared = prepare_connect_sign_in(&db, None)
            .await
            .expect("an existing session short-circuits");
        let outcome = commit_connect_sign_in(&db, prepared).unwrap();
        assert_eq!(
            outcome,
            SignInOutcome::AlreadySignedIn("connect@example.com".to_string())
        );
        assert_eq!(outcome.identity(), "connect@example.com");
    }

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn connect_sign_in_waits_to_persist_an_expired_session_replacement() {
        // An expired record must be treated as signed out, not reused.
        let email = "reconnect@example.com";
        let mut server = mockito::Server::new_async().await;
        server
            .mock("POST", "/api/auth/desktop/signin")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(signin_mock_body(email))
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());
        std::env::set_var(PASSWORD_ENV, "from-the-environment");

        let db = test_db();
        save_auth(&db, "old", "2000-01-01T00:00:00Z", None).unwrap();
        let prepared = prepare_connect_sign_in(&db, Some(email.to_string())).await;
        std::env::remove_var(PASSWORD_ENV);
        assert_eq!(load_token(&db).unwrap().0, "old", "verification made no DB write");
        let outcome = commit_connect_sign_in(&db, prepared.unwrap());

        assert_eq!(
            outcome.expect("signs in again"),
            SignInOutcome::SignedIn(email.to_string())
        );
        assert_eq!(load_token(&db).unwrap().0, "cli-token-abc123");
    }

    // ── Sign-out ─────────────────────────────────────────────────

    #[tokio::test]
    #[serial_test::serial(mockserver)]
    async fn logout_clears_everything_login_wrote() {
        let email = "cli-logout@example.com";
        let mut server = mockito::Server::new_async().await;
        server
            .mock("POST", "/api/auth/desktop/signin")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(signin_mock_body(email))
            .create_async()
            .await;
        let _guard = ApiUrlGuard::set(&server.url());

        let dir = tempfile::tempdir().unwrap();
        let db = DatabaseStore::test_file(&dir.path().join("auth.sqlite"));
        let legacy_token = dir.path().join("auth-token.enc");
        std::fs::write(&legacy_token, b"legacy fixture").unwrap();
        sign_in(&db, email, "pw".to_string()).await.unwrap();
        assert!(load_token(&db).is_some());

        // `clear_session_record`, not `sign_out`: the latter also wipes the
        // settings-sync cache, whose path is the real `dirs::data_dir()`
        // with no test seam. The session record is the part that matters
        // here — everything `codemux login` wrote.
        assert!(
            clear_session_record_at(&db, &legacy_token).unwrap(),
            "reports that a session was cleared"
        );
        assert!(load_token(&db).is_none());
        assert!(load_cached_user(&db).is_none());
        assert!(load_stored_auth_method(&db).is_none());
        assert!(matches!(auth_status(&db), AuthStatusReport::SignedOut));
        assert!(!legacy_token.exists());

        assert!(
            !clear_session_record_at(&db, &legacy_token).unwrap(),
            "second logout reports nothing to clear"
        );
    }

    #[test]
    fn logout_reports_database_failure_and_retains_the_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        let db = DatabaseStore::test_file(&path);
        let legacy_token = dir.path().join("auth-token.enc");
        std::fs::write(&legacy_token, b"legacy fixture").unwrap();
        save_auth(&db, "tok", "2099-01-01T00:00:00Z", None).unwrap();
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER prevent_fixture_logout BEFORE DELETE ON auth_tokens
                 BEGIN SELECT RAISE(ABORT, 'fixture rejected logout'); END;",
            )
            .unwrap();

        let error = clear_session_record_at(&db, &legacy_token).unwrap_err();
        assert!(error.contains("fixture rejected logout"));
        assert_eq!(load_token(&db).unwrap().0, "tok");
        assert!(legacy_token.exists());
    }

    // ── Status / whoami ──────────────────────────────────────────

    #[test]
    fn status_is_signed_out_on_a_fresh_machine() {
        let db = test_db();
        let report = auth_status(&db);
        assert!(matches!(report, AuthStatusReport::SignedOut));
        assert_eq!(format_status(&report), "Not signed in");
        assert_eq!(status_exit_code(&report), 1);
    }

    #[test]
    fn status_reports_the_cached_identity() {
        let db = test_db();
        let user = AuthUser {
            id: "usr_whoami".to_string(),
            email: "who@example.com".to_string(),
            name: Some("Who Ami".to_string()),
            image: None,
        };
        save_auth_with_method(
            &db,
            "tok",
            "2099-03-04T05:06:07Z",
            Some(&user),
            Some("email"),
        )
        .unwrap();

        let report = auth_status(&db);
        assert_eq!(status_exit_code(&report), 0);
        let text = format_status(&report);
        assert!(text.starts_with("Signed in as who@example.com"), "{text}");
        assert!(text.contains("usr_whoami"), "{text}");
        assert!(text.contains("Who Ami"), "{text}");
        assert!(text.contains("email"), "{text}");
        assert!(text.contains("2099-03-04T05:06:07Z"), "{text}");
    }

    #[test]
    fn status_treats_an_expired_session_as_signed_out() {
        let db = test_db();
        let user = AuthUser {
            id: "usr_old".to_string(),
            email: "old@example.com".to_string(),
            name: None,
            image: None,
        };
        save_auth(&db, "tok", "2000-01-01T00:00:00Z", Some(&user)).unwrap();

        let report = auth_status(&db);
        assert!(matches!(report, AuthStatusReport::Expired { .. }));
        assert_eq!(status_exit_code(&report), 1);
        let text = format_status(&report);
        assert!(text.starts_with("Not signed in"), "{text}");
        assert!(text.contains("2000-01-01T00:00:00Z"), "{text}");
    }

    #[test]
    fn status_handles_a_record_with_no_cached_profile() {
        // `save_token` (used by the OAuth callback before the verify
        // round-trip) stores no user; whoami must not panic on it.
        let db = test_db();
        crate::auth::save_token(&db, "tok", "2099-01-01T00:00:00Z").unwrap();
        let report = auth_status(&db);
        assert_eq!(status_exit_code(&report), 0);
        assert!(format_status(&report).contains("no cached profile"));
    }

    // ── Password source precedence ───────────────────────────────

    #[test]
    fn password_source_precedence() {
        assert_eq!(password_source(true, true), PasswordSource::Env);
        assert_eq!(password_source(true, false), PasswordSource::Env);
        assert_eq!(password_source(false, true), PasswordSource::Tty);
        assert_eq!(
            password_source(false, false),
            PasswordSource::PipedStdin,
            "a headless harness with no TTY and no env var reads stdin"
        );
    }

    #[test]
    fn token_source_keeps_the_token_out_of_argv_unless_given_literally() {
        assert_eq!(token_source(TOKEN_FROM_STDIN, true), TokenSource::Tty);
        assert_eq!(
            token_source(TOKEN_FROM_STDIN, false),
            TokenSource::PipedStdin
        );
        assert_eq!(token_source("sess_abc", true), TokenSource::Argv);
        assert_eq!(token_source("sess_abc", false), TokenSource::Argv);
    }

    #[test]
    fn piped_token_is_trimmed_and_empty_input_is_rejected() {
        assert_eq!(
            read_token_from(std::io::Cursor::new("  sess_abc\r\n")).unwrap(),
            "sess_abc"
        );
        assert_eq!(
            read_token_from(std::io::Cursor::new("sess_abc\nsecond line\n")).unwrap(),
            "sess_abc",
            "only the first line is the token"
        );
        for empty in ["", "\n", "   \n"] {
            let err = read_token_from(std::io::Cursor::new(empty)).unwrap_err();
            assert!(err.contains("No token on stdin"), "{empty:?}: {err}");
        }
        // A runaway pipe is capped instead of read to the end.
        let huge = "x".repeat(MAX_TOKEN_INPUT as usize * 4);
        assert_eq!(
            read_token_from(std::io::Cursor::new(huge)).unwrap().len(),
            MAX_TOKEN_INPUT as usize
        );
    }

    #[test]
    fn a_connect_session_handed_to_a_running_instance_keeps_its_revision() {
        let db = crate::database::init_test_database();
        let verified = |revision| VerifiedEmailSignIn {
            revision,
            token: "handed-over".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            user: AuthUser { id: "u1".into(), email: "owner@example.com".into(), name: None, image: None },
        };
        // A sign-out lands between verification and the instance's save.
        let stale = PreparedConnectSignIn::Verified(verified(db.auth_session_revision().unwrap())).into_request().unwrap();
        clear_token(&db).unwrap();
        let refused = commit_connect_sign_in(&db, PreparedConnectSignIn::from_request(stale).unwrap()).unwrap_err();
        assert_eq!(refused, SIGN_IN_SESSION_CHANGED);
        assert!(load_token(&db).is_none(), "a stale session is not saved");

        let fresh = PreparedConnectSignIn::Verified(verified(db.auth_session_revision().unwrap())).into_request().unwrap();
        let saved = commit_connect_sign_in(&db, PreparedConnectSignIn::from_request(fresh).unwrap()).unwrap();
        assert_eq!(saved, SignInOutcome::SignedIn("owner@example.com".into()));
        assert_eq!(load_token(&db).map(|(token, _)| token).as_deref(), Some("handed-over"));

        let none = PreparedConnectSignIn::AlreadySignedIn.into_request().unwrap();
        assert!(none.is_null());
        assert!(matches!(PreparedConnectSignIn::from_request(none).unwrap(), PreparedConnectSignIn::AlreadySignedIn));
        assert!(PreparedConnectSignIn::from_request(serde_json::json!({"token": 1})).is_err());
    }
}
