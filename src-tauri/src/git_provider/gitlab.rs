//! GitLab adapter — the `glab` CLI.
//!
//! Where the GitHub adapter delegates to `crate::github`, this one owns
//! its logic: there is no pre-existing GitLab code to forward to. The
//! shape of that logic is nonetheless copied deliberately from the gh
//! path, because the callers are shared —
//!
//! - every read is gated on "CLI installed + authenticated" and returns
//!   `Err` when it cannot answer, so the pollers' preserve-vs-clear
//!   matrix (`github::branch_pr_outcome`) keeps working: only a
//!   successful *empty* result may clear a stored association;
//! - results are mapped onto the same structs the UI already speaks
//!   (`PullRequestInfo`, `GitHubIssue`, …) with the same vocabulary for
//!   states, check buckets and review decisions, so no component needs
//!   a GitLab branch;
//! - every subprocess runs with the keep-DBus environment sanitiser,
//!   because `glab` stores its token in the OS keyring exactly like `gh`
//!   and a nulled `DBUS_SESSION_BUS_ADDRESS` makes a logged-in user look
//!   logged out.
//!
//! Reads go through `glab api` rather than the porcelain subcommands.
//! Two reasons: the porcelain's `--output json` is glab's own view of a
//! merge request (a Go struct that has changed shape between releases),
//! while `glab api` returns the documented REST payload; and several of
//! the things Codemux needs — discussions, pipelines, per-file diffs —
//! have no porcelain equivalent at all. `glab api` still resolves the
//! host, the token and the project from the checkout's remote, which is
//! the whole reason to shell out to it instead of speaking HTTP here.

use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

use serde_json::Value;

use super::cache::{TtlCache, DETAIL_TTL, LIST_TTL};
use super::detect::{run_git, DetectedProvider, ProviderKind};
use super::exec::{run_timed, run_timed_stdout_prefix, TimedFailure};
use super::provider::{Capabilities, OperationCapabilities, SourceControlProvider};
use crate::execution::{sanitize_gui_env_std, sanitize_gui_env_std_keep_dbus};
use crate::github::{
    CheckInfo, DeploymentInfo, GhStatus, GitHubIssue, IncomingPrItem, InlineReviewComment,
    IssueComment, IssueState, PrOverviewItem, PrOverviewStats, PrReviewThread, PrThreadComment,
    PrTimelineEvent,
    PrTimelineEventKind, PrsOverview,
    PullRequestInfo, ReviewComment,
    MAX_ISSUE_BODY_BYTES,
    MAX_ISSUE_COMMENTS, MAX_PR_DIFF_BYTES,
};

/// Matches `github::ISSUE_FETCH_TIMEOUT` — the deadline on a single
/// detail-shaped call, past which a wedged CLI must surface as an error
/// rather than pin the blocking pool.
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
const CLI_AVAILABILITY_TTL: Duration = Duration::from_secs(60);
const CLI_AVAILABILITY_TIMEOUT: Duration = Duration::from_secs(5);
static GLAB_AVAILABILITY_CACHE: LazyLock<TtlCache<bool>> = LazyLock::new(TtlCache::new);
/// Matches `github::INCOMING_PRS_TIMEOUT`. List queries against a busy
/// project are legitimately slower than a single-object fetch.
const LIST_TIMEOUT: Duration = Duration::from_secs(15);

/// Page size for list queries, chosen to match the gh path's `--limit`
/// values (50 for a UI list, 100 for the branch lookup where a reused
/// branch name's older merge requests must not page out the newest).
const LIST_PAGE_SIZE: u32 = 50;
const BRANCH_LOOKUP_PAGE_SIZE: u32 = 100;

/// How many merge requests the REST pipeline fallback will pay a request
/// for. Only reached when an instance refuses the one GraphQL batch, and
/// there each row is its own round trip, so it stops well short of the
/// list rather than firing 50 subprocesses at a background refresh.
const STATS_PIPELINE_FALLBACK_ROWS: usize = 20;

/// How many pages a timeline leg will follow before giving up. Ten pages
/// of 100 is far past any merge request a human reads to the end of; the
/// cap exists so a pathological thread cannot pin the blocking pool.
const TIMELINE_MAX_PAGES: u32 = 10;
const TIMELINE_PAGE_SIZE: usize = 100;

// ── Provider ────────────────────────────────────────────────────

/// Stateless handle; the detection fields are the only per-repository
/// context it carries, and they exist so error copy and the auth probe
/// can name the instance the checkout actually points at.
pub struct GitLabProvider {
    /// Bare hostname (no port, no userinfo) — see [`DetectedProvider`].
    host: Option<String>,
    /// Web origin, carrying a port when an http(s) remote named one.
    base_url: Option<String>,
}

impl GitLabProvider {
    pub fn from_detection(detected: &DetectedProvider) -> Self {
        Self {
            host: detected.host.clone(),
            base_url: detected.base_url.clone(),
        }
    }

    /// The host as `glab` spells it in its config: `host[:port]`.
    ///
    /// `DetectedProvider::host` drops the port, but a self-hosted
    /// instance on a non-default port is a whole separate entry in
    /// glab's hosts file (`localhost:8929`), so the port has to come
    /// back from the web origin. An SSH-only remote never produced one,
    /// in which case the bare host is returned and the auth probe falls
    /// back to prefix matching.
    fn auth_host(&self) -> Option<String> {
        if let Some(base_url) = &self.base_url {
            let authority = base_url
                .split_once("://")
                .map_or(base_url.as_str(), |(_, rest)| rest)
                .trim_end_matches('/');
            if !authority.is_empty() {
                return Some(authority.to_string());
            }
        }
        self.host.clone()
    }

    /// The gate every read applies before spending a network round trip,
    /// mirroring the `gh_available()` + `check_gh_status()` preamble on
    /// the GitHub path. `Err` here is a *failure to answer*, never an
    /// authoritative "no data".
    ///
    /// Memoized per instance, success only: a ready verdict costs two
    /// subprocesses (`which` + an auth round trip that may reach the
    /// keyring), and the detail view alone runs four API calls that
    /// would each pay for it. A signed-out user is never memoized, so
    /// the actionable "glab auth login" message is always the first
    /// thing they see; the cost of the reverse case is that a user who
    /// signs out mid-session gets GitLab's own auth error for up to
    /// [`READY_TTL`] instead of ours.
    fn require_ready(&self) -> Result<(), String> {
        if let Some(host) = self.untrusted_host() {
            return Err(untrusted_host_message(&host));
        }
        let key = self.auth_host().unwrap_or_default();
        READY_CACHE.get_or_fetch(&key, READY_TTL, || match self.auth_status() {
            GhStatus::NotInstalled => Err(NOT_INSTALLED.to_string()),
            GhStatus::NotAuthenticated => Err(NOT_AUTHENTICATED.to_string()),
            GhStatus::Authenticated { .. } => Ok(()),
        })
    }

    /// The checkout's host when it is one no GitLab credential may be used
    /// for. `None` for a trusted host, and for the unbound Settings probe.
    fn untrusted_host(&self) -> Option<String> {
        self.auth_host().filter(|host| !glab_host_is_trusted(host))
    }

    fn api(&self, repo_path: &Path, endpoint: &str, timeout: Duration) -> Result<Value, String> {
        self.require_ready()?;
        run_glab_json(repo_path, &["api", endpoint], timeout)
    }

    /// The open merge request list, newest first — the one request both
    /// halves of the overview are served from.
    fn open_merge_requests(&self, repo_path: &Path) -> Result<Value, String> {
        self.api(
            repo_path,
            &format!(
                "projects/:id/merge_requests?state=opened&per_page={LIST_PAGE_SIZE}&order_by=updated_at&sort=desc"
            ),
            LIST_TIMEOUT,
        )
    }
}

const NOT_INSTALLED: &str = "glab CLI is not installed";
const NOT_AUTHENTICATED: &str = "glab CLI is not authenticated. Run: glab auth login";

fn untrusted_host_message(host: &str) -> String {
    format!(
        "GitLab host \"{host}\" from this repository's remote is not configured, so no \
         GitLab credential is used for it. If you trust it, sign in with \
         `glab auth login --hostname <host>` or map it to GitLab in Settings → Source Control."
    )
}

// ── Host trust ──────────────────────────────────────────────────

/// Whether a GitLab credential may be used for `host` (`host[:port]`). A
/// remote URL is repository content, so a host qualifies only as gitlab.com
/// (or one of GitLab's own service hosts), a host the user configured
/// (`GITLAB_HOST` / `GL_HOST`, `glab auth login`), or a GitLab mapping in
/// Settings → Source Control. glab can use a token from its environment for
/// any host, so a hostname that merely contains "gitlab" never qualifies.
pub(crate) fn glab_host_is_trusted(host: &str) -> bool {
    let env_hosts = ["GITLAB_HOST", "GL_HOST"].map(|name| std::env::var(name).ok());
    glab_host_trusted_in(
        host,
        env_hosts.iter().flatten().map(String::as_str),
        glab_signed_in_hosts,
        super::detect::custom_hosts_from_settings,
    )
}

fn glab_host_trusted_in<'a>(
    host: &str,
    env_hosts: impl IntoIterator<Item = &'a str>,
    signed_in_hosts: impl FnOnce() -> Vec<String>,
    custom_hosts: impl FnOnce() -> std::collections::HashMap<String, ProviderKind>,
) -> bool {
    let host = normalize_glab_host(host);
    if host.is_empty() {
        return false;
    }
    if matches!(host.as_str(), "gitlab.com" | "www.gitlab.com" | "altssh.gitlab.com") {
        return true;
    }
    if env_hosts.into_iter().any(|configured| normalize_glab_host(configured) == host) {
        return true;
    }
    if signed_in_hosts().iter().any(|known| normalize_glab_host(known) == host) {
        return true;
    }
    // Settings keys are bare hostnames: the user's port is dropped there.
    let bare = match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => name,
        _ => host.as_str(),
    };
    custom_hosts().get(bare) == Some(&ProviderKind::GitLab)
}

/// `GITLAB_HOST` may be a URL; glab's hosts and remotes are `host[:port]`.
fn normalize_glab_host(host: &str) -> String {
    let host = host.trim();
    let host = host.split_once("://").map_or(host, |(_, rest)| rest);
    host.trim_end_matches('/').to_ascii_lowercase()
}

/// glab's config directory, resolved as glab resolves it.
fn glab_config_dir() -> Option<std::path::PathBuf> {
    let non_empty = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
    if let Some(dir) = non_empty("GLAB_CONFIG_DIR") {
        return Some(dir.into());
    }
    if let Some(dir) = non_empty("XDG_CONFIG_HOME") {
        return Some(std::path::PathBuf::from(dir).join("glab-cli"));
    }
    dirs::home_dir().map(|home| home.join(".config").join("glab-cli"))
}

/// Hosts the user signed in to with `glab auth login` (keys of `hosts` in
/// `config.yml`).
fn glab_signed_in_hosts() -> Vec<String> {
    glab_config_dir()
        .and_then(|dir| std::fs::read_to_string(dir.join("config.yml")).ok())
        .map(|text| parse_glab_config_hosts(&text))
        .unwrap_or_default()
}

fn parse_glab_config_hosts(text: &str) -> Vec<String> {
    serde_yaml::from_str::<serde_yaml::Mapping>(text)
        .ok()
        .and_then(|config| match config.get("hosts") {
            Some(serde_yaml::Value::Mapping(hosts)) => {
                Some(hosts.keys().filter_map(|key| key.as_str()).map(normalize_glab_host).collect())
            }
            _ => None,
        })
        .unwrap_or_default()
}

// ── Subprocess plumbing ─────────────────────────────────────────

fn glab_available() -> bool {
    GLAB_AVAILABILITY_CACHE
        .get_or_fetch("glab", CLI_AVAILABILITY_TTL, || {
            let mut cmd = crate::execution::host_command("which");
            cmd.arg("glab");
            sanitize_gui_env_std(&mut cmd);
            Ok::<bool, ()>(
                run_timed(cmd, CLI_AVAILABILITY_TIMEOUT)
                    .map(|output| output.success)
                    .unwrap_or(false),
            )
        })
        .unwrap_or(false)
}

/// A `glab` invocation, with the keyring-safe environment every call
/// needs: glab pulls its token from the user's secret-service keyring, so
/// a nulled `DBUS_SESSION_BUS_ADDRESS` makes a logged-in user read as
/// logged out. See `auth_status`.
fn glab_command(args: &[&str]) -> std::process::Command {
    let mut cmd = crate::git::source_control_cli_command("glab");
    cmd.args(args);
    sanitize_gui_env_std_keep_dbus(&mut cmd);
    cmd
}

/// Map a runner failure onto the message shape glab's callers expect.
fn glab_failure(failure: TimedFailure, timeout: Duration) -> String {
    match failure {
        TimedFailure::Spawn(e) => format!("Failed to run glab: {e}"),
        TimedFailure::Wait(e) => format!("Failed to wait for glab: {e}"),
        TimedFailure::Timeout => {
            format!("glab command timed out after {}s", timeout.as_secs())
        }
        TimedFailure::OutputTooLarge { stream, limit_bytes } => {
            format!("glab {stream} exceeded the {} MiB output limit", limit_bytes / (1024 * 1024))
        }
    }
}

/// Run `glab` with a deadline, mirroring `github::run_gh_timed`.
///
/// A non-zero exit is an `Err` even when stdout parsed — the pollers key
/// their preserve-vs-clear decision on exactly that distinction.
fn run_glab_timed(repo_path: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    run_glab_timed_inner(repo_path, args, timeout, false)
}

fn run_glab_diff_timed(repo_path: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    run_glab_timed_inner(repo_path, args, timeout, true)
}

fn run_glab_timed_inner(
    repo_path: &Path,
    args: &[&str],
    timeout: Duration,
    allow_successful_stdout_prefix: bool,
) -> Result<String, String> {
    let mut cmd = glab_command(args);
    cmd.current_dir(repo_path);
    let output = if allow_successful_stdout_prefix {
        run_timed_stdout_prefix(cmd, timeout)
    } else {
        run_timed(cmd, timeout)
    }
    .map_err(|e| glab_failure(e, timeout))?;

    if output.success {
        return Ok(if output.stdout_truncated {
            output.stdout
        } else {
            output.stdout.trim_end().to_string()
        });
    }
    Err(format!(
        "glab {} failed: {}",
        args.first().unwrap_or(&""),
        // glab prints API errors as a JSON body on stdout and decoration
        // on stderr; prefer whichever is non-empty so the message is not
        // just "glab api failed: ".
        first_non_empty(&output.stderr, &output.stdout),
    ))
}

fn format_mr_diff_preview(output: String, number: u32) -> String {
    if output.len() <= MAX_PR_DIFF_BYTES {
        return output;
    }
    let mut end = MAX_PR_DIFF_BYTES;
    while end > 0 && !output.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{}\n\n[Diff truncated at {}KB — use `glab mr diff {}` for the full patch]",
        &output[..end],
        MAX_PR_DIFF_BYTES / 1024,
        number,
    )
}

fn first_non_empty(primary: &str, fallback: &str) -> String {
    let primary = primary.trim();
    if !primary.is_empty() {
        return primary.to_string();
    }
    fallback.trim().to_string()
}

fn run_glab_json(repo_path: &Path, args: &[&str], timeout: Duration) -> Result<Value, String> {
    let output = run_glab_timed(repo_path, args, timeout)?;
    if output.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&output).map_err(|e| format!("Failed to parse glab JSON: {e}"))
}

