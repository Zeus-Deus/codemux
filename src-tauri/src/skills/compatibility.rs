use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value as JsonValue;

use super::{SkillCompatibility, SkillProvider};

static HARD_MCP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"mcp__").unwrap());
static HARD_CODEX_HOME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$CODEX_HOME").unwrap());
static HARD_CLAUDE_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"~/\.claude/").unwrap());
static HARD_CODEX_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"~/\.codex/").unwrap());

// SOFT signals — skill may invoke tools that aren't available in the
// current session, but the wording is generic enough that a different
// provider can probably still execute it.
//   ```bash``` blocks — concrete shell snippets
//   CLI tool names (gh, docker, pacman, makepkg, ssh) — any of these as a
//      whole word
//   sibling-file references — `references/`, `scripts/`, `assets/`
static SOFT_BASH_BLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"```bash\b").unwrap());
static SOFT_CLI_TOOLS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(gh|docker|pacman|makepkg|ssh)\b").unwrap());
static SOFT_SIBLING_FILES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(scripts|references|assets)/").unwrap());

pub fn classify_compatibility(
    body: &str,
    frontmatter: &JsonValue,
    skill_provider: SkillProvider,
    current_provider: SkillProvider,
) -> (SkillCompatibility, Vec<String>) {
    let mut signals: Vec<String> = Vec::new();
    let mut hard = false;
    let mut strong_soft = 0usize;
    let mut weak_soft = 0usize;

    if frontmatter.get("allowed-tools").is_some() {
        hard = true;
        signals.push("allowed-tools frontmatter".to_string());
    }

    if HARD_MCP.is_match(body) {
        hard = true;
        signals.push("references mcp__ tools".to_string());
    }
    if HARD_CODEX_HOME.is_match(body) {
        hard = true;
        signals.push("uses $CODEX_HOME".to_string());
    }

    let cross_provider = skill_provider != current_provider;
    if cross_provider {
        if HARD_CLAUDE_PATH.is_match(body) && !matches!(current_provider, SkillProvider::Claude) {
            hard = true;
            signals.push("references ~/.claude/ paths".to_string());
        }
        if HARD_CODEX_PATH.is_match(body) && !matches!(current_provider, SkillProvider::Codex) {
            hard = true;
            signals.push("references ~/.codex/ paths".to_string());
        }
    }

    if SOFT_BASH_BLOCK.is_match(body) {
        strong_soft += 1;
        signals.push("contains bash code blocks".to_string());
    }
    if SOFT_SIBLING_FILES.is_match(body) {
        strong_soft += 1;
        signals.push("references sibling files (scripts/ or references/)".to_string());
    }

    let cli_count = SOFT_CLI_TOOLS.find_iter(body).count();
    if cli_count > 0 {
        weak_soft += cli_count;
        if let Some(first) = SOFT_CLI_TOOLS.find(body) {
            signals.push(format!(
                "mentions CLI tool: {}{}",
                first.as_str(),
                if cli_count > 1 {
                    format!(" (and {} more)", cli_count - 1)
                } else {
                    String::new()
                },
            ));
        }
    }

    let bucket = if hard {
        SkillCompatibility::HardWarn
    } else if strong_soft >= 1 || weak_soft >= 2 {
        SkillCompatibility::SoftWarn
    } else {
        SkillCompatibility::Compatible
    };

    (bucket, signals)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_fm() -> JsonValue {
        JsonValue::Object(serde_json::Map::new())
    }

    #[test]
    fn pure_prompt_skill_is_compatible() {
        let body =
            "You are an aesthetic designer. Use generous whitespace and a calm color palette.";
        let (bucket, signals) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::Compatible);
        assert!(signals.is_empty());
    }

    #[test]
    fn allowed_tools_frontmatter_is_hard_warn() {
        let body = "Some text.";
        let mut fm = serde_json::Map::new();
        fm.insert(
            "allowed-tools".to_string(),
            JsonValue::Array(vec![JsonValue::String("Bash".into())]),
        );
        let (bucket, signals) = classify_compatibility(
            body,
            &JsonValue::Object(fm),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::HardWarn);
        assert!(signals.iter().any(|s| s.contains("allowed-tools")));
    }

    #[test]
    fn bash_block_is_soft_warn() {
        let body = "Run this:\n```bash\ngit status\n```\n";
        let (bucket, signals) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::SoftWarn);
        assert!(signals.iter().any(|s| s.contains("bash code blocks")));
    }

    #[test]
    fn mcp_tool_reference_is_hard_warn() {
        let body = "Call mcp__openaiDeveloperDocs__search_openai_docs to look it up.";
        let (bucket, signals) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Codex,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::HardWarn);
        assert!(signals.iter().any(|s| s.contains("mcp__")));
    }

    #[test]
    fn single_cli_mention_in_prose_stays_compatible() {
        let body = "First check `gh auth status` to confirm login.";
        let (bucket, signals) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::Compatible);
        assert!(signals.iter().any(|s| s.contains("gh")));
    }

    #[test]
    fn two_cli_mentions_escalate_to_soft_warn() {
        let body = "Run `gh release create`, then `docker push`.";
        let (bucket, signals) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::SoftWarn);
        assert!(signals.iter().any(|s| s.contains("(and 1 more)")));
    }

    #[test]
    fn bash_block_alone_is_soft_warn_strong_signal() {
        let body = "Run this:\n```bash\nls\n```\n";
        let (bucket, _) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::SoftWarn);
    }

    #[test]
    fn sibling_files_alone_is_soft_warn_strong_signal() {
        let body = "See `references/elicitation.md` for examples.";
        let (bucket, _) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::SoftWarn);
    }

    #[test]
    fn references_sibling_files_is_soft_warn() {
        let body = "See `references/elicitation.md` and run `scripts/build.sh`.";
        let (bucket, signals) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::SoftWarn);
        assert!(signals.iter().any(|s| s.contains("sibling files")));
    }

    #[test]
    fn codex_home_reference_is_hard_warn() {
        let body = "Open $CODEX_HOME/skills/.system/imagegen/scripts/foo.py";
        let (bucket, _) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Codex,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::HardWarn);
    }

    #[test]
    fn claude_paths_only_hard_warn_when_cross_provider() {
        let body = "Write to ~/.claude/channels/discord/access.json";

        let (own, _) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(own, SkillCompatibility::Compatible);

        let (cross, signals) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Codex,
        );
        assert_eq!(cross, SkillCompatibility::HardWarn);
        assert!(signals.iter().any(|s| s.contains("~/.claude/")));
    }

    #[test]
    fn hard_signal_outranks_soft_signal() {
        let body = "Run `gh status`.\n```bash\ngit status\n```\nAlso uses mcp__foo__bar.";
        let (bucket, _) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::HardWarn);
    }

    #[test]
    fn cli_word_boundary_avoids_false_positives() {
        let body = "The ghost in the machine and dockerized apps.";
        let (bucket, _) = classify_compatibility(
            body,
            &empty_fm(),
            SkillProvider::Claude,
            SkillProvider::Claude,
        );
        assert_eq!(bucket, SkillCompatibility::Compatible);
    }
}
