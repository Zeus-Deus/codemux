use std::collections::HashMap;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::execution::sanitize_gui_env_std;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
pub enum ProviderKind {
    #[serde(rename = "github")]
    GitHub,
    #[serde(rename = "gitlab")]
    GitLab,
    #[serde(rename = "bitbucket")]
    Bitbucket,
    #[serde(rename = "azure_devops")]
    AzureDevOps,
    #[default]
    #[serde(rename = "unknown")]
    Unknown,
}

impl ProviderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderKind::GitHub => "github",
            ProviderKind::GitLab => "gitlab",
            ProviderKind::Bitbucket => "bitbucket",
            ProviderKind::AzureDevOps => "azure_devops",
            ProviderKind::Unknown => "unknown",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            ProviderKind::GitHub => "GitHub",
            ProviderKind::GitLab => "GitLab",
            ProviderKind::Bitbucket => "Bitbucket",
            ProviderKind::AzureDevOps => "Azure DevOps",
            ProviderKind::Unknown => "an unrecognised host",
        }
    }

    pub fn parse_lenient(value: &str) -> Option<ProviderKind> {
        let normalized: String = value
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .map(|c| c.to_ascii_lowercase())
            .collect();
        match normalized.as_str() {
            "github" | "githubenterprise" | "ghe" => Some(ProviderKind::GitHub),
            "gitlab" => Some(ProviderKind::GitLab),
            "bitbucket" | "bitbucketserver" | "bitbucketcloud" => Some(ProviderKind::Bitbucket),
            "azuredevops" | "azure" | "vsts" | "tfs" => Some(ProviderKind::AzureDevOps),
            "unknown" | "none" => Some(ProviderKind::Unknown),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetectedProvider {
    pub kind: ProviderKind,
    pub host: Option<String>,
    pub base_url: Option<String>,
    pub remote_name: Option<String>,
}

impl DetectedProvider {
    pub fn unknown() -> Self {
        Self {
            kind: ProviderKind::Unknown,
            host: None,
            base_url: None,
            remote_name: None,
        }
    }
}

impl Default for DetectedProvider {
    fn default() -> Self {
        Self::unknown()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Remote {
    pub name: String,
    pub url: String,
}

pub(crate) fn parse_remote_lines(text: &str) -> Vec<Remote> {
    let mut out: Vec<Remote> = Vec::new();
    let mut seen_fetch: Vec<String> = Vec::new();

    for line in text.lines() {
        let mut fields = line.split_whitespace();
        let (Some(name), Some(url)) = (fields.next(), fields.next()) else {
            continue;
        };
        let is_fetch = fields.next().is_some_and(|kind| kind == "(fetch)");

        match out.iter_mut().find(|r| r.name == name) {
            Some(existing) => {
                if is_fetch && !seen_fetch.iter().any(|n| n == name) {
                    existing.url = url.to_string();
                    seen_fetch.push(name.to_string());
                }
            }
            None => {
                out.push(Remote {
                    name: name.to_string(),
                    url: url.to_string(),
                });
                if is_fetch {
                    seen_fetch.push(name.to_string());
                }
            }
        }
    }

    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RemoteEndpoint {
    pub host: String,
    pub base_url: String,
    ssh_alias: bool,
}

pub(crate) fn resolve_remote_endpoint(
    url: &str,
    custom_hosts: &HashMap<String, ProviderKind>,
) -> Option<RemoteEndpoint> {
    resolve_remote_endpoint_with(url, |host| custom_hosts.contains_key(host))
}

pub(crate) fn resolve_remote_endpoint_with(
    url: &str,
    is_mapped: impl FnOnce(&str) -> bool,
) -> Option<RemoteEndpoint> {
    resolve_with(url, is_mapped, ssh_config_hostname)
}

fn resolve_with(
    url: &str,
    is_mapped: impl FnOnce(&str) -> bool,
    ssh_hostname: impl FnOnce(&str) -> Option<String>,
) -> Option<RemoteEndpoint> {
    let mut endpoint = parse_remote_endpoint(url)?;
    if std::mem::take(&mut endpoint.ssh_alias) && !is_mapped(&endpoint.host) {
        if let Some(real) = ssh_hostname(&endpoint.host).filter(|real| *real != endpoint.host) {
            let real = github_canonical_host(&real).map_or(real, str::to_string);
            endpoint.base_url = format!("https://{real}");
            endpoint.host = real;
        }
    }
    Some(endpoint)
}

#[cfg_attr(test, allow(dead_code))]
const SSH_HOSTNAME_TTL: Duration = Duration::from_secs(300);
#[cfg_attr(test, allow(dead_code))]
const SSH_HOSTNAME_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg_attr(test, allow(dead_code))]
static SSH_HOSTNAMES: LazyLock<Mutex<HashMap<String, (Instant, Option<String>)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn ssh_config_hostname(alias: &str) -> Option<String> {
    #[cfg(test)]
    return test_ssh_config::hostname(alias);
    #[cfg(not(test))]
    real_ssh_config_hostname(alias)
}

#[cfg(test)]
pub(crate) mod test_ssh_config {
    use std::cell::RefCell;
    use std::collections::HashMap;

    thread_local! {
        static HOSTNAMES: RefCell<HashMap<String, String>> = RefCell::new(HashMap::new());
    }

    pub(crate) fn set(entries: &[(&str, &str)]) {
        HOSTNAMES.with(|map| {
            *map.borrow_mut() =
                entries.iter().map(|(a, h)| (a.to_string(), h.to_string())).collect();
        });
    }

    pub(super) fn hostname(alias: &str) -> Option<String> {
        HOSTNAMES.with(|map| map.borrow().get(alias).cloned())
    }
}

#[cfg_attr(test, allow(dead_code))]
fn real_ssh_config_hostname(alias: &str) -> Option<String> {
    if alias.starts_with('-')
        || !alias.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        return None;
    }
    if let Some((at, cached)) = SSH_HOSTNAMES.lock().ok()?.get(alias) {
        if at.elapsed() < SSH_HOSTNAME_TTL {
            return cached.clone();
        }
    }
    let mut cmd = std::process::Command::new("ssh");
    cmd.args(["-G", "--", alias]);
    sanitize_gui_env_std(&mut cmd);
    let answer = super::exec::run_timed(cmd, SSH_HOSTNAME_TIMEOUT)
        .ok()
        .filter(|output| output.success)
        .and_then(|output| {
            output.stdout.lines().find_map(|line| {
                let (key, value) = line.split_once(' ')?;
                key.eq_ignore_ascii_case("hostname")
                    .then(|| value.trim().to_ascii_lowercase())
                    .filter(|value| !value.is_empty())
            })
        });
    if let Ok(mut cache) = SSH_HOSTNAMES.lock() {
        cache.insert(alias.to_string(), (Instant::now(), answer.clone()));
    }
    answer
}

/// Split a remote URL into `(host, web origin)`.
///
/// Handles the three forms git accepts for a network remote:
/// `scheme://[user[:pass]@]host[:port]/path`, scp-style
/// `[user@]host:path` (which has no port — a `host:1234/path` reads as a
/// *path* starting with `1234`), and bracketed IPv6 authorities.
/// Filesystem remotes (`/srv/repo.git`, `../sibling`, `file://…`) return
/// `None`: there is no host to classify.
pub(crate) fn parse_remote_endpoint(url: &str) -> Option<RemoteEndpoint> {
    let url = url.trim();
    if url.is_empty() {
        return None;
    }

    let (scheme, authority) = match url.split_once("://") {
        Some((scheme, rest)) => {
            let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
            (scheme.to_ascii_lowercase(), authority.to_string())
        }
        None => {
            // scp-style only when the colon comes before any slash;
            // otherwise this is a local path like `/a/b:c`.
            let (before, _after) = url.split_once(':')?;
            if before.contains('/') || before.is_empty() {
                return None;
            }
            ("ssh".to_string(), before.to_string())
        }
    };

    if scheme == "file" {
        return None;
    }

    let authority = authority
        .rsplit_once('@')
        .map_or(authority.as_str(), |(_, host)| host);
    if authority.is_empty() {
        return None;
    }

    let (host, port) = split_host_port(authority)?;
    if host.is_empty() {
        return None;
    }
    if let Some(canonical) = github_canonical_host(&host) {
        return Some(RemoteEndpoint {
            host: canonical.to_string(),
            base_url: format!("https://{canonical}"),
            ssh_alias: false,
        });
    }
    let ssh_alias = matches!(scheme.as_str(), "ssh" | "git+ssh" | "ssh+git")
        && looks_like_github_ssh_alias(&host);

    let web_scheme = if scheme == "http" { "http" } else { "https" };
    let keep_port = matches!(scheme.as_str(), "http" | "https");
    let base_url = match port.filter(|_| keep_port) {
        Some(port) => format!("{web_scheme}://{host}:{port}"),
        None => format!("{web_scheme}://{host}"),
    };

    Some(RemoteEndpoint {
        host: host.to_ascii_lowercase(),
        base_url,
        ssh_alias,
    })
}

pub(crate) fn github_canonical_host(host: &str) -> Option<&'static str> {
    let host = host.trim();
    let name = match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => name,
        _ => host,
    };
    matches!(
        name.to_ascii_lowercase().as_str(),
        "github.com" | "www.github.com" | "ssh.github.com" | "api.github.com"
    )
    .then_some("github.com")
}

fn looks_like_github_ssh_alias(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let dotless_alias = !host.contains('.') && host.contains("github");
    let suffixed_alias = host
        .strip_prefix("github.com")
        .and_then(|rest| rest.strip_prefix(['-', '_']))
        .is_some_and(|label| !label.is_empty() && !label.contains('.'));
    dotless_alias || suffixed_alias
}

fn split_host_port(authority: &str) -> Option<(String, Option<String>)> {
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = after.strip_prefix(':').map(str::to_string);
        return Some((format!("[{host}]"), port));
    }
    match authority.split_once(':') {
        Some((host, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
            Some((host.to_string(), Some(port.to_string())))
        }
        Some(_) => Some((authority.to_string(), None)),
        None => Some((authority.to_string(), None)),
    }
}

pub(crate) fn classify_host(
    host: &str,
    custom_hosts: &HashMap<String, ProviderKind>,
) -> ProviderKind {
    let host = host.to_ascii_lowercase();

    if let Some(kind) = custom_hosts.get(&host) {
        return *kind;
    }

    match host.as_str() {
        "github.com" | "www.github.com" | "ssh.github.com" | "api.github.com" => {
            return ProviderKind::GitHub
        }
        "gitlab.com" | "www.gitlab.com" | "altssh.gitlab.com" => return ProviderKind::GitLab,
        "bitbucket.org" | "www.bitbucket.org" | "altssh.bitbucket.org" => {
            return ProviderKind::Bitbucket
        }
        "dev.azure.com" | "ssh.dev.azure.com" => return ProviderKind::AzureDevOps,
        _ => {}
    }

    if host.ends_with(".dev.azure.com") || host.ends_with(".visualstudio.com") {
        return ProviderKind::AzureDevOps;
    }
    if host.contains("github") {
        return ProviderKind::GitHub;
    }
    if host.contains("gitlab") {
        return ProviderKind::GitLab;
    }
    if host.contains("bitbucket") {
        return ProviderKind::Bitbucket;
    }

    ProviderKind::Unknown
}

pub(crate) fn upstream_remote_name<'a>(upstream: &str, remotes: &'a [Remote]) -> Option<&'a str> {
    remotes
        .iter()
        .filter(|remote| upstream.starts_with(&format!("{}/", remote.name)))
        .max_by_key(|remote| remote.name.len())
        .map(|remote| remote.name.as_str())
}