// ── Auth status parsing ─────────────────────────────────────────

/// What `glab auth status` said about one instance.
///
/// Tri-state on purpose. `glab auth status` prints human text, not
/// JSON, and its layout is not a stable interface — so "the output did
/// not look like anything we recognise" has to be distinguishable from
/// "we read it and the user is logged out", or an upstream cosmetic
/// change would silently log every user out of their GitLab UI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AuthOutcome {
    Authenticated { username: String },
    NotAuthenticated,
    /// Nothing host-block-shaped was found. Callers fall back to the
    /// process exit status, which is the signal that does not depend on
    /// wording.
    Unknown,
}

/// Parse `glab auth status` output, optionally scoped to one instance.
///
/// The output is a sequence of blocks, each introduced by an unindented
/// hostname line and followed by indented detail lines, one of which
/// reads `✓ Logged in to <host> as <user> (<source>)` when that
/// instance has a working token. Anything else in a block — including
/// glab's trailing error banner, which is indented and therefore lands
/// inside the last block — is ignored.
///
/// `want_host` is matched case-insensitively, first exactly and then
/// against the block host with its port removed, because an SSH-only
/// remote cannot tell us which port the web UI listens on.
pub(crate) fn parse_auth_status(text: &str, want_host: Option<&str>) -> AuthOutcome {
    let mut blocks: Vec<(String, Option<String>)> = Vec::new();

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let is_block_header = !line.starts_with(char::is_whitespace);
        if is_block_header {
            blocks.push((trimmed.to_ascii_lowercase(), None));
            continue;
        }
        if let Some(user) = logged_in_username(trimmed) {
            if let Some(block) = blocks.last_mut() {
                if block.1.is_none() {
                    block.1 = Some(user);
                }
            }
        }
    }

    if blocks.is_empty() {
        return AuthOutcome::Unknown;
    }

    let matched = match want_host {
        Some(want) => {
            let want = want.to_ascii_lowercase();
            blocks
                .iter()
                .find(|(host, _)| *host == want)
                .or_else(|| {
                    blocks.iter().find(|(host, _)| {
                        host.split(':').next().unwrap_or(host) == want.split(':').next().unwrap_or(&want)
                    })
                })
        }
        // Unscoped: any logged-in instance answers the question, since
        // there is no particular one we were asked about.
        None => blocks
            .iter()
            .find(|(_, user)| user.is_some())
            .or_else(|| blocks.first()),
    };

    match matched {
        Some((_, Some(user))) => AuthOutcome::Authenticated {
            username: user.clone(),
        },
        // A block we found and read, or a host glab has no block for at
        // all: either way there is no usable token for it.
        Some((_, None)) | None => AuthOutcome::NotAuthenticated,
    }
}

/// Turn one `glab auth status` run into the tri-state the trait returns.
///
/// Which signal is authoritative depends on whether the probe was
/// host-scoped:
///
/// - **Scoped** (`--hostname`): the exit status is about that one
///   instance, so a non-zero exit is a real "not logged in here".
/// - **Unscoped**: the exit status is an AND across every configured
///   instance, so one stale entry makes glab exit non-zero even while
///   another host is perfectly logged in. The printed report is the only
///   thing that can tell them apart, so it is read first and the exit
///   code is only the fallback.
///
/// Pure so the multi-host case is testable without a live `glab`.
pub(crate) fn auth_verdict(text: &str, want_host: Option<&str>, exit_success: bool) -> GhStatus {
    let outcome = parse_auth_status(text, want_host);

    if !exit_success {
        if want_host.is_none() {
            if let AuthOutcome::Authenticated { username } = outcome {
                return GhStatus::Authenticated { username };
            }
        }
        return GhStatus::NotAuthenticated;
    }

    match outcome {
        AuthOutcome::Authenticated { username } => GhStatus::Authenticated { username },
        AuthOutcome::NotAuthenticated => GhStatus::NotAuthenticated,
        // A zero exit is the authoritative answer; unparseable wording
        // only costs us the username, which the gh path also leaves
        // empty when it cannot find one.
        AuthOutcome::Unknown => GhStatus::Authenticated {
            username: String::new(),
        },
    }
}

/// Username out of a `Logged in to <host> as <user> (<source>)` line.
fn logged_in_username(line: &str) -> Option<String> {
    if !line.contains("Logged in to") {
        return None;
    }
    let after = line.split(" as ").nth(1)?;
    let user = after.split_whitespace().next()?;
    // Defensive: an empty or parenthesised token means the wording
    // moved and we did not actually capture a name.
    if user.is_empty() || user.starts_with('(') {
        return None;
    }
    Some(user.to_string())
}

// ── State / status vocabularies ─────────────────────────────────

/// GitLab merge-request state → the string the UI already renders.
///
/// The UI's vocabulary is gh's: uppercase `OPEN` / `MERGED` / `CLOSED`,
/// with draft carried separately on `is_draft` and folded in by
/// `PullRequestInfo::display_state`. GitLab has no draft *state* either
/// — it is a boolean on the merge request — so the two models line up
/// exactly and nothing has to be invented here.
pub(crate) fn normalize_mr_state(state: &str) -> String {
    match state.trim().to_ascii_lowercase().as_str() {
        "opened" | "open" | "reopened" => "OPEN".to_string(),
        "merged" => "MERGED".to_string(),
        "closed" | "locked" => "CLOSED".to_string(),
        // Never silently claim OPEN for a state a future GitLab adds:
        // an unrecognised value is passed through uppercased, which the
        // UI renders literally and `is_historical_pr_state` treats as
        // non-terminal (the safe side — nothing gets archived by
        // accident).
        other => other.to_ascii_uppercase(),
    }
}

/// GitLab job / commit-status state → the bucket vocabulary the checks
/// UI understands (`pass` / `fail` / `pending` / `skipping` / `cancel`,
/// the same set gh's `bucket` field emits).
pub(crate) fn check_bucket(status: &str) -> &'static str {
    match status.trim().to_ascii_lowercase().as_str() {
        "success" | "passed" => "pass",
        "failed" => "fail",
        "canceled" | "cancelled" => "cancel",
        "skipped" | "manual" => "skipping",
        _ => "pending",
    }
}

// ── JSON mapping ────────────────────────────────────────────────

/// Merge request JSON → `PullRequestInfo`.
///
/// `number` is the project-scoped `iid`, not the instance-wide `id`:
/// the iid is what the web UI, the `refs/merge-requests/<n>/head` ref
/// and every user-facing "!123" reference mean.
pub(crate) fn parse_mr_json(v: &Value) -> PullRequestInfo {
    PullRequestInfo {
        number: v["iid"].as_u64().unwrap_or(0) as u32,
        url: v["web_url"].as_str().unwrap_or("").to_string(),
        state: normalize_mr_state(v["state"].as_str().unwrap_or("opened")),
        title: v["title"].as_str().unwrap_or("").to_string(),
        head_branch: v["source_branch"].as_str().map(|s| s.to_string()),
        base_branch: v["target_branch"].as_str().map(|s| s.to_string()),
        // `work_in_progress` is the pre-14.0 spelling, still emitted.
        is_draft: v["draft"]
            .as_bool()
            .or_else(|| v["work_in_progress"].as_bool())
            .unwrap_or(false),
        mergeable: mergeable_label(v),
        // Diff stats are not on the REST merge-request payload at all;
        // the detail path fills them in separately. List rows leave them
        // empty rather than pay a round trip per row.
        additions: None,
        deletions: None,
        review_decision: None,
        checks_passing: None,
        updated_at: v["updated_at"].as_str().map(|s| s.to_string()),
        created_at: v["created_at"].as_str().map(|s| s.to_string()),
        head_ref_oid: v["sha"]
            .as_str()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty()),
        // Cross-project merge requests differ from the target project by
        // `source_project_id`; the owning namespace is not on this
        // payload, and the branch lookup does not need it (GitLab scopes
        // `source_branch` to the target project's merge requests, so the
        // fork ambiguity gh has to disambiguate client-side cannot
        // arise here).
        head_repository_owner: None,
        body: None,
        comments: Vec::new(),
        total_comments: 0,
        author: v["author"]["username"]
            .as_str()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty()),
        merge_state_status: merge_state_label(v),
        // GitLab reports this as a string ("3"), and as "3+" once the
        // diff exceeds the project's limit — take the leading digits.
        changed_files: v["changes_count"].as_str().and_then(|s| {
            s.trim_end_matches('+')
                .parse::<u32>()
                .ok()
        }),
        merged_by: v["merged_by"]["username"]
            .as_str()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty()),
        merged_at: v["merged_at"].as_str().map(|s| s.to_string()),
        review_requests: v["reviewers"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|r| r["username"].as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .collect()
            })
            .unwrap_or_default(),
        // Approvals are a separate endpoint on GitLab; the aggregate
        // already arrives via `review_decision` on the detail path, and
        // paying a round trip per list row for per-reviewer verdicts is
        // not worth it.
        latest_reviews: Vec::new(),
    }
}

/// `mergeStateStatus` in gh's vocabulary, so the action bar can name one
/// blocking reason regardless of which product answered.
fn merge_state_label(v: &Value) -> Option<String> {
    if v["has_conflicts"].as_bool() == Some(true) {
        return Some("DIRTY".to_string());
    }
    match v["detailed_merge_status"]
        .as_str()
        .or_else(|| v["merge_status"].as_str())?
    {
        "mergeable" | "can_be_merged" => Some("CLEAN".to_string()),
        "conflict" | "broken_status" | "cannot_be_merged" | "cannot_be_merged_recheck" => {
            Some("DIRTY".to_string())
        }
        "ci_still_running" | "ci_must_pass" => Some("UNSTABLE".to_string()),
        "not_approved" | "blocked_status" | "draft_status" | "discussions_not_resolved" => {
            Some("BLOCKED".to_string())
        }
        "need_rebase" => Some("BEHIND".to_string()),
        _ => Some("UNKNOWN".to_string()),
    }
}

/// `mergeable` in gh's vocabulary (`MERGEABLE` / `CONFLICTING` /
/// `UNKNOWN`), which is what the attachment block prints.
fn mergeable_label(v: &Value) -> Option<String> {
    if v["has_conflicts"].as_bool() == Some(true) {
        return Some("CONFLICTING".to_string());
    }
    match v["detailed_merge_status"]
        .as_str()
        .or_else(|| v["merge_status"].as_str())?
    {
        "mergeable" | "can_be_merged" => Some("MERGEABLE".to_string()),
        "conflict" | "broken_status" | "cannot_be_merged" | "cannot_be_merged_recheck" => {
            Some("CONFLICTING".to_string())
        }
        _ => Some("UNKNOWN".to_string()),
    }
}

fn parse_incoming_mr_json(v: &Value) -> IncomingPrItem {
    IncomingPrItem {
        number: v["iid"].as_u64().unwrap_or(0) as u32,
        title: v["title"].as_str().unwrap_or("").to_string(),
        author: v["author"]["username"].as_str().unwrap_or("").to_string(),
        head_branch: v["source_branch"].as_str().map(|s| s.to_string()),
        is_draft: v["draft"]
            .as_bool()
            .or_else(|| v["work_in_progress"].as_bool())
            .unwrap_or(false),
        additions: None,
        deletions: None,
        review_decision: None,
        // Same trade the gh path makes with `statusCheckRollup`: an
        // aggregate CI state per row costs a request per row, so the
        // overview ships without a dot and the detail view fetches
        // checks when the user opens one.
        checks_status: None,
        updated_at: v["updated_at"].as_str().map(|s| s.to_string()),
        url: v["web_url"].as_str().unwrap_or("").to_string(),
    }
}

/// A pipeline status reduced to the page's four-word CI vocabulary.
///
/// Takes the raw status because the three places that have one spell it
/// differently: REST is `success`, GraphQL is `SUCCESS`.
fn pipeline_rollup_state(status: &str) -> String {
    match status.to_ascii_lowercase().as_str() {
        "success" | "manual" => "passing".to_string(),
        "failed" => "failing".to_string(),
        "running" | "pending" | "created" | "waiting_for_resource" | "preparing" | "scheduled" => {
            "pending".to_string()
        }
        // canceled / skipped / absent: there is nothing to report, and a
        // grey dot that means "cancelled" and a grey dot that means "no
        // pipeline" are the same dot.
        _ => "none".to_string(),
    }
}

/// The newest pipeline in a `merge_requests/:iid/pipelines` response,
/// which answers newest first. `None` when this body did not answer the
/// question at all.
///
/// The two cases the `Option` keeps apart are the whole point. An empty
/// array is an answer — GitLab looked and this merge request has no
/// pipelines — and becomes "none". A body that is not an array is not an
/// answer: a `{"message": "403 Forbidden"}`, or any shape a future API
/// returns that this code does not understand. Reporting "none" for that
/// would state, on the row, that a project nobody could read has no CI.
/// The row is omitted instead, and the page leaves the dot unmeasured.
fn latest_pipeline_state(pipelines: &Value) -> Option<String> {
    let rows = pipelines.as_array()?;
    let status = rows
        .first()
        .and_then(|p| p["status"].as_str())
        .unwrap_or("");
    Some(pipeline_rollup_state(status))
}

/// `glab mr merge` arguments, assembled away from the subprocess so the
/// flag rules can be tested: glab spells the squash-commit subject
/// `--squash-message` and the merge-commit subject `--message`, and
/// neither applies to a rebase, which produces no commit of its own.
fn glab_merge_args(
    number: u32,
    method: &str,
    delete_branch: bool,
    commit_title: Option<&str>,
    commit_body: Option<&str>,
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "mr".into(),
        "merge".into(),
        number.to_string(),
        "--yes".into(),
        // `glab mr merge` defaults `--auto-merge` to true, which queues
        // the merge behind the pipeline instead of performing it. The
        // GitHub path merges now, so this must be turned off explicitly
        // or the button would appear to do nothing on any project with
        // CI.
        "--auto-merge=false".into(),
    ];
    if delete_branch {
        // Mirrors `gh pr merge --delete-branch`.
        args.push("--remove-source-branch".into());
    }
    match method {
        "squash" => args.push("--squash".into()),
        "rebase" => args.push("--rebase".into()),
        _ => {}
    }

    let title = commit_title.map(str::trim).filter(|s| !s.is_empty());
    let body = commit_body.map(str::trim).filter(|s| !s.is_empty());
    // GitLab takes one message where gh takes a subject and a body, so
    // the two are joined the way git itself separates them. A body with
    // no title has nothing to be the subject of, so it is dropped.
    let combined = match (title, body) {
        (Some(t), Some(b)) => Some(format!("{t}\n\n{b}")),
        (Some(t), None) => Some(t.to_string()),
        _ => None,
    };
    if let Some(message) = combined {
        match method {
            "squash" => {
                args.push("--squash-message".into());
                args.push(message);
            }
            "rebase" => {}
            _ => {
                args.push("--message".into());
                args.push(message);
            }
        }
    }
    args
}

/// The project a merge request payload belongs to, which GraphQL needs
/// and REST never states outright: it is the left half of
/// `references.full` (`group/project!12`).
fn project_full_path(mr: &Value) -> Option<String> {
    let reference = mr["references"]["full"].as_str()?;
    let full_path = reference.split('!').next()?;
    (!full_path.is_empty()).then(|| full_path.to_string())
}

/// The batched head-pipeline query. `iids` arrive pre-quoted because
/// GraphQL types a merge request's `iid` as a String.
fn overview_stats_query(full_path: &str, iids: &[String]) -> String {
    let list = iids.join(",");
    format!(
        "{{project(fullPath:\"{full_path}\"){{mergeRequests(iids:[{list}]){{nodes{{iid headPipeline{{status}}}}}}}}}}"
    )
}

