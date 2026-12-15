use std::path::Path;
use std::sync::{Arc, LazyLock};

use super::detect::{detect_provider, DetectedProvider, ProviderKind};
use super::github::GitHubProvider;
use super::gitlab::GitLabProvider;
use super::provider::SourceControlProvider;
use super::unsupported::UnsupportedProvider;

static GITHUB: LazyLock<Arc<GitHubProvider>> = LazyLock::new(|| Arc::new(GitHubProvider));

pub fn github_provider() -> Arc<dyn SourceControlProvider> {
    GITHUB.clone()
}

pub fn provider_for_detection(detected: &DetectedProvider) -> Arc<dyn SourceControlProvider> {
    match detected.kind {
        ProviderKind::GitHub => GITHUB.clone(),
        ProviderKind::GitLab => Arc::new(GitLabProvider::from_detection(detected)),
        _ => Arc::new(UnsupportedProvider::from_detection(detected)),
    }
}

pub fn provider_for_detection_or_default(
    detected: &DetectedProvider,
) -> Arc<dyn SourceControlProvider> {
    match detected.kind {
        ProviderKind::Unknown => GITHUB.clone(),
        _ => provider_for_detection(detected),
    }
}

pub fn provider_for_path(repo_path: &Path) -> Arc<dyn SourceControlProvider> {
    provider_for_detection(&detect_provider(repo_path))
}

pub fn provider_for_path_or_default(repo_path: &Path) -> Arc<dyn SourceControlProvider> {
    provider_for_detection_or_default(&detect_provider(repo_path))
}

pub fn repo_has_supported_provider(repo_path: &Path) -> bool {
    provider_for_path(repo_path).is_implemented()
}

pub fn provider_kind_field(detected: &DetectedProvider) -> Option<String> {
    match detected.kind {
        ProviderKind::Unknown => None,
        kind => Some(kind.as_str().to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detected(kind: ProviderKind) -> DetectedProvider {
        DetectedProvider {
            kind,
            host: Some("example.test".to_string()),
            base_url: Some("https://example.test".to_string()),
            remote_name: Some("origin".to_string()),
        }
    }

    #[test]
    fn implemented_products_resolve_to_a_working_provider() {
        for kind in [ProviderKind::GitHub, ProviderKind::GitLab] {
            let provider = provider_for_detection(&detected(kind));
            assert_eq!(provider.kind(), kind);
            assert!(provider.is_implemented(), "{kind:?}");
        }
    }

    #[test]
    fn every_other_kind_resolves_to_the_null_object() {
        for kind in [
            ProviderKind::Bitbucket,
            ProviderKind::AzureDevOps,
            ProviderKind::Unknown,
        ] {
            let provider = provider_for_detection(&detected(kind));
            assert_eq!(provider.kind(), kind);
            assert!(!provider.is_implemented(), "{kind:?}");
        }
    }

    #[test]
    fn advisory_resolution_only_rescues_the_unclassified() {
        let provider = provider_for_detection_or_default(&detected(ProviderKind::Unknown));
        assert_eq!(provider.kind(), ProviderKind::GitHub);
        let provider = provider_for_detection_or_default(&detected(ProviderKind::GitLab));
        assert_eq!(provider.kind(), ProviderKind::GitLab);
        let provider = provider_for_detection_or_default(&detected(ProviderKind::Bitbucket));
        assert!(!provider.is_implemented());
    }

    #[test]
    fn snapshot_field_names_known_products_only() {
        assert_eq!(
            provider_kind_field(&detected(ProviderKind::GitHub)).as_deref(),
            Some("github")
        );
        assert_eq!(
            provider_kind_field(&detected(ProviderKind::AzureDevOps)).as_deref(),
            Some("azure_devops")
        );
        assert_eq!(provider_kind_field(&detected(ProviderKind::Unknown)), None);
        assert_eq!(provider_kind_field(&DetectedProvider::unknown()), None);
    }
}