/// THE multi-remote policy, stated once so nothing has to re-derive it.
///
/// A classifiable remote always beats an unclassifiable one, because the
/// gate this replaced (`is_github_repo`) matched *any* remote: a checkout
/// whose `origin` is an unrecognised mirror and whose second remote is on
/// github.com used to light up the PR UI, and must keep doing so. Within
/// the classifiable remotes, and again within the unclassifiable ones,
/// the preference is:
///
/// 1. the remote the current branch's upstream tracks — the repository
///    this checkout actually pushes to and reads PRs from, which for a
///    fork workflow is not `origin`;
/// 2. `origin`, the conventional primary;
/// 3. the first remote listed.
///
/// With nothing classifiable at all the tail is `origin`, then the first
/// remote, so `host`/`base_url` are still populated for the UI.
pub(crate) fn select_remote<'a>(
    remotes: &'a [Remote],
    upstream_remote: Option<&str>,
    custom_hosts: &HashMap<String, ProviderKind>,
) -> Option<&'a Remote> {
    let classifiable = |remote: &Remote| {
        resolve_remote_endpoint(&remote.url, custom_hosts)
            .map(|endpoint| classify_host(&endpoint.host, custom_hosts))
            .is_some_and(|kind| kind != ProviderKind::Unknown)
    };

    let upstream = upstream_remote.and_then(|name| remotes.iter().find(|r| r.name == name));
    let origin = remotes.iter().find(|r| r.name == "origin");

    if let Some(remote) = upstream.filter(|r| classifiable(r)) {
        return Some(remote);
    }
    if let Some(remote) = origin.filter(|r| classifiable(r)) {
        return Some(remote);
    }
    if let Some(remote) = remotes.iter().find(|r| classifiable(r)) {
        return Some(remote);
    }
    origin.or_else(|| remotes.first())
}