/// One request's worth of head-pipeline states, keyed by merge request.
///
/// `mergeRequests(iids:)` is the only way to ask GitLab about a whole
/// page of merge requests' CI at once; the REST list endpoint does not
/// carry `head_pipeline` at all, and the per-MR REST route is a request
/// per row.
fn parse_overview_stats_graphql(value: &Value) -> Vec<PrOverviewStats> {
    let Some(nodes) = value["data"]["project"]["mergeRequests"]["nodes"].as_array() else {
        return Vec::new();
    };
    nodes
        .iter()
        .filter_map(|node| {
            let iid = node["iid"].as_u64().or_else(|| {
                // GraphQL types `iid` as a String.
                node["iid"].as_str().and_then(|s| s.parse::<u64>().ok())
            })?;
            Some(PrOverviewStats {
                number: iid as u32,
                // A merge request with no head pipeline answers `null`
                // here, and that *is* an answer: no pipeline ran.
                checks: pipeline_rollup_state(node["headPipeline"]["status"].as_str().unwrap_or("")),
                // Line counts are a diff-stat request per merge request;
                // the row keeps whatever it already had rather than
                // paying 50 round trips to fill two numbers.
                additions: None,
                deletions: None,
            })
        })
        .collect()
}

/// Approval state in the vocabulary the row labels read.
///
/// GitLab has no request-changes verdict (see the capability table), so
/// this is a two-state answer at most — and from a merge request payload
/// it is a one-state answer: no merge request response carries an
/// approval verdict, only the separate `/approvals` endpoint does (see
/// [`GitLabProvider::review_decision`], which the detail view calls).
/// `detailed_merge_status` is the one approval hint the payload has, and
/// it only ever says "still waiting".
fn mr_review_decision(v: &Value) -> Option<String> {
    match v["detailed_merge_status"].as_str() {
        Some("not_approved") => Some("REVIEW_REQUIRED".to_string()),
        _ => None,
    }
}

fn parse_overview_mr_json(v: &Value) -> PrOverviewItem {
    let reviewers = v["reviewers"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|r| {
                    r["username"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                })
                .collect()
        })
        .unwrap_or_default();

    PrOverviewItem {
        number: v["iid"].as_u64().unwrap_or(0) as u32,
        title: v["title"].as_str().unwrap_or("").to_string(),
        author: v["author"]["username"].as_str().unwrap_or("").to_string(),
        head_branch: v["source_branch"].as_str().map(|s| s.to_string()),
        is_draft: v["draft"]
            .as_bool()
            .or_else(|| v["work_in_progress"].as_bool())
            .unwrap_or(false),
        // Line counts are a diff-stat call per merge request on GitLab;
        // the row simply omits them rather than paying 50 round trips.
        additions: None,
        deletions: None,
        review_decision: mr_review_decision(v),
        // Same as the gh path: the merge request *list* endpoint carries
        // no pipeline at all — `head_pipeline` is a single-merge-request
        // field — so this call cannot answer, and `None` is the only
        // honest way to say so. The stats call fills it in.
        checks: None,
        review_requested_from: reviewers,
        updated_at: v["updated_at"].as_str().map(|s| s.to_string()),
        url: v["web_url"].as_str().unwrap_or("").to_string(),
    }
}

