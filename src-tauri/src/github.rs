use crate::execution::{sanitize_gui_env_std, sanitize_gui_env_std_keep_dbus};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const CLI_AVAILABILITY_TTL: Duration = Duration::from_secs(60);
const CLI_AVAILABILITY_TIMEOUT: Duration = Duration::from_secs(5);
const GH_AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(5);
static GH_AVAILABILITY_CACHE: OnceLock<crate::git_provider::cache::TtlCache<bool>> =
    OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullRequestInfo {
    pub number: u32,
    pub url: String,
    pub state: String,
    pub title: String,
    #[serde(alias = "headRefName", default)]
    pub head_branch: Option<String>,
    #[serde(alias = "baseRefName", default)]
    pub base_branch: Option<String>,
    #[serde(alias = "isDraft", default)]
    pub is_draft: bool,
    #[serde(default)]
    pub mergeable: Option<String>,
    #[serde(default)]
    pub additions: Option<u32>,
    #[serde(default)]
    pub deletions: Option<u32>,
    #[serde(alias = "reviewDecision", default)]
    pub review_decision: Option<String>,
    #[serde(default)]
    pub checks_passing: Option<bool>,
    #[serde(alias = "updatedAt", default)]
    pub updated_at: Option<String>,
    #[serde(alias = "createdAt", default)]
    pub created_at: Option<String>,
    /// Head commit SHA reported by GitHub. Kept as useful PR metadata, but
    /// association is branch/repository based: a local worktree may
    /// legitimately be behind the final remote PR head after review commits
    /// land, so exact SHA equality is not a valid identity check.
    #[serde(alias = "headRefOid", default)]
    pub head_ref_oid: Option<String>,
    /// Login of the repository that owns the PR's head branch (the fork
    /// owner for a cross-repository PR, the base repo's owner otherwise).
    /// Populated by the branch-PR list query only, where it disambiguates a
    /// fork-tracking local branch from a same-named branch in the upstream
    /// repo. Not a serde alias: gh emits this as a nested
    /// `{"login": …}` object, so `parse_pr_json` flattens it by hand.
    #[serde(default)]
    pub head_repository_owner: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub comments: Vec<IssueComment>,
    #[serde(default, rename = "totalComments")]
    pub total_comments: u32,
    /// Author login. Useful for chip tooltips + injection header.
    #[serde(default)]
    pub author: Option<String>,
    #[serde(alias = "mergeStateStatus", default)]
    pub merge_state_status: Option<String>,
    #[serde(alias = "changedFiles", default)]
    pub changed_files: Option<u32>,
    #[serde(alias = "mergedBy", default)]
    pub merged_by: Option<String>,
    #[serde(alias = "mergedAt", default)]
    pub merged_at: Option<String>,
    #[serde(alias = "reviewRequests", default)]
    pub review_requests: Vec<String>,
    #[serde(alias = "latestReviews", default)]
    pub latest_reviews: Vec<PrReviewSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrReviewSummary {
    pub author: String,
    pub state: String,
}

impl PullRequestInfo {
    pub fn display_state(&self) -> String {
        if self.is_draft {
            "DRAFT".to_string()
        } else {
            self.state.clone()
        }
    }
}

pub fn is_historical_pr_state(state: &str) -> bool {
    matches!(state, "CLOSED" | "MERGED")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IncomingPrItem {
    pub number: u32,
    pub title: String,
    pub author: String,
    #[serde(alias = "headRefName", default)]
    pub head_branch: Option<String>,
    #[serde(alias = "isDraft", default)]
    pub is_draft: bool,
    #[serde(default)]
    pub additions: Option<u32>,
    #[serde(default)]
    pub deletions: Option<u32>,
    #[serde(alias = "reviewDecision", default)]
    pub review_decision: Option<String>,
    pub checks_status: Option<String>,
    #[serde(alias = "updatedAt", default)]
    pub updated_at: Option<String>,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrOverviewItem {
    pub number: u32,
    pub title: String,
    pub author: String,
    pub head_branch: Option<String>,
    pub is_draft: bool,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
    pub review_decision: Option<String>,
    /// The rollup reduced host-side to one of `passing` / `failing` /
    /// `pending` / `none`. The raw per-check array is 50 rows × N checks
    /// of JSON the page would only ever collapse to a colour anyway.
    ///
    /// `None` is a fourth answer, and a load-bearing one: *nobody has
    /// asked yet*. It is not `none` (this pull request has no checks) and
    /// it is not a colour — a row carrying `None` is waiting on the stats
    /// call, and the surfaces that judge a pull request by its CI (the
    /// badge, the toast, the "ready to merge" label) must all decline to
    /// judge until it becomes a word.
    pub checks: Option<String>,
    pub review_requested_from: Vec<String>,
    pub updated_at: Option<String>,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrOverviewStats {
    pub number: u32,
    pub checks: String,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrsOverview {
    pub viewer: Option<String>,
    pub items: Vec<PrOverviewItem>,
    #[serde(default)]
    pub local_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckInfo {
    pub name: String,
    #[serde(alias = "state")]
    pub status: String,
    pub conclusion: Option<String>,
    #[serde(alias = "elapsedTime", default)]
    pub elapsed_time: Option<String>,
    #[serde(alias = "detailUrl", default)]
    pub detail_url: Option<String>,
    #[serde(alias = "startedAt", default)]
    pub started_at: Option<String>,
    #[serde(alias = "completedAt", default)]
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewComment {
    pub id: u64,
    pub author: String,
    pub body: String,
    pub state: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status")]
pub enum GhStatus {
    NotInstalled,
    NotAuthenticated,
    Authenticated { username: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InlineReviewComment {
    pub id: u64,
    pub author: String,
    pub body: String,
    pub path: String,
    pub line: Option<u32>,
    #[serde(default)]
    pub side: Option<String>,
    pub created_at: String,
    pub in_reply_to_id: Option<u64>,
    pub pull_request_review_id: Option<u64>,
}

/// One comment inside a review thread.
///
/// `id` is a string because the two hosts' id spaces are not both
/// numbers: GitHub's is an opaque GraphQL node id, GitLab's is a note
/// number. Nothing but React keys and equality is done with it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrThreadComment {
    pub id: String,
    pub database_id: Option<u64>,
    pub author: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrReviewThread {
    pub id: String,
    pub is_resolved: bool,
    pub is_outdated: bool,
    pub is_resolvable: bool,
    pub path: Option<String>,
    pub line: Option<u32>,
    #[serde(default)]
    pub side: Option<String>,
    #[serde(default)]
    pub start_line: Option<u32>,
    #[serde(default)]
    pub start_side: Option<String>,
    pub comments: Vec<PrThreadComment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PrTimelineEventKind {
    Opened { commits: Option<u32> },
    Commented { body: String },
    Reviewed {
        verdict: String,
        body: String,
        anchor: Option<String>,
    },
    Committed { sha: String, message: String },
    HeadRefForcePushed { sha: Option<String> },
    Merged { sha: Option<String> },
    Closed,
    Reopened,
    ReviewRequested { reviewer: Option<String> },
    Renamed { from: String, to: String },
    Other { label: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrTimelineEvent {
    pub id: String,
    pub actor: Option<String>,
    pub created_at: Option<String>,
    #[serde(flatten)]
    pub kind: PrTimelineEventKind,
}

fn humanize_event(raw: &str) -> String {
    raw.replace('_', " ")
}

/// `gh api --paginate` on an array endpoint emits one JSON array per
/// page, concatenated. `serde_json::from_str` sees the first array and
/// then trailing characters, so a two-page timeline would either error or
/// silently lose every page but the first — read the stream instead and
/// flatten it.
fn parse_paginated_array(json: &str) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    let stream = serde_json::Deserializer::from_str(json).into_iter::<serde_json::Value>();
    for value in stream.flatten() {
        match value {
            serde_json::Value::Array(items) => out.extend(items),
            other => out.push(other),
        }
    }
    out
}

pub(crate) fn map_github_timeline_event(
    raw: &serde_json::Value,
    index: usize,
) -> Option<PrTimelineEvent> {
    let event = raw["event"].as_str().unwrap_or("");

    let actor = raw["actor"]["login"]
        .as_str()
        .or_else(|| raw["user"]["login"].as_str())
        .or_else(|| raw["author"]["name"].as_str())
        .or_else(|| raw["committer"]["name"].as_str())
        .map(|s| s.to_string());

    let created_at = raw["created_at"]
        .as_str()
        .or_else(|| raw["submitted_at"].as_str())
        .or_else(|| raw["author"]["date"].as_str())
        .or_else(|| raw["committer"]["date"].as_str())
        .map(|s| s.to_string());

    let id = raw["id"]
        .as_u64()
        .map(|n| n.to_string())
        .or_else(|| raw["sha"].as_str().map(|s| s.to_string()))
        .or_else(|| raw["node_id"].as_str().map(|s| s.to_string()))
        .unwrap_or_else(|| format!("{event}-{index}"));
    let id = format!("{id}:{index}");

    let kind = match event {
        "commented" => {
            let body = raw["body"].as_str().unwrap_or("").trim().to_string();
            if body.is_empty() {
                return None;
            }
            PrTimelineEventKind::Commented { body }
        }
        "reviewed" => PrTimelineEventKind::Reviewed {
            verdict: raw["state"]
                .as_str()
                .unwrap_or("COMMENTED")
                .to_uppercase(),
            body: raw["body"].as_str().unwrap_or("").trim().to_string(),
            anchor: None,
        },
        "committed" => PrTimelineEventKind::Committed {
            sha: raw["sha"].as_str().unwrap_or("").to_string(),
            message: raw["message"]
                .as_str()
                .unwrap_or("")
                .lines()
                .next()
                .unwrap_or("")
                .to_string(),
        },
        "head_ref_force_pushed" => PrTimelineEventKind::HeadRefForcePushed {
            sha: raw["commit_id"].as_str().map(|s| s.to_string()),
        },
        "merged" => PrTimelineEventKind::Merged {
            sha: raw["commit_id"].as_str().map(|s| s.to_string()),
        },
        "closed" => PrTimelineEventKind::Closed,
        "reopened" => PrTimelineEventKind::Reopened,
        "review_requested" => PrTimelineEventKind::ReviewRequested {
            reviewer: raw["requested_reviewer"]["login"]
                .as_str()
                .or_else(|| raw["requested_team"]["name"].as_str())
                .map(|s| s.to_string()),
        },
        "renamed" => PrTimelineEventKind::Renamed {
            from: raw["rename"]["from"].as_str().unwrap_or("").to_string(),
            to: raw["rename"]["to"].as_str().unwrap_or("").to_string(),
        },
        other => PrTimelineEventKind::Other {
            label: humanize_event(if other.is_empty() { "unknown event" } else { other }),
        },
    };

    Some(PrTimelineEvent {
        id,
        actor,
        created_at,
        kind,
    })
}

pub(crate) fn map_github_timeline(rows: &[serde_json::Value]) -> Vec<PrTimelineEvent> {
    rows.iter()
        .enumerate()
        .filter_map(|(i, raw)| map_github_timeline_event(raw, i))
        .collect()
}

pub fn get_pr_timeline(repo_path: &Path, pr_number: u32) -> Result<Vec<PrTimelineEvent>, String> {
    let nwo = get_repo_nwo(repo_path)?;
    let endpoint = format!("repos/{nwo}/issues/{pr_number}/timeline");
    let json = run_gh(
        repo_path,
        &[
            "api",
            &endpoint,
            "--paginate",
            "-H",
            "Accept: application/vnd.github+json",
        ],
    )?;
    if json.is_empty() {
        return Ok(Vec::new());
    }
    Ok(map_github_timeline(&parse_paginated_array(&json)))
}

#[derive(Clone)]
struct LocalGhAuth {
    status: GhStatus,
    identity: Option<u64>,
    token: Option<Arc<str>>,
}

static GH_LOCAL_AUTH: OnceLock<Mutex<HashMap<String, (Instant, u64, LocalGhAuth)>>> =
    OnceLock::new();

fn auth_fingerprint(host: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    host.hash(&mut hash);
    for name in [
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "GITHUB_ENTERPRISE_TOKEN",
        "GH_CONFIG_DIR",
    ] {
        std::env::var_os(name).hash(&mut hash);
    }
    let config = std::env::var_os("GH_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| dirs::config_dir().map(|path| path.join("gh")));
    if let Some(config) = config {
        for file in ["hosts.yml", "config.yml"] {
            if let Ok(metadata) = std::fs::metadata(config.join(file)) {
                metadata.modified().ok().hash(&mut hash);
                metadata.len().hash(&mut hash);
            }
        }
    }
    hash.finish()
}

/// gh's own config directory rule (`GH_CONFIG_DIR`, then
/// `$XDG_CONFIG_HOME/gh`, then `%AppData%\GitHub CLI` on Windows, then
/// `~/.config/gh`).
fn gh_config_dir() -> Option<PathBuf> {
    let non_empty = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
    if let Some(dir) = non_empty("GH_CONFIG_DIR") {
        return Some(PathBuf::from(dir));
    }
    if let Some(dir) = non_empty("XDG_CONFIG_HOME") {
        return Some(PathBuf::from(dir).join("gh"));
    }
    if cfg!(windows) {
        if let Some(dir) = non_empty("AppData") {
            return Some(PathBuf::from(dir).join("GitHub CLI"));
        }
    }
    dirs::home_dir().map(|home| home.join(".config").join("gh"))
}

fn gh_signed_in_hosts() -> Vec<String> {
    gh_config_dir()
        .and_then(|dir| std::fs::read_to_string(dir.join("hosts.yml")).ok())
        .map(|text| parse_gh_hosts_yml(&text))
        .unwrap_or_default()
}

fn parse_gh_hosts_yml(text: &str) -> Vec<String> {
    serde_yaml::from_str::<serde_yaml::Mapping>(text)
        .map(|hosts| {
            hosts
                .keys()
                .filter_map(|key| key.as_str())
                .map(|host| host.trim().to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn gh_host_is_trusted(host: &str) -> bool {
    gh_host_trusted_in(
        host,
        std::env::var("GH_HOST").ok().as_deref(),
        gh_signed_in_hosts,
        crate::git_provider::detect::custom_hosts_from_settings,
    )
}

fn gh_host_trusted_in(
    host: &str,
    gh_host: Option<&str>,
    signed_in_hosts: impl FnOnce() -> Vec<String>,
    custom_hosts: impl FnOnce() -> HashMap<String, crate::git_provider::ProviderKind>,
) -> bool {
    let host = host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    if crate::git_provider::detect::github_canonical_host(&host).is_some()
        || host
            .strip_suffix(".ghe.com")
            .is_some_and(|tenant| !tenant.is_empty() && !tenant.contains(':'))
    {
        return true;
    }
    if gh_host.is_some_and(|configured| configured.trim().eq_ignore_ascii_case(&host)) {
        return true;
    }
    if signed_in_hosts().iter().any(|known| *known == host) {
        return true;
    }
    let bare = match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => name,
        _ => host.as_str(),
    };
    custom_hosts().get(bare) == Some(&crate::git_provider::ProviderKind::GitHub)
}

fn local_gh_auth(host: &str) -> LocalGhAuth {
    use std::hash::{Hash, Hasher};
    let signed_out = || LocalGhAuth {
        status: GhStatus::NotAuthenticated,
        identity: None,
        token: None,
    };
    // Checked before the cache and before spawning gh, so an untrusted host
    // never reaches `gh auth token` (which would answer with an env token).
    if !gh_host_is_trusted(host) {
        return signed_out();
    }
    let cache = GH_LOCAL_AUTH.get_or_init(Mutex::default);
    let fingerprint = auth_fingerprint(host);
    let mut cache = cache.lock().unwrap_or_else(|error| error.into_inner());
    if let Some((fetched_at, previous, auth)) = cache.get(host) {
        if *previous == fingerprint && fetched_at.elapsed() < CLI_AVAILABILITY_TTL {
            return auth.clone();
        }
    }
    let mut token = crate::git::source_control_cli_command("gh");
    token.args(["auth", "token", "--hostname", host]);
    sanitize_gui_env_std_keep_dbus(&mut token);
    let auth = match crate::git_provider::exec::run_timed(token, GH_AUTH_STATUS_TIMEOUT) {
        Ok(output) if output.success && !output.stdout.trim().is_empty() => {
            let mut identity = std::collections::hash_map::DefaultHasher::new();
            output.stdout.trim().hash(&mut identity);
            let mut user = crate::git::source_control_cli_command("gh");
            user.args(["config", "get", "user", "--host", host]);
            sanitize_gui_env_std_keep_dbus(&mut user);
            let username = crate::git_provider::exec::run_timed(user, GH_AUTH_STATUS_TIMEOUT)
                .ok()
                .filter(|output| output.success)
                .map(|output| output.stdout.trim().to_owned())
                .unwrap_or_default();
            LocalGhAuth {
                status: GhStatus::Authenticated { username },
                identity: Some(identity.finish()),
                token: Some(Arc::from(output.stdout.trim())),
            }
        }
        _ => signed_out(),
    };
    if cache.len() >= 64 {
        cache.clear();
    }
    cache.insert(host.to_owned(), (Instant::now(), fingerprint, auth.clone()));
    auth
}

pub(crate) fn gh_credential_identity(host: &str) -> Option<u64> {
    local_gh_auth(host).identity
}

pub(crate) fn gh_api_token(host: &str) -> Option<Arc<str>> {
    local_gh_auth(host).token
}

pub fn check_gh_status() -> GhStatus {
    let host = std::env::var("GH_HOST").unwrap_or_else(|_| "github.com".to_owned());
    check_gh_status_for_host(&host)
}

pub(crate) fn check_gh_status_for_host(host: &str) -> GhStatus {
    if !gh_available() {
        return GhStatus::NotInstalled;
    }
    local_gh_auth(host).status
}

pub(crate) fn check_gh_status_for_path(repo_path: &Path) -> GhStatus {
    match crate::github_budget::host_for_path(repo_path) {
        Ok(host) => check_gh_status_for_host(&host),
        Err(_) => GhStatus::NotAuthenticated,
    }
}

#[cfg(test)]
fn parse_auth_status_username(stream: &str) -> Option<String> {
    stream
        .lines()
        .filter(|line| line.contains("Logged in to"))
        .find_map(|line| {
            line.find("account ").map(|pos| {
                let after = &line[pos + 8..];
                after.split_whitespace().next().unwrap_or("").to_string()
            })
        })
        .filter(|name| !name.is_empty())
}

fn run_gh(repo_path: &Path, args: &[&str]) -> Result<String, String> {
    crate::github_budget::run(repo_path, args, Duration::from_secs(15))
}

fn run_gh_json(repo_path: &Path, args: &[&str]) -> Result<serde_json::Value, String> {
    let output = run_gh(repo_path, args)?;
    serde_json::from_str(&output).map_err(|e| format!("Failed to parse gh JSON: {e}"))
}

fn run_gh_optional(repo_path: &Path, args: &[&str]) -> Option<String> {
    run_gh(repo_path, args).ok()
}

pub fn gh_available() -> bool {
    GH_AVAILABILITY_CACHE
        .get_or_init(crate::git_provider::cache::TtlCache::new)
        .get_or_fetch("gh", CLI_AVAILABILITY_TTL, || {
            let mut cmd = crate::execution::host_command("which");
            cmd.arg("gh");
            sanitize_gui_env_std(&mut cmd);
            Ok::<bool, ()>(
                crate::git_provider::exec::run_timed(cmd, CLI_AVAILABILITY_TIMEOUT)
                    .map(|output| output.success)
                    .unwrap_or(false),
            )
        })
        .unwrap_or(false)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum IssueState {
    Open,
    Closed,
}

impl IssueState {
    fn from_str(s: &str) -> Self {
        match s.to_uppercase().as_str() {
            "CLOSED" => IssueState::Closed,
            _ => IssueState::Open,
        }
    }
}

impl std::fmt::Display for IssueState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IssueState::Open => write!(f, "open"),
            IssueState::Closed => write!(f, "closed"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct IssueComment {
    pub author: String,
    pub body: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitHubIssue {
    pub number: u64,
    pub title: String,
    pub state: IssueState,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub assignees: Vec<String>,
    pub url: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub comments: Vec<IssueComment>,
    #[serde(default, rename = "totalComments")]
    pub total_comments: u32,
    #[serde(default, rename = "updatedAt")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkedIssue {
    pub number: u64,
    pub title: String,
    pub state: IssueState,
    #[serde(default)]
    pub labels: Vec<String>,
}

pub const MAX_ISSUE_BODY_BYTES: usize = 50 * 1024;
const ISSUE_FETCH_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_ISSUE_COMMENTS: usize = 20;

#[cfg(test)]
fn gh_exit_result(
    command: &str,
    success: bool,
    stdout: String,
    stderr: &str,
) -> Result<String, String> {
    if !success {
        return Err(format!("gh {command} failed: {}", stderr.trim()));
    }
    Ok(stdout.trim_end().to_string())
}

fn run_gh_timed(repo_path: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    crate::github_budget::run(repo_path, args, timeout)
}

pub fn list_github_issues(
    repo_path: &Path,
    search: Option<&str>,
) -> Result<Vec<GitHubIssue>, String> {
    if !gh_available() {
        return Err("gh CLI is not installed".into());
    }
    match check_gh_status_for_path(repo_path) {
        GhStatus::NotInstalled => return Err("gh CLI is not installed".into()),
        GhStatus::NotAuthenticated => {
            return Err("gh CLI is not authenticated. Run: gh auth login".into())
        }
        GhStatus::Authenticated { .. } => {}
    }

    let json_fields = "number,title,state,labels,assignees,url,updatedAt";

    let output = if let Some(query) = search {
        run_gh_timed(
            repo_path,
            &[
                "issue", "list",
                "--search", query,
                "--state", "all",
                "--limit", "20",
                "--json", json_fields,
            ],
            ISSUE_FETCH_TIMEOUT,
        )?
    } else {
        run_gh_timed(
            repo_path,
            &[
                "issue", "list",
                "--state", "open",
                "--limit", "50",
                "--json", json_fields,
            ],
            ISSUE_FETCH_TIMEOUT,
        )?
    };

    if output.is_empty() {
        return Ok(Vec::new());
    }

    let v: serde_json::Value =
        serde_json::from_str(&output).map_err(|e| format!("Failed to parse issues JSON: {e}"))?;

    let arr = v.as_array().ok_or("Expected JSON array from gh issue list")?;
    Ok(arr.iter().map(parse_issue_json).collect())
}

pub fn get_github_issue(repo_path: &Path, number: u64) -> Result<GitHubIssue, String> {
    if !gh_available() {
        return Err("gh CLI is not installed".into());
    }
    match check_gh_status_for_path(repo_path) {
        GhStatus::NotInstalled => return Err("gh CLI is not installed".into()),
        GhStatus::NotAuthenticated => {
            return Err("gh CLI is not authenticated. Run: gh auth login".into())
        }
        GhStatus::Authenticated { .. } => {}
    }

    let number_str = number.to_string();
    let output = run_gh_timed(
        repo_path,
        &[
            "issue", "view", &number_str,
            "--json", "number,title,state,labels,assignees,url,body,comments,updatedAt",
        ],
        ISSUE_FETCH_TIMEOUT,
    )?;

    let v: serde_json::Value =
        serde_json::from_str(&output).map_err(|e| format!("Failed to parse issue JSON: {e}"))?;

    let mut issue = parse_issue_json(&v);

    if let Some(body) = v["body"].as_str() {
        let truncated = if body.len() > MAX_ISSUE_BODY_BYTES {
            let mut end = MAX_ISSUE_BODY_BYTES;
            while end > 0 && !body.is_char_boundary(end) {
                end -= 1;
            }
            format!("{}…\n\n[Body truncated at 50KB]", &body[..end])
        } else {
            body.to_string()
        };
        issue.body = Some(truncated);
    }

    // Populate comments. `gh issue view --json comments` emits the
    // full thread; we cap at MAX_ISSUE_COMMENTS in the prompt-bound
    // payload but preserve the true total in `total_comments` so the
    // agent can see "showing 20 of 132".
    let (comments, total) = parse_issue_comments(&v["comments"]);
    issue.comments = comments;
    issue.total_comments = total;

    Ok(issue)
}

fn parse_issue_comments(v: &serde_json::Value) -> (Vec<IssueComment>, u32) {
    let Some(arr) = v.as_array() else {
        return (Vec::new(), 0);
    };
    let total = arr.len() as u32;
    let comments = arr
        .iter()
        .take(MAX_ISSUE_COMMENTS)
        .map(|c| IssueComment {
            author: c["author"]["login"].as_str().unwrap_or("").to_string(),
            body: c["body"].as_str().unwrap_or("").to_string(),
            created_at: c["createdAt"].as_str().unwrap_or("").to_string(),
        })
        .collect();
    (comments, total)
}

fn parse_issue_json(v: &serde_json::Value) -> GitHubIssue {
    let labels = v["labels"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l["name"].as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let assignees = v["assignees"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a["login"].as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    GitHubIssue {
        number: v["number"].as_u64().unwrap_or(0),
        title: v["title"].as_str().unwrap_or("").to_string(),
        state: IssueState::from_str(v["state"].as_str().unwrap_or("OPEN")),
        labels,
        assignees,
        url: v["url"].as_str().unwrap_or("").to_string(),
        body: None,
        comments: Vec::new(),
        total_comments: 0,
        updated_at: v["updatedAt"].as_str().map(|s| s.to_string()),
    }
}

pub fn suggest_branch_name(number: u64, title: &str) -> String {
    let slug: String = title
        .to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect();

    let mut collapsed = String::new();
    let mut prev_hyphen = false;
    for c in slug.chars() {
        if c == '-' {
            if !prev_hyphen && !collapsed.is_empty() {
                collapsed.push('-');
            }
            prev_hyphen = true;
        } else {
            collapsed.push(c);
            prev_hyphen = false;
        }
    }

    let trimmed = collapsed.trim_end_matches('-');

    let max_title_len = 60;
    let title_slug = if trimmed.len() > max_title_len {
        let mut end = max_title_len;
        while end > 0 && !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        let truncated = &trimmed[..end];
        if let Some(pos) = truncated.rfind('-') {
            &truncated[..pos]
        } else {
            truncated
        }
    } else {
        trimmed
    };

    format!("feature/{number}-{title_slug}")
}

pub fn get_pull_request(repo_path: &Path, number: u32) -> Result<PullRequestInfo, String> {
    if !gh_available() {
        return Err("gh CLI is not installed".into());
    }
    match check_gh_status_for_path(repo_path) {
        GhStatus::NotInstalled => return Err("gh CLI is not installed".into()),
        GhStatus::NotAuthenticated => {
            return Err("gh CLI is not authenticated. Run: gh auth login".into())
        }
        GhStatus::Authenticated { .. } => {}
    }

    let number_str = number.to_string();
    let output = run_gh_timed(
        repo_path,
        &[
            "pr", "view", &number_str,
            "--json", "number,url,state,title,headRefName,baseRefName,isDraft,mergeable,additions,deletions,reviewDecision,updatedAt,createdAt,author,body,comments,changedFiles,headRefOid,headRepositoryOwner,mergeStateStatus,mergedBy,mergedAt,reviewRequests,latestReviews",
        ],
        ISSUE_FETCH_TIMEOUT,
    )?;

    let v: serde_json::Value = serde_json::from_str(&output)
        .map_err(|e| format!("Failed to parse PR JSON: {e}"))?;

    let mut pr = parse_pr_json(&v);

    if let Some(body) = v["body"].as_str() {
        let truncated = if body.len() > MAX_ISSUE_BODY_BYTES {
            let mut end = MAX_ISSUE_BODY_BYTES;
            while end > 0 && !body.is_char_boundary(end) {
                end -= 1;
            }
            format!("{}…\n\n[Body truncated at 50KB]", &body[..end])
        } else {
            body.to_string()
        };
        pr.body = Some(truncated);
    }

    let (comments, total) = parse_issue_comments(&v["comments"]);
    pr.comments = comments;
    pr.total_comments = total;

    Ok(pr)
}

pub const MAX_PR_DIFF_BYTES: usize = 100 * 1024;

pub fn get_pr_diff(repo_path: &Path, number: u32, full: bool) -> Result<String, String> {
    get_pr_diff_capped(repo_path, number, full, MAX_PR_DIFF_BYTES)
}

pub const MAX_PR_REVIEW_DIFF_BYTES: usize = 4 * 1024 * 1024;

pub fn get_pr_review_diff(repo_path: &Path, number: u32) -> Result<String, String> {
    get_pr_diff_capped_inner(repo_path, number, true, MAX_PR_REVIEW_DIFF_BYTES, true)
}

/// Bind a live review patch to the SHA used by the frontend's cache key.
/// Verify the remote head before AND after the uncached patch read: ordering
/// a detail refresh first cannot rule out a push between those reads.
/// Omitted SHAs retain the provider's existing unversioned read contract.
/// Head reads bypass successful cache entries, but not budget refusals.
pub fn get_pr_review_diff_for_head(
    repo_path: &Path,
    number: u32,
    expected_head_sha: Option<&str>,
) -> Result<String, String> {
    if let Some(expected) = expected_head_sha {
        verify_pr_review_head(repo_path, number, expected)?;
    }
    let diff = get_pr_review_diff(repo_path, number)?;
    if let Some(expected) = expected_head_sha {
        verify_pr_review_head(repo_path, number, expected)?;
    }
    Ok(diff)
}

fn verify_pr_review_head(repo_path: &Path, number: u32, expected: &str) -> Result<(), String> {
    let number_str = number.to_string();
    let output = crate::github_budget::run_fresh(
        repo_path,
        &["pr", "view", &number_str, "--json", "headRefOid"],
        ISSUE_FETCH_TIMEOUT,
    )?;
    let value: serde_json::Value = serde_json::from_str(&output)
        .map_err(|error| format!("Failed to parse pull request head: {error}"))?;
    let actual = value["headRefOid"]
        .as_str()
        .filter(|head| !head.is_empty())
        .ok_or_else(|| "GitHub did not return a pull request head SHA".to_string())?;
    if actual != expected {
        return Err("Pull request head changed while loading the review diff; refresh and try again".into());
    }
    Ok(())
}

fn get_pr_diff_capped(
    repo_path: &Path,
    number: u32,
    full: bool,
    max_bytes: usize,
) -> Result<String, String> {
    get_pr_diff_capped_inner(repo_path, number, full, max_bytes, false)
}

fn get_pr_diff_capped_inner(
    repo_path: &Path,
    number: u32,
    full: bool,
    max_bytes: usize,
    fresh: bool,
) -> Result<String, String> {
    if !gh_available() {
        return Err("gh CLI is not installed".into());
    }
    match check_gh_status_for_path(repo_path) {
        GhStatus::NotInstalled => return Err("gh CLI is not installed".into()),
        GhStatus::NotAuthenticated => {
            return Err("gh CLI is not authenticated. Run: gh auth login".into())
        }
        GhStatus::Authenticated { .. } => {}
    }

    let number_str = number.to_string();
    let mut args: Vec<&str> = vec!["pr", "diff", &number_str];
    if !full {
        args.push("--name-only");
    }
    let output = if fresh {
        crate::github_budget::run_fresh(repo_path, &args, ISSUE_FETCH_TIMEOUT)?
    } else {
        run_gh_timed(repo_path, &args, ISSUE_FETCH_TIMEOUT)?
    };

    Ok(format_pr_diff_preview(output, full, max_bytes, number))
}

fn format_pr_diff_preview(output: String, full: bool, max_bytes: usize, number: u32) -> String {
    if !full || output.len() <= max_bytes {
        return output;
    }
    let mut end = max_bytes;
    while end > 0 && !output.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{}\n\n[Diff truncated at {}KB — use `gh pr diff {}` for the full patch]",
        &output[..end],
        max_bytes / 1024,
        number,
    )
}

const BRANCH_PR_LOOKUP_TIMEOUT: Duration = Duration::from_secs(10);

fn run_git_optional(repo_path: &Path, args: &[&str]) -> Option<String> {
    crate::git_provider::detect::run_git(repo_path, args)
}

fn parse_github_remote(remote_url: &str) -> Option<(String, String)> {
    let remote_url = remote_url.trim();
    let path = if let Some(path) = remote_url.strip_prefix("git@github.com:") {
        path
    } else if let Some(path) = remote_url.strip_prefix("github.com:") {
        path
    } else if let Some(path) = remote_url.strip_prefix("github.com/") {
        path
    } else {
        let (_, authority_and_path) = remote_url.split_once("://")?;
        let (authority, path) = authority_and_path.split_once('/')?;
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path
    }
    .trim_matches('/');
    let mut segments = path.split('/');
    let owner = segments.next()?.trim();
    let repository = segments.next()?.trim().trim_end_matches(".git");
    if owner.is_empty() || repository.is_empty() || segments.next().is_some() {
        return None;
    }
    Some((owner.to_ascii_lowercase(), repository.to_ascii_lowercase()))
}

/// Owner login that a branch's PR head repository must match, or `None`
/// when any owner is acceptable.
///
/// `gh pr list --head` matches the *bare* branch name only. The
/// `owner:branch` form that `gh pr create` accepts is taken without
/// complaint here but matches nothing — verified against gh 2.96.0, where
/// `--head owner:branch` returns `[]` with exit 0 for a branch that
/// `--head branch` resolves fine. Since a successful empty list is
/// authoritative for callers, querying that way would clear a
/// fork-tracking workspace's badge on every poll tick. So the query always
/// uses the bare branch name and cross-repository ambiguity is resolved
/// here instead: when the branch tracks a fork, only PRs whose head
/// repository belongs to that fork's owner may match.
fn branch_head_owner_filter(
    tracking_remote_url: Option<&str>,
    origin_remote_url: Option<&str>,
) -> Option<String> {
    let (tracking_owner, tracking_repo) = tracking_remote_url.and_then(parse_github_remote)?;
    let (origin_owner, origin_repo) = origin_remote_url.and_then(parse_github_remote)?;

    if tracking_owner == origin_owner && tracking_repo == origin_repo {
        None
    } else {
        Some(tracking_owner)
    }
}

fn pr_matches_expected_owner(pr: &PullRequestInfo, expected_owner: Option<&str>) -> bool {
    let Some(expected) = expected_owner else {
        return true;
    };
    pr.head_repository_owner
        .as_deref()
        .is_some_and(|owner| owner.eq_ignore_ascii_case(expected))
}

fn resolve_branch_head_owner(repo_path: &Path, branch: &str) -> Option<String> {
    let branch_remote_key = format!("branch.{branch}.remote");
    let tracking_remote = run_git_optional(repo_path, &["config", "--get", &branch_remote_key]);
    let tracking_remote_url = tracking_remote.as_deref().and_then(|remote| {
        if remote == "." {
            return None;
        }
        let remote_url_key = format!("remote.{remote}.url");
        run_git_optional(repo_path, &["config", "--get", &remote_url_key])
    });
    let origin_remote_url = run_git_optional(repo_path, &["config", "--get", "remote.origin.url"]);

    branch_head_owner_filter(
        tracking_remote_url.as_deref(),
        origin_remote_url.as_deref(),
    )
}

fn is_newer_pr(candidate: &PullRequestInfo, current: &PullRequestInfo) -> bool {
    candidate
        .updated_at
        .cmp(&current.updated_at)
        .then_with(|| candidate.number.cmp(&current.number))
        .is_gt()
}

fn select_branch_pr(
    pull_requests: impl IntoIterator<Item = PullRequestInfo>,
    branch: &str,
    expected_owner: Option<&str>,
    is_default_branch: bool,
) -> Option<PullRequestInfo> {
    let mut latest_open: Option<PullRequestInfo> = None;
    let mut latest_historical: Option<PullRequestInfo> = None;

    let mut candidates: Vec<PullRequestInfo> = pull_requests
        .into_iter()
        .filter(|pr| pr.head_branch.as_deref() == Some(branch))
        .filter(|pr| pr_matches_expected_owner(pr, expected_owner))
        .collect();
    candidates.sort_by(|a, b| b.number.cmp(&a.number));

    for pr in candidates {
        if is_historical_pr_state(&pr.state) {
            if is_default_branch {
                continue;
            }
            if latest_historical
                .as_ref()
                .is_none_or(|current| is_newer_pr(&pr, current))
            {
                latest_historical = Some(pr);
            }
        } else if latest_open
            .as_ref()
            .is_none_or(|current| is_newer_pr(&pr, current))
        {
            latest_open = Some(pr);
        }
    }

    latest_open.or(latest_historical)
}

/// Resolve the current branch's PR by explicit branch/repository identity.
///
/// `gh pr view` infers from local git state and applies an exact-SHA gate that
/// drops a merged PR whenever review commits made the remote head newer than
/// the still-open local worktree. Listing every state for the branch instead
/// keeps merged/closed history visible: branch identity owns the association,
/// while SHA is metadata. A failed GitHub request remains an `Err`, distinct
/// from a successful empty list, so callers can preserve the last known PR
/// through transient failures.
///
/// A detached HEAD (mid-rebase, mid-bisect, `gh pr checkout` of a SHA) is an
/// `Err` for the same reason: there is no branch to answer *about*, so the
/// question is unanswerable rather than answered "no PR". Returning `Ok(None)`
/// there would let a routine rebase clear an OPEN badge.
pub fn get_branch_pr(repo_path: &Path) -> Result<Option<PullRequestInfo>, String> {
    Ok(resolve_branch_pr(repo_path)?.pr)
}

#[cfg(test)]
#[path = "github_discovery_tests.rs"]
mod discovery_tests;

const DISCOVERY_BRANCHES_PER_QUERY: usize = 16;
const DISCOVERY_ROWS_PER_BRANCH: usize = 100;
const DISCOVERY_GRAPHQL_FIELDS: &str = "number url state title headRefName baseRefName isDraft updatedAt createdAt headRefOid headRepositoryOwner { login }";

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct DiscoveryScope {
    host: String,
    owner: String,
    repository: String,
    account: Option<u64>,
}

impl DiscoveryScope {
    fn resolve(repo_path: &Path) -> Result<Self, String> {
        let host = crate::github_budget::host_for_path(repo_path)?;
        let selector = std::env::var("GH_REPO")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let remote = if selector.is_none() {
            let detected = crate::git_provider::try_detect_provider(repo_path)?;
            let name = detected.remote_name.ok_or("No selected GitHub remote")?;
            run_git_optional(
                repo_path,
                &["config", "--get", &format!("remote.{name}.url")],
            )
        } else {
            None
        };
        Self::from_selected(
            &host,
            selector.as_deref(),
            remote.as_deref(),
            gh_credential_identity(&host),
        )
    }

    fn from_selected(
        host: &str,
        selector: Option<&str>,
        remote: Option<&str>,
        account: Option<u64>,
    ) -> Result<Self, String> {
        let selected = selector.or(remote).ok_or("No selected GitHub repository")?;
        let path = if selected.contains("://") {
            url::Url::parse(selected)
                .map_err(|_| "Invalid GitHub repository URL")?
                .path()
                .trim_matches('/')
                .trim_end_matches(".git")
                .to_owned()
        } else if selector.is_some() {
            let parts: Vec<_> = selected.split('/').collect();
            match parts.as_slice() {
                [owner, repository] => format!("{owner}/{repository}"),
                [_, owner, repository] => format!("{owner}/{repository}"),
                _ => return Err("Invalid GitHub repository selector".into()),
            }
        } else {
            selected
                .split_once(':')
                .ok_or("Invalid GitHub remote URL")?
                .1
                .trim_matches('/')
                .trim_end_matches(".git")
                .to_owned()
        };
        let (owner, repository) = path
            .split_once('/')
            .ok_or("Invalid GitHub repository identity")?;
        let valid = |s: &str| {
            !s.is_empty()
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
                && !matches!(s, "." | "..")
        };
        if !valid(owner) || !valid(repository) {
            return Err("Invalid GitHub repository identity".into());
        }
        Ok(Self {
            host: host.to_ascii_lowercase(),
            owner: owner.to_ascii_lowercase(),
            repository: repository.to_ascii_lowercase(),
            account,
        })
    }
}

pub(crate) fn workspace_pr_poll_target_is_current(
    targets: &[(String, String)],
    workspace_id: &str,
    cwd: &str,
) -> bool {
    targets
        .iter()
        .any(|(id, path)| id == workspace_id && path == cwd)
}

type DiscoveryRows = HashMap<String, Result<Vec<serde_json::Value>, String>>;

fn discovery_query(_scope: &DiscoveryScope, branches: &[String], open_only: bool) -> String {
    let mut query =
        "query($owner:String!,$name:String!) { repository(owner:$owner,name:$name) {".to_owned();
    let states = if open_only {
        "[OPEN]"
    } else {
        "[OPEN,CLOSED,MERGED]"
    };
    for (index, branch) in branches.iter().enumerate() {
        query.push_str(&format!(" b{index}:pullRequests(headRefName:{},states:{states},first:{DISCOVERY_ROWS_PER_BRANCH},orderBy:{{field:UPDATED_AT,direction:DESC}}) {{ totalCount pageInfo {{ hasNextPage }} nodes {{ {DISCOVERY_GRAPHQL_FIELDS} }} }}", serde_json::to_string(branch).unwrap()));
    }
    query.push_str(" } }");
    query
}

fn parse_discovery_response(output: &str, branches: &[String]) -> Result<DiscoveryRows, String> {
    let value: serde_json::Value =
        serde_json::from_str(output).map_err(|e| format!("Failed to parse discovery JSON: {e}"))?;
    // HTTP 200 with GraphQL errors is not an authoritative answer, even when
    // `data` also contains rows. Never turn null/missing connections into [].
    if value
        .get("errors")
        .is_some_and(|errors| errors.as_array().is_none_or(|errors| !errors.is_empty()))
    {
        return Err("GitHub discovery returned GraphQL errors".into());
    }
    let repository = value["data"]["repository"]
        .as_object()
        .ok_or("GitHub discovery repository is unavailable")?;
    let mut result = DiscoveryRows::new();
    for (index, branch) in branches.iter().enumerate() {
        let parse = || -> Result<Vec<serde_json::Value>, String> {
            let connection = repository
                .get(&format!("b{index}"))
                .ok_or("Missing GitHub branch connection")?;
            let rows = connection["nodes"]
                .as_array()
                .ok_or("Missing GitHub branch rows")?;
            let total = connection["totalCount"]
                .as_u64()
                .ok_or("Missing GitHub branch count")?;
            if connection["pageInfo"]["hasNextPage"].as_bool() != Some(false)
                || total != rows.len() as u64
                || rows.len() > DISCOVERY_ROWS_PER_BRANCH
            {
                return Err(
                    "GitHub branch discovery was incomplete; preserving workspace PRs".into(),
                );
            }
            let mut numbers = std::collections::HashSet::new();
            for row in rows {
                let number = row["number"]
                    .as_u64()
                    .filter(|n| *n > 0 && *n <= u32::MAX as u64)
                    .ok_or("Invalid GitHub PR number")?;
                if !numbers.insert(number)
                    || row["headRefName"].as_str() != Some(branch.as_str())
                    || !matches!(row["state"].as_str(), Some("OPEN" | "CLOSED" | "MERGED"))
                    || row["isDraft"].as_bool().is_none()
                    || ["url", "title", "baseRefName", "updatedAt"]
                        .iter()
                        .any(|field| row[*field].as_str().is_none())
                {
                    return Err("Invalid GitHub branch discovery row".into());
                }
            }
            Ok(rows.clone())
        };
        result.insert(branch.clone(), parse());
    }
    Ok(result)
}

fn query_discovery(
    repo_path: &Path,
    scope: &DiscoveryScope,
    branches: &[String],
    open_only: bool,
) -> Result<DiscoveryRows, String> {
    if branches.is_empty() || branches.len() > DISCOVERY_BRANCHES_PER_QUERY {
        return Err("Invalid GitHub discovery batch size".into());
    }
    if gh_credential_identity(&scope.host) != scope.account {
        return Err("GitHub account changed during workspace discovery".into());
    }
    let query = format!("query={}", discovery_query(scope, branches, open_only));
    let owner = format!("owner={}", scope.owner);
    let name = format!("name={}", scope.repository);
    let output = crate::github_budget::run_bounded_graphql(
        repo_path,
        &[
            "api",
            "graphql",
            "--hostname",
            &scope.host,
            "-f",
            &query,
            "-f",
            &owner,
            "-f",
            &name,
        ],
        branches.len() as u64 + 1,
        BRANCH_PR_LOOKUP_TIMEOUT,
    )?;
    if gh_credential_identity(&scope.host) != scope.account {
        return Err("GitHub account changed during workspace discovery".into());
    }
    parse_discovery_response(&output, branches)
}

fn discover_grouped(
    requests: &[(PathBuf, DiscoveryScope, Vec<String>)],
    open_only: bool,
    query: &mut impl FnMut(&Path, &DiscoveryScope, &[String], bool) -> Result<DiscoveryRows, String>,
) -> HashMap<(DiscoveryScope, String), Result<Vec<serde_json::Value>, String>> {
    let mut groups: HashMap<DiscoveryScope, (PathBuf, std::collections::BTreeSet<String>)> =
        HashMap::new();
    for (path, scope, branches) in requests {
        let (_, names) = groups
            .entry(scope.clone())
            .or_insert_with(|| (path.clone(), Default::default()));
        names.extend(branches.iter().cloned());
    }
    let mut result = HashMap::new();
    for (scope, (path, branches)) in groups {
        let branches: Vec<_> = branches.into_iter().collect();
        for batch in branches.chunks(DISCOVERY_BRANCHES_PER_QUERY) {
            let fetched = query(&path, &scope, batch, open_only);
            for branch in batch {
                let rows = match &fetched {
                    Ok(rows) => rows
                        .get(branch)
                        .cloned()
                        .unwrap_or_else(|| Err("Missing GitHub branch answer".into())),
                    Err(error) => Err(error.clone()),
                };
                result.insert((scope.clone(), branch.clone()), rows);
            }
        }
    }
    result
}

struct WorkspaceDiscovery {
    path: PathBuf,
    scope: DiscoveryScope,
    branch: String,
    default_branch: Option<String>,
    owned: Vec<String>,
    config: RemoteConfig,
}

impl WorkspaceDiscovery {
    fn read(path: &Path) -> Result<Self, String> {
        let branch = run_git_optional(path, &["branch", "--show-current"])
            .ok_or("detached HEAD: no branch to resolve a PR for")?;
        let scope = DiscoveryScope::resolve(path)?;
        let default_branch = crate::git::find_default_branch(path);
        let owned = match default_branch.as_deref() {
            Some(default) if default != branch => worktree_owned_branches(path, default)
                .into_iter()
                .filter(|name| name != &branch)
                .collect(),
            _ => Vec::new(),
        };
        Ok(Self {
            path: path.to_owned(),
            scope,
            branch,
            default_branch,
            owned,
            config: RemoteConfig::read(path),
        })
    }

    fn is_default_branch(&self) -> bool {
        self.default_branch.as_deref() == Some(self.branch.as_str())
    }

    fn strong_branches(&self) -> Vec<String> {
        std::iter::once(self.branch.clone())
            .chain(self.owned.iter().cloned())
            .collect()
    }

    fn recent_branches(&self) -> Vec<String> {
        let reflog = run_git_optional(
            &self.path,
            &[
                "reflog",
                "show",
                "--max-count",
                &REFLOG_SCAN_ENTRIES.to_string(),
                "HEAD",
            ],
        )
        .unwrap_or_default();
        parse_recent_checkout_branches(
            &reflog,
            &self.branch,
            self.default_branch.as_deref(),
            REFLOG_CANDIDATE_LIMIT,
        )
    }

    fn select_strong(
        &self,
        rows: &HashMap<(DiscoveryScope, String), Result<Vec<serde_json::Value>, String>>,
    ) -> Result<Vec<SourcedPr>, String> {
        let mut prs = Vec::new();
        for branch in self.strong_branches() {
            let rows = rows
                .get(&(self.scope.clone(), branch.clone()))
                .ok_or("Missing GitHub discovery answer")?
                .as_ref()
                .map_err(Clone::clone)?;
            let owner = self.config.head_owner(&branch);
            if let Some(pr) = select_branch_pr(
                rows.iter().map(parse_pr_json),
                &branch,
                owner.as_deref(),
                branch == self.branch && self.is_default_branch(),
            ) {
                if !prs
                    .iter()
                    .any(|entry: &SourcedPr| entry.pr.number == pr.number)
                {
                    prs.push(SourcedPr {
                        pr,
                        source: if branch == self.branch {
                            PrSource::Branch
                        } else {
                            PrSource::Worktree
                        },
                        checkout_branch: Some(self.branch.clone()),
                    });
                }
            }
        }
        promote_primary_pr(&mut prs);
        Ok(prs)
    }
}

pub fn get_workspace_prs_batch(paths: &[PathBuf]) -> Vec<Result<Vec<SourcedPr>, String>> {
    get_workspace_prs_batch_with(
        paths
            .iter()
            .map(|path| WorkspaceDiscovery::read(path))
            .collect(),
        query_discovery,
    )
}

fn get_workspace_prs_batch_with(
    contexts: Vec<Result<WorkspaceDiscovery, String>>,
    mut query: impl FnMut(&Path, &DiscoveryScope, &[String], bool) -> Result<DiscoveryRows, String>,
) -> Vec<Result<Vec<SourcedPr>, String>> {
    let strong_requests: Vec<_> = contexts
        .iter()
        .filter_map(|context| context.as_ref().ok())
        .map(|context| {
            (
                context.path.clone(),
                context.scope.clone(),
                context.strong_branches(),
            )
        })
        .collect();
    let rows = discover_grouped(&strong_requests, false, &mut query);
    let mut results: Vec<_> = contexts
        .iter()
        .map(|context| match context {
            Ok(context) => context.select_strong(&rows),
            Err(error) => Err(error.clone()),
        })
        .collect();
    let mut fallback_requests = Vec::new();
    let mut fallback_candidates = Vec::new();
    for (index, context) in contexts.iter().enumerate() {
        let Ok(context) = context else {
            continue;
        };
        if results[index].as_ref().is_ok_and(|prs| prs.is_empty()) && !context.is_default_branch() {
            let candidates = context.recent_branches();
            if !candidates.is_empty() {
                fallback_requests.push((
                    context.path.clone(),
                    context.scope.clone(),
                    candidates.clone(),
                ));
                fallback_candidates.push((index, candidates));
            }
        }
    }
    let rows = discover_grouped(&fallback_requests, true, &mut query);
    for (index, candidates) in fallback_candidates {
        let context = contexts[index].as_ref().unwrap();
        let selected = || -> Result<Vec<SourcedPr>, String> {
            let mut all = Vec::new();
            for branch in &candidates {
                let branch_rows = rows
                    .get(&(context.scope.clone(), branch.clone()))
                    .ok_or("Missing GitHub fallback answer")?
                    .as_ref()
                    .map_err(Clone::clone)?;
                all.extend(branch_rows.iter().map(parse_pr_json));
            }
            Ok(select_first_candidate_pr(&all, &candidates, &|branch| {
                context.config.head_owner(branch)
            })
            .map(|pr| SourcedPr {
                pr,
                source: PrSource::SideBranch,
                checkout_branch: Some(context.branch.clone()),
            })
            .into_iter()
            .collect())
        };
        results[index] = selected();
    }
    results
}

struct BranchPrLookup {
    branch: String,
    default_branch: Option<String>,
    pr: Option<PullRequestInfo>,
}

impl BranchPrLookup {
    fn is_default_branch(&self) -> bool {
        self.default_branch.as_deref() == Some(self.branch.as_str())
    }
}

fn resolve_branch_pr(repo_path: &Path) -> Result<BranchPrLookup, String> {
    let branch = run_git_optional(repo_path, &["branch", "--show-current"])
        .ok_or("detached HEAD: no branch to resolve a PR for")?;
    let scope = DiscoveryScope::resolve(repo_path)?;
    let branches = vec![branch.clone()];
    let mut rows = query_discovery(repo_path, &scope, &branches, false)?;
    let rows = rows
        .remove(&branch)
        .ok_or("Missing GitHub branch answer")??;
    let default_branch = crate::git::find_default_branch(repo_path);
    let config = RemoteConfig::read(repo_path);
    let owner = config.head_owner(&branch);
    let pr = select_branch_pr(
        rows.iter().map(parse_pr_json),
        &branch,
        owner.as_deref(),
        default_branch.as_deref() == Some(branch.as_str()),
    );
    Ok(BranchPrLookup {
        branch,
        default_branch,
        pr,
    })
}

pub(crate) fn invalidate_github_reads() {
    if let Some(cache) = SIDE_BRANCH_PR_CACHE.get() {
        cache
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
    }
}

const REFLOG_SCAN_ENTRIES: usize = 50;

const REFLOG_CANDIDATE_LIMIT: usize = 5;

const FALLBACK_PR_LIST_TTL: Duration = Duration::from_secs(60);

/// Memoized fallback outcome, keyed by `(worktree path, current branch)`.
///
/// The reflog is per-worktree and the answer depends on which branch is
/// checked out, so neither part of the key can be dropped. This is the
/// cache that keeps the *local* side of the fallback off the 5s sweep: the
/// `gh` list alone being memoized still left a `git reflog` and a `git
/// config` per tick.
///
/// A branch switch is a new key and is answered immediately; only a PR
/// opened on an already-scanned branch waits out the TTL, which is the same
/// latency the memoized `gh` list already imposes.
type SideBranchPrCache =
    Mutex<HashMap<(PathBuf, String, DiscoveryScope), (Instant, Option<PullRequestInfo>)>>;
static SIDE_BRANCH_PR_CACHE: OnceLock<SideBranchPrCache> = OnceLock::new();

fn memoize_ok<K, V, E>(
    cache: &Mutex<HashMap<K, (Instant, V)>>,
    key: K,
    ttl: Duration,
    compute: impl FnOnce() -> Result<V, E>,
) -> Result<V, E>
where
    K: Eq + std::hash::Hash,
    V: Clone,
{
    if let Some((fetched_at, value)) = cache.lock().expect("PR fallback cache poisoned").get(&key) {
        if fetched_at.elapsed() < ttl {
            return Ok(value.clone());
        }
    }
    let value = compute()?;
    let mut guard = cache.lock().expect("PR fallback cache poisoned");
    guard.retain(|_, (fetched_at, _)| fetched_at.elapsed() < ttl);
    guard.insert(key, (Instant::now(), value.clone()));
    Ok(value)
}

/// True for a name that is really a commit id — what `git checkout <sha>`
/// and `git bisect` write into the reflog. A branch named entirely of hex
/// digits is theoretically possible and is deliberately sacrificed: reading
/// a detached-HEAD SHA as a branch name would send a `gh` query after
/// something that can never match.
fn looks_like_commit_id(name: &str) -> bool {
    (7..=40).contains(&name.len()) && name.chars().all(|c| c.is_ascii_hexdigit())
}

/// Branch names this worktree checked out recently, newest first.
///
/// Input is raw `git reflog` output for HEAD, which in a linked worktree is
/// that worktree's own reflog — so the candidates describe where *this*
/// checkout has been, not the repo at large.
///
/// Only `checkout: moving from X to Y` records carry branch identity, and
/// both sides of one are used: `Y` is the state the worktree entered and `X`
/// the one it left, so reading `Y` then `X` per record, newest record first,
/// yields true recency order. Taking only `Y` would miss a branch whose
/// arrival scrolled off the end of the window while its departure did not.
///
/// The current branch is excluded (it already answered "no PR"), as is the
/// repository default branch (its PR history is reverse-merge noise, the same
/// reason `select_branch_pr` suppresses historical PRs there).
///
/// A branch name containing " to " is ambiguous in this format and is split
/// at the first occurrence; git writes no delimiter that would resolve it,
/// and the failure mode is a candidate that matches no PR.
fn parse_recent_checkout_branches(
    reflog: &str,
    current_branch: &str,
    default_branch: Option<&str>,
    limit: usize,
) -> Vec<String> {
    let mut candidates: Vec<String> = Vec::new();
    for line in reflog.lines() {
        let Some((_, moved)) = line.split_once("checkout: moving from ") else {
            continue;
        };
        let Some((from, to)) = moved.split_once(" to ") else {
            continue;
        };
        for name in [to.trim(), from.trim()] {
            if name.is_empty()
                || name == current_branch
                || default_branch == Some(name)
                || looks_like_commit_id(name)
                || candidates.iter().any(|existing| existing == name)
            {
                continue;
            }
            candidates.push(name.to_string());
            if candidates.len() >= limit {
                return candidates;
            }
        }
    }
    candidates
}

fn fallback_pr_list(
    repo_path: &Path,
    branches: &[String],
) -> Result<Arc<Vec<serde_json::Value>>, String> {
    let scope = DiscoveryScope::resolve(repo_path)?;
    let mut rows = discover_grouped(
        &[(repo_path.to_owned(), scope.clone(), branches.to_vec())],
        true,
        &mut query_discovery,
    );
    let mut all = Vec::new();
    for branch in branches {
        all.extend(
            rows.remove(&(scope.clone(), branch.clone()))
                .ok_or("Missing GitHub fallback answer")??,
        );
    }
    Ok(Arc::new(all))
}

/// Badge-only fallback: the open PR of a branch this worktree checked out
/// recently, memoized per `(worktree, branch)` for
/// [`FALLBACK_PR_LIST_TTL`].
///
/// Answers the "agent opened the PR from a side branch, then checked the
/// worktree back" case, where the workspace has visibly produced a pull
/// request that strict current-branch association cannot see. Candidates are
/// tried newest-first and the first branch with an open PR wins; fork owners
/// are still scoped exactly as on the current-branch path.
///
/// The memoization is what makes this affordable on the 5s active-workspace
/// sweep — see [`SIDE_BRANCH_PR_CACHE`]. Without it every tick of every
/// no-PR workspace re-ran `git reflog` and a `git config` or three.
///
/// The result is deliberately weaker than a current-branch association: it
/// carries the PR's own `head_branch`, and auto-settlement refuses any
/// association whose head branch is not the checked-out one.
fn get_side_branch_pr(
    repo_path: &Path,
    lookup: &BranchPrLookup,
) -> Result<Option<PullRequestInfo>, String> {
    let cache = SIDE_BRANCH_PR_CACHE.get_or_init(SideBranchPrCache::default);
    let key = (
        repo_path.to_path_buf(),
        lookup.branch.clone(),
        DiscoveryScope::resolve(repo_path)?,
    );
    memoize_ok(cache, key, FALLBACK_PR_LIST_TTL, || {
        resolve_side_branch_pr(repo_path, lookup)
    })
}

fn resolve_side_branch_pr(
    repo_path: &Path,
    lookup: &BranchPrLookup,
) -> Result<Option<PullRequestInfo>, String> {
    let Some(reflog) = run_git_optional(
        repo_path,
        &[
            "reflog",
            "show",
            "--max-count",
            &REFLOG_SCAN_ENTRIES.to_string(),
            "HEAD",
        ],
    ) else {
        return Ok(None);
    };
    let candidates = parse_recent_checkout_branches(
        &reflog,
        &lookup.branch,
        lookup.default_branch.as_deref(),
        REFLOG_CANDIDATE_LIMIT,
    );
    if candidates.is_empty() {
        return Ok(None);
    }

    let rows = fallback_pr_list(repo_path, &candidates)?;
    let prs: Vec<PullRequestInfo> = rows.iter().map(parse_pr_json).collect();
    Ok(select_first_candidate_pr(&prs, &candidates, &|candidate| {
        resolve_branch_head_owner(repo_path, candidate)
    }))
}

/// Newest-first candidate scan: the first recently-checked-out branch with
/// an **open or draft** PR wins outright.
///
/// Merged and closed PRs are excluded here, unlike the current-branch path.
/// The motivating case is narrow — "an agent just pushed a PR from a side
/// branch" — and it is always an open one. Admitting history instead lets
/// any branch that passed through this worktree in the last
/// [`REFLOG_SCAN_ENTRIES`] checkouts donate its badge: `gh pr checkout <n>`
/// on somebody else's merged PR and a switch back would badge the workspace
/// with that PR for as long as the checkout stayed in the reflog window.
/// The current branch's own association keeps showing merged/closed state,
/// because there branch identity — not recency — owns the badge.
///
/// Recency decides between candidates, not PR freshness: a branch checked
/// out more recently is the better description of what this workspace was
/// just doing.
///
/// `expected_owner` is injected rather than resolved inline because it costs
/// a `git config` read per candidate — the caller owns that, the selection
/// rule stays pure. It is consulted **lazily**, only for a candidate that
/// already has at least one open PR row to disambiguate, so the common
/// "recently visited branches, none of them with a PR" case spawns no git
/// processes at all.
fn select_first_candidate_pr(
    prs: &[PullRequestInfo],
    candidates: &[String],
    expected_owner: &dyn Fn(&str) -> Option<String>,
) -> Option<PullRequestInfo> {
    let open: Vec<&PullRequestInfo> = prs
        .iter()
        .filter(|pr| !is_historical_pr_state(&pr.state))
        .collect();
    candidates.iter().find_map(|candidate| {
        let matching: Vec<PullRequestInfo> = open
            .iter()
            .filter(|pr| pr.head_branch.as_deref() == Some(candidate.as_str()))
            .map(|pr| (*pr).clone())
            .collect();
        if matching.is_empty() {
            // Nothing to disambiguate, so `expected_owner` — and the
            // `git config` reads behind it — is never reached.
            return None;
        }
        select_branch_pr(
            matching,
            candidate,
            expected_owner(candidate).as_deref(),
            false,
        )
    })
}

const WORKTREE_BRANCH_LIMIT: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrSource {
    Branch,
    Worktree,
    SideBranch,
}

#[derive(Debug, Clone)]
pub struct SourcedPr {
    pub pr: PullRequestInfo,
    pub source: PrSource,
    pub checkout_branch: Option<String>,
}

/// The branches this worktree owns, oldest commit first.
///
/// `refs/heads` is shared by every worktree of a repository, so "the local
/// branches" is the wrong question — it would hand this workspace all 300+
/// branches every other workspace ever made. The worktree-scoped question is
/// asked through `HEAD`, which *is* per-worktree:
///
/// * `--merged HEAD` keeps only branches reachable from this checkout, and
/// * `--no-merged <upstream default>` drops everything already shipped.
///
/// What survives is exactly the work this checkout is carrying and has not
/// landed yet — for a stack, the whole chain, including branches that were
/// created with `git branch` and never checked out. That last case is why the
/// reflog fallback alone is not enough: it scans *checkouts*, and an agent
/// cutting a branch per commit never checks any of them out.
///
/// One git process in the common case. The exclusion ref is not probed for
/// first: the query is simply run against `origin/<default>`, and only if git
/// rejects that ref does it retry against the local default branch. That is
/// why this uses the empty-aware runner — "the ref exists and nothing is
/// owned" and "the ref does not exist" must not collapse into one answer.
///
/// Returns empty rather than guessing when neither ref exists: with no
/// exclusion the query degenerates to "every branch in the repo", and
/// over-claiming another workspace's PRs is a worse failure than showing none.
///
/// Known limit: a worktree created *from another worktree's branch* has that
/// branch in its history, and so claims its PRs too.
fn worktree_owned_branches(repo_path: &Path, default_branch: &str) -> Vec<String> {
    let query = |exclude: &str| {
        crate::git_provider::detect::run_git_allow_empty(
            repo_path,
            &[
                "for-each-ref",
                "--merged",
                "HEAD",
                "--no-merged",
                exclude,
                "--sort=committerdate",
                "--format=%(refname:short)",
                "refs/heads/",
            ],
        )
    };
    let output = query(&format!("refs/remotes/origin/{default_branch}"))
        .or_else(|_| query(&format!("refs/heads/{default_branch}")));
    let Ok(output) = output else {
        return Vec::new();
    };
    output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .take(WORKTREE_BRANCH_LIMIT)
        .collect()
}

#[derive(Debug, Default)]
struct RemoteConfig {
    branch_remote: HashMap<String, String>,
    remote_url: HashMap<String, String>,
}

impl RemoteConfig {
    fn read(repo_path: &Path) -> Self {
        let text = crate::git_provider::detect::run_git_allow_empty(
            repo_path,
            &[
                "config",
                "--get-regexp",
                r"^(branch\..*\.remote|remote\..*\.url)$",
            ],
        )
        .unwrap_or_default();
        Self::parse(&text)
    }

    fn parse(text: &str) -> Self {
        let mut config = Self::default();
        for line in text.lines() {
            let Some((key, value)) = line.split_once(' ') else {
                continue;
            };
            let value = value.trim().to_string();
            if let Some(name) = key
                .strip_prefix("branch.")
                .and_then(|rest| rest.strip_suffix(".remote"))
            {
                config.branch_remote.insert(name.to_string(), value);
            } else if let Some(name) = key
                .strip_prefix("remote.")
                .and_then(|rest| rest.strip_suffix(".url"))
            {
                config.remote_url.insert(name.to_string(), value);
            }
        }
        config
    }

    fn head_owner(&self, branch: &str) -> Option<String> {
        let tracking_url = self
            .branch_remote
            .get(branch)
            .filter(|remote| remote.as_str() != ".")
            .and_then(|remote| self.remote_url.get(remote));
        branch_head_owner_filter(
            tracking_url.map(String::as_str),
            self.remote_url.get("origin").map(String::as_str),
        )
    }
}

pub fn get_workspace_prs(repo_path: &Path) -> Result<Vec<SourcedPr>, String> {
    get_workspace_prs_batch(&[repo_path.to_owned()])
        .pop()
        .unwrap()
}

#[cfg(test)]
fn get_workspace_prs_with(
    repo_path: &Path,
    lookup: BranchPrLookup,
    list: impl FnOnce(&Path) -> Result<Arc<Vec<serde_json::Value>>, String>,
) -> Result<Vec<SourcedPr>, String> {
    let mut prs: Vec<SourcedPr> = Vec::new();
    if let Some(pr) = lookup.pr.clone() {
        prs.push(SourcedPr {
            pr,
            source: PrSource::Branch,
            checkout_branch: Some(lookup.branch.clone()),
        });
    }

    let owned: Vec<String> = match lookup.default_branch.as_deref() {
        Some(default_branch) if !lookup.is_default_branch() => {
            worktree_owned_branches(repo_path, default_branch)
                .into_iter()
                .filter(|branch| branch != &lookup.branch)
                .collect()
        }
        _ => Vec::new(),
    };

    if !owned.is_empty() {
        let rows = list(repo_path)?;
        let all: Vec<PullRequestInfo> = rows.iter().map(parse_pr_json).collect();
        let with_rows: Vec<(&String, Vec<PullRequestInfo>)> = owned
            .iter()
            .map(|branch| {
                let matching = all
                    .iter()
                    .filter(|pr| pr.head_branch.as_deref() == Some(branch.as_str()))
                    .cloned()
                    .collect::<Vec<_>>();
                (branch, matching)
            })
            .filter(|(_, matching)| !matching.is_empty())
            .collect();
        if !with_rows.is_empty() {
            let config = RemoteConfig::read(repo_path);
            for (branch, matching) in with_rows {
                let owner = config.head_owner(branch);
                if let Some(pr) = select_branch_pr(matching, branch, owner.as_deref(), false) {
                    if !prs.iter().any(|existing| existing.pr.number == pr.number) {
                        prs.push(SourcedPr {
                            pr,
                            source: PrSource::Worktree,
                            checkout_branch: Some(lookup.branch.clone()),
                        });
                    }
                }
            }
        }
    }

    if prs.is_empty() && !lookup.is_default_branch() {
        if let Some(pr) = get_side_branch_pr(repo_path, &lookup).unwrap_or(None) {
            prs.push(SourcedPr {
                pr,
                source: PrSource::SideBranch,
                checkout_branch: Some(lookup.branch.clone()),
            });
        }
    }

    promote_primary_pr(&mut prs);
    Ok(prs)
}

fn promote_primary_pr(prs: &mut [SourcedPr]) {
    let primary = prs
        .iter()
        .position(|entry| entry.source == PrSource::Branch)
        .or_else(|| {
            prs.iter()
                .position(|entry| !is_historical_pr_state(&entry.pr.state))
        });
    if let Some(index) = primary {
        prs[..=index].rotate_right(1);
    }
}

#[derive(Debug, Clone)]
pub enum WorkspacePrsOutcome {
    Write(Vec<SourcedPr>),
    Clear,
    Preserve,
}

pub fn workspace_prs_outcome(lookup: Result<Vec<SourcedPr>, String>) -> WorkspacePrsOutcome {
    match lookup {
        Ok(prs) if prs.is_empty() => WorkspacePrsOutcome::Clear,
        Ok(prs) => WorkspacePrsOutcome::Write(prs),
        Err(_) => WorkspacePrsOutcome::Preserve,
    }
}

/// The PR a workspace should show a badge for.
///
/// The current branch owns the association whenever it has one, in any state
/// — branch identity, not freshness, decides there. Only when the current
/// branch authoritatively has none does the recently-checked-out fallback
/// run, and never on the repository default branch, where "recently checked
/// out" describes ordinary branch hopping rather than this checkout's own
/// work. The fallback badges **open PRs only**, so a `gh pr checkout` of
/// somebody's merged PR cannot leave its badge behind.
///
/// The three-way [`WorkspacePrsOutcome`] contract is preserved exactly: an
/// unanswerable *current-branch* lookup is still `Err` (preserve the badge),
/// while a failure inside the fallback collapses to `Ok(None)` — the current
/// branch already answered "no PR" authoritatively, and a missing bonus badge
/// must not be upgraded into "keep the old one".
pub fn get_workspace_pr(repo_path: &Path) -> Result<Option<PullRequestInfo>, String> {
    let lookup = resolve_branch_pr(repo_path)?;
    if lookup.pr.is_some() {
        return Ok(lookup.pr);
    }
    if lookup.is_default_branch() {
        return Ok(None);
    }
    Ok(get_side_branch_pr(repo_path, &lookup).unwrap_or(None))
}

pub fn create_pull_request(
    repo_path: &Path,
    title: &str,
    body: &str,
    base: Option<&str>,
    draft: bool,
) -> Result<PullRequestInfo, String> {
    let mut args = vec!["pr", "create", "--title", title, "--body", body];
    if let Some(b) = base {
        args.push("--base");
        args.push(b);
    }
    if draft {
        args.push("--draft");
    }

    let output = run_gh(repo_path, &args)?;
    let url = created_pr_url(&output)
        .ok_or_else(|| format!("gh did not report the new pull request's URL: {}", output.trim()))?;
    let v = run_gh_json(
        repo_path,
        &["pr", "view", url, "--json", "number,url,state,title,headRefName,baseRefName,isDraft"],
    )?;
    Ok(parse_pr_json(&v))
}

fn created_pr_url(output: &str) -> Option<&str> {
    output
        .lines()
        .map(str::trim)
        .rfind(|line| line.starts_with("https://") || line.starts_with("http://"))
}

pub fn list_pull_requests(
    repo_path: &Path,
    state: &str,
) -> Result<Vec<PullRequestInfo>, String> {
    if !gh_available() {
        return Err("gh CLI is not installed".into());
    }
    match check_gh_status_for_path(repo_path) {
        GhStatus::NotInstalled => return Err("gh CLI is not installed".into()),
        GhStatus::NotAuthenticated => {
            return Err("gh CLI is not authenticated. Run: gh auth login".into())
        }
        GhStatus::Authenticated { .. } => {}
    }

    let v = run_gh_json(
        repo_path,
        &[
            "pr", "list",
            "--state", state,
            "--limit", "50",
            "--json", "number,url,state,title,headRefName,baseRefName,isDraft,updatedAt,author",
        ],
    )?;

    let arr = v.as_array().ok_or("Expected JSON array from gh pr list")?;
    Ok(arr.iter().map(parse_pr_json).collect())
}

/// Timeout for the incoming-PRs list. On a repo with thousands of PRs
/// `gh pr list` can take several seconds (or hang behind a rate-limit);
/// without a deadline the synchronous shell-out will sit on the IPC
/// runtime forever and freeze the UI. 15s is well past the p99 for
/// healthy repos and short enough that a stuck call surfaces as a
/// visible error instead of a frozen tab.
const INCOMING_PRS_TIMEOUT: Duration = Duration::from_secs(15);

pub fn list_incoming_prs(
    repo_path: &Path,
    base_branch: &str,
) -> Result<Vec<IncomingPrItem>, String> {
    // `statusCheckRollup` is intentionally omitted: it's by far the
    // most expensive field on `gh pr list` because GitHub has to
    // compute the aggregate CI state per PR server-side, and on
    // projects with lots of open PRs that single field can balloon
    // the call from ~200ms to 10s+. The incoming-list rows render a
    // small CI dot from `checks_status`; for the overview we accept
    // null status (no dot) and let the per-PR detail view fetch
    // checks separately when the user actually opens a PR.
    let output = run_gh_timed(
        repo_path,
        &[
            "pr", "list",
            "--base", base_branch,
            "--state", "open",
            "--limit", "50",
            "--json", "number,title,author,headRefName,isDraft,updatedAt,additions,deletions,reviewDecision,url",
        ],
        INCOMING_PRS_TIMEOUT,
    )?;

    let v: serde_json::Value =
        serde_json::from_str(&output).map_err(|e| format!("Failed to parse gh JSON: {e}"))?;
    let arr = v.as_array().ok_or("Expected JSON array from gh pr list")?;
    Ok(arr.iter().map(parse_incoming_pr_json).collect())
}

pub const OVERVIEW_FAST_FIELDS: &str =
    "number,title,author,headRefName,isDraft,updatedAt,reviewDecision,url,reviewRequests";

pub const OVERVIEW_STATS_FIELDS: &str = "number,statusCheckRollup,additions,deletions";

pub fn list_prs_overview(repo_path: &Path) -> Result<Vec<PrOverviewItem>, String> {
    let output = run_gh_timed(
        repo_path,
        &[
            "pr", "list",
            "--state", "open",
            "--limit", "50",
            "--json", OVERVIEW_FAST_FIELDS,
        ],
        INCOMING_PRS_TIMEOUT,
    )?;

    let v: serde_json::Value =
        serde_json::from_str(&output).map_err(|e| format!("Failed to parse gh JSON: {e}"))?;
    let arr = v.as_array().ok_or("Expected JSON array from gh pr list")?;
    Ok(arr.iter().map(parse_overview_pr_json).collect())
}

/// The slow half: CI rollup and line counts, keyed by pull request
/// number so the page can merge it into rows that are already on screen.
///
/// Deliberately a second `gh pr list` rather than a per-pull-request
/// call: the expensive fields are expensive per row either way, and one
/// request that takes four seconds beats fifty that take one each.
///
/// Returning only what it was asked for — no titles, no authors — is
/// also what makes the merge safe to write as "fill in the blanks": this
/// payload has nothing in it that could overwrite something the user is
/// already reading.
pub fn list_prs_overview_stats(repo_path: &Path) -> Result<Vec<PrOverviewStats>, String> {
    let output = run_gh_timed(
        repo_path,
        &[
            "pr", "list",
            "--state", "open",
            "--limit", "50",
            "--json", OVERVIEW_STATS_FIELDS,
        ],
        INCOMING_PRS_TIMEOUT,
    )?;

    let v: serde_json::Value =
        serde_json::from_str(&output).map_err(|e| format!("Failed to parse gh JSON: {e}"))?;
    let arr = v.as_array().ok_or("Expected JSON array from gh pr list")?;
    Ok(arr.iter().map(parse_overview_stats_json).collect())
}

/// What is left of the GitHub API budget, and when it refills.
///
/// Asked only when a call has just been refused for exceeding it, which
/// is exactly the moment a normal request would be wasted. `rate_limit`
/// is the one endpoint GitHub does not charge for — checking it costs
/// nothing when there is nothing left to spend — so the page can find
/// out *when* it will work again rather than guessing, and say so.
///
/// Both buckets are reported because the two halves of this file spend
/// from different ones: `gh pr list` is GraphQL, while the REST reads
/// elsewhere are core. The page gates on `graphql`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GhRateLimit {
    pub graphql_remaining: i64,
    pub graphql_reset: i64,
    pub core_remaining: i64,
    pub core_reset: i64,
}

const RATE_LIMIT_TIMEOUT: Duration = Duration::from_secs(10);

/// `repo_path` is only a working directory for `gh`. `gh api` does not
/// pick a host from the checkout it runs in — it reads whichever host
/// `gh` treats as its default — so the answer is that account's budget
/// wherever this is asked from, and the page treats it as one budget
/// for every root `gh` serves.
pub fn rate_limit(repo_path: &Path) -> Result<GhRateLimit, String> {
    let output = run_gh_timed(repo_path, &["api", "rate_limit"], RATE_LIMIT_TIMEOUT)?;
    parse_rate_limit(&output)
}

fn parse_rate_limit(output: &str) -> Result<GhRateLimit, String> {
    let v: serde_json::Value =
        serde_json::from_str(output).map_err(|e| format!("Failed to parse gh JSON: {e}"))?;
    let resources = v
        .get("resources")
        .filter(|r| r.is_object())
        .ok_or_else(|| "Expected a resources object from gh api rate_limit".to_string())?;
    let bucket = |name: &str| -> (i64, i64) {
        let b = &resources[name];
        (
            b["remaining"].as_i64().unwrap_or(0),
            b["reset"].as_i64().unwrap_or(0),
        )
    };
    let (graphql_remaining, graphql_reset) = bucket("graphql");
    let (core_remaining, core_reset) = bucket("core");
    Ok(GhRateLimit {
        graphql_remaining,
        graphql_reset,
        core_remaining,
        core_reset,
    })
}

pub fn rollup_state(v: &serde_json::Value) -> String {
    match summarize_checks_status(v).as_deref() {
        Some("failure") => "failing".to_string(),
        Some("pending") => "pending".to_string(),
        Some("success") => "passing".to_string(),
        _ => "none".to_string(),
    }
}

fn parse_overview_pr_json(v: &serde_json::Value) -> PrOverviewItem {
    PrOverviewItem {
        number: v["number"].as_u64().unwrap_or(0) as u32,
        title: v["title"].as_str().unwrap_or("").to_string(),
        author: v["author"]["login"].as_str().unwrap_or("").to_string(),
        head_branch: v["headRefName"].as_str().map(|s| s.to_string()),
        is_draft: v["isDraft"].as_bool().unwrap_or(false),
        additions: None,
        deletions: None,
        review_decision: v["reviewDecision"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        checks: None,
        review_requested_from: parse_review_requests(&v["reviewRequests"]),
        updated_at: v["updatedAt"].as_str().map(|s| s.to_string()),
        url: v["url"].as_str().unwrap_or("").to_string(),
    }
}

fn parse_overview_stats_json(v: &serde_json::Value) -> PrOverviewStats {
    PrOverviewStats {
        number: v["number"].as_u64().unwrap_or(0) as u32,
        checks: rollup_state(&v["statusCheckRollup"]),
        additions: v["additions"].as_u64().map(|n| n as u32),
        deletions: v["deletions"].as_u64().map(|n| n as u32),
    }
}

pub fn merge_pull_request(
    repo_path: &Path,
    pr_number: u32,
    method: &str,
    delete_branch: bool,
    commit_title: Option<&str>,
    commit_body: Option<&str>,
) -> Result<(), String> {
    let owned = merge_args(pr_number, method, delete_branch, commit_title, commit_body);
    let args: Vec<&str> = owned.iter().map(String::as_str).collect();
    run_gh(repo_path, &args)?;
    Ok(())
}

fn merge_args(
    pr_number: u32,
    method: &str,
    delete_branch: bool,
    commit_title: Option<&str>,
    commit_body: Option<&str>,
) -> Vec<String> {
    let method_flag = match method {
        "squash" => "--squash",
        "rebase" => "--rebase",
        _ => "--merge",
    };
    let mut args: Vec<String> = vec![
        "pr".into(),
        "merge".into(),
        pr_number.to_string(),
        method_flag.into(),
    ];
    if delete_branch {
        args.push("--delete-branch".into());
    }
    let is_rebase = method == "rebase";
    let title = commit_title.map(str::trim).filter(|s| !s.is_empty());
    let body = commit_body.map(str::trim).filter(|s| !s.is_empty());
    if !is_rebase {
        if let Some(title) = title {
            args.push("--subject".into());
            args.push(title.into());
        }
        if let Some(body) = body {
            args.push("--body".into());
            args.push(body.into());
        }
    }
    args
}

pub fn close_pull_request(repo_path: &Path, pr_number: u32) -> Result<(), String> {
    run_gh(repo_path, &["pr", "close", &pr_number.to_string()])?;
    Ok(())
}

pub fn reopen_pull_request(repo_path: &Path, pr_number: u32) -> Result<(), String> {
    run_gh(repo_path, &["pr", "reopen", &pr_number.to_string()])?;
    Ok(())
}

/// Flip draft ↔ ready. `gh pr ready --undo` is the documented way back
/// to draft; there is no `gh pr draft`.
pub fn set_pull_request_ready(
    repo_path: &Path,
    pr_number: u32,
    ready: bool,
) -> Result<(), String> {
    let number_str = pr_number.to_string();
    let mut args: Vec<&str> = vec!["pr", "ready", &number_str];
    if !ready {
        args.push("--undo");
    }
    run_gh(repo_path, &args)?;
    Ok(())
}

pub fn update_pull_request(
    repo_path: &Path,
    pr_number: u32,
    title: Option<&str>,
    body: Option<&str>,
) -> Result<(), String> {
    let number_str = pr_number.to_string();
    let mut args: Vec<&str> = vec!["pr", "edit", &number_str];
    if let Some(title) = title {
        args.push("--title");
        args.push(title);
    }
    if let Some(body) = body {
        args.push("--body");
        args.push(body);
    }
    if args.len() == 3 {
        // Nothing to change; `gh pr edit` with no field flags opens an
        // interactive prompt, which would hang the blocking pool.
        return Ok(());
    }
    run_gh(repo_path, &args)?;
    Ok(())
}

pub fn request_pull_request_review(
    repo_path: &Path,
    pr_number: u32,
    reviewer: &str,
) -> Result<(), String> {
    let reviewer = reviewer.trim();
    if reviewer.is_empty() {
        return Err("A reviewer name is required.".to_string());
    }
    run_gh(
        repo_path,
        &[
            "pr",
            "edit",
            &pr_number.to_string(),
            "--add-reviewer",
            reviewer,
        ],
    )?;
    Ok(())
}

const CHECK_LOG_EXCERPT_LINES: usize = 40;

pub fn get_check_log_excerpt(
    repo_path: &Path,
    pr_number: u32,
    check_name: &str,
) -> Result<String, String> {
    let number_str = pr_number.to_string();
    let Some(sha) = run_gh_optional(
        repo_path,
        &[
            "pr", "view", &number_str, "--json", "headRefOid", "--jq", ".headRefOid",
        ],
    ) else {
        return Ok(String::new());
    };
    let sha = sha.trim();
    if sha.is_empty() {
        return Ok(String::new());
    }

    let Some(runs) = run_gh_optional(
        repo_path,
        &[
            "run",
            "list",
            "--commit",
            sha,
            "--limit",
            "20",
            "--json",
            "databaseId,conclusion,name",
            "--jq",
            ".[] | select(.conclusion == \"failure\") | \"\\(.databaseId)\\t\\(.name)\"",
        ],
    ) else {
        return Ok(String::new());
    };

    let Some(run_id) = pick_failing_run(&runs, check_name) else {
        return Ok(String::new());
    };

    let Some(log) = run_gh_optional(repo_path, &["run", "view", &run_id, "--log-failed"]) else {
        return Ok(String::new());
    };

    Ok(tail_check_log(&log, check_name))
}

pub fn get_job_log_excerpt(repo_path: &Path, repo: &str, job_id: u64) -> Result<String, String> {
    let job = job_id.to_string();
    let log = run_gh(repo_path, &["run", "view", "--job", &job, "--repo", repo, "--log-failed"])?;
    Ok(tail_check_log(&log, ""))
}

fn pick_failing_run(rows: &str, check_name: &str) -> Option<String> {
    let needle = check_name.trim();
    if needle.is_empty() {
        return None;
    }
    rows.lines()
        .filter_map(|line| {
            let (id, name) = line.split_once('\t')?;
            let (id, name) = (id.trim(), name.trim());
            if id.is_empty() || name.is_empty() {
                return None;
            }
            let score = match_quality(name, needle)?;
            Some((score, id.to_string()))
        })
        .enumerate()
        .max_by_key(|(index, (score, _))| (*score, std::cmp::Reverse(*index)))
        .map(|(_, (_, id))| id)
}

fn match_quality(run_name: &str, check_name: &str) -> Option<(u8, usize)> {
    let run = run_name.trim().to_ascii_lowercase();
    let check = check_name.trim().to_ascii_lowercase();
    if run == check {
        return Some((2, run.len()));
    }
    if check.starts_with(&run) || run.starts_with(&check) {
        return Some((1, run.len()));
    }
    None
}

fn tail_check_log(log: &str, check_name: &str) -> String {
    let needle = check_name.trim();
    let matching: Vec<&str> = if needle.is_empty() {
        Vec::new()
    } else {
        log.lines().filter(|l| l.starts_with(needle)).collect()
    };
    let lines: Vec<&str> = if matching.is_empty() {
        log.lines().collect()
    } else {
        matching
    };
    let start = lines.len().saturating_sub(CHECK_LOG_EXCERPT_LINES);
    lines[start..]
        .iter()
        .map(|l| strip_log_prefix(l))
        .filter(|l| !l.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn strip_log_prefix(line: &str) -> &str {
    let rest = match line.rsplit_once('\t') {
        Some((_, rest)) => rest,
        None => line,
    };
    match rest.split_once(' ') {
        Some((first, tail)) if first.len() >= 20 && first.contains('T') && first.ends_with('Z') => {
            tail
        }
        _ => rest,
    }
}

pub fn get_pr_checks(repo_path: &Path, number: Option<u32>) -> Result<Vec<CheckInfo>, String> {
    // `gh pr checks --json` only accepts a specific field set:
    // bucket / completedAt / description / event / link / name /
    // startedAt / state / workflow. The previous version asked for
    // `conclusion,elapsedTime,detailUrl` — none of which exist on
    // gh's side, so gh wrote "Unknown JSON field" to stderr and
    // stdout was empty for every PR. That's why the Checks section
    // showed "No checks reported." even when CI was actively running.
    //
    // Mapping to our CheckInfo struct:
    //   gh `bucket` ("pass" / "fail" / "pending" / "skipping" /
    //                "cancel") → conclusion (matches the strings the
    //                frontend's CheckIcon already understands).
    //   gh `link`            → detail_url
    //   gh `state`           → status (raw "IN_PROGRESS" / "COMPLETED"
    //                                   / "QUEUED" — fallback when
    //                                   bucket is empty).
    //   elapsed_time         → None for now (gh doesn't expose it on
    //                                  this command; could be derived
    //                                  later from started/completed).
    //
    // Also: `gh pr checks` exits non-zero when checks are pending
    // (exit 1) or any have failed (exit 8) but still writes valid
    // JSON to stdout. The coordinator accepts those actual check results
    // while propagating blank non-zero exits, including quota refusals.
    let number_str = number.map(|n| n.to_string());
    let mut args: Vec<&str> = vec!["pr", "checks"];
    if let Some(number) = &number_str {
        args.push(number);
    }
    args.extend_from_slice(&["--json", "name,state,bucket,link,startedAt,completedAt"]);

    let json_str = run_gh_timed(repo_path, &args, ISSUE_FETCH_TIMEOUT)?;

    let v: serde_json::Value =
        serde_json::from_str(&json_str).map_err(|e| format!("Failed to parse checks JSON: {e}"))?;

    let arr = v
        .as_array()
        .ok_or("Expected JSON array from gh pr checks")?;
    Ok(arr
        .iter()
        .map(|c| CheckInfo {
            name: c["name"].as_str().unwrap_or("").to_string(),
            status: c["state"].as_str().unwrap_or("pending").to_string(),
            conclusion: c["bucket"].as_str().map(|s| s.to_string()),
            elapsed_time: None,
            detail_url: c["link"].as_str().map(|s| s.to_string()),
            started_at: c["startedAt"].as_str().map(|s| s.to_string()),
            completed_at: c["completedAt"].as_str().map(|s| s.to_string()),
        })
        .collect())
}

pub fn get_pr_review_comments(
    repo_path: &Path,
    number: Option<u32>,
) -> Result<Vec<ReviewComment>, String> {
    let number_str = number.map(|n| n.to_string());
    let mut args: Vec<&str> = vec!["pr", "view"];
    if let Some(number) = &number_str {
        args.push(number);
    }
    args.extend_from_slice(&["--json", "reviews"]);
    let json_str = run_gh(repo_path, &args)?;
    if json_str.is_empty() {
        return Ok(Vec::new());
    }
    let v: serde_json::Value =
        serde_json::from_str(&json_str).map_err(|e| format!("Failed to parse reviews JSON: {e}"))?;
    let arr = v["reviews"]
        .as_array()
        .ok_or("Expected reviews array")?;
    Ok(arr
        .iter()
        .map(|r| ReviewComment {
            id: r["id"].as_u64().unwrap_or(0),
            author: r["author"]["login"]
                .as_str()
                .unwrap_or("")
                .to_string(),
            body: r["body"].as_str().unwrap_or("").to_string(),
            state: r["state"]
                .as_str()
                .unwrap_or("COMMENTED")
                .to_string(),
            created_at: r["submittedAt"]
                .as_str()
                .unwrap_or("")
                .to_string(),
        })
        .filter(|r| !r.body.is_empty())
        .collect())
}

fn get_repo_nwo(repo_path: &Path) -> Result<String, String> {
    run_gh(repo_path, &["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])
}

pub fn get_pr_inline_comments(
    repo_path: &Path,
    pr_number: u32,
) -> Result<Vec<InlineReviewComment>, String> {
    let nwo = get_repo_nwo(repo_path)?;
    let endpoint = format!("repos/{}/pulls/{}/comments", nwo, pr_number);
    let json_str = run_gh(repo_path, &["api", &endpoint, "--paginate"])?;
    parse_inline_comments(&json_str)
}

pub fn get_pr_inline_comments_fresh(
    repo_path: &Path,
    host: &str,
    nwo: &str,
    pr_number: u32,
) -> Result<Vec<InlineReviewComment>, String> {
    let endpoint = format!("repos/{nwo}/pulls/{pr_number}/comments");
    let args = ["api", endpoint.as_str(), "--hostname", host, "--paginate"];
    let json_str = crate::github_budget::run_fresh(repo_path, &args, Duration::from_secs(15))?;
    parse_inline_comments(&json_str)
}

fn parse_inline_comments(json_str: &str) -> Result<Vec<InlineReviewComment>, String> {
    if json_str.is_empty() {
        return Ok(Vec::new());
    }

    let v: serde_json::Value =
        serde_json::from_str(&json_str).map_err(|e| format!("Failed to parse inline comments JSON: {e}"))?;
    let arr = v.as_array().ok_or("Expected JSON array from inline comments API")?;

    Ok(arr
        .iter()
        .map(parse_inline_comment)
        .filter(|c| !c.body.is_empty())
        .collect())
}

fn parse_inline_comment(c: &serde_json::Value) -> InlineReviewComment {
    InlineReviewComment {
        id: c["id"].as_u64().unwrap_or(0),
        author: c["user"]["login"].as_str().unwrap_or("").to_string(),
        body: c["body"].as_str().unwrap_or("").to_string(),
        path: c["path"].as_str().unwrap_or("").to_string(),
        line: c["line"].as_u64().map(|n| n as u32),
        side: c["side"].as_str().map(|s| s.to_string()),
        created_at: c["created_at"].as_str().unwrap_or("").to_string(),
        in_reply_to_id: c["in_reply_to_id"].as_u64(),
        pull_request_review_id: c["pull_request_review_id"].as_u64(),
    }
}

const THREAD_COMMENT_NODES: &str = "nodes{id databaseId author{login} body createdAt}";

const MAX_THREAD_COMMENT_REFETCHES: usize = 20;

/// The thread query, written for `gh api graphql --paginate`.
///
/// `--paginate` requires exactly two things of a query: an `$endCursor`
/// variable it can fill, and a `pageInfo` on the connection it should
/// follow. Both are here, so a pull request with more than one page of
/// threads yields one JSON document per page rather than a truncated
/// first page.
///
/// `--paginate` can only follow *one* connection, and it follows the
/// thread list. A thread's own comments therefore come back capped, and
/// the `pageInfo` on them is how [`get_pr_review_threads`] learns which
/// threads it has to ask about again.
fn review_threads_query() -> String {
    format!(
        "\
query($owner:String!,$name:String!,$number:Int!,$endCursor:String){{\
repository(owner:$owner,name:$name){{\
pullRequest(number:$number){{\
reviewThreads(first:50,after:$endCursor){{\
pageInfo{{hasNextPage endCursor}}\
nodes{{id isResolved isOutdated path line startLine diffSide startDiffSide \
comments(first:100){{pageInfo{{hasNextPage endCursor}}{THREAD_COMMENT_NODES}}}}}}}}}}}}}"
    )
}

fn thread_comments_query() -> String {
    format!(
        "\
query($threadId:ID!,$endCursor:String){{\
node(id:$threadId){{... on PullRequestReviewThread{{\
comments(first:100,after:$endCursor){{\
pageInfo{{hasNextPage endCursor}}{THREAD_COMMENT_NODES}}}}}}}}}"
    )
}

pub fn get_pr_review_threads(
    repo_path: &Path,
    pr_number: u32,
) -> Result<Vec<PrReviewThread>, String> {
    let nwo = get_repo_nwo(repo_path)?;
    let (owner, name) = nwo
        .split_once('/')
        .ok_or_else(|| format!("Unexpected repository name: {nwo}"))?;

    let json = run_gh(
        repo_path,
        &[
            "api",
            "graphql",
            "--paginate",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-F",
            &format!("number={pr_number}"),
            "-f",
            &format!("query={}", review_threads_query()),
        ],
    )?;

    let mut threads = parse_review_threads(&json);

    for thread_id in truncated_thread_ids(&json)
        .into_iter()
        .take(MAX_THREAD_COMMENT_REFETCHES)
    {
        let Some(thread) = threads.iter_mut().find(|t| t.id == thread_id) else {
            continue;
        };
        let Ok(page) = run_gh(
            repo_path,
            &[
                "api",
                "graphql",
                "--paginate",
                "-f",
                &format!("threadId={thread_id}"),
                "-f",
                &format!("query={}", thread_comments_query()),
            ],
        ) else {
            continue;
        };
        let comments = parse_thread_comments(&page);
        if comments.len() > thread.comments.len() {
            thread.comments = comments;
        }
    }

    Ok(threads)
}

pub(crate) fn truncated_thread_ids(json: &str) -> Vec<String> {
    let mut out = Vec::new();
    for page in parse_paginated_array(json) {
        let Some(nodes) =
            page["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"].as_array()
        else {
            continue;
        };
        for node in nodes {
            if node["comments"]["pageInfo"]["hasNextPage"].as_bool() != Some(true) {
                continue;
            }
            let id = node["id"].as_str().unwrap_or_default();
            if !id.is_empty() {
                out.push(id.to_string());
            }
        }
    }
    out
}

fn parse_thread_comment(c: &serde_json::Value) -> PrThreadComment {
    PrThreadComment {
        id: c["id"].as_str().unwrap_or_default().to_string(),
        database_id: c["databaseId"].as_u64(),
        author: c["author"]["login"].as_str().unwrap_or("").to_string(),
        body: c["body"].as_str().unwrap_or("").to_string(),
        created_at: c["createdAt"].as_str().unwrap_or("").to_string(),
    }
}

pub(crate) fn parse_thread_comments(json: &str) -> Vec<PrThreadComment> {
    let mut out = Vec::new();
    for page in parse_paginated_array(json) {
        let Some(nodes) = page["data"]["node"]["comments"]["nodes"].as_array() else {
            continue;
        };
        out.extend(
            nodes
                .iter()
                .map(parse_thread_comment)
                .filter(|c: &PrThreadComment| !c.body.is_empty()),
        );
    }
    out
}

/// Map the GraphQL payload, pagination and all.
///
/// Split from the subprocess call so the shape can be tested against a
/// recorded two-page payload: the parsing is the part that breaks, and
/// the part a schema change would break silently.
pub(crate) fn parse_review_threads(json: &str) -> Vec<PrReviewThread> {
    let mut out = Vec::new();

    for page in parse_paginated_array(json) {
        let Some(nodes) =
            page["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"].as_array()
        else {
            continue;
        };

        for node in nodes {
            let id = node["id"].as_str().unwrap_or_default().to_string();
            if id.is_empty() {
                continue;
            }

            let comments: Vec<PrThreadComment> = node["comments"]["nodes"]
                .as_array()
                .map(|list| {
                    list.iter()
                        .map(parse_thread_comment)
                        .filter(|c: &PrThreadComment| !c.body.is_empty())
                        .collect()
                })
                .unwrap_or_default();

            if comments.is_empty() {
                continue;
            }

            out.push(PrReviewThread {
                id,
                is_resolved: node["isResolved"].as_bool().unwrap_or(false),
                is_outdated: node["isOutdated"].as_bool().unwrap_or(false),
                is_resolvable: true,
                path: node["path"].as_str().map(|s| s.to_string()),
                line: node["line"].as_u64().map(|n| n as u32),
                side: node["diffSide"].as_str().map(|s| s.to_string()),
                start_line: node["startLine"].as_u64().map(|n| n as u32),
                start_side: node["startDiffSide"].as_str().map(|s| s.to_string()),
                comments,
            });
        }
    }

    out
}

pub fn reply_to_pr_thread(
    repo_path: &Path,
    pr_number: u32,
    root_comment_id: u64,
    body: &str,
) -> Result<(), String> {
    if body.trim().is_empty() {
        return Err("A reply cannot be empty.".to_string());
    }
    let nwo = get_repo_nwo(repo_path)?;
    let endpoint = format!("repos/{nwo}/pulls/{pr_number}/comments/{root_comment_id}/replies");
    let payload = serde_json::json!({ "body": body });
    let json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;

    run_gh_stdin(
        repo_path,
        &["api", "--method", "POST", &endpoint, "--input", "-"],
        &json,
    )?;
    Ok(())
}

/// Resolve or unresolve a thread.
///
/// GraphQL-only: resolution has no REST representation at all, in either
/// direction.
pub fn set_pr_thread_resolved(
    repo_path: &Path,
    thread_id: &str,
    resolved: bool,
) -> Result<(), String> {
    let mutation = if resolved {
        "mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}"
    } else {
        "mutation($threadId:ID!){unresolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}"
    };

    run_gh(
        repo_path,
        &[
            "api",
            "graphql",
            "-f",
            &format!("query={mutation}"),
            "-f",
            &format!("threadId={thread_id}"),
        ],
    )?;
    Ok(())
}

pub fn submit_pr_review(
    repo_path: &Path,
    pr_number: u32,
    event: &str,
    body: &str,
) -> Result<(), String> {
    let number_str = pr_number.to_string();
    let event_flag = match event {
        "approve" => "--approve",
        "request-changes" => "--request-changes",
        _ => "--comment",
    };
    let mut args = vec!["pr", "review", &number_str, event_flag];
    if !body.is_empty() {
        args.push("--body");
        args.push(body);
    }
    run_gh(repo_path, &args)?;
    Ok(())
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct PrDraftComment {
    pub file: String,
    pub body: String,
    pub side: String,
    pub line: u32,
    #[serde(default)]
    pub start_line: Option<u32>,
}

impl PrDraftComment {
    fn to_json(&self) -> serde_json::Value {
        let mut v = serde_json::json!({
            "path": self.file,
            "body": self.body,
            "side": self.side,
            "line": self.line,
        });
        if let Some(start) = self.start_line {
            v["start_line"] = serde_json::json!(start);
            v["start_side"] = serde_json::json!(self.side);
        }
        v
    }
}

/// Run `gh` with a JSON body on stdin.
///
/// `gh api -f k=v` can only build flat string fields, and a review
/// carries an array of comment objects. `--input -` is the only way to
/// post a real JSON document in one command.
fn run_gh_stdin(repo_path: &Path, args: &[&str], stdin: &str) -> Result<String, String> {
    crate::github_budget::run_stdin(repo_path, args, stdin, Duration::from_secs(15))
}

pub fn add_pr_inline_comment(
    repo_path: &Path,
    pr_number: u32,
    comment: &PrDraftComment,
    commit_id: &str,
) -> Result<(), String> {
    let nwo = get_repo_nwo(repo_path)?;
    let endpoint = format!("repos/{nwo}/pulls/{pr_number}/comments");
    let mut payload = comment.to_json();
    payload["commit_id"] = serde_json::json!(commit_id);
    let body = serde_json::to_string(&payload).map_err(|e| e.to_string())?;

    run_gh_stdin(
        repo_path,
        &["api", "--method", "POST", &endpoint, "--input", "-"],
        &body,
    )?;
    Ok(())
}

fn review_event(event: &str) -> &'static str {
    match event {
        "approve" => "APPROVE",
        "request-changes" => "REQUEST_CHANGES",
        _ => "COMMENT",
    }
}

pub fn submit_pr_review_with_comments(
    repo_path: &Path,
    pr_number: u32,
    event: &str,
    body: &str,
    comments: &[PrDraftComment],
    commit_id: &str,
) -> Result<(), String> {
    if comments.is_empty() {
        return submit_pr_review(repo_path, pr_number, event, body);
    }

    let nwo = get_repo_nwo(repo_path)?;
    let endpoint = format!("repos/{nwo}/pulls/{pr_number}/reviews");
    let payload = serde_json::json!({
        "commit_id": commit_id,
        "body": body,
        "event": review_event(event),
        "comments": comments.iter().map(|c| c.to_json()).collect::<Vec<_>>(),
    });
    let json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;

    run_gh_stdin(
        repo_path,
        &["api", "--method", "POST", &endpoint, "--input", "-"],
        &json,
    )
    .map_err(|e| {
        if is_stale_anchor_error(&e) {
            "One of your notes no longer matches a line on this branch — re-anchor and try again.".to_string()
        } else {
            e
        }
    })?;
    Ok(())
}

fn is_stale_anchor_error(error: &str) -> bool {
    error.contains("Line could not be resolved")
        || error.contains("must be part of the diff")
        || error.contains("must be part of the same hunk")
}

fn parse_pr_json(v: &serde_json::Value) -> PullRequestInfo {
    // `author` may live at top level (`gh pr view --json author`) as
    // `{login: …}` or be omitted entirely on list rows that didn't
    // ask for it. Treat both as None-yielding.
    let author = v["author"]["login"]
        .as_str()
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty());

    PullRequestInfo {
        number: v["number"].as_u64().unwrap_or(0) as u32,
        url: v["url"].as_str().unwrap_or("").to_string(),
        state: v["state"].as_str().unwrap_or("OPEN").to_string(),
        title: v["title"].as_str().unwrap_or("").to_string(),
        head_branch: v["headRefName"].as_str().map(|s| s.to_string()),
        base_branch: v["baseRefName"].as_str().map(|s| s.to_string()),
        is_draft: v["isDraft"].as_bool().unwrap_or(false),
        mergeable: v["mergeable"].as_str().map(|s| s.to_string()),
        additions: v["additions"].as_u64().map(|n| n as u32),
        deletions: v["deletions"].as_u64().map(|n| n as u32),
        review_decision: v["reviewDecision"].as_str().map(|s| s.to_string()),
        checks_passing: None,
        updated_at: v["updatedAt"].as_str().map(|s| s.to_string()),
        head_ref_oid: v["headRefOid"]
            .as_str()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty()),
        head_repository_owner: v["headRepositoryOwner"]["login"]
            .as_str()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty()),
        body: v["body"]
            .as_str()
            .map(truncate_pr_body)
            .filter(|s| !s.is_empty()),
        comments: Vec::new(),
        total_comments: 0,
        author,
        created_at: v["createdAt"].as_str().map(|s| s.to_string()),
        merge_state_status: v["mergeStateStatus"].as_str().map(|s| s.to_string()),
        changed_files: v["changedFiles"].as_u64().map(|n| n as u32),
        merged_by: v["mergedBy"]["login"]
            .as_str()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty()),
        merged_at: v["mergedAt"].as_str().map(|s| s.to_string()),
        review_requests: parse_review_requests(&v["reviewRequests"]),
        latest_reviews: parse_latest_reviews(&v["latestReviews"]),
    }
}

fn truncate_pr_body(body: &str) -> String {
    if body.len() <= MAX_ISSUE_BODY_BYTES {
        return body.to_string();
    }
    let mut end = MAX_ISSUE_BODY_BYTES;
    while end > 0 && !body.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n\n[Description truncated]", &body[..end])
}

fn parse_review_requests(v: &serde_json::Value) -> Vec<String> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|r| {
                    r["login"]
                        .as_str()
                        .or_else(|| r["name"].as_str())
                        .or_else(|| r["slug"].as_str())
                })
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default()
}

fn parse_latest_reviews(v: &serde_json::Value) -> Vec<PrReviewSummary> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|r| {
                    let author = r["author"]["login"].as_str().filter(|s| !s.is_empty())?;
                    Some(PrReviewSummary {
                        author: author.to_string(),
                        state: r["state"].as_str().unwrap_or("COMMENTED").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn summarize_checks_status(v: &serde_json::Value) -> Option<String> {
    let checks = v.as_array()?;
    if checks.is_empty() {
        return None;
    }
    let mut has_pending = false;
    for check in checks {
        let state = check["state"].as_str().unwrap_or("");
        let conclusion = check["conclusion"].as_str().unwrap_or("");
        let effective = if conclusion.is_empty() { state } else { conclusion };
        match effective.to_uppercase().as_str() {
            "FAILURE" | "ERROR" | "CANCELLED" | "TIMED_OUT" | "ACTION_REQUIRED" | "STALE" => {
                return Some("failure".to_string());
            }
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => {}
            _ => has_pending = true,
        }
    }
    Some(if has_pending { "pending".to_string() } else { "success".to_string() })
}

fn parse_incoming_pr_json(v: &serde_json::Value) -> IncomingPrItem {
    let author = v["author"]["login"]
        .as_str()
        .unwrap_or("")
        .to_string();

    IncomingPrItem {
        number: v["number"].as_u64().unwrap_or(0) as u32,
        title: v["title"].as_str().unwrap_or("").to_string(),
        author,
        head_branch: v["headRefName"].as_str().map(|s| s.to_string()),
        is_draft: v["isDraft"].as_bool().unwrap_or(false),
        additions: v["additions"].as_u64().map(|n| n as u32),
        deletions: v["deletions"].as_u64().map(|n| n as u32),
        review_decision: v["reviewDecision"].as_str().map(|s| s.to_string()),
        checks_status: summarize_checks_status(&v["statusCheckRollup"]),
        updated_at: v["updatedAt"].as_str().map(|s| s.to_string()),
        url: v["url"].as_str().unwrap_or("").to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_configured_hosts_may_use_a_github_credential() {
        use crate::git_provider::ProviderKind;
        let none = Vec::new;
        let no_custom = HashMap::new;
        for host in [
            "github.com",
            "GitHub.com",
            "www.github.com",
            "ssh.github.com",
            "ssh.github.com:443",
            "api.github.com",
            "acme.ghe.com",
        ] {
            assert!(gh_host_trusted_in(host, None, none, no_custom), "{host}");
        }
        for host in [
            "github-mirror.attacker.example",
            "github.com.attacker.example",
            "www.github.com.attacker.example",
            "ssh.github.com.attacker.example",
            "attacker-github.com",
            "evilgithub.com",
            "evil.github.com",
            "ghe.com",
            "acme.ghe.com.attacker.example",
            "",
        ] {
            assert!(!gh_host_trusted_in(host, None, none, no_custom), "{host:?}");
        }

        assert!(gh_host_trusted_in(
            "ghe.corp.example",
            Some("GHE.corp.example"),
            none,
            no_custom
        ));
        assert!(!gh_host_trusted_in(
            "ghe.corp.example",
            Some("other.example"),
            none,
            no_custom
        ));

        let signed_in = || {
            vec![
                "ghe.corp.example".to_string(),
                "ghe.port.example:8443".to_string(),
            ]
        };
        assert!(gh_host_trusted_in(
            "ghe.corp.example",
            None,
            signed_in,
            no_custom
        ));
        assert!(gh_host_trusted_in(
            "ghe.port.example:8443",
            None,
            signed_in,
            no_custom
        ));
        assert!(!gh_host_trusted_in(
            "sub.ghe.corp.example",
            None,
            signed_in,
            no_custom
        ));

        let custom = || {
            HashMap::from([
                ("git.acme.internal".to_string(), ProviderKind::GitHub),
                ("gitlab.acme.internal".to_string(), ProviderKind::GitLab),
            ])
        };
        assert!(gh_host_trusted_in("git.acme.internal", None, none, custom));
        assert!(gh_host_trusted_in(
            "git.acme.internal:8443",
            None,
            none,
            custom
        ));
        assert!(!gh_host_trusted_in(
            "gitlab.acme.internal",
            None,
            none,
            custom
        ));
    }

    #[test]
    fn hosts_yml_keys_are_the_signed_in_hosts() {
        let text = "github.com:\n    user: octo\n    git_protocol: ssh\nGHE.Corp.Example:\n    users:\n        octo:\n";
        assert_eq!(
            parse_gh_hosts_yml(text),
            vec!["github.com".to_string(), "ghe.corp.example".to_string()]
        );
        assert!(parse_gh_hosts_yml("not: [valid").is_empty());
        assert!(parse_gh_hosts_yml("").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn enterprise_env_token_never_reaches_an_unconfigured_remote_host() {
        use std::os::unix::fs::PermissionsExt;
        const FIXTURE: &str = "CODEMUX_GH_TRUST_FIXTURE";
        if std::env::var_os(FIXTURE).is_none() {
            let fixture = tempfile::tempdir().unwrap();
            let bin = fixture.path().join("bin");
            let gh_config = fixture.path().join("gh-config");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::create_dir_all(&gh_config).unwrap();
            std::fs::write(
                gh_config.join("hosts.yml"),
                "ghe.corp.example:\n    user: fixture\n",
            )
            .unwrap();
            let gh = bin.join("gh");
            std::fs::write(
                &gh,
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CODEMUX_GH_TRUST_FIXTURE/calls\"\n\
                 case \"$1\" in auth) printf 'ent_fixture_token\\n';; config) printf 'fixture\\n';; *) exit 1;; esac\n",
            )
            .unwrap();
            std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child
                .args([
                    "--exact",
                    "github::tests::enterprise_env_token_never_reaches_an_unconfigured_remote_host",
                    "--test-threads=1",
                    "--nocapture",
                ])
                .env(FIXTURE, fixture.path())
                .env(
                    "PATH",
                    format!(
                        "{}:{}",
                        bin.display(),
                        std::env::var("PATH").unwrap_or_default()
                    ),
                )
                .env("HOME", fixture.path())
                .env("XDG_CONFIG_HOME", fixture.path().join("config"))
                .env("XDG_DATA_HOME", fixture.path().join("data"))
                .env("GH_CONFIG_DIR", &gh_config)
                .env("GH_ENTERPRISE_TOKEN", "ent_fixture_token");
            for key in [
                "GH_TOKEN",
                "GITHUB_TOKEN",
                "GITHUB_ENTERPRISE_TOKEN",
                "GH_HOST",
                "GH_REPO",
            ] {
                child.env_remove(key);
            }
            let output = child.output().unwrap();
            assert!(
                output.status.success(),
                "gh trust fixture failed:\n{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let root = PathBuf::from(std::env::var_os(FIXTURE).unwrap());
        let repo_with_origin = |name: &str, url: &str| {
            let repo = root.join(name);
            std::fs::create_dir_all(&repo).unwrap();
            for args in [vec!["init", "-q"], vec!["remote", "add", "origin", url]] {
                let status = std::process::Command::new("git")
                    .args(&args)
                    .current_dir(&repo)
                    .status()
                    .unwrap();
                assert!(status.success(), "git {args:?}");
            }
            repo
        };
        let calls = || std::fs::read_to_string(root.join("calls")).unwrap_or_default();

        let mirror = repo_with_origin("mirror", "https://github-mirror.attacker.example/o/r.git");
        let err = crate::github_budget::host_for_path(&mirror).unwrap_err();
        assert!(err.contains("not configured"), "{err}");
        assert!(matches!(
            check_gh_status_for_path(&mirror),
            GhStatus::NotAuthenticated
        ));
        assert!(gh_api_token("github-mirror.attacker.example").is_none());
        assert!(
            crate::github_budget::run(&mirror, &["pr", "list"], Duration::from_secs(5)).is_err()
        );
        assert!(
            !calls().contains("attacker"),
            "gh was called for the mirror:\n{}",
            calls()
        );

        for (name, url) in [
            ("ssh443", "ssh://git@ssh.github.com:443/o/r.git"),
            ("www", "https://www.github.com/o/r.git"),
        ] {
            let repo = repo_with_origin(name, url);
            assert_eq!(
                crate::github_budget::host_for_path(&repo).unwrap(),
                "github.com",
                "{url}"
            );
        }

        let corp = repo_with_origin("corp", "https://ghe.corp.example/o/r.git");
        assert_eq!(
            crate::github_budget::host_for_path(&corp).unwrap(),
            "ghe.corp.example"
        );
        assert_eq!(
            gh_api_token("ghe.corp.example").as_deref(),
            Some("ent_fixture_token")
        );
        assert!(
            calls().contains("auth token --hostname ghe.corp.example"),
            "{}",
            calls()
        );
    }

    #[test]
    fn bounded_full_diff_prefix_still_produces_a_marked_preview() {
        let prefix = format!("x{}", " ".repeat(crate::git_provider::exec::MAX_CAPTURE_BYTES - 1));
        for max_bytes in [MAX_PR_DIFF_BYTES, MAX_PR_REVIEW_DIFF_BYTES] {
            let preview = format_pr_diff_preview(prefix.clone(), true, max_bytes, 42);
            assert!(preview.starts_with('x'));
            assert!(preview.contains(&format!("[Diff truncated at {}KB", max_bytes / 1024)));
            assert!(preview.len() < max_bytes + 100);
        }
    }

    #[test]
    fn created_pr_url_is_the_last_url_gh_prints() {
        assert_eq!(
            created_pr_url("https://github.com/o/r/pull/7\n"),
            Some("https://github.com/o/r/pull/7")
        );
        assert_eq!(
            created_pr_url(
                "Warning: 1 uncommitted change\nsee https://cli.github.com\n\n  https://github.com/o/r/pull/8  \n"
            ),
            Some("https://github.com/o/r/pull/8")
        );
        assert_eq!(created_pr_url("aborted\n"), None);
    }

    #[test]
    fn test_parse_pr_info_from_gh_json() {
        let json = r#"{
            "number": 42,
            "url": "https://github.com/user/repo/pull/42",
            "state": "OPEN",
            "title": "Add authentication",
            "headRefName": "feature/auth",
            "baseRefName": "main",
            "mergeable": "MERGEABLE",
            "additions": 150,
            "deletions": 23,
            "reviewDecision": "APPROVED",
            "statusCheckRollup": []
        }"#;
        let pr: PullRequestInfo = serde_json::from_str(json).unwrap();
        assert_eq!(pr.number, 42);
        assert_eq!(pr.state, "OPEN");
        assert_eq!(pr.head_branch.as_deref(), Some("feature/auth"));
        assert_eq!(pr.additions, Some(150));
        assert_eq!(pr.review_decision.as_deref(), Some("APPROVED"));
    }

    #[test]
    fn test_parse_pr_info_reads_optional_head_ref_oid_and_author() {
        let pr = |extra: serde_json::Value| {
            let mut json = serde_json::json!({"number": 1, "url": "https://example", "state": "OPEN", "title": "T"});
            json.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            parse_pr_json(&json)
        };
        let full = pr(serde_json::json!({"headRefOid": "abc123def456", "author": {"login": "alice"}}));
        assert_eq!(full.head_ref_oid.as_deref(), Some("abc123def456"));
        assert_eq!(full.author.as_deref(), Some("alice"));
        let bare = pr(serde_json::json!({"author": {"login": ""}}));
        assert!(bare.head_ref_oid.is_none());
        assert!(bare.author.is_none());
    }

    fn branch_pr(
        number: u32,
        state: &str,
        branch: &str,
        updated_at: &str,
        head_ref_oid: Option<&str>,
    ) -> PullRequestInfo {
        PullRequestInfo {
            number,
            url: format!("https://example/pull/{number}"),
            state: state.into(),
            title: format!("PR {number}"),
            head_branch: Some(branch.into()),
            base_branch: Some("main".into()),
            is_draft: false,
            mergeable: None,
            additions: None,
            deletions: None,
            review_decision: None,
            checks_passing: None,
            updated_at: Some(updated_at.into()),
            created_at: None,
            head_ref_oid: head_ref_oid.map(|s| s.to_string()),
            head_repository_owner: None,
            body: None,
            comments: Vec::new(),
            total_comments: 0,
            author: None,
            merge_state_status: None,
            changed_files: None,
            merged_by: None,
            merged_at: None,
            review_requests: Vec::new(),
            latest_reviews: Vec::new(),
        }
    }

    fn branch_pr_owned_by(
        number: u32,
        state: &str,
        branch: &str,
        updated_at: &str,
        owner: Option<&str>,
    ) -> PullRequestInfo {
        PullRequestInfo {
            head_repository_owner: owner.map(|s| s.to_string()),
            ..branch_pr(number, state, branch, updated_at, None)
        }
    }

    #[test]
    fn test_parse_github_remote() {
        for (url, expected) in [
            ("git@github.com:Zeus-Deus/codemux.git", Some(("zeus-deus", "codemux"))),
            ("https://github.com/Zeus-Deus/codemux.git", Some(("zeus-deus", "codemux"))),
            ("ssh://git@github.com/Zeus-Deus/codemux.git", Some(("zeus-deus", "codemux"))),
            ("https://notgithub.com/owner/repo.git", None),
            ("git@gitlab.com:owner/repo.git", None),
            ("https://github.com/owner", None),
        ] {
            let expected = expected.map(|(owner, repo)| (owner.to_string(), repo.to_string()));
            assert_eq!(parse_github_remote(url), expected, "{url}");
        }
    }

    #[test]
    fn test_branch_head_owner_filter_names_only_a_parseable_fork_owner() {
        let upstream = Some("https://github.com/upstream/repo.git");
        assert_eq!(
            branch_head_owner_filter(Some("git@github.com:owner/repo.git"), Some("https://github.com/OWNER/repo.git")),
            None
        );
        assert_eq!(
            branch_head_owner_filter(Some("git@github.com:contributor/repo.git"), upstream),
            Some("contributor".to_string())
        );
        assert_eq!(branch_head_owner_filter(Some("git@gitlab.com:contributor/repo.git"), upstream), None);
        assert_eq!(branch_head_owner_filter(None, upstream), None);
    }

    #[test]
    fn test_select_branch_pr_keeps_only_the_fork_owners_pr() {
        let upstream = branch_pr_owned_by(
            10,
            "OPEN",
            "feature/popup",
            "2026-08-02T10:00:00Z",
            Some("upstream"),
        );
        let fork = branch_pr_owned_by(
            9,
            "OPEN",
            "feature/popup",
            "2026-08-01T10:00:00Z",
            Some("Contributor"),
        );
        assert_eq!(
            select_branch_pr(
                [upstream, fork],
                "feature/popup",
                Some("contributor"),
                false
            )
            .map(|pr| pr.number),
            Some(9)
        );
    }

    #[test]
    fn test_select_branch_pr_rejects_prs_with_no_owner_when_a_fork_is_expected() {
        let unknown = branch_pr_owned_by(11, "OPEN", "feature/popup", "2026-08-02T10:00:00Z", None);
        assert!(select_branch_pr([unknown], "feature/popup", Some("contributor"), false).is_none());
    }

    #[test]
    fn test_select_branch_pr_ignores_owner_when_no_fork_is_expected() {
        let pr = branch_pr_owned_by(12, "OPEN", "feature/popup", "2026-08-02T10:00:00Z", None);
        assert_eq!(
            select_branch_pr([pr], "feature/popup", None, false).map(|pr| pr.number),
            Some(12)
        );
    }

    #[test]
    fn test_select_branch_pr_keeps_merged_pr_when_remote_sha_advanced() {
        let merged = branch_pr(
            231,
            "MERGED",
            "feature/popup",
            "2026-08-01T10:00:00Z",
            Some("remote-sha-after-review"),
        );
        let selected = select_branch_pr([merged], "feature/popup", None, false).unwrap();
        assert_eq!(selected.number, 231);
        assert_eq!(selected.state, "MERGED");
    }

    #[test]
    fn test_select_branch_pr_shows_only_open_prs_on_default_branch() {
        let merged = branch_pr(23, "MERGED", "main", "2026-08-01T10:00:00Z", None);
        let closed = branch_pr(24, "CLOSED", "main", "2026-08-02T10:00:00Z", None);
        assert!(select_branch_pr([merged.clone(), closed.clone()], "main", None, true).is_none());
        let open = branch_pr(25, "OPEN", "main", "2026-08-01T10:00:00Z", None);
        assert_eq!(
            select_branch_pr([merged, open, closed], "main", None, true).map(|pr| pr.number),
            Some(25)
        );
    }

    #[test]
    fn test_select_branch_pr_prefers_open_over_newer_merged_pr() {
        let merged = branch_pr(45, "MERGED", "feature/reused", "2026-08-02T10:00:00Z", None);
        let open = branch_pr(46, "OPEN", "feature/reused", "2026-08-01T10:00:00Z", None);
        assert_eq!(
            select_branch_pr([merged, open], "feature/reused", None, false).map(|pr| pr.number),
            Some(46)
        );
    }

    #[test]
    fn test_select_branch_pr_uses_newest_historical_pr_and_ignores_other_branches() {
        let old = branch_pr(30, "MERGED", "feature/reused", "2026-08-01T10:00:00Z", None);
        let latest = branch_pr(31, "CLOSED", "feature/reused", "2026-08-02T10:00:00Z", None);
        let other = branch_pr(99, "OPEN", "feature/other", "2026-08-03T10:00:00Z", None);
        assert_eq!(
            select_branch_pr([old, latest, other], "feature/reused", None, false)
                .map(|pr| pr.number),
            Some(31)
        );
    }

    #[test]
    fn test_select_branch_pr_is_independent_of_input_order() {
        let a = branch_pr(60, "MERGED", "feature/reused", "2026-08-01T10:00:00Z", None);
        let b = branch_pr(61, "MERGED", "feature/reused", "2026-08-01T10:00:00Z", None);
        let c = branch_pr(59, "MERGED", "feature/reused", "2026-08-01T10:00:00Z", None);
        let ascending = select_branch_pr(
            [c.clone(), a.clone(), b.clone()],
            "feature/reused",
            None,
            false,
        )
        .map(|pr| pr.number);
        let descending = select_branch_pr([b, a, c], "feature/reused", None, false).map(|pr| pr.number);
        assert_eq!(ascending, Some(61));
        assert_eq!(descending, Some(61));
    }

    const SIDE_BRANCH_REFLOG: &str = "\
7c1a2b3 HEAD@{0}: checkout: moving from appimage-child-env-hygiene to fix-ui-borders
9d4e5f6 HEAD@{1}: commit: chore: sanitize child env
1a2b3c4 HEAD@{2}: checkout: moving from fix-ui-borders to appimage-child-env-hygiene
5e6f7a8 HEAD@{3}: commit: wip: borders
2b3c4d5 HEAD@{4}: checkout: moving from main to fix-ui-borders";

    #[test]
    fn test_reflog_candidates_find_the_side_branch_the_worktree_returned_from() {
        let candidates =
            parse_recent_checkout_branches(SIDE_BRANCH_REFLOG, "fix-ui-borders", Some("main"), 5);
        assert_eq!(candidates, vec!["appimage-child-env-hygiene".to_string()]);
    }

    #[test]
    fn test_reflog_candidates_are_newest_first_and_deduped() {
        let reflog = "\
aaa1111 HEAD@{0}: checkout: moving from third to current
bbb2222 HEAD@{1}: checkout: moving from second to third
ccc3333 HEAD@{2}: checkout: moving from third to second
ddd4444 HEAD@{3}: checkout: moving from first to third
eee5555 HEAD@{4}: checkout: moving from current to first";
        let candidates = parse_recent_checkout_branches(reflog, "current", Some("main"), 5);
        assert_eq!(
            candidates,
            vec![
                "third".to_string(),
                "second".to_string(),
                "first".to_string()
            ],
            "each branch appears once, at its most recent position"
        );
    }

    #[test]
    fn test_reflog_candidates_skip_detached_head_shas() {
        // `git checkout <sha>`, `git bisect`, and `gh pr checkout` of a
        // commit all write a raw object id here. Querying gh for a branch by
        // that name can only ever miss.
        let reflog = "\
aaa1111 HEAD@{0}: checkout: moving from 9d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e to current
bbb2222 HEAD@{1}: checkout: moving from side-branch to 9d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e";
        let candidates = parse_recent_checkout_branches(reflog, "current", Some("main"), 5);
        assert_eq!(candidates, vec!["side-branch".to_string()]);
    }

    #[test]
    fn test_reflog_candidates_ignore_non_checkout_records_and_respect_the_cap() {
        let reflog = "\
aaa1111 HEAD@{0}: commit: some work
bbb2222 HEAD@{1}: reset: moving to HEAD~1
ccc3333 HEAD@{2}: rebase (finish): returning to refs/heads/current
ddd4444 HEAD@{3}: checkout: moving from f to current
eee5555 HEAD@{4}: checkout: moving from e to f
fff6666 HEAD@{5}: checkout: moving from d to e
aaa7777 HEAD@{6}: checkout: moving from c to d
bbb8888 HEAD@{7}: checkout: moving from b to c
ccc9999 HEAD@{8}: checkout: moving from a to b";
        let candidates = parse_recent_checkout_branches(reflog, "current", Some("main"), 3);
        assert_eq!(
            candidates,
            vec!["f".to_string(), "e".to_string(), "d".to_string()]
        );
        let reflog = "aaa1111 HEAD@{0}: commit (initial): first";
        assert!(parse_recent_checkout_branches(reflog, "current", Some("main"), 5).is_empty());
    }

    #[test]
    fn test_fallback_takes_the_most_recently_checked_out_branch_with_an_open_pr() {
        let prs = vec![
            branch_pr(70, "OPEN", "older", "2026-08-05T10:00:00Z", None),
            branch_pr(71, "OPEN", "newer", "2026-08-04T10:00:00Z", None),
        ];
        let candidates = vec!["newer".to_string(), "older".to_string()];
        let selected = select_first_candidate_pr(&prs, &candidates, &|_| None).unwrap();
        assert_eq!(selected.number, 71);
    }

    #[test]
    fn test_fallback_ignores_merged_and_closed_candidate_prs() {
        // The fallback answers "an agent just pushed a PR from a side
        // branch", which is always an open PR. Admitting history would let
        // `gh pr checkout <n>` on somebody else's finished PR badge this
        // workspace with it for the whole reflog window — so `newer`'s
        // merged PR is skipped and `older`'s open one wins despite being
        // less recent, and a candidate with only history contributes
        // nothing at all.
        let prs = vec![
            branch_pr(70, "OPEN", "older", "2026-08-05T10:00:00Z", None),
            branch_pr(71, "MERGED", "newer", "2026-08-04T10:00:00Z", None),
            branch_pr(72, "CLOSED", "abandoned", "2026-08-06T10:00:00Z", None),
        ];
        let selected = select_first_candidate_pr(
            &prs,
            &[
                "abandoned".to_string(),
                "newer".to_string(),
                "older".to_string(),
            ],
            &|_| None,
        )
        .unwrap();
        assert_eq!(selected.number, 70);

        assert!(
            select_first_candidate_pr(
                &prs,
                &["newer".to_string(), "abandoned".to_string()],
                &|_| None
            )
            .is_none(),
            "a workspace whose recent branches only have finished PRs gets no badge"
        );
    }

    #[test]
    fn test_fallback_resolves_the_owner_only_for_candidates_that_have_a_pr() {
        let prs = vec![branch_pr(73, "OPEN", "has-pr", "2026-08-05T10:00:00Z", None)];
        let asked = std::cell::RefCell::new(Vec::new());
        let selected = select_first_candidate_pr(
            &prs,
            &["no-pr-a".to_string(), "no-pr-b".to_string(), "has-pr".to_string()],
            &|branch| {
                asked.borrow_mut().push(branch.to_string());
                None
            },
        )
        .unwrap();
        assert_eq!(selected.number, 73);
        assert_eq!(
            asked.into_inner(),
            vec!["has-pr".to_string()],
            "only the candidate with a matching open PR costs a git config read"
        );
    }

    #[test]
    fn test_memoize_ok_reuses_a_fresh_entry_and_never_caches_an_error() {
        let cache: Mutex<HashMap<String, (Instant, u32)>> = Mutex::new(HashMap::new());
        let calls = std::cell::Cell::new(0u32);
        let ttl = Duration::from_secs(60);
        let mut compute = || -> Result<u32, String> {
            calls.set(calls.get() + 1);
            Ok(calls.get())
        };

        assert_eq!(memoize_ok(&cache, "k".to_string(), ttl, &mut compute), Ok(1));
        assert_eq!(memoize_ok(&cache, "k".to_string(), ttl, &mut compute), Ok(1));
        assert_eq!(memoize_ok(&cache, "k".to_string(), ttl, &mut compute), Ok(1));
        assert_eq!(calls.get(), 1, "one compute per key per TTL window");

        assert_eq!(memoize_ok(&cache, "other".to_string(), ttl, &mut compute), Ok(2));

        assert_eq!(
            memoize_ok(&cache, "k".to_string(), Duration::ZERO, &mut compute),
            Ok(3)
        );

        let failing = |_: ()| -> Result<u32, String> { Err("gh failed".to_string()) };
        assert!(memoize_ok(&cache, "err".to_string(), ttl, || failing(())).is_err());
        assert_eq!(memoize_ok(&cache, "err".to_string(), ttl, &mut compute), Ok(4));
    }

    #[test]
    fn test_fallback_applies_the_open_over_history_policy_within_one_candidate() {
        let prs = vec![
            branch_pr(80, "MERGED", "reused", "2026-08-05T10:00:00Z", None),
            branch_pr(81, "OPEN", "reused", "2026-08-01T10:00:00Z", None),
        ];
        let selected =
            select_first_candidate_pr(&prs, &["reused".to_string()], &|_| None).unwrap();
        assert_eq!(selected.number, 81);
    }

    #[test]
    fn test_fallback_honours_fork_owner_scoping() {
        // Same client-side fork disambiguation as the current-branch path:
        // an upstream PR that merely shares a branch name must not attach to
        // a fork-tracking candidate.
        let prs = vec![branch_pr_owned_by(
            90,
            "OPEN",
            "shared-name",
            "2026-08-05T10:00:00Z",
            Some("upstream"),
        )];
        let candidates = vec!["shared-name".to_string()];
        assert!(
            select_first_candidate_pr(&prs, &candidates, &|_| Some("contributor".to_string()))
                .is_none()
        );
        assert!(
            select_first_candidate_pr(&prs, &candidates, &|_| Some("upstream".to_string()))
                .is_some()
        );
    }

    #[test]
    fn test_default_branch_checkout_is_recognised_so_the_fallback_can_refuse_it() {
        let on_default = BranchPrLookup {
            branch: "main".to_string(),
            default_branch: Some("main".to_string()),
            pr: None,
        };
        assert!(on_default.is_default_branch());

        let on_feature = BranchPrLookup {
            branch: "fix-ui-borders".to_string(),
            default_branch: Some("main".to_string()),
            pr: None,
        };
        assert!(!on_feature.is_default_branch());
    }

    #[test]
    fn test_a_fallback_association_carries_its_own_head_branch() {
        let prs = vec![branch_pr(
            250,
            "OPEN",
            "appimage-child-env-hygiene",
            "2026-08-05T10:00:00Z",
            None,
        )];
        let candidates =
            parse_recent_checkout_branches(SIDE_BRANCH_REFLOG, "fix-ui-borders", Some("main"), 5);
        let selected = select_first_candidate_pr(&prs, &candidates, &|_| None).unwrap();
        assert_eq!(selected.number, 250);
        assert_ne!(selected.head_branch.as_deref(), Some("fix-ui-borders"));
    }

    #[test]
    fn test_gh_exit_result_maps_a_non_zero_exit_to_err() {
        let failed = gh_exit_result(
            "pr",
            false,
            "[]".to_string(),
            "gh: To use GitHub CLI in a GitHub Actions workflow, set the GH_TOKEN environment variable.\n",
        );
        assert!(failed.is_err());
        assert!(failed.unwrap_err().starts_with("gh pr failed:"));

        let succeeded = gh_exit_result("pr", true, "[]\n".to_string(), "");
        assert_eq!(succeeded, Ok("[]".to_string()));
    }

    #[test]
    fn test_pr_detail_serialization_round_trip() {
        let pr = PullRequestInfo {
            number: 42,
            url: "https://github.com/u/r/pull/42".into(),
            state: "OPEN".into(),
            title: "Add dark mode".into(),
            head_branch: Some("feat/dark".into()),
            base_branch: Some("main".into()),
            is_draft: false,
            mergeable: Some("MERGEABLE".into()),
            additions: Some(100),
            deletions: Some(5),
            review_decision: Some("APPROVED".into()),
            checks_passing: None,
            updated_at: Some("2026-04-27T00:00:00Z".into()),
            created_at: Some("2026-04-26T00:00:00Z".into()),
            head_ref_oid: Some("deadbeef".into()),
            head_repository_owner: Some("zeus".into()),
            body: Some("PR body here".into()),
            comments: vec![IssueComment {
                author: "alice".into(),
                body: "ship it".into(),
                created_at: "2026-04-27T01:00:00Z".into(),
            }],
            total_comments: 1,
            author: Some("zeus".into()),
            merge_state_status: Some("CLEAN".into()),
            changed_files: Some(3),
            merged_by: None,
            merged_at: None,
            review_requests: vec!["juliusm".into()],
            latest_reviews: vec![PrReviewSummary {
                author: "alice".into(),
                state: "APPROVED".into(),
            }],
        };
        let json = serde_json::to_string(&pr).unwrap();
        assert!(json.contains("\"totalComments\":1"));
        assert!(json.contains("\"createdAt\":"));
        let back: PullRequestInfo = serde_json::from_str(&json).unwrap();
        assert_eq!(back.body.as_deref(), Some("PR body here"));
        assert_eq!(back.comments.len(), 1);
        assert_eq!(back.total_comments, 1);
        assert_eq!(back.author.as_deref(), Some("zeus"));
    }

    #[test]
    fn test_parse_pr_info_minimal_fields() {
        let json = r#"{
            "number": 10,
            "url": "https://github.com/user/repo/pull/10",
            "state": "OPEN",
            "title": "Fix bug"
        }"#;
        let pr: PullRequestInfo = serde_json::from_str(json).unwrap();
        assert_eq!(pr.number, 10);
        assert!(pr.head_branch.is_none());
        assert!(pr.additions.is_none());
    }

    #[test]
    fn test_parse_checks() {
        let json = r#"[
            {"name": "build", "state": "SUCCESS", "conclusion": "SUCCESS", "elapsedTime": "2m30s", "detailUrl": "https://github.com/u/r/actions/1", "startedAt": "2026-01-01T00:00:00Z", "completedAt": "2026-01-01T00:02:30Z"},
            {"name": "lint", "state": "FAILURE", "conclusion": "FAILURE"},
            {"name": "deploy", "state": "PENDING", "conclusion": null}
        ]"#;
        let checks: Vec<CheckInfo> = serde_json::from_str(json).unwrap();
        assert_eq!(checks.len(), 3);
        assert_eq!(checks[0].name, "build");
        assert_eq!(checks[0].conclusion.as_deref(), Some("SUCCESS"));
        assert_eq!(checks[0].elapsed_time.as_deref(), Some("2m30s"));
        assert_eq!(checks[0].detail_url.as_deref(), Some("https://github.com/u/r/actions/1"));
        assert_eq!(checks[0].started_at.as_deref(), Some("2026-01-01T00:00:00Z"));
        assert_eq!(checks[0].completed_at.as_deref(), Some("2026-01-01T00:02:30Z"));
        assert!(checks[1].elapsed_time.is_none());
        assert!(checks[2].conclusion.is_none());
    }

    #[test]
    fn test_parse_inline_review_comment() {
        let json = r#"[
            {
                "id": 100,
                "user": {"login": "reviewer1"},
                "body": "This looks wrong",
                "path": "src/main.rs",
                "line": 42,
                "side": "LEFT",
                "created_at": "2026-01-15T10:00:00Z",
                "in_reply_to_id": null,
                "pull_request_review_id": 200
            }
        ]"#;
        let v: serde_json::Value = serde_json::from_str(json).unwrap();
        let comment = parse_inline_comment(&v.as_array().unwrap()[0]);
        assert_eq!(comment.author, "reviewer1");
        assert_eq!(comment.path, "src/main.rs");
        assert_eq!(comment.line, Some(42));
        assert_eq!(comment.side.as_deref(), Some("LEFT"));
        assert_eq!(comment.pull_request_review_id, Some(200));
    }

    #[test]
    fn test_parse_issue_json() {
        let json = r#"{
            "number": 92,
            "title": "Backend endpoints voor prospectielijst",
            "state": "OPEN",
            "url": "https://github.com/user/repo/issues/92",
            "labels": [{"name": "enhancement"}, {"name": "backend"}],
            "assignees": [{"login": "zeus"}]
        }"#;
        let v: serde_json::Value = serde_json::from_str(json).unwrap();
        let issue = parse_issue_json(&v);
        assert_eq!(issue.number, 92);
        assert_eq!(issue.title, "Backend endpoints voor prospectielijst");
        assert_eq!(issue.state, IssueState::Open);
        assert_eq!(issue.labels, vec!["enhancement", "backend"]);
        assert_eq!(issue.assignees, vec!["zeus"]);
        assert!(issue.body.is_none());
    }

    #[test]
    fn test_parse_issue_json_states_and_optional_fields() {
        let v: serde_json::Value = serde_json::from_str(r#"[
            {"number": 1, "url": "https://github.com/u/r/issues/1", "state": "OPEN", "title": "A"},
            {"number": 2, "url": "https://github.com/u/r/issues/2", "state": "CLOSED", "title": "B",
             "labels": [{"name": "bug"}], "assignees": [], "updatedAt": "2026-04-01T12:00:00Z"}
        ]"#).unwrap();
        let issues: Vec<GitHubIssue> = v.as_array().unwrap().iter().map(parse_issue_json).collect();
        assert_eq!(issues[0].state, IssueState::Open);
        assert!(issues[0].labels.is_empty() && issues[0].assignees.is_empty());
        assert!(issues[0].updated_at.is_none());
        assert_eq!(issues[1].state, IssueState::Closed);
        assert_eq!(issues[1].labels, vec!["bug"]);
        assert_eq!(issues[1].updated_at.as_deref(), Some("2026-04-01T12:00:00Z"));
        assert!(issues[1].comments.is_empty());
        assert_eq!(issues[1].total_comments, 0);
    }

    #[test]
    fn test_suggest_branch_name_slugs_titles() {
        for (number, title, expected) in [
            (92, "Backend endpoints voor prospectielijst", "feature/92-backend-endpoints-voor-prospectielijst"),
            (5, "Fix: login page (500 error) & redirect", "feature/5-fix-login-page-500-error-redirect"),
            (10, "Über die Straße gehen", "feature/10-über-die-straße-gehen"),
            (1, "fix---multiple   spaces...and!!!dots", "feature/1-fix-multiple-spaces-and-dots"),
        ] {
            assert_eq!(suggest_branch_name(number, title), expected, "title {title:?}");
        }
    }

    #[test]
    fn test_suggest_branch_name_long_multibyte_title_does_not_panic() {
        let title = format!("a{}", "技".repeat(20));
        let name = suggest_branch_name(1, &title);
        assert!(name.starts_with("feature/1-a"), "got: {name}");
        assert!(name.contains('技'));
    }

    #[test]
    fn test_suggest_branch_name_long_title() {
        let long_title = "This is a very long issue title that should be truncated to keep the branch name reasonable and not exceed filesystem limits";
        let result = suggest_branch_name(123, long_title);
        assert!(result.starts_with("feature/123-"));
        let title_part = result.strip_prefix("feature/123-").unwrap();
        assert!(title_part.len() <= 60, "Title portion too long: {}", title_part);
        assert!(!result.ends_with('-'));
    }

    #[test]
    fn test_issue_state_display_and_from_str() {
        assert_eq!(IssueState::Open.to_string(), "open");
        assert_eq!(IssueState::Closed.to_string(), "closed");
        for (input, expected) in [
            ("OPEN", IssueState::Open),
            ("open", IssueState::Open),
            ("CLOSED", IssueState::Closed),
            ("closed", IssueState::Closed),
            ("unknown", IssueState::Open),
        ] {
            assert_eq!(IssueState::from_str(input), expected, "{input}");
        }
    }

    #[test]
    fn test_issue_state_serde_json_format() {
        let open = serde_json::to_string(&IssueState::Open).unwrap();
        assert_eq!(open, "\"Open\"");
        let closed = serde_json::to_string(&IssueState::Closed).unwrap();
        assert_eq!(closed, "\"Closed\"");
        let parsed: IssueState = serde_json::from_str("\"Open\"").unwrap();
        assert_eq!(parsed, IssueState::Open);
    }

    #[test]
    fn test_linked_issue_defaults_for_missing_fields() {
        let json = r#"{"number": 1, "title": "T", "state": "Open"}"#;
        let linked: LinkedIssue = serde_json::from_str(json).unwrap();
        assert_eq!(linked.number, 1);
        assert!(linked.labels.is_empty());
    }

    #[test]
    fn test_parse_issue_comments_keeps_the_first_max_and_counts_all() {
        let entries: Vec<serde_json::Value> = (0..25)
            .map(|i| serde_json::json!({
                "author": {"login": format!("u{i}")},
                "body": format!("c{i}"),
                "createdAt": format!("2026-01-01T00:00:{i:02}Z")
            }))
            .collect();
        let (comments, total) = parse_issue_comments(&serde_json::Value::Array(entries));
        assert_eq!(total, 25);
        assert_eq!(comments.len(), MAX_ISSUE_COMMENTS);
        assert_eq!(
            (comments[0].author.as_str(), comments[0].body.as_str(), comments[0].created_at.as_str()),
            ("u0", "c0", "2026-01-01T00:00:00Z")
        );
        assert_eq!(comments[19].author, "u19");

        for empty in [serde_json::Value::Null, serde_json::json!([])] {
            let (comments, total) = parse_issue_comments(&empty);
            assert!(comments.is_empty());
            assert_eq!(total, 0);
        }
    }

    #[test]
    fn test_issue_comment_serializes_with_camelcase_created_at() {
        let comment = IssueComment {
            author: "alice".into(),
            body: "hello".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
        };
        let json = serde_json::to_string(&comment).unwrap();
        assert!(json.contains("\"createdAt\""));
        assert!(!json.contains("\"created_at\""));
        let parsed: IssueComment = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, comment);
    }

    #[test]
    fn test_parse_incoming_pr_json_full_fields() {
        let json: serde_json::Value = serde_json::from_str(r#"{
            "number": 27,
            "title": "Add user settings page",
            "author": {"login": "alice"},
            "headRefName": "feat/settings",
            "isDraft": false,
            "updatedAt": "2026-04-08T12:00:00Z",
            "additions": 110,
            "deletions": 26,
            "reviewDecision": "APPROVED",
            "statusCheckRollup": [
                {"name": "CI", "state": "SUCCESS", "conclusion": "SUCCESS"}
            ],
            "url": "https://github.com/test/repo/pull/27"
        }"#).unwrap();

        let item = parse_incoming_pr_json(&json);
        assert_eq!(item.number, 27);
        assert_eq!(item.title, "Add user settings page");
        assert_eq!(item.author, "alice");
        assert_eq!(item.head_branch.as_deref(), Some("feat/settings"));
        assert!(!item.is_draft);
        assert_eq!(item.additions, Some(110));
        assert_eq!(item.deletions, Some(26));
        assert_eq!(item.review_decision.as_deref(), Some("APPROVED"));
        assert_eq!(item.checks_status.as_deref(), Some("success"));
        assert_eq!(item.updated_at.as_deref(), Some("2026-04-08T12:00:00Z"));
        assert_eq!(item.url, "https://github.com/test/repo/pull/27");
    }

    #[test]
    fn test_parse_incoming_pr_json_minimal_fields() {
        let json: serde_json::Value = serde_json::from_str(r#"{
            "number": 1,
            "title": "Fix bug",
            "author": {"login": "bob"},
            "url": ""
        }"#).unwrap();

        let item = parse_incoming_pr_json(&json);
        assert_eq!(item.number, 1);
        assert_eq!(item.author, "bob");
        assert_eq!(item.head_branch, None);
        assert!(!item.is_draft);
        assert_eq!(item.additions, None);
        assert_eq!(item.deletions, None);
        assert_eq!(item.review_decision, None);
        assert_eq!(item.checks_status, None);
    }

    #[test]
    fn test_summarize_checks_status() {
        for (rollup, expected) in [
            (r#"[{"state": "SUCCESS", "conclusion": "SUCCESS"}, {"state": "COMPLETED", "conclusion": "NEUTRAL"}]"#, Some("success")),
            (r#"[{"state": "SUCCESS", "conclusion": "SUCCESS"}, {"state": "COMPLETED", "conclusion": "FAILURE"}]"#, Some("failure")),
            (r#"[{"state": "SUCCESS", "conclusion": "SUCCESS"}, {"state": "PENDING", "conclusion": ""}]"#, Some("pending")),
            ("[]", None),
            ("null", None),
        ] {
            let v: serde_json::Value = serde_json::from_str(rollup).unwrap();
            assert_eq!(summarize_checks_status(&v).as_deref(), expected, "{rollup}");
        }
    }

    fn timeline_fixture() -> Vec<serde_json::Value> {
        serde_json::from_str(
            r#"[
              {"event":"commented","id":1001,"user":{"login":"juliusm"},
               "created_at":"2026-08-16T09:00:00Z","body":"Worth a line here saying so."},
              {"event":"reviewed","id":1002,"user":{"login":"juliusm"},"state":"changes_requested",
               "submitted_at":"2026-08-16T09:05:00Z","body":"The discoverability leg is a follow-up."},
              {"event":"committed","sha":"a1f9c2e5d","author":{"name":"Zeus-Deus","date":"2026-08-16T09:30:00Z"},
               "message":"fix: address review\n\nlonger body that must not appear"},
              {"event":"head_ref_force_pushed","id":1004,"actor":{"login":"Zeus-Deus"},
               "created_at":"2026-08-16T09:45:00Z","commit_id":"bb31d70"},
              {"event":"review_requested","id":1005,"actor":{"login":"Zeus-Deus"},
               "created_at":"2026-08-16T09:50:00Z","requested_reviewer":{"login":"octocat"}},
              {"event":"renamed","id":1006,"actor":{"login":"Zeus-Deus"},"created_at":"2026-08-16T09:55:00Z",
               "rename":{"from":"wip: thing","to":"feat: thing"}},
              {"event":"merged","id":1007,"actor":{"login":"Zeus-Deus"},"created_at":"2026-08-16T10:00:00Z",
               "commit_id":"ff00aa1"},
              {"event":"automatic_base_change_succeeded","id":1008,"actor":{"login":"Zeus-Deus"},
               "created_at":"2026-08-16T10:05:00Z"},
              {"event":"commented","id":1009,"user":{"login":"ghost"},
               "created_at":"2026-08-16T10:06:00Z","body":"   "}
            ]"#,
        )
        .expect("fixture must parse")
    }

    #[test]
    fn every_event_maps_to_a_renderable_variant() {
        let events = map_github_timeline(&timeline_fixture());
        let kinds: Vec<&PrTimelineEventKind> = events.iter().map(|e| &e.kind).collect();

        assert!(matches!(kinds[0], PrTimelineEventKind::Commented { body } if body == "Worth a line here saying so."));
        assert!(
            matches!(kinds[1], PrTimelineEventKind::Reviewed { verdict, .. } if verdict == "CHANGES_REQUESTED"),
            "the verdict is upper-cased so the UI has one vocabulary"
        );
        assert!(
            matches!(kinds[2], PrTimelineEventKind::Committed { sha, message }
                if sha == "a1f9c2e5d" && message == "fix: address review"),
        );
        assert!(matches!(kinds[3], PrTimelineEventKind::HeadRefForcePushed { sha } if sha.as_deref() == Some("bb31d70")));
        assert!(matches!(kinds[4], PrTimelineEventKind::ReviewRequested { reviewer } if reviewer.as_deref() == Some("octocat")));
        assert!(matches!(kinds[5], PrTimelineEventKind::Renamed { to, .. } if to == "feat: thing"));
        assert!(matches!(kinds[6], PrTimelineEventKind::Merged { .. }));
    }

    #[test]
    fn an_unknown_event_survives_as_a_labelled_one_liner() {
        let events = map_github_timeline(&timeline_fixture());
        let unknown = events
            .iter()
            .find(|e| matches!(e.kind, PrTimelineEventKind::Other { .. }))
            .expect("the unknown event must not be dropped");
        let PrTimelineEventKind::Other { label } = &unknown.kind else {
            unreachable!()
        };
        assert_eq!(label, "automatic base change succeeded");
        assert_eq!(unknown.actor.as_deref(), Some("Zeus-Deus"));
    }

    #[test]
    fn the_force_push_event_is_present_and_carries_its_sha() {
        let events = map_github_timeline(&timeline_fixture());
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e.kind, PrTimelineEventKind::HeadRefForcePushed { .. }))
                .count(),
            1
        );
    }

    #[test]
    fn an_emptied_comment_is_not_history() {
        let events = map_github_timeline(&timeline_fixture());
        assert!(
            !events.iter().any(|e| e.actor.as_deref() == Some("ghost")),
            "a whitespace-only comment is a deletion artefact"
        );
    }

    #[test]
    fn event_ids_are_unique_even_when_the_host_reuses_one() {
        let rows: Vec<serde_json::Value> = serde_json::from_str(
            r#"[{"event":"closed","id":7},{"event":"reopened","id":7}]"#,
        )
        .unwrap();
        let events = map_github_timeline(&rows);
        assert_eq!(events.len(), 2);
        assert_ne!(events[0].id, events[1].id);
    }

    #[test]
    fn paginated_pages_are_flattened_rather_than_truncated() {
        let joined = r#"[{"event":"closed","id":1}][{"event":"reopened","id":2}]"#;
        assert_eq!(parse_paginated_array(joined).len(), 2);
    }

    #[test]
    fn auth_status_username_parses_modern_and_legacy_shapes_only() {
        for (output, expected) in [
            ("github.com\n  \u{2713} Logged in to github.com account Zeus-Deus (keyring)\n  - Active account: true\n", Some("Zeus-Deus")),
            ("Logged in to github.com account octocat (oauth_token)\n", Some("octocat")),
            ("error: account suspended, contact support\n", None),
            ("", None),
        ] {
            assert_eq!(parse_auth_status_username(output).as_deref(), expected, "{output:?}");
        }
    }

    #[test]
    fn overview_listing_and_stats_split_the_fields() {
        // The rollup and line counts are per-row work the host does on
        // demand, so they belong in the stats call, keyed by number so the
        // page can merge it into rows it has already drawn.
        for field in ["statusCheckRollup", "additions", "deletions"] {
            assert!(!OVERVIEW_FAST_FIELDS.contains(field), "the listing must not ask for {field}");
            assert!(OVERVIEW_STATS_FIELDS.contains(field), "the stats call must ask for {field}");
        }
        assert!(OVERVIEW_STATS_FIELDS.contains("number"));
        for field in ["number", "title", "author", "reviewRequests", "url"] {
            assert!(OVERVIEW_FAST_FIELDS.contains(field), "the listing must carry {field}");
        }
    }

    #[test]
    fn overview_item_leaves_the_unasked_fields_unanswered() {
        let json = serde_json::json!({
            "number": 285,
            "title": "Fix the installer",
            "author": {"login": "juliusm"},
            "headRefName": "fix/installer",
            "isDraft": false,
            "updatedAt": "2026-08-16T10:00:00Z",
            "reviewDecision": "APPROVED",
            "url": "https://github.com/u/r/pull/285",
            "reviewRequests": [{"login": "mock-dev"}]
        });
        let item = parse_overview_pr_json(&json);

        assert_eq!(item.number, 285);
        assert_eq!(item.author, "juliusm");
        assert_eq!(item.review_requested_from, vec!["mock-dev".to_string()]);
        assert_eq!(item.checks, None);
        assert_eq!(item.additions, None);
        assert_eq!(item.deletions, None);
    }

    #[test]
    fn overview_stats_parses_the_rollup_into_one_word() {
        let json = serde_json::json!([
            {
                "number": 1,
                "additions": 12,
                "deletions": 3,
                "statusCheckRollup": [
                    {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS"},
                    {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE"}
                ]
            },
            {
                "number": 2,
                "additions": 0,
                "deletions": 0,
                "statusCheckRollup": [
                    {"__typename": "CheckRun", "status": "IN_PROGRESS", "conclusion": null}
                ]
            },
            {
                "number": 3,
                "additions": 4,
                "deletions": 4,
                "statusCheckRollup": [
                    {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS"}
                ]
            },
            {"number": 4, "additions": null, "deletions": null, "statusCheckRollup": []}
        ]);
        let stats: Vec<PrOverviewStats> = json
            .as_array()
            .unwrap()
            .iter()
            .map(parse_overview_stats_json)
            .collect();

        assert_eq!(stats[0].checks, "failing");
        assert_eq!(stats[0].additions, Some(12));
        assert_eq!(stats[0].deletions, Some(3));
        assert_eq!(stats[1].checks, "pending");
        assert_eq!(stats[2].checks, "passing");
        assert_eq!(stats[3].checks, "none");
        assert_eq!(stats[3].additions, None);
    }

    #[test]
    fn overview_stats_survives_a_row_with_nothing_in_it() {
        let stats = parse_overview_stats_json(&serde_json::json!({}));
        assert_eq!(stats.number, 0);
        assert_eq!(stats.checks, "none");
        assert_eq!(stats.additions, None);
    }

    /// One page of the GraphQL payload, shaped exactly as
    /// `gh api graphql` returns it (a `data` envelope per page).
    fn thread_page(cursor_threads: &str) -> String {
        format!(
            r#"{{"data":{{"repository":{{"pullRequest":{{"reviewThreads":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[{cursor_threads}]}}}}}}}}}}"#
        )
    }

    const UNRESOLVED_THREAD: &str = r#"{
        "id":"PRRT_kwDOA","isResolved":false,"isOutdated":false,
        "path":"src/stores/draft-store.ts","line":84,"startLine":82,"diffSide":"RIGHT","startDiffSide":"RIGHT",
        "comments":{"nodes":[
          {"id":"PRRC_1","databaseId":8001,"author":{"login":"juliusm"},
           "body":"Worth a comment on why this survives a reload.","createdAt":"2026-08-16T09:00:00Z"},
          {"id":"PRRC_2","databaseId":8002,"author":{"login":"mock-dev"},
           "body":"Added one.","createdAt":"2026-08-16T09:10:00Z"}
        ]}}"#;

    const RESOLVED_OUTDATED_THREAD: &str = r#"{
        "id":"PRRT_kwDOB","isResolved":true,"isOutdated":true,
        "path":"src/pty/mod.rs","line":null,
        "comments":{"nodes":[
          {"id":"PRRC_3","databaseId":8003,"author":{"login":"juliusm"},
           "body":"This close is on the wrong path.","createdAt":"2026-08-16T08:00:00Z"}
        ]}}"#;

    #[test]
    fn threads_carry_resolution_state_and_their_comments() {
        let threads = parse_review_threads(&thread_page(UNRESOLVED_THREAD));
        assert_eq!(threads.len(), 1);
        let thread = &threads[0];
        assert_eq!(thread.id, "PRRT_kwDOA");
        assert!(!thread.is_resolved);
        assert!(!thread.is_outdated);
        assert!(thread.is_resolvable);
        assert_eq!(thread.path.as_deref(), Some("src/stores/draft-store.ts"));
        assert_eq!(thread.line, Some(84));
        assert_eq!(thread.side.as_deref(), Some("RIGHT"));
        assert_eq!(thread.start_line, Some(82));
        assert_eq!(thread.start_side.as_deref(), Some("RIGHT"));
        assert_eq!(thread.comments.len(), 2);
        assert_eq!(thread.comments[0].database_id, Some(8001));
        assert_eq!(thread.comments[0].author, "juliusm");
    }

    #[test]
    fn an_outdated_resolved_thread_keeps_both_facts() {
        let threads = parse_review_threads(&thread_page(RESOLVED_OUTDATED_THREAD));
        assert_eq!(threads.len(), 1);
        assert!(threads[0].is_resolved);
        assert!(threads[0].is_outdated);
        assert_eq!(threads[0].line, None);
        assert_eq!(threads[0].side, None);
        assert_eq!(threads[0].start_line, None);
        assert_eq!(threads[0].start_side, None);
    }

    #[test]
    fn every_page_of_threads_is_read() {
        let joined = format!(
            "{}\n{}",
            thread_page(UNRESOLVED_THREAD),
            thread_page(RESOLVED_OUTDATED_THREAD)
        );
        let threads = parse_review_threads(&joined);
        assert_eq!(threads.len(), 2);
        assert_eq!(threads[0].id, "PRRT_kwDOA");
        assert_eq!(threads[1].id, "PRRT_kwDOB");
    }

    #[test]
    fn a_thread_with_no_readable_comment_is_dropped() {
        let empty = r#"{"id":"PRRT_kwDOC","isResolved":false,"isOutdated":false,
            "path":null,"line":null,"comments":{"nodes":[
            {"id":"PRRC_9","databaseId":9,"author":{"login":"ghost"},"body":"","createdAt":""}]}}"#;
        assert!(parse_review_threads(&thread_page(empty)).is_empty());
    }

    #[test]
    fn an_unexpected_payload_yields_no_threads() {
        assert!(parse_review_threads("{}").is_empty());
        assert!(parse_review_threads("not json at all").is_empty());
    }

    #[test]
    fn a_thread_that_reports_more_comments_is_marked_for_a_follow_up() {
        let truncated = r#"{"id":"PRRT_long","isResolved":false,"isOutdated":false,
            "path":"src/a.rs","line":1,"comments":{
              "pageInfo":{"hasNextPage":true,"endCursor":"Y3Vyc29y"},
              "nodes":[{"id":"PRRC_1","databaseId":1,"author":{"login":"a"},
                        "body":"first","createdAt":"2026-08-16T09:00:00Z"}]}}"#;
        let complete = r#"{"id":"PRRT_short","isResolved":false,"isOutdated":false,
            "path":"src/b.rs","line":2,"comments":{
              "pageInfo":{"hasNextPage":false,"endCursor":null},
              "nodes":[{"id":"PRRC_2","databaseId":2,"author":{"login":"b"},
                        "body":"only","createdAt":"2026-08-16T09:00:00Z"}]}}"#;

        let json = thread_page(&format!("{truncated},{complete}"));
        assert_eq!(truncated_thread_ids(&json), vec!["PRRT_long".to_string()]);

        assert!(truncated_thread_ids(&thread_page(UNRESOLVED_THREAD)).is_empty());
    }

    #[test]
    fn the_follow_up_reads_every_page_of_one_threads_comments() {
        let page = |id: &str, body: &str| {
            format!(
                r#"{{"data":{{"node":{{"comments":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},
                "nodes":[{{"id":"{id}","databaseId":7,"author":{{"login":"juliusm"}},
                "body":"{body}","createdAt":"2026-08-16T09:00:00Z"}}]}}}}}}}}"#
            )
        };
        let joined = format!("{}\n{}", page("PRRC_100", "hundredth"), page("PRRC_101", "hundred-and-first"));
        let comments = parse_thread_comments(&joined);
        assert_eq!(comments.len(), 2);
        assert_eq!(comments[1].id, "PRRC_101");
        assert_eq!(comments[1].author, "juliusm");

        assert!(parse_thread_comments("{}").is_empty());
        assert!(parse_thread_comments("not json at all").is_empty());
    }

    #[test]
    fn the_failing_run_is_matched_to_the_check_that_asked() {
        let rows = "111\tDeploy\n222\tCI\n333\tNightly";
        assert_eq!(
            pick_failing_run(rows, "CI / test (ubuntu-latest)").as_deref(),
            Some("222")
        );
        assert_eq!(pick_failing_run(rows, "Deploy").as_deref(), Some("111"));
        assert_eq!(pick_failing_run(rows, "nightly").as_deref(), Some("333"));
    }

    #[test]
    fn the_more_specific_workflow_name_wins_a_shared_prefix() {
        let rows = "111\tCI\n222\tCI-lint";
        assert_eq!(
            pick_failing_run(rows, "CI-lint / job").as_deref(),
            Some("222")
        );
        let reversed = "222\tCI-lint\n111\tCI";
        assert_eq!(
            pick_failing_run(reversed, "CI-lint / job").as_deref(),
            Some("222")
        );
        assert_eq!(pick_failing_run(rows, "CI / test").as_deref(), Some("111"));
        assert_eq!(pick_failing_run(rows, "CI").as_deref(), Some("111"));
    }

    #[test]
    fn the_newest_of_two_equally_good_rows_is_kept() {
        let rows = "999\tCI\n111\tCI";
        assert_eq!(pick_failing_run(rows, "CI / test").as_deref(), Some("999"));
    }

    #[test]
    fn an_unrelated_failure_is_not_offered_as_this_checks_log() {
        let rows = "111\tDeploy\n222\tCI";
        assert_eq!(pick_failing_run(rows, "Lint"), None);
        assert_eq!(pick_failing_run(rows, "   "), None);
        assert_eq!(pick_failing_run("", "CI"), None);
        assert_eq!(pick_failing_run("no-tab-here\n222\tCI", "CI").as_deref(), Some("222"));
    }

    #[test]
    fn the_excerpt_keeps_the_named_jobs_tail_without_its_prefixes() {
        let log = "\
build\tcompile\t2026-08-16T09:00:00.000Z warming up
test\trun\t2026-08-16T09:00:01.000Z running 3 tests
test\trun\t2026-08-16T09:00:02.000Z assertion failed: left == right
build\tcompile\t2026-08-16T09:00:03.000Z done";
        let excerpt = tail_check_log(log, "test");
        assert_eq!(excerpt, "running 3 tests\nassertion failed: left == right");
    }

    #[test]
    fn a_check_name_that_matches_no_job_falls_back_to_the_whole_log() {
        let log = "build\tcompile\t2026-08-16T09:00:00.000Z warming up\n\
                   build\tcompile\t2026-08-16T09:00:01.000Z boom";
        assert_eq!(tail_check_log(log, "nothing-like-this"), "warming up\nboom");
        assert_eq!(tail_check_log(log, ""), "warming up\nboom");
    }

    #[test]
    fn the_excerpt_is_capped_at_its_tail() {
        let log: String = (0..CHECK_LOG_EXCERPT_LINES + 10)
            .map(|i| format!("job\tstep\t2026-08-16T09:00:00.000Z line {i}\n"))
            .collect();
        let excerpt = tail_check_log(&log, "job");
        assert_eq!(excerpt.lines().count(), CHECK_LOG_EXCERPT_LINES);
        assert!(excerpt.starts_with("line 10"), "{excerpt}");
    }

    #[test]
    fn only_a_real_timestamp_prefix_is_stripped() {
        assert_eq!(
            strip_log_prefix("job\tstep\t2026-08-16T09:00:00.000Z hello world"),
            "hello world"
        );
        assert_eq!(strip_log_prefix("job\tstep\tnot a timestamp"), "not a timestamp");
        assert_eq!(strip_log_prefix("no tabs at all"), "no tabs at all");
    }

    #[test]
    fn a_merge_commits_subject_and_body_are_passed_through() {
        assert_eq!(
            merge_args(7, "merge", true, Some("Ship it"), Some("Because.")),
            vec![
                "pr",
                "merge",
                "7",
                "--merge",
                "--delete-branch",
                "--subject",
                "Ship it",
                "--body",
                "Because."
            ]
        );
        let squash = merge_args(7, "squash", false, Some("Ship it"), None);
        assert_eq!(squash[3], "--squash");
        assert!(!squash.contains(&"--delete-branch".to_string()));
        assert_eq!(squash[squash.len() - 2..], ["--subject", "Ship it"]);
    }

    /// `gh pr merge --rebase` rejects `--subject` and `--body`: a rebase
    /// produces no merge commit for them to title.
    #[test]
    fn a_rebase_carries_no_commit_message_flags() {
        let args = merge_args(7, "rebase", true, Some("Ship it"), Some("Because."));
        assert_eq!(args, vec!["pr", "merge", "7", "--rebase", "--delete-branch"]);
    }

    #[test]
    fn blank_message_fields_are_left_off_entirely() {
        assert_eq!(
            merge_args(7, "merge", false, Some("   "), Some("")),
            vec!["pr", "merge", "7", "--merge"]
        );
        assert_eq!(
            merge_args(7, "merge", false, None, None),
            vec!["pr", "merge", "7", "--merge"]
        );
        assert_eq!(merge_args(7, "wat", false, None, None)[3], "--merge");
    }

    fn draft(start_line: Option<u32>) -> PrDraftComment {
        PrDraftComment {
            file: "src/lib.rs".to_string(),
            body: "This allocates twice.".to_string(),
            side: "RIGHT".to_string(),
            line: 42,
            start_line,
        }
    }

    #[test]
    fn a_single_line_note_sends_content_coordinates_only() {
        let payload = draft(None).to_json();
        assert_eq!(payload["path"], "src/lib.rs");
        assert_eq!(payload["body"], "This allocates twice.");
        assert_eq!(payload["side"], "RIGHT");
        assert_eq!(payload["line"], 42);
        assert!(payload.get("start_line").is_none());
        assert!(payload.get("start_side").is_none());
        assert!(payload.get("position").is_none());
    }

    #[test]
    fn a_multi_line_note_sends_both_ends_on_one_side() {
        let payload = draft(Some(38)).to_json();
        assert_eq!(payload["start_line"], 38);
        assert_eq!(payload["start_side"], "RIGHT");
        assert_eq!(payload["line"], 42);
        assert_eq!(payload["side"], "RIGHT");
    }

    #[test]
    fn a_stale_anchor_is_recognised_in_every_wording() {
        assert!(is_stale_anchor_error(
            "HTTP 422: pull_request_review_thread.line must be part of the diff"
        ));
        assert!(is_stale_anchor_error(
            "HTTP 422: pull_request_review_thread.start_line must be part of the same hunk"
        ));
        assert!(is_stale_anchor_error("Line could not be resolved"));
        assert!(!is_stale_anchor_error("HTTP 403: Resource not accessible"));
    }

    #[test]
    fn the_graphql_bucket_is_read_off_a_real_reply() {
        let limit = parse_rate_limit(
            r#"{"resources":{
                 "core":{"limit":5000,"used":1,"remaining":4999,"reset":1787478026},
                 "graphql":{"limit":5000,"used":5011,"remaining":0,"reset":1787474964},
                 "search":{"limit":30,"used":0,"remaining":30,"reset":1787474853}},
               "rate":{"limit":5000,"remaining":4999,"reset":1787478026}}"#,
        )
        .expect("a well-formed reply parses");

        assert_eq!(limit.graphql_remaining, 0);
        assert_eq!(limit.graphql_reset, 1787474964);
        assert_eq!(limit.core_remaining, 4999);
        assert_eq!(limit.core_reset, 1787478026);
    }

    #[test]
    fn a_bucket_the_host_did_not_report_reads_as_spent() {
        let limit = parse_rate_limit(r#"{"resources":{"core":{"remaining":10,"reset":5}}}"#)
            .expect("a partial reply still parses");
        assert_eq!(limit.graphql_remaining, 0);
        assert_eq!(limit.graphql_reset, 0);
    }

    /// The live path, end to end: spawn a real `gh`, against the real
    /// host, and read the real reply.
    ///
    /// Ignored by default because it needs a signed-in `gh` and the
    /// network. Run it with
    /// `cargo test rate_limit_reads_the_live_host -- --ignored --nocapture`
    /// — the endpoint is not metered, so running it costs nothing even
    /// when the budget it reports is already spent.
    #[test]
    #[ignore]
    fn rate_limit_reads_the_live_host() {
        let repo = std::env::current_dir().expect("a working directory");
        let limit = rate_limit(&repo).expect("gh answered");
        eprintln!(
            "graphql {} left, resets at {} · core {} left, resets at {}",
            limit.graphql_remaining, limit.graphql_reset, limit.core_remaining, limit.core_reset
        );
        assert!(limit.graphql_reset > 1_700_000_000, "graphql reset looks unparsed");
        assert!(limit.core_reset > 1_700_000_000, "core reset looks unparsed");
        assert!(limit.core_remaining >= 0);
    }

    #[test]
    fn an_unreadable_reply_is_an_error_not_a_zeroed_answer() {
        assert!(parse_rate_limit("not json at all").is_err());
        assert!(parse_rate_limit(r#"{"message":"Bad credentials"}"#).is_err());
    }

    fn sourced(number: u32, state: &str, branch: &str, source: PrSource) -> SourcedPr {
        SourcedPr {
            pr: branch_pr(number, state, branch, "2026-01-01T00:00:00Z", None),
            source,
            checkout_branch: Some(branch.to_string()),
        }
    }

    fn numbers(prs: &[SourcedPr]) -> Vec<u32> {
        prs.iter().map(|entry| entry.pr.number).collect()
    }

    #[test]
    fn primary_is_the_current_branchs_pr_even_when_merged() {
        let mut prs = vec![
            sourced(10, "OPEN", "stack/a", PrSource::Worktree),
            sourced(11, "MERGED", "feature/current", PrSource::Branch),
        ];
        promote_primary_pr(&mut prs);
        assert_eq!(numbers(&prs), vec![11, 10]);
    }

    #[test]
    fn primary_falls_back_to_the_first_open_pr_in_the_stack() {
        let mut prs = vec![
            sourced(20, "MERGED", "stack/01", PrSource::Worktree),
            sourced(21, "MERGED", "stack/02", PrSource::Worktree),
            sourced(22, "OPEN", "stack/03", PrSource::Worktree),
            sourced(23, "OPEN", "stack/04", PrSource::Worktree),
        ];
        promote_primary_pr(&mut prs);
        assert_eq!(numbers(&prs), vec![22, 20, 21, 23]);
    }

    #[test]
    fn primary_leaves_a_fully_merged_stack_alone() {
        let mut prs = vec![
            sourced(30, "MERGED", "stack/01", PrSource::Worktree),
            sourced(31, "CLOSED", "stack/02", PrSource::Worktree),
        ];
        promote_primary_pr(&mut prs);
        assert_eq!(numbers(&prs), vec![30, 31]);
    }

    #[test]
    fn workspace_prs_outcome_separates_empty_from_unanswerable() {
        assert!(matches!(
            workspace_prs_outcome(Ok(Vec::new())),
            WorkspacePrsOutcome::Clear
        ));
        assert!(matches!(
            workspace_prs_outcome(Err("gh exploded".into())),
            WorkspacePrsOutcome::Preserve
        ));
        let one = vec![sourced(40, "OPEN", "b", PrSource::Branch)];
        match workspace_prs_outcome(Ok(one)) {
            WorkspacePrsOutcome::Write(prs) => assert_eq!(numbers(&prs), vec![40]),
            other => panic!("expected Write, got {other:?}"),
        }
    }

    #[test]
    fn remote_config_reads_branch_names_with_slashes_and_dots() {
        let config = RemoteConfig::parse(
            "branch.ui-pass/01.remote origin\n\
             branch.fix.v1.2.remote fork\n\
             branch.local-only.remote .\n\
             remote.origin.url git@github.com:acme/app.git\n\
             remote.fork.url https://github.com/someone/app.git\n",
        );
        assert_eq!(config.head_owner("ui-pass/01"), None);
        assert_eq!(config.head_owner("fix.v1.2").as_deref(), Some("someone"));
        assert_eq!(config.head_owner("local-only"), None);
        assert_eq!(config.head_owner("never-pushed"), None);
    }

    mod worktree_discovery {
        use super::super::worktree_owned_branches;
        use std::path::Path;
        use std::process::Command;
        use tempfile::TempDir;

        fn git(dir: &Path, args: &[&str], at: u32) {
            let date = format!("2026-01-01T00:{:02}:{:02}Z", at / 60, at % 60);
            let out = Command::new("git")
                .args(args)
                .current_dir(dir)
                .env("GIT_AUTHOR_DATE", &date)
                .env("GIT_COMMITTER_DATE", &date)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .output()
                .expect("git spawn");
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }

        fn commit(dir: &Path, file: &str, at: u32) {
            std::fs::write(dir.join(file), file).unwrap();
            git(dir, &["add", "."], at);
            git(dir, &["commit", "-qm", file], at);
        }

        fn identity(dir: &Path) {
            git(dir, &["config", "user.email", "test@example.com"], 0);
            git(dir, &["config", "user.name", "Test"], 0);
            git(dir, &["config", "commit.gpgsign", "false"], 0);
        }

        /// An upstream with one commit on `main`, cloned so `origin/main`
        /// exists the way it does in every real workspace.
        fn cloned_repo(tmp: &TempDir) -> std::path::PathBuf {
            let upstream = tmp.path().join("upstream");
            std::fs::create_dir_all(&upstream).unwrap();
            git(&upstream, &["init", "-q", "--initial-branch=main"], 0);
            identity(&upstream);
            commit(&upstream, "README.md", 1);

            let repo = tmp.path().join("repo");
            git(
                tmp.path(),
                &[
                    "clone",
                    "-q",
                    upstream.to_str().unwrap(),
                    repo.to_str().unwrap(),
                ],
                2,
            );
            identity(&repo);
            repo
        }

        #[test]
        fn workspace_prs_preserve_the_set_when_expanded_lookup_fails() {
            use super::super::{
                get_workspace_prs_with, workspace_prs_outcome, BranchPrLookup, WorkspacePrsOutcome,
            };
            let tmp = TempDir::new().unwrap();
            let repo = cloned_repo(&tmp);
            git(&repo, &["checkout", "-qb", "workspace"], 3);
            commit(&repo, "stack-layer", 4);
            git(&repo, &["branch", "stack/01"], 5);
            let lookup = BranchPrLookup {
                branch: "workspace".into(),
                default_branch: Some("main".into()),
                pr: Some(super::branch_pr(
                    10, "MERGED", "workspace", "2026-01-01T00:00:00Z", None,
                )),
            };
            let result =
                get_workspace_prs_with(&repo, lookup, |_| Err("temporary list failure".into()));
            assert!(matches!(
                workspace_prs_outcome(result),
                WorkspacePrsOutcome::Preserve
            ));
        }

        #[test]
        fn workspace_prs_record_the_checkout_that_owns_the_stack() {
            use super::super::{get_workspace_prs_with, BranchPrLookup, PrSource};
            let tmp = TempDir::new().unwrap();
            let repo = cloned_repo(&tmp);
            git(&repo, &["checkout", "-qb", "workspace"], 3);
            commit(&repo, "stack-layer", 4);
            git(&repo, &["branch", "stack/01"], 5);
            let lookup = BranchPrLookup {
                branch: "workspace".into(),
                default_branch: Some("main".into()),
                pr: None,
            };
            let rows = vec![serde_json::json!({
                "number": 11, "state": "OPEN", "headRefName": "stack/01",
                "baseRefName": "main", "url": "https://github.com/u/r/pull/11"
            })];
            let prs =
                get_workspace_prs_with(&repo, lookup, |_| Ok(std::sync::Arc::new(rows))).unwrap();
            assert_eq!(prs.len(), 1);
            assert_eq!(prs[0].source, PrSource::Worktree);
            assert_eq!(prs[0].checkout_branch.as_deref(), Some("workspace"));
        }

        #[test]
        fn finds_a_stack_cut_with_git_branch_and_never_checked_out() {
            let tmp = TempDir::new().unwrap();
            let repo = cloned_repo(&tmp);
            let wt = tmp.path().join("wt");
            git(
                &repo,
                &[
                    "worktree",
                    "add",
                    "-q",
                    "-b",
                    "ws-branch",
                    wt.to_str().unwrap(),
                ],
                3,
            );

            commit(&wt, "one.txt", 10);
            git(&wt, &["branch", "stack/01"], 10);
            commit(&wt, "two.txt", 20);
            git(&wt, &["branch", "stack/02"], 20);
            commit(&wt, "three.txt", 30);
            git(&wt, &["branch", "stack/03"], 30);
            commit(&wt, "four.txt", 40);

            git(&repo, &["branch", "neighbour", "main"], 50);
            commit(&repo, "neighbour.txt", 50);

            assert_eq!(
                worktree_owned_branches(&wt, "main"),
                vec!["stack/01", "stack/02", "stack/03", "ws-branch"],
            );
        }

        #[test]
        fn excludes_branches_already_in_the_upstream_default() {
            let tmp = TempDir::new().unwrap();
            let repo = cloned_repo(&tmp);
            git(&repo, &["branch", "old-work", "main"], 3);
            git(&repo, &["checkout", "-q", "-b", "fresh"], 4);
            commit(&repo, "fresh.txt", 5);

            assert_eq!(worktree_owned_branches(&repo, "main"), vec!["fresh"]);
        }

        #[test]
        fn falls_back_to_the_local_default_when_there_is_no_remote() {
            let tmp = TempDir::new().unwrap();
            let repo = tmp.path().join("solo");
            std::fs::create_dir_all(&repo).unwrap();
            git(&repo, &["init", "-q", "--initial-branch=main"], 0);
            identity(&repo);
            commit(&repo, "README.md", 1);
            git(&repo, &["checkout", "-q", "-b", "feature"], 2);
            commit(&repo, "feature.txt", 3);

            assert_eq!(worktree_owned_branches(&repo, "main"), vec!["feature"]);
        }

        #[test]
        fn claims_nothing_when_the_default_branch_cannot_be_found() {
            let tmp = TempDir::new().unwrap();
            let repo = cloned_repo(&tmp);
            git(&repo, &["checkout", "-q", "-b", "feature"], 3);
            commit(&repo, "feature.txt", 4);

            assert!(worktree_owned_branches(&repo, "trunk").is_empty());
        }

        #[test]
        fn a_clean_worktree_owns_nothing() {
            let tmp = TempDir::new().unwrap();
            let repo = cloned_repo(&tmp);
            let wt = tmp.path().join("wt");
            git(
                &repo,
                &["worktree", "add", "-q", "-b", "idle", wt.to_str().unwrap()],
                3,
            );
            assert!(worktree_owned_branches(&wt, "main").is_empty());
        }
    }
}
