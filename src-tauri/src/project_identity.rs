//! Stable, deterministic project identity shared across the desktop,
//! the headless daemon, and the cross-device sync layer.
//!
//! Codemux derives a project's identity *deterministically* instead of
//! minting a random UUID and replicating it (the Superset approach,
//! which needs a replicated projects table + a reconcile step). Every
//! checkout of the same repo — on any host or device — computes the
//! same `project_uid` with zero coordination:
//!
//! ```text
//! canonical_key = canonical_remote(repo) ?? absolute(project_root)
//! project_uid   = UUIDv5(CODEMUX_PROJECT_NAMESPACE, canonical_key)
//! ```
//!
//! So two devices that independently clone `github.com/acme/app` group
//! its workspaces together without ever talking to each other, and a
//! workspace an agent creates on a remote host lands under the same
//! project as its siblings. Local-only repos (no git remote) fall back
//! to their absolute path, giving a device-stable identity that can't
//! converge cross-device until a remote is added — the same trade-off
//! Superset makes for `repoCloneUrl = null` projects.

use std::path::Path;
use uuid::Uuid;

const CODEMUX_PROJECT_NAMESPACE: Uuid = Uuid::from_bytes([
    0xc0, 0xde, 0x34, 0x17, 0x00, 0x00, 0x40, 0x00, 0x80, 0x00, 0x00, 0x00, 0xc0, 0xde, 0xc0,
    0xde,
]);

/// Canonicalise a git remote URL to a stable, comparable key so the
/// same repo addressed via ssh / https / scp-style all collapse to one
/// value. Returns `host/owner/repo` lowercased, with any scheme,
/// `user@`, trailing `.git`, and trailing slash stripped.
///
/// Examples (all → `github.com/acme/app`):
/// - `git@github.com:acme/app.git`
/// - `ssh://git@github.com/acme/app.git`
/// - `https://github.com/acme/app`
/// - `https://user:token@github.com/Acme/App/`
///
/// Returns `None` for an empty / unparseable remote.
pub fn canonical_remote(remote: &str) -> Option<String> {
    remote_host_path(remote).map(|s| s.to_lowercase())
}

pub fn remote_host_path(remote: &str) -> Option<String> {
    let s = remote.trim();
    if s.is_empty() {
        return None;
    }

    let s = if let Some(rest) = s.strip_prefix("git@") {
        match rest.split_once(':') {
            Some((host, path)) => format!("{host}/{path}"),
            None => rest.to_string(),
        }
    } else {
        s.to_string()
    };

    let s = match s.split_once("://") {
        Some((_scheme, rest)) => rest.to_string(),
        None => s,
    };

    let s = match s.split_once('@') {
        Some((authority, rest)) if !authority.contains('/') => rest.to_string(),
        _ => s,
    };

    let s = s.trim_end_matches('/');
    let s = s.strip_suffix(".git").unwrap_or(s);
    let s = s.trim_end_matches('/');

    if s.is_empty() {
        return None;
    }
    Some(s.to_string())
}

/// Strip credentials from a git remote URL so it is safe to store, sync,
/// or display, while staying usable as a clone URL.
///
/// - `http(s)://` drops the whole `user[:pass]@` userinfo plus any query
///   and fragment (tokens such as `oauth2:glpat-…@` or `?private_token=`).
/// - Other `scheme://` URLs (e.g. `ssh://`) keep the user — the SSH
///   login name is not a secret — but drop any `:password`.
/// - scp-style `git@host:owner/repo` has no password slot and is
///   returned unchanged.
pub fn redact_remote_url(remote: &str) -> String {
    let s = remote.trim();
    let Some((scheme, rest)) = s.split_once("://") else {
        return s.to_string();
    };
    let is_http = scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https");
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(authority_end);
    let authority = match authority.rsplit_once('@') {
        Some((_, host)) if is_http => host.to_string(),
        Some((userinfo, host)) => {
            let user = userinfo.split_once(':').map_or(userinfo, |(user, _)| user);
            format!("{user}@{host}")
        }
        None => authority.to_string(),
    };
    let tail = if is_http {
        tail.split(['?', '#']).next().unwrap_or("")
    } else {
        tail
    };
    format!("{scheme}://{authority}{tail}")
}

pub fn project_uid(canonical_key: &str) -> String {
    Uuid::new_v5(&CODEMUX_PROJECT_NAMESPACE, canonical_key.as_bytes()).to_string()
}

pub fn project_uid_for(remote: Option<&str>, project_root: &str) -> String {
    let key = remote
        .and_then(canonical_remote)
        .unwrap_or_else(|| project_root.trim_end_matches('/').to_lowercase());
    project_uid(&key)
}