fn parse_issue_json(v: &Value) -> GitHubIssue {
    let labels = v["labels"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let assignees = v["assignees"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a["username"].as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    GitHubIssue {
        number: v["iid"].as_u64().unwrap_or(0),
        title: v["title"].as_str().unwrap_or("").to_string(),
        state: match v["state"].as_str().unwrap_or("opened") {
            "closed" => IssueState::Closed,
            _ => IssueState::Open,
        },
        labels,
        assignees,
        url: v["web_url"].as_str().unwrap_or("").to_string(),
        body: None,
        comments: Vec::new(),
        total_comments: 0,
        updated_at: v["updated_at"].as_str().map(|s| s.to_string()),
    }
}

/// Truncate a body at `MAX_ISSUE_BODY_BYTES` on a char boundary, with
/// the same marker the gh path appends.
fn truncate_body(body: &str) -> String {
    if body.len() <= MAX_ISSUE_BODY_BYTES {
        return body.to_string();
    }
    let mut end = MAX_ISSUE_BODY_BYTES;
    while end > 0 && !body.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…\n\n[Body truncated at 50KB]", &body[..end])
}

/// `notes` payload → the capped comment list plus the true total.
///
/// System notes ("changed the description", "added 1 commit") and
/// diff-anchored notes are dropped: the first are timeline noise the gh
/// path never had, and the second belong to the inline-comment surface.
pub(crate) fn parse_notes(v: &Value) -> (Vec<IssueComment>, u32) {
    let Some(arr) = v.as_array() else {
        return (Vec::new(), 0);
    };
    let conversation: Vec<&Value> = arr
        .iter()
        .filter(|n| n["system"].as_bool() != Some(true))
        .filter(|n| n["position"].is_null())
        .filter(|n| !n["body"].as_str().unwrap_or("").is_empty())
        .collect();

    let total = conversation.len() as u32;
    let comments = conversation
        .into_iter()
        .take(MAX_ISSUE_COMMENTS)
        .map(|n| IssueComment {
            author: n["author"]["username"].as_str().unwrap_or("").to_string(),
            body: n["body"].as_str().unwrap_or("").to_string(),
            created_at: n["created_at"].as_str().unwrap_or("").to_string(),
        })
        .collect();
    (comments, total)
}

/// Split a `discussions` payload into the two surfaces the review tab
/// renders: conversation threads and diff-anchored comments.
///
/// GitLab models both as notes inside a discussion, distinguished by the
/// presence of a `position`. GitHub models them as two separate API
/// resources, which is why the trait has two methods; the split happens
/// here so one request serves both.
///
/// Threading: GitHub gives every inline comment a `pull_request_review_id`
/// (the review it was submitted with) and an `in_reply_to_id`. GitLab has
/// no review object, but a discussion is the same grouping, so the first
/// note's id stands in for the review id and every later note in the same
/// discussion is marked as replying to it. That is exactly what the review
/// tab groups on.
pub(crate) fn split_discussions(v: &Value) -> (Vec<ReviewComment>, Vec<InlineReviewComment>) {
    let mut threads = Vec::new();
    let mut inline = Vec::new();

    let Some(discussions) = v.as_array() else {
        return (threads, inline);
    };

    for discussion in discussions {
        let Some(notes) = discussion["notes"].as_array() else {
            continue;
        };
        let root_id = notes.first().and_then(|n| n["id"].as_u64());

        for (index, note) in notes.iter().enumerate() {
            if note["system"].as_bool() == Some(true) {
                continue;
            }
            let body = note["body"].as_str().unwrap_or("").to_string();
            if body.is_empty() {
                continue;
            }
            let id = note["id"].as_u64().unwrap_or(0);
            let author = note["author"]["username"].as_str().unwrap_or("").to_string();
            let created_at = note["created_at"].as_str().unwrap_or("").to_string();
            let position = &note["position"];

            if position.is_null() {
                threads.push(ReviewComment {
                    id,
                    author,
                    body,
                    // GitLab CE has no per-review verdict on a note; an
                    // approval is a separate object (see
                    // `review_decision`), so every note is a comment.
                    state: "COMMENTED".to_string(),
                    created_at,
                });
            } else {
                // A note on a removed line has only an `old_line`, which
                // counts in the old file.
                let (line, side) = match position["new_line"].as_u64() {
                    Some(n) => (Some(n), "RIGHT"),
                    None => (position["old_line"].as_u64(), "LEFT"),
                };
                inline.push(InlineReviewComment {
                    id,
                    author,
                    body,
                    // A note on a deleted line has only `old_path`.
                    path: position["new_path"]
                        .as_str()
                        .or_else(|| position["old_path"].as_str())
                        .unwrap_or("")
                        .to_string(),
                    line: line.map(|n| n as u32),
                    side: line.map(|_| side.to_string()),
                    created_at,
                    in_reply_to_id: if index == 0 { None } else { root_id },
                    pull_request_review_id: root_id,
                });
            }
        }
    }

    (threads, inline)
}

/// Map the same `discussions` payload into review threads.
///
/// GitLab needs no second request for this — a discussion *is* a thread,
/// and every note carries `resolvable`/`resolved` — which is the one
/// place this adapter has an easier job than the GitHub one, where
/// resolution exists only in GraphQL.
///
/// Two deliberate gaps:
/// - `is_outdated` is always false. GitLab does not mark it on the notes
///   endpoint; deciding it would mean pulling the MR's diff versions and
///   comparing SHAs per thread, which is a request per thread for a
///   label. An absent label costs a reader nothing; a wrong one does.
/// - `is_resolvable` is per thread, because on GitLab it genuinely is:
///   only diff discussions can be resolved, and a plain comment cannot.
pub(crate) fn map_discussion_threads(v: &Value) -> Vec<PrReviewThread> {
    let Some(discussions) = v.as_array() else {
        return Vec::new();
    };

    let mut threads = Vec::new();
    for discussion in discussions {
        let Some(id) = discussion["id"].as_str() else {
            continue;
        };
        let Some(notes) = discussion["notes"].as_array() else {
            continue;
        };

        let mut comments = Vec::new();
        let mut resolvable = false;
        let mut all_resolved = true;
        let mut path = None;
        let mut line = None;
        let mut side = None;

        for note in notes {
            if note["system"].as_bool() == Some(true) {
                continue;
            }
            let body = note["body"].as_str().unwrap_or("").to_string();
            if body.is_empty() {
                continue;
            }
            if note["resolvable"].as_bool() == Some(true) {
                resolvable = true;
                if note["resolved"].as_bool() != Some(true) {
                    all_resolved = false;
                }
            }
            let position = &note["position"];
            if path.is_none() && !position.is_null() {
                path = position["new_path"]
                    .as_str()
                    .or_else(|| position["old_path"].as_str())
                    .map(|s| s.to_string());
                // A note on a removed line has only an `old_line`, which
                // counts in the old file.
                let (n, s) = match position["new_line"].as_u64() {
                    Some(n) => (Some(n), "RIGHT"),
                    None => (position["old_line"].as_u64(), "LEFT"),
                };
                line = n.map(|n| n as u32);
                side = n.map(|_| s.to_string());
            }
            let note_id = note["id"].as_u64();
            comments.push(PrThreadComment {
                id: note_id.map(|n| n.to_string()).unwrap_or_default(),
                database_id: note_id,
                author: note["author"]["username"].as_str().unwrap_or("").to_string(),
                body,
                created_at: note["created_at"].as_str().unwrap_or("").to_string(),
            });
        }

        if comments.is_empty() {
            continue;
        }

        threads.push(PrReviewThread {
            id: id.to_string(),
            is_resolved: resolvable && all_resolved,
            is_outdated: false,
            is_resolvable: resolvable,
            path,
            line,
            side,
            start_line: None,
            start_side: None,
            comments,
        });
    }

    threads
}

/// Merge three GitLab payloads into the timeline model.
///
/// Pulled out of the trait method so it can be tested against recorded
/// payloads: the merging and the classification are the parts that break,
/// not the three HTTP calls around them.
pub(crate) fn map_gitlab_timeline(
    states: &Value,
    versions: &Value,
    notes: &Value,
) -> Vec<PrTimelineEvent> {
    let mut out: Vec<PrTimelineEvent> = Vec::new();

    // ── State changes ──
    if let Some(arr) = states.as_array() {
        for (i, ev) in arr.iter().enumerate() {
            let state = ev["state"].as_str().unwrap_or("");
            let kind = match state {
                "closed" => PrTimelineEventKind::Closed,
                "reopened" => PrTimelineEventKind::Reopened,
                "merged" => PrTimelineEventKind::Merged { sha: None },
                other => PrTimelineEventKind::Other {
                    label: other.replace('_', " "),
                },
            };
            out.push(PrTimelineEvent {
                id: format!("state-{}:{i}", ev["id"].as_u64().unwrap_or(i as u64)),
                actor: ev["user"]["username"].as_str().map(|s| s.to_string()),
                created_at: ev["created_at"].as_str().map(|s| s.to_string()),
                kind,
            });
        }
    }

    // ── Versions ──
    //
    // A version is created per push, so each one is the counterpart of
    // GitHub's `committed` row. GitLab does not say whether a push
    // rewrote history, so nothing here ever claims a force-push.
    if let Some(arr) = versions.as_array() {
        for (i, version) in arr.iter().enumerate() {
            let sha = version["head_commit_sha"].as_str().unwrap_or("").to_string();
            if sha.is_empty() {
                continue;
            }
            out.push(PrTimelineEvent {
                id: format!("version-{}:{i}", version["id"].as_u64().unwrap_or(i as u64)),
                actor: None,
                created_at: version["created_at"].as_str().map(|s| s.to_string()),
                kind: PrTimelineEventKind::Committed {
                    sha,
                    message: String::new(),
                },
            });
        }
    }

    // ── Notes ──
    if let Some(arr) = notes.as_array() {
        for (i, note) in arr.iter().enumerate() {
            let body = note["body"].as_str().unwrap_or("").trim().to_string();
            if body.is_empty() {
                continue;
            }
            let system = note["system"].as_bool() == Some(true);
            let actor = note["author"]["username"].as_str().map(|s| s.to_string());
            let created_at = note["created_at"].as_str().map(|s| s.to_string());
            let id = format!("note-{}:{i}", note["id"].as_u64().unwrap_or(i as u64));

            if !system {
                // An inline note already renders in the Code tab and in
                // the threads list; the timeline shows the conversation.
                if !note["position"].is_null() {
                    continue;
                }
                out.push(PrTimelineEvent {
                    id,
                    actor,
                    created_at,
                    kind: PrTimelineEventKind::Commented { body },
                });
                continue;
            }

            let lower = body.to_lowercase();
            let kind = if lower.starts_with("approved this") {
                PrTimelineEventKind::Reviewed {
                    verdict: "APPROVED".to_string(),
                    body: String::new(),
                    anchor: None,
                }
            } else if lower.starts_with("unapproved this") {
                PrTimelineEventKind::Reviewed {
                    verdict: "COMMENTED".to_string(),
                    body: "withdrew their approval".to_string(),
                    anchor: None,
                }
            } else if lower.starts_with("requested review from") {
                PrTimelineEventKind::ReviewRequested {
                    // "requested review from @juliusm"
                    reviewer: body
                        .split('@')
                        .nth(1)
                        .map(|s| s.trim().trim_end_matches(['.', ',']).to_string()),
                }
            } else {
                // Title changes, label changes, milestones, "added 3
                // commits" — real history this build has no specific row
                // for. One line each, never dropped.
                PrTimelineEventKind::Other {
                    label: body.lines().next().unwrap_or("").to_string(),
                }
            };
            out.push(PrTimelineEvent {
                id,
                actor,
                created_at,
                kind,
            });
        }
    }

    // Three sources means three orderings; the rail reads oldest first.
    // Undated rows sort to the top rather than being discarded.
    out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    out
}

/// Pipeline jobs (or, for an externally reported pipeline, the commit
/// statuses that stand in for them) → the checks list.
pub(crate) fn parse_checks(jobs: &Value) -> Vec<CheckInfo> {
    let Some(arr) = jobs.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .map(|job| {
            let status = job["status"].as_str().unwrap_or("pending");
            CheckInfo {
                name: job["name"].as_str().unwrap_or("").to_string(),
                status: status.to_string(),
                conclusion: Some(check_bucket(status).to_string()),
                // Not derived from started/finished for the same reason
                // the gh path leaves it empty: the UI formats its own
                // elapsed time when it wants one.
                elapsed_time: None,
                detail_url: job["web_url"]
                    .as_str()
                    .or_else(|| job["target_url"].as_str())
                    .map(|s| s.to_string())
                    .filter(|s| !s.is_empty()),
                started_at: job["started_at"].as_str().map(|s| s.to_string()),
                completed_at: job["finished_at"].as_str().map(|s| s.to_string()),
            }
        })
        .collect()
}

/// Pick the merge request that represents a branch.
///
/// Open beats historical, then most recently updated wins — the same
/// preference `github::select_branch_pr` applies, and for the same
/// reason: a branch name gets reused, and the newest merge request on it
/// is the one the user is looking at.
pub(crate) fn select_branch_mr(rows: &[Value]) -> Option<PullRequestInfo> {
    let mut best: Option<PullRequestInfo> = None;
    for row in rows {
        let candidate = parse_mr_json(row);
        let better = match &best {
            None => true,
            Some(current) => {
                let candidate_open = candidate.state == "OPEN";
                let current_open = current.state == "OPEN";
                if candidate_open != current_open {
                    candidate_open
                } else {
                    candidate.updated_at > current.updated_at
                }
            }
        };
        if better {
            best = Some(candidate);
        }
    }
    best
}

// ── Caches ──────────────────────────────────────────────────────
//
// Same TTLs as the GitHub path (see `super::cache`). Keys are
// repository-path-first so one repository's entries can be dropped
// without touching another's.

/// How long a *successful* readiness verdict is reused. Short enough
/// that a session-long staleness cannot build up, long enough that a
/// burst of calls from one panel render pays for it once.
const READY_TTL: Duration = Duration::from_secs(60);

/// Keyed by instance (`host[:port]`), because two self-hosted GitLabs
/// are two separate logins.
static READY_CACHE: LazyLock<TtlCache<()>> = LazyLock::new(TtlCache::new);

static MR_LIST_CACHE: LazyLock<TtlCache<Vec<PullRequestInfo>>> = LazyLock::new(TtlCache::new);
static MR_DETAIL_CACHE: LazyLock<TtlCache<PullRequestInfo>> = LazyLock::new(TtlCache::new);
static MR_DIFF_CACHE: LazyLock<TtlCache<String>> = LazyLock::new(TtlCache::new);
static ISSUE_LIST_CACHE: LazyLock<TtlCache<Vec<GitHubIssue>>> = LazyLock::new(TtlCache::new);
static ISSUE_DETAIL_CACHE: LazyLock<TtlCache<GitHubIssue>> = LazyLock::new(TtlCache::new);

fn cache_key(repo_path: &Path, parts: &[&str]) -> String {
    format!("{}|{}", repo_path.display(), parts.join("|"))
}

/// Drop every cached GitLab read for one repository, or all of them when
/// `None`. Called after a write (create / merge) so the next read cannot
/// serve a value from before it.
pub fn invalidate_cache(repo_path: Option<&Path>) {
    match repo_path {
        Some(path) => {
            let prefix = format!("{}|", path.display());
            MR_LIST_CACHE.invalidate_prefix(&prefix);
            MR_DETAIL_CACHE.invalidate_prefix(&prefix);
            MR_DIFF_CACHE.invalidate_prefix(&prefix);
            ISSUE_LIST_CACHE.invalidate_prefix(&prefix);
            ISSUE_DETAIL_CACHE.invalidate_prefix(&prefix);
        }
        None => {
            MR_LIST_CACHE.clear();
            MR_DETAIL_CACHE.clear();
            MR_DIFF_CACHE.clear();
            ISSUE_LIST_CACHE.clear();
            ISSUE_DETAIL_CACHE.clear();
        }
    }
}

// ── Trait implementation ────────────────────────────────────────

impl SourceControlProvider for GitLabProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::GitLab
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            has_pull_requests: true,
            has_checks: true,
            has_issues: true,
            has_inline_comments: true,
            has_review_threads: true,
            // GitLab's environments/deployments model does not answer
            // "which deployments belong to this merge request" the way
            // the panel asks it, so this is not served at all rather
            // than served wrongly.
            has_deployments: false,
            has_reviews: true,
            has_fork_pr_fetch: true,
        }
    }

    /// Everything except requesting changes and line comments.
    ///
    /// Two different reasons, and the difference matters:
    ///
    /// - **request_changes** — GitLab has no such verdict. An unresolved
    ///   discussion expresses the same intent, but no API call means
    ///   "changes requested", so the control is not drawn rather than
    ///   drawn and quietly downgraded to a comment.
    /// - **line_comments** — GitLab *does* have them; this build cannot
    ///   post them. `add_inline_comment` and the comment-carrying arm of
    ///   `submit_review_with_comments` both refuse, because GitLab wants
    ///   a `{base,start,head}` version triple where GitHub takes a commit
    ///   and a line, and that triple isn't built yet.
    ///
    /// The second is the whole point of this struct being separate from
    /// [`Capabilities`]: that one records what the *host* has (and still
    /// says `has_inline_comments: true`, correctly), this one records
    /// what Codemux can actually perform. Declaring the host's ability
    /// here would draw a control that fails at submit — the exact
    /// wrong-declaration failure these declarations exist to prevent.
    fn operations(&self) -> OperationCapabilities {
        OperationCapabilities {
            request_changes: false,
            line_comments: false,
            ..OperationCapabilities::all()
        }
    }

    fn cli_available(&self) -> bool {
        glab_available()
    }

    fn auth_status(&self) -> GhStatus {
        if !glab_available() {
            return GhStatus::NotInstalled;
        }

        // Checked before spawning glab: its auth probe calls the host's API.
        if self.untrusted_host().is_some() {
            return GhStatus::NotAuthenticated;
        }
        let host = self.auth_host();
        let mut args: Vec<&str> = vec!["auth", "status"];
        // Scope to this checkout's instance. Without it the exit status
        // is an AND across every configured instance — one stale
        // gitlab.com entry would report a working self-hosted login as
        // failed.
        if let Some(host) = &host {
            args.push("--hostname");
            args.push(host);
        }

        // Bounded like every other shell-out: an instance that accepts
        // the connection and never answers would otherwise hang the
        // caller, which for the workspace poller is the whole tick.
        let Ok(output) = run_timed(glab_command(&args), CALL_TIMEOUT) else {
            return GhStatus::NotAuthenticated;
        };

        // glab writes the report to stderr; read both streams so a
        // future move to stdout does not break this.
        let text = format!("{}{}", output.stderr, output.stdout);
        auth_verdict(&text, host.as_deref(), output.success)
    }

    fn branch_pull_request(&self, repo_path: &Path) -> Result<Option<PullRequestInfo>, String> {
        let Some(branch) = run_git(repo_path, &["branch", "--show-current"]) else {
            return Err("detached HEAD: no branch to resolve a merge request for".to_string());
        };
        let endpoint = format!(
            "projects/:id/merge_requests?source_branch={}&state=all&per_page={}&order_by=updated_at&sort=desc",
            urlencoding::encode(&branch),
            BRANCH_LOOKUP_PAGE_SIZE,
        );
        let value = self.api(repo_path, &endpoint, CALL_TIMEOUT)?;
        let rows = value
            .as_array()
            .ok_or_else(|| "Expected JSON array from merge request list".to_string())?;
        Ok(select_branch_mr(rows))
    }

    fn workspace_pull_request(&self, repo_path: &Path) -> Result<Option<PullRequestInfo>, String> {
        // No side-branch fallback: the gh path's reflog scan exists to
        // work around `gh pr list --head` not matching fork branches,
        // and the branch query here is already project-scoped and exact.
        self.branch_pull_request(repo_path)
    }

    fn list_pull_requests(
        &self,
        repo_path: &Path,
        state: &str,
    ) -> Result<Vec<PullRequestInfo>, String> {
        let gitlab_state = match state.to_ascii_lowercase().as_str() {
            "open" | "opened" => "opened",
            "closed" => "closed",
            "merged" => "merged",
            _ => "all",
        };
        let key = cache_key(repo_path, &["mr-list", gitlab_state]);
        MR_LIST_CACHE.get_or_fetch(&key, LIST_TTL, || {
            let endpoint = format!(
                "projects/:id/merge_requests?state={gitlab_state}&per_page={LIST_PAGE_SIZE}&order_by=updated_at&sort=desc"
            );
            let value = self.api(repo_path, &endpoint, LIST_TIMEOUT)?;
            let rows = value
                .as_array()
                .ok_or_else(|| "Expected JSON array from merge request list".to_string())?;
            Ok(rows.iter().map(parse_mr_json).collect())
        })
    }

    fn list_incoming_pull_requests(
        &self,
        repo_path: &Path,
        base_branch: &str,
    ) -> Result<Vec<IncomingPrItem>, String> {
        let endpoint = format!(
            "projects/:id/merge_requests?target_branch={}&state=opened&per_page={}&order_by=updated_at&sort=desc",
            urlencoding::encode(base_branch),
            LIST_PAGE_SIZE,
        );
        let value = self.api(repo_path, &endpoint, LIST_TIMEOUT)?;
        let rows = value
            .as_array()
            .ok_or_else(|| "Expected JSON array from merge request list".to_string())?;
        Ok(rows.iter().map(parse_incoming_mr_json).collect())
    }

    fn pull_requests_overview(&self, repo_path: &Path) -> Result<PrsOverview, String> {
        let value = self.open_merge_requests(repo_path)?;
        let rows = value
            .as_array()
            .ok_or_else(|| "Expected JSON array from merge request list".to_string())?;
        let viewer = match self.auth_status() {
            GhStatus::Authenticated { username } if !username.is_empty() => Some(username),
            _ => None,
        };
        Ok(PrsOverview {
            viewer,
            items: rows.iter().map(parse_overview_mr_json).collect(),
            local_only: false,
        })
    }

    /// The CI half of the overview, which on GitLab is genuinely a
    /// second trip: the merge request list endpoint carries no pipeline.
    ///
    /// GraphQL first, because `mergeRequests(iids:)` answers the whole
    /// visible page's head pipelines in one request. An instance that
    /// refuses GraphQL falls back to REST, and there the cost really is
    /// a request per row, so the fallback is capped well below the list
    /// and rows past the cap simply go unanswered — which is what `None`
    /// on the row already means.
    ///
    /// A row this cannot answer for is *omitted*, never reported as
    /// `none`: "no pipeline configured" and "nobody asked" are different
    /// answers and the page colours them differently.
    fn pull_requests_overview_stats(
        &self,
        repo_path: &Path,
    ) -> Result<Vec<PrOverviewStats>, String> {
        let value = self.open_merge_requests(repo_path)?;
        let rows = value
            .as_array()
            .ok_or_else(|| "Expected JSON array from merge request list".to_string())?;

        if let Some(stats) = self.overview_stats_graphql(repo_path, rows) {
            return Ok(stats);
        }

        Ok(rows
            .iter()
            .filter_map(|v| v["iid"].as_u64())
            .take(STATS_PIPELINE_FALLBACK_ROWS)
            .filter_map(|iid| {
                let pipelines = self
                    .api(
                        repo_path,
                        &format!("projects/:id/merge_requests/{iid}/pipelines?per_page=1"),
                        CALL_TIMEOUT,
                    )
                    .ok()?;
                Some(PrOverviewStats {
                    number: iid as u32,
                    // A row this call could not answer for is left out
                    // rather than reported as "none" — the caller merges
                    // only what it is given, so an omission keeps the
                    // dot unmeasured instead of asserting there is no CI.
                    checks: latest_pipeline_state(&pipelines)?,
                    additions: None,
                    deletions: None,
                })
            })
            .collect())
    }

    fn get_pull_request(&self, repo_path: &Path, number: u32) -> Result<PullRequestInfo, String> {
        let key = cache_key(repo_path, &["mr", &number.to_string()]);
        MR_DETAIL_CACHE.get_or_fetch(&key, DETAIL_TTL, || {
            let value = self.api(
                repo_path,
                &format!("projects/:id/merge_requests/{number}"),
                CALL_TIMEOUT,
            )?;
            let mut mr = parse_mr_json(&value);

            if let Some(body) = value["description"].as_str() {
                mr.body = Some(truncate_body(body));
            }

            let notes = self.api(
                repo_path,
                &format!("projects/:id/merge_requests/{number}/notes?per_page=100&sort=asc&order_by=created_at"),
                CALL_TIMEOUT,
            )?;
            let (comments, total) = parse_notes(&notes);
            mr.comments = comments;
            mr.total_comments = total;

            // Both of these are decoration on an otherwise complete
            // merge request, and each costs its own round trip, so a
            // failure leaves the field empty instead of failing the
            // fetch.
            mr.review_decision = self.review_decision(repo_path, number);
            if let Some((additions, deletions)) = self.diff_stats(repo_path, &value) {
                mr.additions = Some(additions);
                mr.deletions = Some(deletions);
            }

            Ok(mr)
        })
    }

    fn create_pull_request(
        &self,
        repo_path: &Path,
        title: &str,
        body: &str,
        base: Option<&str>,
        draft: bool,
    ) -> Result<PullRequestInfo, String> {
        self.require_ready()?;
        let Some(source_branch) = run_git(repo_path, &["branch", "--show-current"]) else {
            return Err("detached HEAD: no branch to open a merge request from".to_string());
        };
        let target_branch = match base {
            Some(base) => base.to_string(),
            None => self.default_branch(repo_path)?,
        };
        // GitLab has no draft flag on create; a `Draft:` title prefix is
        // the documented mechanism and is what sets `draft: true` on the
        // returned object.
        let title = if draft && !title.trim_start().to_ascii_lowercase().starts_with("draft:") {
            format!("Draft: {title}")
        } else {
            title.to_string()
        };

        let value = run_glab_json(
            repo_path,
            &[
                "api",
                "--method",
                "POST",
                "projects/:id/merge_requests",
                "-f",
                &format!("source_branch={source_branch}"),
                "-f",
                &format!("target_branch={target_branch}"),
                "-f",
                &format!("title={title}"),
                "-f",
                &format!("description={body}"),
            ],
            CALL_TIMEOUT,
        )?;
        invalidate_cache(Some(repo_path));
        Ok(parse_mr_json(&value))
    }

    fn merge_pull_request(
        &self,
        repo_path: &Path,
        number: u32,
        method: &str,
        delete_branch: bool,
        commit_title: Option<&str>,
        commit_body: Option<&str>,
    ) -> Result<(), String> {
        self.require_ready()?;
        let owned = glab_merge_args(number, method, delete_branch, commit_title, commit_body);
        let args: Vec<&str> = owned.iter().map(String::as_str).collect();
        run_glab_timed(repo_path, &args, LIST_TIMEOUT)?;
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    fn close_pull_request(&self, repo_path: &Path, number: u32) -> Result<(), String> {
        self.require_ready()?;
        run_glab_timed(repo_path, &["mr", "close", &number.to_string()], CALL_TIMEOUT)?;
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    fn reopen_pull_request(&self, repo_path: &Path, number: u32) -> Result<(), String> {
        self.require_ready()?;
        run_glab_timed(
            repo_path,
            &["mr", "reopen", &number.to_string()],
            CALL_TIMEOUT,
        )?;
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    /// GitLab has no draft flag: draft state is a `Draft:` title prefix,
    /// which is also how `create_pull_request` sets it. Going ready
    /// strips the prefix; going back to draft restores it.
    fn set_pull_request_ready(
        &self,
        repo_path: &Path,
        number: u32,
        ready: bool,
    ) -> Result<(), String> {
        self.require_ready()?;
        let number_str = number.to_string();
        let args: Vec<&str> = if ready {
            vec!["mr", "update", &number_str, "--ready"]
        } else {
            vec!["mr", "update", &number_str, "--draft"]
        };
        run_glab_timed(repo_path, &args, CALL_TIMEOUT)?;
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    fn update_pull_request(
        &self,
        repo_path: &Path,
        number: u32,
        title: Option<&str>,
        body: Option<&str>,
    ) -> Result<(), String> {
        self.require_ready()?;
        let number_str = number.to_string();
        let mut args: Vec<&str> = vec!["mr", "update", &number_str];
        if let Some(title) = title {
            args.push("--title");
            args.push(title);
        }
        if let Some(body) = body {
            args.push("--description");
            args.push(body);
        }
        if args.len() == 3 {
            return Ok(());
        }
        run_glab_timed(repo_path, &args, CALL_TIMEOUT)?;
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    fn request_pull_request_review(
        &self,
        repo_path: &Path,
        number: u32,
        reviewer: &str,
    ) -> Result<(), String> {
        let reviewer = reviewer.trim();
        if reviewer.is_empty() {
            return Err("A reviewer name is required.".to_string());
        }
        self.require_ready()?;
        run_glab_timed(
            repo_path,
            &["mr", "update", &number.to_string(), "--reviewer", reviewer],
            CALL_TIMEOUT,
        )?;
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    /// GitLab job traces are a per-job endpoint, and mapping a check
    /// name back to a job id costs two more round trips than the card
    /// is worth. The UI renders the failing-check card without an
    /// excerpt when this is empty, which is the same path a GitHub run
    /// with no matching log takes.
    fn check_log_excerpt(
        &self,
        _repo_path: &Path,
        _number: u32,
        _check_name: &str,
    ) -> Result<String, String> {
        Ok(String::new())
    }

    fn pull_request_diff(
        &self,
        repo_path: &Path,
        number: u32,
        full: bool,
    ) -> Result<String, String> {
        let key = cache_key(repo_path, &["diff", &number.to_string(), &full.to_string()]);
        MR_DIFF_CACHE.get_or_fetch(&key, DETAIL_TTL, || {
            if !full {
                // Name-only: the per-file payload without the patch
                // bodies, matching `gh pr diff --name-only`.
                let value = self.api(
                    repo_path,
                    &format!("projects/:id/merge_requests/{number}/diffs?per_page=100"),
                    CALL_TIMEOUT,
                )?;
                let files: Vec<&str> = value
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|f| {
                                f["new_path"].as_str().or_else(|| f["old_path"].as_str())
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                return Ok(files.join("\n"));
            }

            self.require_ready()?;
            let output = run_glab_diff_timed(
                repo_path,
                &["mr", "diff", &number.to_string(), "--raw"],
                LIST_TIMEOUT,
            )?;
            Ok(format_mr_diff_preview(output, number))
        })
    }

    fn pull_request_checks(
        &self,
        repo_path: &Path,
        number: Option<u32>,
    ) -> Result<Vec<CheckInfo>, String> {
        let number = match number {
            Some(number) => number,
            None => match self.branch_pull_request(repo_path)? {
                Some(mr) => mr.number,
                None => return Ok(Vec::new()),
            },
        };

        let pipelines = self.api(
            repo_path,
            &format!(
                "projects/:id/merge_requests/{number}/pipelines?per_page=1&order_by=id&sort=desc"
            ),
            CALL_TIMEOUT,
        )?;
        let Some(pipeline) = pipelines.as_array().and_then(|arr| arr.first()) else {
            return Ok(Vec::new());
        };
        let Some(pipeline_id) = pipeline["id"].as_u64() else {
            return Ok(Vec::new());
        };

        let jobs = self.api(
            repo_path,
            &format!("projects/:id/pipelines/{pipeline_id}/jobs?per_page=100"),
            CALL_TIMEOUT,
        )?;
        let checks = parse_checks(&jobs);
        if !checks.is_empty() {
            return Ok(checks);
        }

        // A pipeline with no jobs is an externally reported one (a CI
        // system posting commit statuses rather than running GitLab CI).
        // Its "jobs" are the commit statuses on the pipeline's sha, and
        // they carry the same name/state/target_url triple.
        let Some(sha) = pipeline["sha"].as_str() else {
            return Ok(Vec::new());
        };
        let statuses = self.api(
            repo_path,
            &format!("projects/:id/repository/commits/{sha}/statuses?per_page=100"),
            CALL_TIMEOUT,
        )?;
        Ok(parse_checks(&statuses))
    }

    fn pull_request_review_comments(
        &self,
        repo_path: &Path,
        number: Option<u32>,
    ) -> Result<Vec<ReviewComment>, String> {
        let number = match number {
            Some(number) => number,
            None => match self.branch_pull_request(repo_path)? {
                Some(mr) => mr.number,
                None => return Ok(Vec::new()),
            },
        };
        let discussions = self.discussions(repo_path, number)?;
        Ok(split_discussions(&discussions).0)
    }

    fn pull_request_inline_comments(
        &self,
        repo_path: &Path,
        number: u32,
    ) -> Result<Vec<InlineReviewComment>, String> {
        let discussions = self.discussions(repo_path, number)?;
        Ok(split_discussions(&discussions).1)
    }

    fn pull_request_review_threads(
        &self,
        repo_path: &Path,
        number: u32,
    ) -> Result<Vec<PrReviewThread>, String> {
        let discussions = self.discussions(repo_path, number)?;
        Ok(map_discussion_threads(&discussions))
    }

    /// GitLab replies to the discussion itself, so the root note id is
    /// unused — the discussion id is the address.
    fn reply_to_review_thread(
        &self,
        repo_path: &Path,
        number: u32,
        thread_id: &str,
        _root_comment_id: Option<u64>,
        body: &str,
    ) -> Result<(), String> {
        if body.trim().is_empty() {
            return Err("A reply cannot be empty.".to_string());
        }
        self.require_ready()?;
        run_glab_timed(
            repo_path,
            &[
                "api",
                "--method",
                "POST",
                &format!(
                    "projects/:id/merge_requests/{number}/discussions/{thread_id}/notes"
                ),
                "-f",
                &format!("body={body}"),
            ],
            CALL_TIMEOUT,
        )?;
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    /// `PUT …/discussions/:id?resolved=…` — the same call both ways.
    ///
    /// Sent as a string field rather than a typed one: GitLab parses
    /// `"true"`/`"false"` on this parameter, and this way the call does
    /// not depend on how glab's field flags coerce booleans.
    fn set_review_thread_resolved(
        &self,
        repo_path: &Path,
        number: u32,
        thread_id: &str,
        resolved: bool,
    ) -> Result<(), String> {
        self.require_ready()?;
        run_glab_timed(
            repo_path,
            &[
                "api",
                "--method",
                "PUT",
                &format!("projects/:id/merge_requests/{number}/discussions/{thread_id}"),
                "-f",
                &format!("resolved={resolved}"),
            ],
            CALL_TIMEOUT,
        )?;
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    fn pull_request_review_diff(
        &self,
        repo_path: &Path,
        number: u32,
    ) -> Result<String, String> {
        // The full-diff path is already the whole patch here; GitLab
        // returns per-file diffs from the API rather than a capped blob.
        self.pull_request_diff(repo_path, number, true)
    }

    /// Not wired yet, and refused rather than approximated.
    ///
    /// GitLab does not take a line and a side. It takes a position
    /// object carrying `base_sha`, `start_sha`, `head_sha`, `old_path`,
    /// `new_path`, `old_line` and `new_line` together, fetched from
    /// `merge_requests/:iid/versions`. Getting one of those wrong fails
    /// with a `line_code` error whose exact shape has not been verified
    /// against a live instance — and unlike GitHub, a stale position
    /// here does not silently pin, it 400s. Guessing at an error path
    /// nobody has seen is how you ship a button that eats a review.
    ///
    /// The UI capability-gates on this: "Comment now" is not drawn for
    /// GitLab at all, so this error is a backstop, not a user-facing
    /// message.
    fn add_inline_comment(
        &self,
        _repo_path: &Path,
        _number: u32,
        _comment: &crate::github::PrDraftComment,
        _commit_id: &str,
    ) -> Result<(), String> {
        Err("Line comments on GitLab aren't wired up yet — they need the \
             merge request's version shas, not a commit and a line."
            .to_string())
    }

    fn submit_review_with_comments(
        &self,
        repo_path: &Path,
        number: u32,
        event: &str,
        body: &str,
        comments: &[crate::github::PrDraftComment],
        _commit_id: &str,
    ) -> Result<(), String> {
        if !comments.is_empty() {
            return Err("Line notes on GitLab aren't wired up yet — submit the \
                        review on its own, or copy the notes into its body."
                .to_string());
        }
        self.submit_pull_request_review(repo_path, number, event, body)
    }

    fn submit_pull_request_review(
        &self,
        repo_path: &Path,
        number: u32,
        event: &str,
        body: &str,
    ) -> Result<(), String> {
        if event == "request-changes" {
            // GitLab CE has no request-changes verb: reviewer states are
            // a paid feature and unapproving is not the same act. Refuse
            // before spending a round trip, and refuse rather than
            // silently downgrade it to a comment — which would tell the
            // author their changes were accepted.
            return Err(
                "GitLab has no request-changes review verb — leave a comment instead.".to_string(),
            );
        }
        // An approval is an act in its own right, so an empty body is
        // fine there. Every other verb *is* the comment, and posting
        // nothing while returning Ok would tell the UI a review was
        // submitted that no one will ever see.
        if event != "approve" && body.trim().is_empty() {
            return Err("A review comment cannot be empty.".to_string());
        }
        self.require_ready()?;
        // Anything else ("comment", or an unknown verb) is the body
        // alone, which is what a plain comment is on the gh path too.
        if event == "approve" {
            run_glab_timed(
                repo_path,
                &[
                    "api",
                    "--method",
                    "POST",
                    &format!("projects/:id/merge_requests/{number}/approve"),
                ],
                CALL_TIMEOUT,
            )?;
        }

        if !body.is_empty() {
            run_glab_timed(
                repo_path,
                &[
                    "api",
                    "--method",
                    "POST",
                    &format!("projects/:id/merge_requests/{number}/notes"),
                    "-f",
                    &format!("body={body}"),
                ],
                CALL_TIMEOUT,
            )?;
        }
        invalidate_cache(Some(repo_path));
        Ok(())
    }

    fn pull_request_deployments(
        &self,
        _repo_path: &Path,
        _number: u32,
    ) -> Result<Vec<DeploymentInfo>, String> {
        Err(self.unsupported("list deployments for a merge request"))
    }

    /// GitLab has no single timeline endpoint, so this is three calls
    /// merged: state changes, versions (each one a push), and notes.
    ///
    /// Only the state events and versions map cleanly. Notes are a mixed
    /// bag — a human comment, an approval, and "changed title from X to
    /// Y" are all notes — so the ones with a recognisable shape are
    /// mapped and the rest become one-liners rather than being guessed at
    /// or dropped.
    fn pull_request_timeline(
        &self,
        repo_path: &Path,
        number: u32,
    ) -> Result<Vec<PrTimelineEvent>, String> {
        let base = format!("projects/:id/merge_requests/{number}");

        // Each leg is independently optional: a self-managed instance
        // with one endpoint disabled should cost that leg, not the tab.
        // Each is also paged: a merge request that has been open for a
        // month has more than 100 notes, and the tail is the half a
        // reviewer is actually reading.
        let states = self.api_all_pages(
            repo_path,
            &format!("{base}/resource_state_events"),
            CALL_TIMEOUT,
        );
        let versions = self.api_all_pages(repo_path, &format!("{base}/versions"), CALL_TIMEOUT);
        let notes = self.api_all_pages(repo_path, &format!("{base}/notes?sort=asc"), CALL_TIMEOUT);

        Ok(map_gitlab_timeline(&states, &versions, &notes))
    }

    fn list_issues(
        &self,
        repo_path: &Path,
        search: Option<&str>,
    ) -> Result<Vec<GitHubIssue>, String> {
        let key = cache_key(repo_path, &["issues", search.unwrap_or("")]);
        ISSUE_LIST_CACHE.get_or_fetch(&key, LIST_TTL, || {
            // Mirrors the gh path: a search spans every state and
            // returns fewer rows; the default list is open issues only.
            let endpoint = match search {
                Some(query) => format!(
                    "projects/:id/issues?search={}&state=all&per_page=20&order_by=updated_at&sort=desc",
                    urlencoding::encode(query)
                ),
                None => format!(
                    "projects/:id/issues?state=opened&per_page={LIST_PAGE_SIZE}&order_by=updated_at&sort=desc"
                ),
            };
            let value = self.api(repo_path, &endpoint, CALL_TIMEOUT)?;
            let rows = value
                .as_array()
                .ok_or_else(|| "Expected JSON array from issue list".to_string())?;
            Ok(rows.iter().map(parse_issue_json).collect())
        })
    }

    fn get_issue(&self, repo_path: &Path, number: u64) -> Result<GitHubIssue, String> {
        let key = cache_key(repo_path, &["issue", &number.to_string()]);
        ISSUE_DETAIL_CACHE.get_or_fetch(&key, DETAIL_TTL, || self.get_issue_fresh(repo_path, number))
    }

    fn get_issue_fresh(&self, repo_path: &Path, number: u64) -> Result<GitHubIssue, String> {
        let value = self.api(
            repo_path,
            &format!("projects/:id/issues/{number}"),
            CALL_TIMEOUT,
        )?;
        let mut issue = parse_issue_json(&value);
        if let Some(body) = value["description"].as_str() {
            issue.body = Some(truncate_body(body));
        }
        let notes = self.api(
            repo_path,
            &format!("projects/:id/issues/{number}/notes?per_page=100&sort=asc&order_by=created_at"),
            CALL_TIMEOUT,
        )?;
        let (comments, total) = parse_notes(&notes);
        issue.comments = comments;
        issue.total_comments = total;
        Ok(issue)
    }

    fn fork_pr_fetch_refspec(&self, number: u32, local_branch: &str) -> Option<String> {
        // GitLab's counterpart to `pull/<n>/head`. Unlike GitHub's it is
        // not resolvable without the `refs/` prefix, because
        // `merge-requests/…` is not one of the prefixes git's ref
        // disambiguation searches.
        Some(format!("refs/merge-requests/{number}/head:{local_branch}"))
    }
}

// ── Helpers that need `self` ────────────────────────────────────

impl GitLabProvider {
    fn unsupported(&self, operation: &str) -> String {
        match &self.host {
            Some(host) => format!("GitLab ({host}) cannot {operation}."),
            None => format!("GitLab cannot {operation}."),
        }
    }

    fn discussions(&self, repo_path: &Path, number: u32) -> Result<Value, String> {
        self.api(
            repo_path,
            &format!("projects/:id/merge_requests/{number}/discussions?per_page=100"),
            CALL_TIMEOUT,
        )
    }

    fn default_branch(&self, repo_path: &Path) -> Result<String, String> {
        let value = self.api(repo_path, "projects/:id", CALL_TIMEOUT)?;
        value["default_branch"]
            .as_str()
            .map(|s| s.to_string())
            .ok_or_else(|| "Project has no default branch".to_string())
    }

    /// `APPROVED` / `REVIEW_REQUIRED` in the vocabulary the review header
    /// renders. `None` when the instance does not serve the approvals
    /// endpoint, which leaves the header on its neutral default.
    fn review_decision(&self, repo_path: &Path, number: u32) -> Option<String> {
        let value = self
            .api(
                repo_path,
                &format!("projects/:id/merge_requests/{number}/approvals"),
                CALL_TIMEOUT,
            )
            .ok()?;
        match value["approved"].as_bool() {
            Some(true) => Some("APPROVED".to_string()),
            Some(false) => Some("REVIEW_REQUIRED".to_string()),
            None => None,
        }
    }

    /// Head-pipeline states for a whole page of merge requests in one
    /// request. `None` means "GraphQL did not answer", which is the
    /// caller's signal to fall back — not "no pipelines".
    fn overview_stats_graphql(&self, repo_path: &Path, rows: &[Value]) -> Option<Vec<PrOverviewStats>> {
        let full_path = rows.iter().find_map(project_full_path)?;
        let iids: Vec<String> = rows
            .iter()
            .filter_map(|v| v["iid"].as_u64())
            .map(|iid| format!("\"{iid}\""))
            .collect();
        if iids.is_empty() {
            return Some(Vec::new());
        }
        let query = overview_stats_query(&full_path, &iids);
        let value = run_glab_json(
            repo_path,
            &["api", "graphql", "-f", &format!("query={query}")],
            LIST_TIMEOUT,
        )
        .ok()?;
        // An error document parses fine but has no `nodes`; treat that
        // as "did not answer" so the REST fallback still runs.
        value["data"]["project"]["mergeRequests"]["nodes"].as_array()?;
        Some(parse_overview_stats_graphql(&value))
    }

    /// Follow a list endpoint's pages until a short one.
    ///
    /// `per_page=100` alone silently truncates, and a long-running merge
    /// request's notes go past 100 routinely. Failure of any page keeps
    /// what earlier pages returned rather than losing the leg entirely.
    fn api_all_pages(&self, repo_path: &Path, endpoint: &str, timeout: Duration) -> Value {
        let separator = if endpoint.contains('?') { '&' } else { '?' };
        let mut all: Vec<Value> = Vec::new();
        for page in 1..=TIMELINE_MAX_PAGES {
            let url =
                format!("{endpoint}{separator}per_page={TIMELINE_PAGE_SIZE}&page={page}");
            let Ok(value) = self.api(repo_path, &url, timeout) else {
                break;
            };
            let Some(rows) = value.as_array() else {
                break;
            };
            let count = rows.len();
            all.extend(rows.iter().cloned());
            if count < TIMELINE_PAGE_SIZE {
                return Value::Array(all);
            }
            if page == TIMELINE_MAX_PAGES {
                log::warn!(
                    "gitlab: {endpoint} still had pages at the {TIMELINE_MAX_PAGES}-page cap; \
                     the timeline is truncated"
                );
            }
        }
        Value::Array(all)
    }

    /// Additions/deletions for a merge request.
    ///
    /// The REST payload has no diff stats — only GraphQL exposes them —
    /// and GraphQL needs the project's full path, which the merge
    /// request carries in `references.full` (`group/project!12`). Best
    /// effort: any failure just leaves the counts empty.
    fn diff_stats(&self, repo_path: &Path, mr: &Value) -> Option<(u32, u32)> {
        let full_path = project_full_path(mr)?;
        let iid = mr["iid"].as_u64()?;
        let query = format!(
            "{{project(fullPath:\"{full_path}\"){{mergeRequest(iid:\"{iid}\"){{diffStatsSummary{{additions deletions}}}}}}}}"
        );
        let value = run_glab_json(
            repo_path,
            &["api", "graphql", "-f", &format!("query={query}")],
            CALL_TIMEOUT,
        )
        .ok()?;
        let summary = &value["data"]["project"]["mergeRequest"]["diffStatsSummary"];
        Some((
            summary["additions"].as_u64()? as u32,
            summary["deletions"].as_u64()? as u32,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn full_mr_diff_retains_a_marked_preview_after_capture_cap() {
        use std::os::unix::fs::PermissionsExt;

        if std::env::var_os("CODEMUX_GLAB_DIFF_PREFIX_FIXTURE").is_none() {
            let fixture = tempfile::tempdir().unwrap();
            let glab = fixture.path().join("glab");
            std::fs::write(
                &glab,
                format!(
                    "#!/bin/sh\nif [ \"$1\" = mr ] && [ \"$2\" = diff ]; then printf y; head -c {} /dev/zero | tr '\\000' ' '; else exit 99; fi\n",
                    super::super::exec::MAX_CAPTURE_BYTES + 200_000
                ),
            )
            .unwrap();
            std::fs::set_permissions(&glab, std::fs::Permissions::from_mode(0o755)).unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "git_provider::gitlab::tests::full_mr_diff_retains_a_marked_preview_after_capture_cap",
                    "--nocapture",
                ])
                .env("CODEMUX_GLAB_DIFF_PREFIX_FIXTURE", fixture.path())
                .env(
                    "PATH",
                    format!(
                        "{}:{}",
                        fixture.path().display(),
                        std::env::var("PATH").unwrap_or_default()
                    ),
                )
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "stdout: {}\nstderr: {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let root = std::path::PathBuf::from(std::env::var_os("CODEMUX_GLAB_DIFF_PREFIX_FIXTURE").unwrap());
        let output = run_glab_diff_timed(
            &root,
            &["mr", "diff", "42", "--raw"],
            Duration::from_secs(20),
        )
        .unwrap();
        assert_eq!(output.len(), super::super::exec::MAX_CAPTURE_BYTES);
        let preview = format_mr_diff_preview(output, 42);
        assert!(preview.starts_with('y'));
        assert!(preview.contains("[Diff truncated at 100KB"));
    }

    #[test]
    fn oversized_cli_output_has_a_bounded_diagnostic() {
        let message = glab_failure(
            TimedFailure::OutputTooLarge { stream: "stderr", limit_bytes: 8 * 1024 * 1024 },
            CALL_TIMEOUT,
        );
        assert_eq!(message, "glab stderr exceeded the 8 MiB output limit");
    }

    fn provider() -> GitLabProvider {
        GitLabProvider::from_detection(&DetectedProvider {
            kind: ProviderKind::GitLab,
            host: Some("gitlab.example.test".to_string()),
            base_url: Some("https://gitlab.example.test".to_string()),
            remote_name: Some("origin".to_string()),
        })
    }

    // ── Capabilities / URLs / refspec ──

    #[test]
    fn declares_only_what_it_serves() {
        let caps = provider().capabilities();
        assert!(caps.has_pull_requests);
        assert!(caps.has_checks);
        assert!(caps.has_issues);
        assert!(caps.has_inline_comments);
        assert!(caps.has_review_threads);
        assert!(caps.has_reviews);
        assert!(caps.has_fork_pr_fetch);
        // Not served, so the UI can hide the section instead of
        // rendering an error into it.
        assert!(!caps.has_deployments);
        assert!(provider().is_implemented());
        assert_eq!(provider().kind(), ProviderKind::GitLab);
    }

    #[test]
    fn deployments_are_refused_with_a_reason() {
        let error = provider()
            .pull_request_deployments(Path::new("/tmp"), 1)
            .unwrap_err();
        assert!(error.contains("GitLab"), "{error}");
        assert!(error.contains("gitlab.example.test"), "{error}");
    }

    #[test]
    fn fork_refspec_is_the_merge_request_head_ref() {
        assert_eq!(
            provider().fork_pr_fetch_refspec(42, "mr-42"),
            Some("refs/merge-requests/42/head:mr-42".to_string())
        );
    }

    #[test]
    fn auth_host_carries_the_port_the_bare_hostname_dropped() {
        let with_port = GitLabProvider::from_detection(&DetectedProvider {
            kind: ProviderKind::GitLab,
            host: Some("localhost".to_string()),
            base_url: Some("http://localhost:8929".to_string()),
            remote_name: None,
        });
        assert_eq!(with_port.auth_host().as_deref(), Some("localhost:8929"));

        // An SSH-only remote yields no web port; the bare host is the
        // best available and prefix matching covers the rest.
        let ssh_only = GitLabProvider::from_detection(&DetectedProvider {
            kind: ProviderKind::GitLab,
            host: Some("git.acme.test".to_string()),
            base_url: Some("https://git.acme.test".to_string()),
            remote_name: None,
        });
        assert_eq!(ssh_only.auth_host().as_deref(), Some("git.acme.test"));
    }

    // ── Host trust ──

    #[test]
    fn only_gitlab_com_and_user_configured_hosts_are_trusted() {
        use std::collections::HashMap;
        let trusted = |host: &str, env: &[&str], signed_in: &[&str], mapped: &[(&str, ProviderKind)]| {
            let signed_in: Vec<String> = signed_in.iter().map(|h| h.to_string()).collect();
            let mapped: HashMap<String, ProviderKind> =
                mapped.iter().map(|(h, kind)| (h.to_string(), *kind)).collect();
            glab_host_trusted_in(host, env.iter().copied(), || signed_in, || mapped)
        };
        assert!(trusted("gitlab.com", &[], &[], &[]));
        assert!(trusted("GitLab.com", &[], &[], &[]));
        assert!(trusted("altssh.gitlab.com", &[], &[], &[]));
        // A name that merely contains "gitlab" is a label, not trust.
        assert!(!trusted("gitlab.example.test", &[], &[], &[]));
        assert!(!trusted("gitlab.com.example.test", &[], &[], &[]));
        assert!(!trusted("", &[], &[], &[]));
        // GITLAB_HOST / GL_HOST, as a hostname or a URL.
        assert!(trusted("gitlab.acme.test", &["https://gitlab.acme.test/"], &[], &[]));
        assert!(!trusted("gitlab.other.test", &["gitlab.acme.test"], &[], &[]));
        // Signed in with `glab auth login`, port included.
        assert!(trusted("localhost:8929", &[], &["localhost:8929"], &[]));
        assert!(!trusted("localhost:8930", &[], &["localhost:8929"], &[]));
        // Mapped in Settings: keys are bare hostnames.
        assert!(trusted("git.acme.test:8443", &[], &[], &[("git.acme.test", ProviderKind::GitLab)]));
        assert!(!trusted("git.acme.test", &[], &[], &[("git.acme.test", ProviderKind::GitHub)]));
    }

    #[test]
    fn signed_in_hosts_are_the_keys_of_glab_config_hosts() {
        let config = "\
git_protocol: ssh
hosts:
    gitlab.com:
        api_protocol: https
    GitLab.Acme.Test:
        token: \"\"
    localhost:8929:
        api_host: localhost:8929
";
        assert_eq!(
            parse_glab_config_hosts(config),
            ["gitlab.com", "gitlab.acme.test", "localhost:8929"]
        );
        assert!(parse_glab_config_hosts("not: [valid").is_empty());
        assert!(parse_glab_config_hosts("git_protocol: ssh\n").is_empty());
    }

    /// A host only the repository's remote names is refused before glab runs.
    #[test]
    fn unconfigured_remote_host_is_refused_before_glab_runs() {
        let untrusted = GitLabProvider::from_detection(&DetectedProvider {
            kind: ProviderKind::GitLab,
            host: Some("gitlab.unconfigured.invalid".to_string()),
            base_url: Some("https://gitlab.unconfigured.invalid".to_string()),
            remote_name: Some("origin".to_string()),
        });
        let error = untrusted.require_ready().unwrap_err();
        assert!(error.contains("gitlab.unconfigured.invalid"), "{error}");
        assert!(error.contains("is not configured"), "{error}");
        if glab_available() {
            assert!(matches!(untrusted.auth_status(), GhStatus::NotAuthenticated));
        }
    }

    // ── Auth status parsing ──

    /// Verbatim `glab auth status` output with two configured
    /// instances, one broken. Reproduced from a live run so the parser
    /// is tested against the real layout, glyphs and trailing banner.
    const MULTI_HOST_OUTPUT: &str = "\
gitlab.com
  x gitlab.com: API call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}
  ✓ Git operations for gitlab.com configured to use ssh protocol.
  ! No token found (checked config file, keyring, and environment variables).
localhost:8929
  ✓ Logged in to localhost:8929 as root (keyring)
  ✓ Git operations for localhost:8929 configured to use ssh protocol.
  ✓ Token found in operating system keyring: **************************

   ERROR

  X could not authenticate to one or more of the configured GitLab instances.
";

    #[test]
    fn multi_host_output_answers_per_host() {
        assert_eq!(
            parse_auth_status(MULTI_HOST_OUTPUT, Some("localhost:8929")),
            AuthOutcome::Authenticated {
                username: "root".to_string()
            }
        );
        // The broken instance is read, not guessed at.
        assert_eq!(
            parse_auth_status(MULTI_HOST_OUTPUT, Some("gitlab.com")),
            AuthOutcome::NotAuthenticated
        );
    }

    #[test]
    fn a_host_glab_has_never_heard_of_is_not_authenticated() {
        assert_eq!(
            parse_auth_status(MULTI_HOST_OUTPUT, Some("git.acme.test")),
            AuthOutcome::NotAuthenticated
        );
    }

    #[test]
    fn a_portless_host_matches_the_configured_instance_on_that_host() {
        // What an SSH-only remote produces: detection knows the host but
        // not the web port glab keyed its config on.
        assert_eq!(
            parse_auth_status(MULTI_HOST_OUTPUT, Some("localhost")),
            AuthOutcome::Authenticated {
                username: "root".to_string()
            }
        );
    }

    #[test]
    fn host_matching_ignores_case() {
        assert_eq!(
            parse_auth_status(MULTI_HOST_OUTPUT, Some("LocalHost:8929")),
            AuthOutcome::Authenticated {
                username: "root".to_string()
            }
        );
    }

    #[test]
    fn an_unscoped_probe_takes_any_logged_in_instance() {
        assert_eq!(
            parse_auth_status(MULTI_HOST_OUTPUT, None),
            AuthOutcome::Authenticated {
                username: "root".to_string()
            }
        );
    }

    /// `glab auth status` with no `--hostname` exits non-zero when *any*
    /// configured instance fails, and the fixture has exactly that shape:
    /// a stale gitlab.com plus a working localhost. Trusting the exit
    /// code alone reported a logged-in user as signed out.
    #[test]
    fn an_unscoped_probe_reads_the_report_rather_than_the_failing_exit_code() {
        assert_eq!(
            auth_verdict(MULTI_HOST_OUTPUT, None, false),
            GhStatus::Authenticated {
                username: "root".to_string()
            }
        );
        // A host-scoped probe is about one instance, so there the exit
        // code *is* the answer.
        assert_eq!(
            auth_verdict(MULTI_HOST_OUTPUT, Some("localhost:8929"), false),
            GhStatus::NotAuthenticated
        );
    }

    #[test]
    fn an_unscoped_probe_with_nothing_logged_in_stays_negative() {
        let output = "gitlab.com\n  ! No token found.\n";
        assert_eq!(auth_verdict(output, None, false), GhStatus::NotAuthenticated);
        // Unparseable output plus a failing exit is not a login either.
        assert_eq!(
            auth_verdict("panic: runtime error", None, false),
            GhStatus::NotAuthenticated
        );
    }

    #[test]
    fn a_zero_exit_with_unreadable_wording_still_counts_as_signed_in() {
        // Losing the username to a reworded banner is acceptable;
        // logging every user out over it is not.
        assert_eq!(
            auth_verdict("", Some("gitlab.example.test"), true),
            GhStatus::Authenticated {
                username: String::new()
            }
        );
    }

    #[test]
    fn every_host_logged_out_is_not_authenticated() {
        let output = "\
gitlab.com
  ! No token found (checked config file, keyring, and environment variables).
";
        assert_eq!(
            parse_auth_status(output, Some("gitlab.com")),
            AuthOutcome::NotAuthenticated
        );
        assert_eq!(parse_auth_status(output, None), AuthOutcome::NotAuthenticated);
    }

    #[test]
    fn garbage_is_unknown_rather_than_a_verdict() {
        // Nothing block-shaped: no verdict may be inferred, and nothing
        // may panic. The caller falls back to the exit status.
        for garbage in ["", "   \n\t  \n", "  panic: runtime error\n  goroutine 1 [running]:\n"] {
            assert_eq!(
                parse_auth_status(garbage, Some("gitlab.com")),
                AuthOutcome::Unknown,
                "{garbage:?}"
            );
            assert_eq!(parse_auth_status(garbage, None), AuthOutcome::Unknown);
        }
    }

    #[test]
    fn a_reworded_login_line_degrades_to_not_authenticated_not_a_panic() {
        // The block is found, the login line is unrecognisable. Losing
        // the username is acceptable; crashing is not.
        let output = "gitlab.example.test\n  ✓ Authenticated as root\n";
        assert_eq!(
            parse_auth_status(output, Some("gitlab.example.test")),
            AuthOutcome::NotAuthenticated
        );
    }

    #[test]
    fn a_login_line_with_no_username_token_is_not_mistaken_for_one() {
        let output = "gitlab.example.test\n  ✓ Logged in to gitlab.example.test as (keyring)\n";
        assert_eq!(
            parse_auth_status(output, Some("gitlab.example.test")),
            AuthOutcome::NotAuthenticated
        );
    }

    // ── State normalisation ──

    #[test]
    fn merge_request_states_map_onto_the_ui_vocabulary() {
        assert_eq!(normalize_mr_state("opened"), "OPEN");
        assert_eq!(normalize_mr_state("reopened"), "OPEN");
        assert_eq!(normalize_mr_state("merged"), "MERGED");
        assert_eq!(normalize_mr_state("closed"), "CLOSED");
        assert_eq!(normalize_mr_state("locked"), "CLOSED");
        // Case and whitespace are not load-bearing.
        assert_eq!(normalize_mr_state(" Opened "), "OPEN");
        // An unknown state is passed through, never coerced to OPEN.
        assert_eq!(normalize_mr_state("quantum"), "QUANTUM");
    }

    #[test]
    fn draft_is_a_flag_not_a_state_and_display_state_folds_it_in() {
        let draft = parse_mr_json(&serde_json::json!({
            "iid": 3,
            "state": "opened",
            "title": "Draft: wip",
            "draft": true,
        }));
        assert_eq!(draft.state, "OPEN");
        assert!(draft.is_draft);
        assert_eq!(draft.display_state(), "DRAFT");

        // Pre-14.0 payloads spell it `work_in_progress`.
        let legacy = parse_mr_json(&serde_json::json!({
            "iid": 4,
            "state": "opened",
            "work_in_progress": true,
        }));
        assert!(legacy.is_draft);

        let merged = parse_mr_json(&serde_json::json!({
            "iid": 5,
            "state": "merged",
        }));
        assert_eq!(merged.display_state(), "MERGED");
        assert!(crate::github::is_historical_pr_state(&merged.state));
    }

    #[test]
    fn merge_request_fields_land_where_the_ui_reads_them() {
        let mr = parse_mr_json(&serde_json::json!({
            "id": 900,
            "iid": 12,
            "state": "opened",
            "title": "Add auth",
            "web_url": "http://localhost:8929/root/app/-/merge_requests/12",
            "source_branch": "feature/auth",
            "target_branch": "main",
            "updated_at": "2026-08-07T11:22:41.756Z",
            "sha": "be1b4c6",
            "has_conflicts": false,
            "detailed_merge_status": "mergeable",
            "author": {"username": "root"},
        }));
        // The project-scoped iid, not the instance-wide id.
        assert_eq!(mr.number, 12);
        assert_eq!(mr.url, "http://localhost:8929/root/app/-/merge_requests/12");
        assert_eq!(mr.head_branch.as_deref(), Some("feature/auth"));
        assert_eq!(mr.base_branch.as_deref(), Some("main"));
        assert_eq!(mr.head_ref_oid.as_deref(), Some("be1b4c6"));
        assert_eq!(mr.mergeable.as_deref(), Some("MERGEABLE"));
        assert_eq!(mr.author.as_deref(), Some("root"));
    }

    #[test]
    fn conflicts_surface_in_the_vocabulary_the_attachment_block_prints() {
        let conflicting = parse_mr_json(&serde_json::json!({
            "iid": 1, "has_conflicts": true, "detailed_merge_status": "mergeable",
        }));
        assert_eq!(conflicting.mergeable.as_deref(), Some("CONFLICTING"));

        let checking = parse_mr_json(&serde_json::json!({
            "iid": 1, "detailed_merge_status": "checking",
        }));
        assert_eq!(checking.mergeable.as_deref(), Some("UNKNOWN"));

        let unknown = parse_mr_json(&serde_json::json!({"iid": 1}));
        assert_eq!(unknown.mergeable, None);
    }

    #[test]
    fn branch_selection_prefers_an_open_merge_request_then_the_newest() {
        let rows = vec![
            serde_json::json!({"iid": 1, "state": "merged", "updated_at": "2026-08-07T12:00:00Z"}),
            serde_json::json!({"iid": 2, "state": "opened", "updated_at": "2026-08-01T09:00:00Z"}),
            serde_json::json!({"iid": 3, "state": "closed", "updated_at": "2026-08-09T09:00:00Z"}),
        ];
        assert_eq!(select_branch_mr(&rows).unwrap().number, 2);

        // With nothing open, the most recently updated historical one
        // wins — a reused branch name must not resurrect an old MR.
        let historical = vec![
            serde_json::json!({"iid": 1, "state": "merged", "updated_at": "2026-08-07T12:00:00Z"}),
            serde_json::json!({"iid": 3, "state": "closed", "updated_at": "2026-08-09T09:00:00Z"}),
        ];
        assert_eq!(select_branch_mr(&historical).unwrap().number, 3);

        assert!(select_branch_mr(&[]).is_none());
    }

    // ── Checks ──

    #[test]
    fn pipeline_jobs_map_onto_the_check_buckets_the_icons_understand() {
        let jobs = serde_json::json!([
            {"name": "build", "status": "running", "web_url": "http://ci/1",
             "started_at": "2026-08-07T11:23:36.159Z", "finished_at": null},
            {"name": "lint", "status": "success", "web_url": "http://ci/2"},
            {"name": "test", "status": "failed"},
            {"name": "deploy", "status": "manual"},
            {"name": "stale", "status": "canceled"},
            {"name": "future", "status": "waiting_for_resource"},
        ]);
        let checks = parse_checks(&jobs);
        assert_eq!(checks.len(), 6);

        assert_eq!(checks[0].name, "build");
        assert_eq!(checks[0].status, "running");
        assert_eq!(checks[0].conclusion.as_deref(), Some("pending"));
        assert_eq!(checks[0].detail_url.as_deref(), Some("http://ci/1"));
        assert_eq!(
            checks[0].started_at.as_deref(),
            Some("2026-08-07T11:23:36.159Z")
        );
        assert_eq!(checks[0].completed_at, None);

        assert_eq!(checks[1].conclusion.as_deref(), Some("pass"));
        assert_eq!(checks[2].conclusion.as_deref(), Some("fail"));
        assert_eq!(checks[3].conclusion.as_deref(), Some("skipping"));
        assert_eq!(checks[4].conclusion.as_deref(), Some("cancel"));
        // An unrecognised state reads as still-running, never as passed.
        assert_eq!(checks[5].conclusion.as_deref(), Some("pending"));
    }

    #[test]
    fn commit_statuses_stand_in_for_jobs_on_an_external_pipeline() {
        // Externally reported pipelines have no jobs; their commit
        // statuses carry the same triple under `target_url`.
        let statuses = serde_json::json!([
            {"name": "build", "status": "running", "target_url": "http://ci.example/build"},
        ]);
        let checks = parse_checks(&statuses);
        assert_eq!(checks[0].detail_url.as_deref(), Some("http://ci.example/build"));
    }

    #[test]
    fn a_non_array_checks_payload_is_empty_not_an_error() {
        assert!(parse_checks(&Value::Null).is_empty());
        assert!(parse_checks(&serde_json::json!({"message": "403 Forbidden"})).is_empty());
    }

    // ── Overview rows and their CI rollup ──

    /// The list endpoint carries no pipeline of any kind — `head_pipeline`
    /// is a single-merge-request field — so the fast path cannot answer
    /// the CI question. `None` says "nobody asked yet", which is what
    /// makes the page fire the stats call; `Some("none")` would be a
    /// definitive "this merge request runs no CI" and would paint a grey
    /// dot over a red pipeline.
    #[test]
    fn the_list_row_never_claims_to_know_the_ci_state() {
        let row = serde_json::json!({
            "iid": 12,
            "title": "Add auth",
            "source_branch": "feature/auth",
            "updated_at": "2026-08-07T11:22:41.756Z",
            "web_url": "http://localhost:8929/root/app/-/merge_requests/12",
            "author": {"username": "root"},
            "reviewers": [{"username": "juliusm"}, {"username": ""}],
        });
        let item = parse_overview_mr_json(&row);
        assert_eq!(item.number, 12);
        assert_eq!(item.checks, None);
        // The rest of the row is what the list *can* answer.
        assert_eq!(item.head_branch.as_deref(), Some("feature/auth"));
        assert_eq!(item.review_requested_from, vec!["juliusm".to_string()]);
        assert_eq!(item.additions, None);
    }

    /// GitLab's merge request payloads carry no approval verdict at all
    /// — only the separate `/approvals` endpoint does — so the row label
    /// may only ever say "still waiting", never "approved".
    #[test]
    fn the_row_label_reads_the_one_approval_hint_a_merge_request_has() {
        assert_eq!(
            mr_review_decision(&serde_json::json!({"detailed_merge_status": "not_approved"})),
            Some("REVIEW_REQUIRED".to_string())
        );
        assert_eq!(
            mr_review_decision(&serde_json::json!({"detailed_merge_status": "mergeable"})),
            None
        );
        assert_eq!(mr_review_decision(&serde_json::json!({})), None);
    }

    #[test]
    fn pipeline_states_reduce_to_the_pages_four_words() {
        for status in ["success", "manual", "SUCCESS"] {
            assert_eq!(pipeline_rollup_state(status), "passing", "{status}");
        }
        for status in ["failed", "FAILED"] {
            assert_eq!(pipeline_rollup_state(status), "failing", "{status}");
        }
        for status in ["running", "pending", "created", "PREPARING", "scheduled"] {
            assert_eq!(pipeline_rollup_state(status), "pending", "{status}");
        }
        // A cancelled pipeline and no pipeline are the same grey dot.
        for status in ["canceled", "skipped", ""] {
            assert_eq!(pipeline_rollup_state(status), "none", "{status}");
        }
    }

    /// `merge_requests/:iid/pipelines` answers newest first, and the
    /// newest is the one the row is about.
    #[test]
    fn the_rest_fallback_reads_the_newest_pipeline() {
        let pipelines = serde_json::json!([
            {"id": 9, "status": "failed"},
            {"id": 8, "status": "success"},
        ]);
        assert_eq!(latest_pipeline_state(&pipelines).as_deref(), Some("failing"));
        // No pipelines is an answer: GitLab looked, and nothing ran.
        assert_eq!(
            latest_pipeline_state(&serde_json::json!([])).as_deref(),
            Some("none")
        );
        // A refusal is not an answer. It must not read as "passing", and
        // it must not read as "none" either — the row is omitted, so the
        // page leaves the dot unmeasured rather than claiming a project
        // nobody could read has no CI.
        assert_eq!(
            latest_pipeline_state(&serde_json::json!({"message": "403 Forbidden"})),
            None
        );
    }

    /// One request answers the whole visible page, which is the only
    /// reason the stats call is affordable at all.
    #[test]
    fn the_graphql_batch_answers_every_row_it_was_asked_about() {
        let value = serde_json::json!({
            "data": {"project": {"mergeRequests": {"nodes": [
                {"iid": "12", "headPipeline": {"status": "FAILED"}},
                {"iid": "13", "headPipeline": {"status": "RUNNING"}},
                {"iid": "14", "headPipeline": null},
            ]}}}
        });
        let stats = parse_overview_stats_graphql(&value);
        assert_eq!(stats.len(), 3);
        assert_eq!((stats[0].number, stats[0].checks.as_str()), (12, "failing"));
        assert_eq!((stats[1].number, stats[1].checks.as_str()), (13, "pending"));
        // GraphQL answered "there is no head pipeline", which is a fact
        // the row may be painted from.
        assert_eq!((stats[2].number, stats[2].checks.as_str()), (14, "none"));
        // Line counts stay a diff-stat call the row does not pay for.
        assert_eq!(stats[0].additions, None);

        // An error document has no nodes, and claims nothing.
        assert!(parse_overview_stats_graphql(&serde_json::json!({
            "errors": [{"message": "Field 'mergeRequests' doesn't exist"}]
        }))
        .is_empty());
    }

    #[test]
    fn the_batch_query_names_the_project_and_every_iid() {
        let query = overview_stats_query("group/app", &["\"12\"".to_string(), "\"13\"".to_string()]);
        assert!(query.contains("project(fullPath:\"group/app\")"), "{query}");
        assert!(query.contains("mergeRequests(iids:[\"12\",\"13\"])"), "{query}");
        assert!(query.contains("headPipeline{status}"), "{query}");
    }

    /// GraphQL needs the project path REST never states outright.
    #[test]
    fn the_project_path_comes_out_of_the_merge_request_reference() {
        assert_eq!(
            project_full_path(&serde_json::json!({"references": {"full": "group/sub/app!12"}})),
            Some("group/sub/app".to_string())
        );
        assert_eq!(project_full_path(&serde_json::json!({})), None);
        assert_eq!(
            project_full_path(&serde_json::json!({"references": {"full": "!12"}})),
            None
        );
    }

    // ── Merge arguments ──

    /// glab defaults `--auto-merge` to true, which queues the merge
    /// behind the pipeline instead of performing it — the button would
    /// appear to do nothing on any project with CI.
    #[test]
    fn a_merge_is_immediate_unattended_and_optionally_tidies_up() {
        let args = glab_merge_args(12, "merge", true, None, None);
        assert_eq!(
            args,
            vec![
                "mr",
                "merge",
                "12",
                "--yes",
                "--auto-merge=false",
                "--remove-source-branch",
            ]
        );
        assert!(!glab_merge_args(12, "merge", false, None, None)
            .contains(&"--remove-source-branch".to_string()));
    }

    /// GitLab takes one message where gh takes a subject and a body, and
    /// spells it differently per strategy.
    #[test]
    fn the_commit_message_is_combined_and_named_per_strategy() {
        let squash = glab_merge_args(12, "squash", false, Some("Add auth"), Some("Closes #4."));
        assert_eq!(squash[5], "--squash");
        assert_eq!(squash[6], "--squash-message");
        assert_eq!(squash[7], "Add auth\n\nCloses #4.");

        let merge = glab_merge_args(12, "merge", false, Some("Add auth"), Some("Closes #4."));
        assert_eq!(merge[5], "--message");
        assert_eq!(merge[6], "Add auth\n\nCloses #4.");

        // A title on its own is the whole message.
        let title_only = glab_merge_args(12, "merge", false, Some("Add auth"), None);
        assert_eq!(title_only[6], "Add auth");
    }

    /// A rebase produces no commit of its own, so there is nothing for a
    /// message to title — and a body with no title has nothing to be the
    /// body of.
    #[test]
    fn a_rebase_and_a_bodiless_title_carry_no_message() {
        let rebase = glab_merge_args(12, "rebase", false, Some("Add auth"), Some("Closes #4."));
        assert_eq!(rebase, vec!["mr", "merge", "12", "--yes", "--auto-merge=false", "--rebase"]);

        let body_only = glab_merge_args(12, "merge", false, None, Some("Closes #4."));
        assert!(!body_only.contains(&"--message".to_string()));

        // Whitespace is not a message.
        let blank = glab_merge_args(12, "squash", false, Some("  "), Some("\n"));
        assert!(!blank.contains(&"--squash-message".to_string()));
    }

    // ── Discussions ──

    fn discussions_fixture() -> Value {
        serde_json::json!([
            {
                "id": "aaa",
                "notes": [
                    {"id": 1, "body": "Overall looks good", "system": false,
                     "author": {"username": "root"}, "created_at": "2026-08-07T11:24:05.556Z"},
                    {"id": 9, "body": "agreed", "system": false,
                     "author": {"username": "dev"}, "created_at": "2026-08-07T11:25:00.000Z"}
                ]
            },
            {
                "id": "bbb",
                "notes": [
                    {"id": 3, "body": "Inline nit", "system": false,
                     "author": {"username": "root"}, "created_at": "2026-08-07T11:26:00.000Z",
                     "position": {"new_path": "a.txt", "old_path": "a.txt", "new_line": 2}},
                    {"id": 4, "body": "fixed", "system": false,
                     "author": {"username": "dev"}, "created_at": "2026-08-07T11:27:00.000Z",
                     "position": {"new_path": "a.txt", "old_path": "a.txt", "new_line": 2}}
                ]
            },
            {
                "id": "ccc",
                "notes": [
                    {"id": 5, "body": "changed the description", "system": true,
                     "author": {"username": "root"}, "created_at": "2026-08-07T11:28:00.000Z"},
                    {"id": 6, "body": "", "system": false,
                     "author": {"username": "root"}, "created_at": "2026-08-07T11:29:00.000Z"}
                ]
            }
        ])
    }

    /// The same payload read as threads: resolvability and resolution
    /// come from the notes, which is the whole reason GitLab needs no
    /// second request where GitHub needs GraphQL.
    fn resolvable_discussions_fixture() -> Value {
        serde_json::json!([
            {
                "id": "sha-open",
                "notes": [
                    {"id": 11, "body": "This leaks a descriptor", "system": false,
                     "resolvable": true, "resolved": false,
                     "author": {"username": "root"}, "created_at": "2026-08-07T11:24:05Z",
                     "position": {"new_path": "src/watch.rs", "old_path": "src/watch.rs",
                                  "new_line": 61}},
                    {"id": 12, "body": "on it", "system": false,
                     "resolvable": true, "resolved": false,
                     "author": {"username": "dev"}, "created_at": "2026-08-07T11:25:00Z",
                     "position": {"new_path": "src/watch.rs", "old_path": "src/watch.rs",
                                  "new_line": 61}}
                ]
            },
            {
                "id": "sha-done",
                "notes": [
                    {"id": 13, "body": "Nit: naming", "system": false,
                     "resolvable": true, "resolved": true,
                     "author": {"username": "root"}, "created_at": "2026-08-07T11:26:00Z",
                     "position": {"new_path": "src/a.rs", "old_path": "src/a.rs", "new_line": 4}}
                ]
            },
            {
                "id": "sha-plain",
                "notes": [
                    {"id": 14, "body": "Overall looks good", "system": false,
                     "author": {"username": "root"}, "created_at": "2026-08-07T11:27:00Z"}
                ]
            }
        ])
    }

    #[test]
    fn discussions_become_threads_carrying_their_resolution_state() {
        let threads = map_discussion_threads(&resolvable_discussions_fixture());
        assert_eq!(threads.len(), 3);

        assert_eq!(threads[0].id, "sha-open");
        assert!(!threads[0].is_resolved);
        assert!(threads[0].is_resolvable);
        assert_eq!(threads[0].path.as_deref(), Some("src/watch.rs"));
        assert_eq!(threads[0].line, Some(61));
        assert_eq!(threads[0].side.as_deref(), Some("RIGHT"));
        assert_eq!(threads[0].comments.len(), 2);
        assert_eq!(threads[0].comments[0].database_id, Some(11));

        assert!(threads[1].is_resolved);
    }

    /// A plain merge-request comment has no resolution state on GitLab,
    /// so it must not offer a Resolve button that would 400.
    #[test]
    fn a_non_diff_discussion_is_a_thread_but_not_a_resolvable_one() {
        let threads = map_discussion_threads(&resolvable_discussions_fixture());
        let plain = threads.iter().find(|t| t.id == "sha-plain").unwrap();
        assert!(!plain.is_resolvable);
        assert!(!plain.is_resolved);
        assert_eq!(plain.path, None);
    }

    /// System notes and empty bodies are not conversation; a discussion
    /// made only of them is not a thread.
    #[test]
    fn discussions_with_nothing_readable_are_not_threads() {
        let threads = map_discussion_threads(&discussions_fixture());
        assert!(threads.iter().all(|t| t.id != "ccc"));
        assert!(map_discussion_threads(&Value::Null).is_empty());
    }

    #[test]
    fn discussions_split_by_whether_a_note_is_anchored_to_the_diff() {
        let (threads, inline) = split_discussions(&discussions_fixture());

        assert_eq!(threads.len(), 2);
        assert_eq!(threads[0].id, 1);
        assert_eq!(threads[0].author, "root");
        assert_eq!(threads[0].state, "COMMENTED");
        assert_eq!(threads[1].id, 9);

        assert_eq!(inline.len(), 2);
        assert_eq!(inline[0].path, "a.txt");
        assert_eq!(inline[0].line, Some(2));
        assert_eq!(inline[0].side.as_deref(), Some("RIGHT"));
    }

    #[test]
    fn a_discussion_stands_in_for_a_review_so_replies_thread_under_it() {
        let (_, inline) = split_discussions(&discussions_fixture());
        // The first note of a discussion is the thread root; later notes
        // point back at it, which is what the review tab groups on.
        assert_eq!(inline[0].in_reply_to_id, None);
        assert_eq!(inline[0].pull_request_review_id, Some(3));
        assert_eq!(inline[1].in_reply_to_id, Some(3));
        assert_eq!(inline[1].pull_request_review_id, Some(3));
    }

    #[test]
    fn system_notes_and_empty_bodies_never_reach_either_surface() {
        let (threads, inline) = split_discussions(&discussions_fixture());
        assert!(!threads.iter().any(|t| t.id == 5 || t.id == 6));
        assert!(!inline.iter().any(|c| c.id == 5 || c.id == 6));
    }

    #[test]
    fn an_inline_note_on_a_removed_line_falls_back_to_the_old_side() {
        let value = serde_json::json!([{
            "id": "x",
            "notes": [{"id": 1, "body": "gone", "system": false,
                       "author": {"username": "root"}, "created_at": "t",
                       "position": {"new_path": null, "old_path": "a.txt",
                                    "new_line": null, "old_line": 7}}]
        }]);
        let (_, inline) = split_discussions(&value);
        assert_eq!(inline[0].path, "a.txt");
        assert_eq!(inline[0].line, Some(7));
        assert_eq!(inline[0].side.as_deref(), Some("LEFT"));
    }

    /// A thread on a deleted line is numbered in the old file; without
    /// the side, the Code tab would hang it on whatever new line shares
    /// that number.
    #[test]
    fn a_thread_on_a_removed_line_is_on_the_left_side() {
        let value = serde_json::json!([{
            "id": "x",
            "notes": [{"id": 1, "body": "gone", "system": false,
                       "resolvable": true, "resolved": false,
                       "author": {"username": "root"}, "created_at": "t",
                       "position": {"new_path": null, "old_path": "a.txt",
                                    "new_line": null, "old_line": 7}}]
        }]);
        let threads = map_discussion_threads(&value);
        assert_eq!(threads[0].line, Some(7));
        assert_eq!(threads[0].side.as_deref(), Some("LEFT"));
        // A plain comment has no anchor, so no side either.
        let plain = map_discussion_threads(&resolvable_discussions_fixture());
        let plain = plain.iter().find(|t| t.id == "sha-plain").unwrap();
        assert_eq!(plain.side, None);
    }

    #[test]
    fn a_non_array_discussions_payload_yields_two_empty_lists() {
        let (threads, inline) = split_discussions(&Value::Null);
        assert!(threads.is_empty());
        assert!(inline.is_empty());
    }

    // ── Timeline ──

    #[test]
    fn three_gitlab_payloads_merge_into_one_ordered_rail() {
        let states = serde_json::json!([
            {"id": 9, "user": {"username": "juliusm"}, "state": "closed",
             "created_at": "2026-08-16T12:00:00Z"}
        ]);
        let versions = serde_json::json!([
            {"id": 4, "head_commit_sha": "a1f9c2e", "created_at": "2026-08-16T10:00:00Z"},
            // No head sha means no push we can name; dropping it beats
            // rendering "Pushed" with a blank where the sha goes.
            {"id": 5, "created_at": "2026-08-16T10:30:00Z"}
        ]);
        let notes = serde_json::json!([
            {"id": 1, "system": false, "author": {"username": "juliusm"},
             "created_at": "2026-08-16T09:00:00Z", "body": "Worth a line here.", "position": null},
            {"id": 2, "system": true, "author": {"username": "octocat"},
             "created_at": "2026-08-16T11:00:00Z", "body": "approved this merge request"},
            {"id": 3, "system": true, "author": {"username": "juliusm"},
             "created_at": "2026-08-16T11:30:00Z", "body": "changed title from **wip** to **feat**"},
            // Already rendered by the Code tab and the threads list.
            {"id": 6, "system": false, "author": {"username": "juliusm"},
             "created_at": "2026-08-16T09:10:00Z", "body": "nit", "position": {"new_line": 12}}
        ]);

        let events = map_gitlab_timeline(&states, &versions, &notes);
        let kinds: Vec<&PrTimelineEventKind> = events.iter().map(|e| &e.kind).collect();

        assert_eq!(events.len(), 5, "one comment, one push, one approval, one other, one close");
        assert!(matches!(kinds[0], PrTimelineEventKind::Commented { body } if body == "Worth a line here."));
        assert!(matches!(kinds[1], PrTimelineEventKind::Committed { sha, .. } if sha == "a1f9c2e"));
        assert!(matches!(kinds[2], PrTimelineEventKind::Reviewed { verdict, .. } if verdict == "APPROVED"));
        // A system note this build has no row for keeps its own words.
        assert!(matches!(kinds[3], PrTimelineEventKind::Other { label } if label.starts_with("changed title")));
        assert!(matches!(kinds[4], PrTimelineEventKind::Closed));
    }

    #[test]
    fn a_leg_that_returns_nothing_costs_only_that_leg() {
        let notes = serde_json::json!([
            {"id": 1, "system": false, "author": {"username": "juliusm"},
             "created_at": "2026-08-16T09:00:00Z", "body": "still here", "position": null}
        ]);
        let events = map_gitlab_timeline(&Value::Null, &Value::Null, &notes);
        assert_eq!(events.len(), 1);
    }

    // ── Notes / issues ──

    #[test]
    fn notes_drop_system_entries_and_cap_at_the_prompt_budget() {
        let mut notes: Vec<Value> = (0..30)
            .map(|i| {
                serde_json::json!({
                    "id": i, "body": format!("comment {i}"), "system": false,
                    "author": {"username": "root"}, "created_at": "t"
                })
            })
            .collect();
        notes.push(serde_json::json!({
            "id": 99, "body": "added 1 commit", "system": true,
            "author": {"username": "root"}, "created_at": "t"
        }));
        notes.push(serde_json::json!({
            "id": 100, "body": "diff note", "system": false,
            "author": {"username": "root"}, "created_at": "t",
            "position": {"new_path": "a.txt", "new_line": 1}
        }));

        let (comments, total) = parse_notes(&Value::Array(notes));
        // The total counts conversation notes only — the system entry
        // and the diff-anchored note belong to other surfaces.
        assert_eq!(total, 30);
        assert_eq!(comments.len(), MAX_ISSUE_COMMENTS);
        assert_eq!(comments[0].author, "root");
        assert_eq!(comments[0].body, "comment 0");
    }

    #[test]
    fn issue_fields_land_where_the_ui_reads_them() {
        let issue = parse_issue_json(&serde_json::json!({
            "id": 700,
            "iid": 1,
            "title": "First issue",
            "state": "opened",
            "labels": ["bug", "ui"],
            "assignees": [{"username": "root"}],
            "web_url": "http://localhost:8929/root/app/-/issues/1",
            "updated_at": "2026-08-07T11:25:42.620Z",
        }));
        assert_eq!(issue.number, 1);
        assert_eq!(issue.state, IssueState::Open);
        assert_eq!(issue.labels, vec!["bug", "ui"]);
        assert_eq!(issue.assignees, vec!["root"]);

        let closed = parse_issue_json(&serde_json::json!({"iid": 2, "state": "closed"}));
        assert_eq!(closed.state, IssueState::Closed);
    }

    #[test]
    fn a_long_body_is_truncated_on_a_char_boundary() {
        let body = "é".repeat(MAX_ISSUE_BODY_BYTES);
        let truncated = truncate_body(&body);
        assert!(truncated.ends_with("[Body truncated at 50KB]"));
        // Truncation on a byte index inside a multi-byte char would have
        // panicked before reaching here.
        assert!(truncated.len() < body.len() + 64);

        let short = "fits";
        assert_eq!(truncate_body(short), short);
    }

    // ── Query encoding ──

    /// Guards the property the endpoints depend on: a branch name with a
    /// `/`, or a search with a space or `&`, must survive as one query
    /// parameter rather than splitting the endpoint `glab api` receives.
    #[test]
    fn query_values_are_encoded_so_a_slashed_branch_stays_one_parameter() {
        assert_eq!(urlencoding::encode("feature/auth"), "feature%2Fauth");
        assert_eq!(urlencoding::encode("fix bug & more"), "fix%20bug%20%26%20more");
        assert_eq!(urlencoding::encode("é"), "%C3%A9");
    }

    #[test]
    fn request_changes_is_refused_rather_than_downgraded() {
        let error = provider()
            .submit_pull_request_review(Path::new("/tmp"), 1, "request-changes", "no")
            .unwrap_err();
        assert!(error.contains("request-changes"), "{error}");
    }

    /// A comment-shaped verb with nothing to say posts nothing. Returning
    /// `Ok` for that told the review tab a review had been submitted that
    /// would never appear on the merge request.
    #[test]
    fn a_comment_with_no_body_is_refused_instead_of_silently_doing_nothing() {
        for body in ["", "   \n\t "] {
            for event in ["comment", "some-future-verb"] {
                let error = provider()
                    .submit_pull_request_review(Path::new("/tmp"), 1, event, body)
                    .unwrap_err();
                assert!(error.contains("empty"), "{event}/{body:?}: {error}");
            }
        }
    }
}
