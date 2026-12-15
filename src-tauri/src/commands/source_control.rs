use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::execution::sanitize_gui_env_std;
use crate::git_provider::exec::run_timed;
use crate::git_provider::{
    self, Capabilities, DetectedProvider, GitLabProvider, OperationCapabilities, ProviderKind,
    SourceControlProvider,
};
use crate::github::GhStatus;

const VERSION_TIMEOUT: Duration = Duration::from_secs(4);

const MAX_VERSION_LEN: usize = 120;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderDiagnostic {
    pub kind: String,
    pub supported: bool,
    pub cli_installed: bool,
    pub cli_version: Option<String>,
    pub authenticated: bool,
    pub account: Option<String>,
    pub detail: Option<String>,
    pub capabilities: Capabilities,
}

impl ProviderDiagnostic {
    fn unsupported(kind: ProviderKind) -> Self {
        Self {
            kind: kind.as_str().to_string(),
            supported: false,
            cli_installed: false,
            cli_version: None,
            authenticated: false,
            account: None,
            detail: Some(format!(
                "Codemux has no {} integration yet.",
                kind.display_name()
            )),
            capabilities: Capabilities::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderAuthStatus {
    pub kind: String,
    pub supported: bool,
    pub installed: bool,
    pub authenticated: bool,
    pub username: Option<String>,
    pub operations: OperationCapabilities,
    pub has_remote: bool,
}

impl ProviderAuthStatus {
    fn unavailable() -> Self {
        Self {
            kind: ProviderKind::Unknown.as_str().to_string(),
            supported: false,
            installed: false,
            authenticated: false,
            username: None,
            operations: OperationCapabilities::default(),
            has_remote: true,
        }
    }
}

#[tauri::command]
pub async fn discover_source_control() -> Vec<ProviderDiagnostic> {
    let (github, gitlab) = tokio::join!(
        tokio::task::spawn_blocking(probe_github),
        tokio::task::spawn_blocking(probe_gitlab),
    );

    vec![
        github.unwrap_or_else(|_| ProviderDiagnostic::unsupported(ProviderKind::GitHub)),
        gitlab.unwrap_or_else(|_| ProviderDiagnostic::unsupported(ProviderKind::GitLab)),
        ProviderDiagnostic::unsupported(ProviderKind::Bitbucket),
        ProviderDiagnostic::unsupported(ProviderKind::AzureDevOps),
    ]
}

fn probe_github() -> ProviderDiagnostic {
    probe(
        ProviderKind::GitHub,
        "gh",
        git_provider::github_provider().as_ref(),
    )
}

fn probe_gitlab() -> ProviderDiagnostic {
    probe(
        ProviderKind::GitLab,
        "glab",
        &GitLabProvider::from_detection(&DetectedProvider::unknown()),
    )
}

#[cfg(test)]
fn discover_blocking() -> Vec<ProviderDiagnostic> {
    vec![
        probe_github(),
        probe_gitlab(),
        ProviderDiagnostic::unsupported(ProviderKind::Bitbucket),
        ProviderDiagnostic::unsupported(ProviderKind::AzureDevOps),
    ]
}

fn probe(
    kind: ProviderKind,
    cli: &str,
    provider: &dyn SourceControlProvider,
) -> ProviderDiagnostic {
    let status = provider.auth_status();
    if matches!(status, GhStatus::NotInstalled) {
        return ProviderDiagnostic {
            kind: kind.as_str().to_string(),
            supported: provider.is_implemented(),
            cli_installed: false,
            cli_version: None,
            authenticated: false,
            account: None,
            detail: Some(format!(
                "`{cli}` was not found on PATH, so Codemux cannot talk to {}.",
                kind.display_name()
            )),
            capabilities: provider.capabilities(),
        };
    }

    let (authenticated, account, detail) = match status {
        GhStatus::Authenticated { username } => {
            let account = Some(username).filter(|u| !u.trim().is_empty());
            (true, account, None)
        }
        GhStatus::NotAuthenticated => (
            false,
            None,
            Some(format!(
                "`{cli}` is installed but not signed in to {}.",
                kind.display_name()
            )),
        ),
        GhStatus::NotInstalled => unreachable!("handled above"),
    };

    ProviderDiagnostic {
        kind: kind.as_str().to_string(),
        supported: provider.is_implemented(),
        cli_installed: true,
        cli_version: cli_version(cli),
        authenticated,
        account,
        detail,
        capabilities: provider.capabilities(),
    }
}

const AUTH_PROBE_TIMEOUT: Duration = Duration::from_secs(15);

#[tauri::command]
pub async fn check_provider_auth(path: String) -> ProviderAuthStatus {
    let repo_path = PathBuf::from(path);
    match tokio::time::timeout(
        AUTH_PROBE_TIMEOUT,
        tokio::task::spawn_blocking(move || provider_auth_blocking(&repo_path)),
    )
    .await
    {
        Ok(Ok(status)) => status,
        _ => ProviderAuthStatus::unavailable(),
    }
}

fn provider_auth_blocking(repo_path: &std::path::Path) -> ProviderAuthStatus {
    let probed = git_provider::try_detect_provider(repo_path);
    let has_remote = !matches!(&probed, Ok(detected) if detected.remote_name.is_none());
    let detected = probed.unwrap_or_else(|_| git_provider::DetectedProvider::unknown());
    let provider = git_provider::provider_for_detection(&detected);
    let kind = detected.kind.as_str().to_string();

    let operations = provider.operations();

    if !provider.is_implemented() {
        return ProviderAuthStatus {
            kind,
            supported: false,
            installed: false,
            authenticated: false,
            username: None,
            operations,
            has_remote,
        };
    }

    let auth = if detected.kind == git_provider::ProviderKind::GitHub {
        crate::github::check_gh_status_for_path(repo_path)
    } else {
        provider.auth_status()
    };
    match auth {
        GhStatus::NotInstalled => ProviderAuthStatus {
            kind,
            supported: true,
            installed: false,
            authenticated: false,
            username: None,
            operations,
            has_remote,
        },
        GhStatus::NotAuthenticated => ProviderAuthStatus {
            kind,
            supported: true,
            installed: true,
            authenticated: false,
            username: None,
            operations,
            has_remote,
        },
        GhStatus::Authenticated { username } => ProviderAuthStatus {
            kind,
            supported: true,
            installed: true,
            authenticated: true,
            username: Some(username).filter(|u| !u.trim().is_empty()),
            operations,
            has_remote,
        },
    }
}

fn cli_version(cli: &str) -> Option<String> {
    let mut cmd = crate::git::source_control_cli_command(cli);
    cmd.arg("--version");
    // No DBus needed: `--version` never touches the keyring.
    sanitize_gui_env_std(&mut cmd);

    let output = run_timed(cmd, VERSION_TIMEOUT).ok()?;
    if !output.success {
        return None;
    }
    sanitize_version(&output.stdout)
}

fn sanitize_version(raw: &str) -> Option<String> {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let cleaned: String = line
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_VERSION_LEN)
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wedged_probe_degrades_to_nothing_usable_rather_than_an_error() {
        // The timeout / join-error fallback must fail closed.
        let status = ProviderAuthStatus::unavailable();
        assert_eq!(status.kind, "unknown");
        assert!(!status.supported);
        assert!(!status.installed);
        assert!(!status.authenticated);
    }

    #[test]
    fn discovery_always_covers_every_named_product() {
        let rows = discover_blocking();
        let kinds: Vec<&str> = rows.iter().map(|r| r.kind.as_str()).collect();
        assert_eq!(kinds, ["github", "gitlab", "bitbucket", "azure_devops"]);
        assert!(rows[0].supported);
        assert!(rows[1].supported);
        assert!(!rows[2].supported);
        assert!(!rows[3].supported);
    }

    #[test]
    fn a_missing_cli_never_claims_authentication() {
        for row in discover_blocking() {
            if !row.cli_installed {
                assert!(!row.authenticated, "{}", row.kind);
                assert!(row.account.is_none(), "{}", row.kind);
                assert!(row.detail.is_some(), "{}", row.kind);
            }
        }
    }

    #[test]
    fn version_is_reduced_to_one_clean_capped_line() {
        assert_eq!(
            sanitize_version("gh version 2.40.1 (2024-01-01)\nhttps://example.test\n").as_deref(),
            Some("gh version 2.40.1 (2024-01-01)")
        );
        assert_eq!(
            sanitize_version("\n\n  glab 1.36.0  \n").as_deref(),
            Some("glab 1.36.0")
        );
        assert_eq!(sanitize_version(""), None);
        assert_eq!(sanitize_version("   \n  \n"), None);
        assert_eq!(
            sanitize_version("gh \x1b[31mversion\x1b[0m 2.0").as_deref(),
            Some("gh [31mversion[0m 2.0")
        );
        let long = format!("gh version {}", "9".repeat(400));
        let out = sanitize_version(&long).unwrap();
        assert!(out.len() <= MAX_VERSION_LEN, "{} chars", out.len());
    }

    #[test]
    fn a_version_probe_for_a_nonexistent_binary_is_none_not_a_hang() {
        assert_eq!(cli_version("codemux-definitely-not-a-real-binary-xyz"), None);
    }

    #[test]
    fn supported_rows_carry_the_adapter_s_declared_capabilities() {
        let rows = discover_blocking();
        assert!(rows[0].capabilities.has_deployments);
        assert!(!rows[1].capabilities.has_deployments);
        assert!(rows[1].capabilities.has_pull_requests);
        assert_eq!(rows[2].capabilities, Capabilities::default());
    }

    fn git(dir: &std::path::Path, args: &[&str]) {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git");
        assert!(output.status.success(), "git {args:?}");
    }

    #[test]
    fn a_checkout_on_an_unclassifiable_host_is_reported_as_unsupported() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path();
        git(repo, &["init"]);
        git(
            repo,
            &["remote", "add", "origin", "git@git.acme.internal:acme/app.git"],
        );

        let status = provider_auth_blocking(repo);
        assert_eq!(status.kind, "unknown");
        assert!(!status.supported);
        assert!(!status.installed);
        assert!(!status.authenticated);
        assert!(status.username.is_none());

        git_provider::invalidate_detection_cache(Some(repo));
    }

    #[test]
    fn the_detected_product_is_named_independently_of_its_cli() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path();
        git(repo, &["init"]);
        git(repo, &["remote", "add", "origin", "git@gitlab.com:g/p.git"]);

        let status = provider_auth_blocking(repo);
        assert_eq!(status.kind, "gitlab");
        assert!(status.supported);
        if !status.installed {
            assert!(!status.authenticated);
        }
        if !status.authenticated {
            assert!(status.username.is_none());
        }

        git_provider::invalidate_detection_cache(Some(repo));
    }
}