/// Best-effort canonical git remote for a directory: runs
/// `git -C <dir> config --get remote.origin.url` and canonicalises the
/// result. Returns `None` if the dir isn't a repo, has no origin, or
/// git is unavailable. Keeps the pure functions above pure — this is
/// the one impure helper, used by create paths to derive identity.
pub fn git_canonical_remote(dir: &Path) -> Option<String> {
    // Cheap gate before spawning a subprocess: a dir with no `.git`
    // (the common case for not-yet-materialised or test paths) can't
    // have a remote. Spawning `git` only to have it fail is needless
    // overhead — and on Windows, where process spawns are slow, doing
    // it for every create call pushes the test suite over CI's time
    // budget. `.exists()` covers both a `.git` dir (main checkout) and
    // a `.git` file (worktree).
    if !dir.join(".git").exists() {
        return None;
    }
    let out = crate::git::git_command()
        .arg("-C")
        .arg(dir)
        .args(["config", "--get", "remote.origin.url"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let url = String::from_utf8_lossy(&out.stdout);
    canonical_remote(url.trim())
}

pub fn derive_kind(path: &Path) -> &'static str {
    let git = path.join(".git");
    if git.is_file() {
        "worktree"
    } else {
        "main"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn canonical_remote_collapses_ssh_https_scp_to_one_key() {
        let expected = Some("github.com/acme/app".to_string());
        assert_eq!(canonical_remote("git@github.com:acme/app.git"), expected);
        assert_eq!(
            canonical_remote("ssh://git@github.com/acme/app.git"),
            expected
        );
        assert_eq!(canonical_remote("https://github.com/acme/app"), expected);
        assert_eq!(canonical_remote("https://github.com/acme/app.git"), expected);
        assert_eq!(canonical_remote("https://github.com/acme/app/"), expected);
        assert_eq!(
            canonical_remote("https://user:token@github.com/Acme/App/"),
            expected,
            "scheme, userinfo, case, trailing slash all normalised"
        );
    }

    #[test]
    fn canonical_remote_handles_non_github_and_empty() {
        assert_eq!(
            canonical_remote("git@gitlab.com:group/sub/proj.git"),
            Some("gitlab.com/group/sub/proj".to_string())
        );
        assert_eq!(canonical_remote(""), None);
        assert_eq!(canonical_remote("   "), None);
    }

    #[test]
    fn redact_remote_url_strips_http_credentials_query_and_fragment() {
        assert_eq!(
            redact_remote_url("https://oauth2:glpat-SECRET@gitlab.com/group/proj.git"),
            "https://gitlab.com/group/proj.git"
        );
        assert_eq!(
            redact_remote_url("https://x-access-token:ghs_SECRET@github.com/acme/app"),
            "https://github.com/acme/app"
        );
        assert_eq!(
            redact_remote_url("http://user@git.example.com:8080/a/b.git?private_token=SECRET#frag"),
            "http://git.example.com:8080/a/b.git"
        );
        assert_eq!(
            redact_remote_url("HTTPS://tok@host.example?token=SECRET"),
            "HTTPS://host.example"
        );
        assert_eq!(
            redact_remote_url("  https://github.com/acme/app.git\n"),
            "https://github.com/acme/app.git"
        );
    }

    #[test]
    fn redact_remote_url_keeps_ssh_user_but_drops_password() {
        assert_eq!(
            redact_remote_url("ssh://git@github.com/acme/app.git"),
            "ssh://git@github.com/acme/app.git"
        );
        assert_eq!(
            redact_remote_url("ssh://deploy:SECRET@git.example.com:2222/a/b.git"),
            "ssh://deploy@git.example.com:2222/a/b.git"
        );
        assert_eq!(
            redact_remote_url("git@github.com:acme/app.git"),
            "git@github.com:acme/app.git"
        );
        assert_eq!(redact_remote_url("/srv/git/app.git"), "/srv/git/app.git");
    }

    #[test]
    fn remote_host_path_keeps_original_case() {
        assert_eq!(
            remote_host_path("git@github.com:Acme/App.git").as_deref(),
            Some("github.com/Acme/App")
        );
        assert_eq!(
            remote_host_path("https://user:token@GitHub.com/Acme/App/").as_deref(),
            Some("GitHub.com/Acme/App")
        );
        assert_eq!(remote_host_path(""), None);
    }

    #[test]
    fn project_uid_is_deterministic_and_remote_wins_over_path() {
        let a = project_uid_for(Some("git@github.com:acme/app.git"), "/home/alice/app");
        let b = project_uid_for(
            Some("https://github.com/acme/app"),
            "/Users/bob/projects/app",
        );
        assert_eq!(a, b, "deterministic convergence across devices");
        assert!(Uuid::parse_str(&a).is_ok());
    }

    #[test]
    fn project_uid_falls_back_to_path_without_remote() {
        let a = project_uid_for(None, "/home/alice/local-only");
        let b = project_uid_for(None, "/home/alice/local-only");
        let c = project_uid_for(None, "/home/alice/other");
        assert_eq!(a, b, "stable for the same path");
        assert_ne!(a, c, "distinct paths → distinct projects");
    }

    #[test]
    fn worktree_and_main_grouping_share_uid_via_remote() {
        let remote = Some("git@github.com:acme/app.git");
        let main_uid = project_uid_for(remote, "/home/alice/app");
        let wt_uid = project_uid_for(remote, "/home/alice/.codemux/worktrees/app/feature");
        assert_eq!(main_uid, wt_uid);
    }

    #[test]
    fn derive_kind_main_for_real_repo_worktree_for_git_file() {
        let dir = TempDir::new().unwrap();

        let main = dir.path().join("repo");
        fs::create_dir_all(main.join(".git")).unwrap();
        assert_eq!(derive_kind(&main), "main");

        let wt = dir.path().join("wt");
        fs::create_dir_all(&wt).unwrap();
        fs::write(wt.join(".git"), "gitdir: /repo/.git/worktrees/wt\n").unwrap();
        assert_eq!(derive_kind(&wt), "worktree");

        let bare = dir.path().join("plain");
        fs::create_dir_all(&bare).unwrap();
        assert_eq!(derive_kind(&bare), "main");
    }
}