pub(crate) fn detect_from_remotes(
    remotes: &[Remote],
    upstream_remote: Option<&str>,
    custom_hosts: &HashMap<String, ProviderKind>,
) -> DetectedProvider {
    let Some(remote) = select_remote(remotes, upstream_remote, custom_hosts) else {
        return DetectedProvider::unknown();
    };
    let Some(endpoint) = resolve_remote_endpoint(&remote.url, custom_hosts) else {
        return DetectedProvider {
            kind: ProviderKind::Unknown,
            host: None,
            base_url: None,
            remote_name: Some(remote.name.clone()),
        };
    };
    DetectedProvider {
        kind: classify_host(&endpoint.host, custom_hosts),
        host: Some(endpoint.host),
        base_url: Some(endpoint.base_url),
        remote_name: Some(remote.name.clone()),
    }
}

pub(crate) fn custom_hosts_from_settings() -> HashMap<String, ProviderKind> {
    let Some(settings) = crate::settings_sync::load_cache() else {
        return HashMap::new();
    };
    normalize_custom_hosts(&settings.source_control.custom_hosts)
}

pub(crate) fn normalize_custom_hosts(
    raw: &HashMap<String, String>,
) -> HashMap<String, ProviderKind> {
    raw.iter()
        .filter_map(|(host, kind)| {
            let host = host.trim().trim_end_matches('/').to_ascii_lowercase();
            let host = host.rsplit_once(':').map_or(host.as_str(), |(h, port)| {
                if port.chars().all(|c| c.is_ascii_digit()) && !port.is_empty() {
                    h
                } else {
                    host.as_str()
                }
            });
            if host.is_empty() {
                return None;
            }
            Some((host.to_string(), ProviderKind::parse_lenient(kind)?))
        })
        .collect()
}

const DETECTION_TTL: Duration = Duration::from_secs(60);
/// 5s for an authoritative `Unknown`. The most common way a checkout
/// gains its first remote is a `git remote add origin ...` typed in a
/// terminal pane, which no app-owned mutation hook can see — only the
/// TTL notices it. One poll cycle of reuse still deduplicates the
/// subprocess burst, while a newly added remote lights the provider and
/// PR UI within seconds instead of a minute.
const NEGATIVE_DETECTION_TTL: Duration = Duration::from_secs(5);
const LOCAL_GIT_TIMEOUT: Duration = Duration::from_secs(5);

struct CacheEntry {
    value: DetectedProvider,
    fetched_at: Instant,
}

impl CacheEntry {
    fn is_fresh(&self) -> bool {
        let ttl = if self.value.kind == ProviderKind::Unknown {
            NEGATIVE_DETECTION_TTL
        } else {
            DETECTION_TTL
        };
        self.fetched_at.elapsed() < ttl
    }
}

static DETECTION_CACHE: LazyLock<Mutex<HashMap<String, CacheEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn invalidate_detection_cache(repo_path: Option<&Path>) {
    if let Ok(mut cache) = DETECTION_CACHE.lock() {
        match repo_path {
            Some(path) => {
                cache.remove(&path.display().to_string());
            }
            None => cache.clear(),
        }
    }
}

#[cfg(test)]
fn backdate_detection_cache(repo_path: &Path, age: Duration) {
    if let Ok(mut cache) = DETECTION_CACHE.lock() {
        if let Some(entry) = cache.get_mut(&repo_path.display().to_string()) {
            entry.fetched_at = entry
                .fetched_at
                .checked_sub(age)
                .expect("backdating past process start");
        }
    }
}

pub(crate) fn run_git(repo_path: &Path, args: &[&str]) -> Option<String> {
    run_git_allow_empty(repo_path, args)
        .ok()
        .filter(|output| !output.is_empty())
}

pub(crate) fn run_git_allow_empty(repo_path: &Path, args: &[&str]) -> Result<String, ()> {
    let mut cmd = crate::git::git_command();
    cmd.args(args).current_dir(repo_path);
    sanitize_gui_env_std(&mut cmd);
    let output = super::exec::run_timed(cmd, LOCAL_GIT_TIMEOUT).map_err(|_| ())?;
    if !output.success {
        return Err(());
    }
    Ok(output.stdout.trim().to_string())
}

pub fn detect_provider(repo_path: &Path) -> DetectedProvider {
    try_detect_provider(repo_path).unwrap_or_else(|_| DetectedProvider::unknown())
}

pub fn has_no_remote(repo_path: &Path) -> bool {
    matches!(try_detect_provider(repo_path), Ok(detected) if detected.remote_name.is_none())
}

/// Classify a checkout while retaining the difference between an authoritative
/// `Unknown` and a failed/timed-out git probe.
///
/// Successful negative results are cached only for the short negative TTL:
/// a remote added from a terminal pane bypasses every app-owned invalidation
/// hook, so `Unknown` must expire quickly, while a positive detection keeps
/// the full TTL. App-owned remote/settings mutations still invalidate this
/// cache explicitly, and a transient subprocess failure is never cached and
/// never asks a poller to wipe its last-known provider pill.
pub fn try_detect_provider(repo_path: &Path) -> Result<DetectedProvider, String> {
    let key = repo_path.display().to_string();

    if let Ok(cache) = DETECTION_CACHE.lock() {
        if let Some(entry) = cache.get(&key) {
            if entry.is_fresh() {
                return Ok(entry.value.clone());
            }
        }
    }

    let remote_text = run_git_allow_empty(repo_path, &["remote", "-v"])
        .map_err(|_| "git remote detection failed or timed out".to_string())?;
    let remotes = parse_remote_lines(&remote_text);

    let upstream = if remotes.len() > 1 {
        run_git(repo_path, &["rev-parse", "--abbrev-ref", "@{upstream}"])
    } else {
        None
    };
    let upstream_remote =
        upstream.as_deref().and_then(|u| upstream_remote_name(u, &remotes));

    let detected = detect_from_remotes(&remotes, upstream_remote, &custom_hosts_from_settings());

    if let Ok(mut cache) = DETECTION_CACHE.lock() {
        cache.retain(|_, entry| entry.is_fresh());
        cache.insert(
            key,
            CacheEntry {
                value: detected.clone(),
                fetched_at: Instant::now(),
            },
        );
    }
    Ok(detected)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn remote(name: &str, url: &str) -> Remote {
        Remote {
            name: name.to_string(),
            url: url.to_string(),
        }
    }

    fn no_custom() -> HashMap<String, ProviderKind> {
        HashMap::new()
    }

    #[test]
    fn kind_serializes_as_flat_snake_case() {
        let cases = [
            (ProviderKind::GitHub, "\"github\""),
            (ProviderKind::GitLab, "\"gitlab\""),
            (ProviderKind::Bitbucket, "\"bitbucket\""),
            (ProviderKind::AzureDevOps, "\"azure_devops\""),
            (ProviderKind::Unknown, "\"unknown\""),
        ];
        for (kind, wire) in cases {
            assert_eq!(serde_json::to_string(&kind).unwrap(), wire);
            assert_eq!(kind.as_str(), wire.trim_matches('"'));
            let back: ProviderKind = serde_json::from_str(wire).unwrap();
            assert_eq!(back, kind);
        }
    }

    #[test]
    fn parse_lenient_accepts_settings_spellings() {
        assert_eq!(
            ProviderKind::parse_lenient("Azure-DevOps"),
            Some(ProviderKind::AzureDevOps)
        );
        assert_eq!(
            ProviderKind::parse_lenient("  GITLAB "),
            Some(ProviderKind::GitLab)
        );
        assert_eq!(ProviderKind::parse_lenient("gitea"), None);
        assert_eq!(ProviderKind::parse_lenient(""), None);
    }

    #[test]
    fn parses_ssh_https_and_scp_forms_to_the_same_host() {
        for url in [
            "git@github.com:acme/app.git",
            "ssh://git@github.com/acme/app.git",
            "https://github.com/acme/app.git",
            "https://github.com/acme/app",
        ] {
            let endpoint = parse_remote_endpoint(url).unwrap_or_else(|| panic!("{url}"));
            assert_eq!(endpoint.host, "github.com", "{url}");
        }
    }

    #[test]
    fn github_ssh_aliases_resolve_to_github_com() {
        test_ssh_config::set(&[
            ("github-work", "github.com"),
            ("github.com-work", "github.com"),
            ("github-personal", "ssh.github.com"),
        ]);
        for url in [
            "git@github-work:a/b.git",
            "git@github.com-work:a/b.git",
            "ssh://git@github-personal/a/b.git",
            "https://github.com/a/b",
        ] {
            let endpoint =
                resolve_remote_endpoint(url, &no_custom()).unwrap_or_else(|| panic!("{url}"));
            assert_eq!(endpoint.host, "github.com", "{url}");
            assert_eq!(endpoint.base_url, "https://github.com", "{url}");
        }
        for host in ["github.mycorp.com", "github.company.com", "github.com-work.corp.example"] {
            let url = format!("git@{host}:a/b.git");
            let endpoint = resolve_remote_endpoint(&url, &no_custom()).unwrap();
            assert_eq!(endpoint.host, host);
            assert_eq!(endpoint.base_url, format!("https://{host}"));
        }
        assert_eq!(
            resolve_remote_endpoint("https://github-work/a/b", &no_custom()).unwrap().host,
            "github-work"
        );
    }

    #[test]
    fn a_dotless_host_keeps_its_name_unless_ssh_config_redirects_it() {
        test_ssh_config::set(&[("github-corp", "github.corp.example")]);
        for host in ["github", "github-enterprise"] {
            let endpoint =
                resolve_remote_endpoint(&format!("git@{host}:a/b.git"), &no_custom()).unwrap();
            assert_eq!(endpoint.host, host);
            assert_eq!(endpoint.base_url, format!("https://{host}"));
        }
        let endpoint = resolve_remote_endpoint("git@github-corp:a/b.git", &no_custom()).unwrap();
        assert_eq!(endpoint.host, "github.corp.example");
        assert_eq!(endpoint.base_url, "https://github.corp.example");
    }

    #[test]
    fn an_explicit_mapping_for_an_alias_wins_over_alias_inference() {
        test_ssh_config::set(&[("github-work", "github.com")]);
        let custom = HashMap::from([("github-work".to_string(), ProviderKind::GitLab)]);
        let endpoint = resolve_remote_endpoint("git@github-work:a/b.git", &custom).unwrap();
        assert_eq!(endpoint.host, "github-work");
        let remotes = vec![remote("origin", "git@github-work:a/b.git")];
        let detected = detect_from_remotes(&remotes, None, &custom);
        assert_eq!(detected.kind, ProviderKind::GitLab);
        assert_eq!(detected.host.as_deref(), Some("github-work"));

        let unmapped = detect_from_remotes(&remotes, None, &no_custom());
        assert_eq!(unmapped.kind, ProviderKind::GitHub);
        assert_eq!(unmapped.host.as_deref(), Some("github.com"));
    }

    #[test]
    fn github_service_hosts_are_github_com_and_lookalikes_are_not() {
        for url in [
            "ssh://git@ssh.github.com:443/a/b.git",
            "git@ssh.github.com:a/b.git",
            "https://www.github.com/a/b.git",
            "https://WWW.GITHUB.COM:443/a/b",
            "https://api.github.com/repos/a/b",
            "https://github.com:443/a/b",
        ] {
            let endpoint = parse_remote_endpoint(url).unwrap_or_else(|| panic!("{url}"));
            assert_eq!(endpoint.host, "github.com", "{url}");
            assert_eq!(endpoint.base_url, "https://github.com", "{url}");
        }
        for host in [
            "github.com",
            "www.github.com",
            "SSH.GitHub.com:443",
            "api.github.com",
        ] {
            assert_eq!(github_canonical_host(host), Some("github.com"), "{host}");
        }
        for host in [
            "github.com.evil.io",
            "www.github.com.evil.io",
            "ssh.github.com.evil.io",
            "evilgithub.com",
            "evil.github.com",
            "github.co",
            "github.com:",
            "github.com:x",
            "",
        ] {
            assert_eq!(github_canonical_host(host), None, "{host:?}");
        }
        let endpoint = parse_remote_endpoint("https://github.com.evil.io/a/b").unwrap();
        assert_eq!(endpoint.host, "github.com.evil.io");
        test_ssh_config::set(&[("github-alt", "www.github.com")]);
        let endpoint = resolve_remote_endpoint("git@github-alt:a/b.git", &no_custom()).unwrap();
        assert_eq!(endpoint.host, "github.com");
    }

    #[test]
    fn endpoint_host_and_web_origin_per_url_form() {
        for (url, host, base_url) in [
            ("https://gitlab.example.com:8443/g/p.git", "gitlab.example.com", "https://gitlab.example.com:8443"),
            ("http://gitlab.example.com:8080/g/p.git", "gitlab.example.com", "http://gitlab.example.com:8080"),
            ("ssh://git@gitlab.example.com:2222/g/p.git", "gitlab.example.com", "https://gitlab.example.com"),
            ("git@gitlab.example.com:1234/group/proj.git", "gitlab.example.com", "https://gitlab.example.com"),
            ("https://user:ghp_secret@github.com/acme/app.git", "github.com", "https://github.com"),
            ("https://GitHub.COM/Acme/App.git", "github.com", "https://github.com"),
            ("https://[2001:db8::1]:8443/g/p.git", "[2001:db8::1]", "https://[2001:db8::1]:8443"),
        ] {
            let endpoint = parse_remote_endpoint(url).unwrap_or_else(|| panic!("{url}"));
            assert_eq!((endpoint.host.as_str(), endpoint.base_url.as_str()), (host, base_url), "{url}");
        }
        assert_eq!(
            classify_host("gitlab.example.com", &no_custom()),
            ProviderKind::GitLab,
            "the port must not defeat classification"
        );
    }

    #[test]
    fn filesystem_remotes_have_no_host() {
        for url in [
            "/srv/git/repo.git",
            "../sibling",
            "./repo",
            "file:///srv/git/repo.git",
            "",
        ] {
            assert_eq!(parse_remote_endpoint(url), None, "{url}");
        }
    }

    #[test]
    fn remote_list_dedupes_rows_and_prefers_the_fetch_url() {
        let text = "\
origin\tgit@github.com:acme/app.git (fetch)
origin\tgit@github.com:fork/app.git (push)
upstream\thttps://gitlab.com/g/p.git (fetch)
upstream\thttps://gitlab.com/g/p.git (push)
";
        let remotes = parse_remote_lines(text);
        assert_eq!(remotes.len(), 2);
        assert_eq!(remotes[0].name, "origin");
        assert_eq!(remotes[0].url, "git@github.com:acme/app.git");
        assert_eq!(remotes[1].name, "upstream");
    }

    #[test]
    fn remote_list_ignores_malformed_rows() {
        assert!(parse_remote_lines("").is_empty());
        assert!(parse_remote_lines("origin\n\n   \n").is_empty());
    }

    #[test]
    fn hosts_classify_by_name() {
        let cases = [
            ("github.com", ProviderKind::GitHub),
            ("gitlab.com", ProviderKind::GitLab),
            ("bitbucket.org", ProviderKind::Bitbucket),
            ("dev.azure.com", ProviderKind::AzureDevOps),
            ("ssh.dev.azure.com", ProviderKind::AzureDevOps),
            ("acme.visualstudio.com", ProviderKind::AzureDevOps),
            ("gitlab.acme.com", ProviderKind::GitLab),
            ("github.acme.com", ProviderKind::GitHub),
            ("bitbucket.acme.com", ProviderKind::Bitbucket),
            ("github.acme.internal", ProviderKind::GitHub),
            ("gitlab.acme.internal", ProviderKind::GitLab),
            ("git.acme.internal", ProviderKind::Unknown),
            ("codeberg.org", ProviderKind::Unknown),
            ("example.com", ProviderKind::Unknown),
            ("localhost", ProviderKind::Unknown),
        ];
        for (host, expected) in cases {
            assert_eq!(classify_host(host, &no_custom()), expected, "{host}");
        }
    }

    #[test]
    fn a_host_name_appearing_in_the_path_cannot_classify() {
        let remotes = vec![remote("origin", "https://mirror.acme.com/github.com/acme/app.git")];
        let detected = detect_from_remotes(&remotes, None, &no_custom());
        assert_eq!(detected.host.as_deref(), Some("mirror.acme.com"));
        assert_eq!(detected.kind, ProviderKind::Unknown);
    }

    #[test]
    fn a_remote_named_after_a_product_does_not_classify_it() {
        let remotes = vec![remote("github-old", "git@gitlab.com:user/repo.git")];
        let detected = detect_from_remotes(&remotes, None, &no_custom());
        assert_eq!(detected.kind, ProviderKind::GitLab);
    }

    #[test]
    fn custom_host_mapping_overrides_the_heuristics() {
        let mut custom = HashMap::new();
        custom.insert("git.acme.internal".to_string(), ProviderKind::GitLab);
        custom.insert("gitlab-mirror.acme.com".to_string(), ProviderKind::GitHub);

        assert_eq!(
            classify_host("git.acme.internal", &custom),
            ProviderKind::GitLab
        );
        assert_eq!(
            classify_host("GIT.ACME.INTERNAL", &custom),
            ProviderKind::GitLab,
            "lookup is case-insensitive"
        );
        assert_eq!(
            classify_host("gitlab-mirror.acme.com", &custom),
            ProviderKind::GitHub,
            "an explicit mapping beats the substring heuristic"
        );
    }

    #[test]
    fn settings_custom_hosts_are_normalised_and_bad_entries_dropped() {
        let raw = HashMap::from([
            ("GitLab.Example.com:8443".to_string(), "gitlab".to_string()),
            ("git.acme.internal".to_string(), "Azure DevOps".to_string()),
            ("bad.example.com".to_string(), "gitea".to_string()),
            ("  ".to_string(), "github".to_string()),
        ]);
        let normalized = normalize_custom_hosts(&raw);
        assert_eq!(
            normalized.get("gitlab.example.com"),
            Some(&ProviderKind::GitLab),
            "the port is dropped so it matches a parsed hostname"
        );
        assert_eq!(
            normalized.get("git.acme.internal"),
            Some(&ProviderKind::AzureDevOps)
        );
        assert!(!normalized.contains_key("bad.example.com"));
        assert_eq!(normalized.len(), 2);
    }

    #[test]
    fn upstream_tracked_remote_wins_over_origin() {
        let remotes = vec![
            remote("origin", "git@github.com:acme/app.git"),
            remote("fork", "git@gitlab.com:me/app.git"),
        ];
        let upstream = upstream_remote_name("fork/feature", &remotes);
        assert_eq!(upstream, Some("fork"));
        let detected = detect_from_remotes(&remotes, upstream, &no_custom());
        assert_eq!(detected.kind, ProviderKind::GitLab);
        assert_eq!(detected.remote_name.as_deref(), Some("fork"));
    }

    #[test]
    fn upstream_name_resolution_prefers_the_longest_matching_remote() {
        let remotes = vec![
            remote("fork", "git@github.com:me/app.git"),
            remote("fork/mirror", "git@gitlab.com:me/app.git"),
        ];
        assert_eq!(
            upstream_remote_name("fork/mirror/main", &remotes),
            Some("fork/mirror"),
        );
        assert_eq!(upstream_remote_name("fork/main", &remotes), Some("fork"));
        assert_eq!(upstream_remote_name("other/main", &remotes), None);
    }

    #[test]
    fn remote_preference_picks_the_primary_classifiable_remote() {
        let github = "git@github.com:acme/app.git";
        let gitlab = "git@gitlab.com:acme/app.git";
        let internal = "git@git.acme.internal:acme/app.git";
        let cases: &[(&[(&str, &str)], Option<&str>, &str, ProviderKind)] = &[
            // Without a tracked upstream, origin is the conventional primary.
            (&[("mirror", gitlab), ("origin", github)], None, "origin", ProviderKind::GitHub),
            (&[("origin", github)], Some("deleted-remote"), "origin", ProviderKind::GitHub),
            (&[("origin", internal), ("hub", github)], None, "hub", ProviderKind::GitHub),
            (&[("backup", internal), ("hub", github)], None, "hub", ProviderKind::GitHub),
            (&[("origin", gitlab), ("hub", github)], None, "origin", ProviderKind::GitLab),
            // An unclassifiable upstream does not veto a classifiable origin.
            (&[("origin", github), ("fork", internal)], Some("fork"), "origin", ProviderKind::GitHub),
        ];
        for (remotes, upstream, expected_name, expected_kind) in cases {
            let remotes: Vec<_> = remotes.iter().map(|(name, url)| remote(name, url)).collect();
            let detected = detect_from_remotes(&remotes, *upstream, &no_custom());
            assert_eq!(detected.remote_name.as_deref(), Some(*expected_name), "{remotes:?} {upstream:?}");
            assert_eq!(detected.kind, *expected_kind, "{remotes:?} {upstream:?}");
        }

        let remotes = vec![
            remote("backup", internal),
            remote("other", "git@code.acme.internal:acme/app.git"),
        ];
        let detected = detect_from_remotes(&remotes, None, &no_custom());
        assert_eq!(detected.kind, ProviderKind::Unknown);
        assert_eq!(detected.remote_name.as_deref(), Some("backup"));
        assert_eq!(detected.host.as_deref(), Some("git.acme.internal"));
    }

    #[test]
    fn no_remotes_detects_as_unknown_with_nothing_populated() {
        let detected = detect_from_remotes(&[], None, &no_custom());
        assert_eq!(detected, DetectedProvider::unknown());
    }

    #[test]
    fn filesystem_remote_reports_the_remote_but_no_host() {
        let remotes = vec![remote("origin", "/srv/git/app.git")];
        let detected = detect_from_remotes(&remotes, None, &no_custom());
        assert_eq!(detected.kind, ProviderKind::Unknown);
        assert_eq!(detected.host, None);
        assert_eq!(detected.base_url, None);
        assert_eq!(detected.remote_name.as_deref(), Some("origin"));
    }

    #[test]
    fn custom_host_mapping_drives_end_to_end_detection() {
        let remotes = vec![remote("origin", "https://git.acme.internal:8443/g/p.git")];
        let custom = HashMap::from([(
            "git.acme.internal".to_string(),
            ProviderKind::GitLab,
        )]);
        let detected = detect_from_remotes(&remotes, None, &custom);
        assert_eq!(detected.kind, ProviderKind::GitLab);
        assert_eq!(detected.base_url.as_deref(), Some("https://git.acme.internal:8443"));
    }

    #[test]
    fn detection_never_leaks_credentials_into_its_output() {
        let remotes = vec![remote(
            "origin",
            "https://oauth2:glpat-supersecret@gitlab.example.com:8443/g/p.git",
        )];
        let detected = detect_from_remotes(&remotes, None, &no_custom());
        let rendered = format!("{detected:?}");
        assert!(!rendered.contains("glpat-supersecret"), "{rendered}");
        assert!(!rendered.contains("oauth2"), "{rendered}");
        assert_eq!(detected.kind, ProviderKind::GitLab);
        assert_eq!(
            detected.base_url.as_deref(),
            Some("https://gitlab.example.com:8443")
        );
    }

    fn git(dir: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git");
        assert!(
            status.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&status.stderr)
        );
    }

    #[test]
    fn detects_a_real_checkout_from_its_remote() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path();
        git(repo, &["init"]);
        git(
            repo,
            &["remote", "add", "origin", "git@github.com:acme/app.git"],
        );

        let detected = detect_provider(repo);
        assert_eq!(detected.kind, ProviderKind::GitHub);
        assert_eq!(detected.host.as_deref(), Some("github.com"));
        assert_eq!(detected.base_url.as_deref(), Some("https://github.com"));
        assert_eq!(detected.remote_name.as_deref(), Some("origin"));

        invalidate_detection_cache(Some(repo));
    }

    #[test]
    fn failures_are_never_cached_but_successes_are() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path().join("not-a-repo-yet");
        std::fs::create_dir_all(&repo).unwrap();

        assert_eq!(detect_provider(&repo), DetectedProvider::unknown());

        git(&repo, &["init"]);
        git(
            &repo,
            &["remote", "add", "origin", "git@gitlab.com:g/p.git"],
        );
        assert_eq!(
            detect_provider(&repo).kind,
            ProviderKind::GitLab,
            "the failed probe must not have been cached"
        );

        git(&repo, &["remote", "set-url", "origin", "git@github.com:a/b.git"]);
        assert_eq!(detect_provider(&repo).kind, ProviderKind::GitLab);
        invalidate_detection_cache(Some(&repo));
        assert_eq!(detect_provider(&repo).kind, ProviderKind::GitHub);

        invalidate_detection_cache(Some(&repo));
    }

    #[test]
    fn only_a_repository_without_remotes_has_no_remote() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path();
        assert!(!has_no_remote(repo), "a folder git can't read is not local-only");
        invalidate_detection_cache(Some(repo));

        git(repo, &["init"]);
        assert!(has_no_remote(repo));

        git(
            repo,
            &["remote", "add", "origin", "git@git.acme.internal:acme/app.git"],
        );
        invalidate_detection_cache(Some(repo));
        assert!(!has_no_remote(repo), "an unrecognised host still has a remote");
        invalidate_detection_cache(Some(repo));
    }

    #[test]
    fn an_unknown_classification_is_cached_briefly_and_invalidatable() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path();
        git(repo, &["init"]);
        git(
            repo,
            &["remote", "add", "origin", "git@git.acme.internal:acme/app.git"],
        );
        assert_eq!(detect_provider(repo).kind, ProviderKind::Unknown);

        git(
            repo,
            &["remote", "set-url", "origin", "git@github.com:acme/app.git"],
        );
        assert_eq!(
            detect_provider(repo).kind,
            ProviderKind::Unknown,
            "the successful negative probe must be cached within its short TTL"
        );

        invalidate_detection_cache(Some(repo));
        assert_eq!(detect_provider(repo).kind, ProviderKind::GitHub);
        invalidate_detection_cache(Some(repo));
    }

    #[test]
    fn unknown_expires_on_the_short_ttl_while_positive_holds_for_the_long_one() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path();
        git(repo, &["init"]);
        assert_eq!(detect_provider(repo).kind, ProviderKind::Unknown);

        git(
            repo,
            &["remote", "add", "origin", "git@github.com:acme/app.git"],
        );
        assert_eq!(
            detect_provider(repo).kind,
            ProviderKind::Unknown,
            "inside the short TTL the negative entry is still served"
        );

        backdate_detection_cache(repo, NEGATIVE_DETECTION_TTL);
        assert_eq!(
            detect_provider(repo).kind,
            ProviderKind::GitHub,
            "past the short TTL the new remote must be re-detected"
        );

        git(repo, &["remote", "set-url", "origin", "git@gitlab.com:g/p.git"]);
        backdate_detection_cache(repo, DETECTION_TTL / 2);
        assert_eq!(
            detect_provider(repo).kind,
            ProviderKind::GitHub,
            "a positive detection is served from cache within its 60s TTL"
        );

        backdate_detection_cache(repo, DETECTION_TTL / 2);
        assert_eq!(detect_provider(repo).kind, ProviderKind::GitLab);

        invalidate_detection_cache(Some(repo));
    }

    #[test]
    fn a_repo_with_no_remotes_detects_as_unknown() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path();
        git(repo, &["init"]);

        let detected = detect_provider(repo);
        assert_eq!(detected, DetectedProvider::unknown());

        invalidate_detection_cache(Some(repo));
    }
}
