use rand::seq::SliceRandom;
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use crate::utility_ai::{generate_utility_text, UtilityModelSelection};

const ADJECTIVES: &[&str] = &[
    "swift", "bold", "calm", "dark", "eager", "fair", "glad", "keen",
    "lean", "mild", "neat", "pale", "rare", "safe", "tall", "vast",
    "warm", "wise", "able", "bare", "cold", "deep", "easy", "fast",
    "good", "hard", "idle", "just", "kind", "lazy", "loud", "main",
    "odd", "open", "pure", "real", "rich", "slim", "soft", "thin",
    "true", "ugly", "void", "weak", "wide", "wild", "worn", "zero",
    "blue", "red",
];

const NOUNS: &[&str] = &[
    "arch", "beam", "bolt", "cape", "chip", "core", "dart", "dock",
    "edge", "fern", "flux", "gate", "grid", "helm", "hive", "iris",
    "jade", "kite", "knot", "lamp", "leaf", "link", "loom", "mast",
    "mesa", "nest", "node", "opal", "palm", "path", "peak", "pine",
    "pond", "rail", "reef", "root", "rust", "sage", "seed", "silo",
    "slab", "span", "stem", "surf", "tide", "vale", "vine", "volt",
    "wave", "zinc",
];

pub fn sanitize_branch_name(raw: &str) -> String {
    let mut name: String = raw
        .chars()
        .map(|c| match c {
            ' ' | '_' => '-',
            c if c.is_ascii_alphanumeric() || c == '-' || c == '.' => c,
            _ => '\0',
        })
        .filter(|&c| c != '\0')
        .collect();

    while name.contains("--") {
        name = name.replace("--", "-");
    }
    while name.contains("..") {
        name = name.replace("..", ".");
    }

    if name.len() > 50 {
        if let Some(pos) = name[..50].rfind('-') {
            name.truncate(pos);
        } else {
            name.truncate(50);
        }
    }

    let mut name = name.trim_matches(|c| c == '-' || c == '.').to_string();

    while let Some(stripped) = name.strip_suffix(".lock") {
        name = stripped
            .trim_end_matches(|c| c == '-' || c == '.')
            .to_string();
    }
    name
}

pub fn deconflict_against(name: &str, existing: &HashSet<String>) -> String {
    if !existing.contains(name) {
        return name.to_string();
    }
    for suffix in 2..=99 {
        let candidate = format!("{name}-{suffix}");
        if !existing.contains(&candidate) {
            return candidate;
        }
    }
    format!("{name}-{}", &uuid::Uuid::new_v4().to_string()[..8])
}

pub fn deconflict_branch_name(name: &str, repo_path: &Path) -> String {
    let mut existing = HashSet::new();
    if let Ok(local) = crate::git::git_list_branches(repo_path, false) {
        existing.extend(local);
    }
    if let Ok(remote) = crate::git::git_list_branches(repo_path, true) {
        for b in remote {
            let stripped = b.strip_prefix("origin/").unwrap_or(&b).to_string();
            existing.insert(stripped);
        }
    }
    deconflict_against(name, &existing)
}

pub fn random_name_pair() -> String {
    let mut rng = rand::thread_rng();
    let adj = ADJECTIVES.choose(&mut rng).unwrap_or(&"swift");
    let noun = NOUNS.choose(&mut rng).unwrap_or(&"bolt");
    format!("{adj}-{noun}")
}

/// Generate a random branch name, deconflicted against the repo.
pub fn generate_random_name(repo_path: &Path) -> String {
    let name = random_name_pair();
    deconflict_branch_name(&name, repo_path)
}

/// Instructions for the branch-name call. Kept terse and imperative so the
/// model returns a bare token rather than a chatty sentence — models otherwise
/// prepend prose ("Branch name only, as requested:\n\n...") that used to leak
/// straight into the branch name.
const BRANCH_NAME_INSTRUCTIONS: &str = "You generate git branch names. Reply with ONLY a short lowercase hyphenated branch name of 2-4 words describing the task. No prose, no explanation, no punctuation other than hyphens, no code formatting or markdown.";

/// Instructions for the workspace-title call. The title is what the sidebar
/// shows above the branch, so it is written for a person to scan weeks later
/// rather than for git. Adapted from T3 Code's thread-title prompt.
const WORKSPACE_TITLE_INSTRUCTIONS: &str = "Generate a title that will help the user recognize this coding workspace weeks later. Reply with ONLY the title on a single line: no quotes, no markdown, no explanation.

Rules:
- 3-8 words, fewer than 40 characters, in Title Case.
- Name the subject and the outcome the user wants. Discard instructions about how the agent should work, such as models, tools, output formats, or monitoring.
- Capture the umbrella goal when the request lists several symptoms or steps.
- Name the product change, not the mock, plan, report, branch, or PR used to produce it.
- Do not copy and truncate the user's message.
- Do not claim the work is complete.
- Avoid project names, quotes, filler, and trailing punctuation.";

const TASK_PROMPT_MAX_CHARS: usize = 400;

const TITLE_PROMPT_MAX_CHARS: usize = 2_000;

const TITLE_MAX_CHARS: usize = 60;

const AI_NAME_TIMEOUT: Duration = Duration::from_secs(30);

fn truncate_on_char_boundary(s: &str, max_chars: usize) -> String {
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => format!("{}…", &s[..byte_idx]),
        None => s.to_string(),
    }
}

pub fn extract_branch_candidate(raw: &str) -> Option<String> {
    let mut candidate = None;
    for line in raw.lines() {
        let stripped = line
            .trim()
            .trim_matches('`')
            .trim_start_matches("**")
            .trim_end_matches("**")
            .trim();
        if stripped.is_empty() || stripped.chars().any(char::is_whitespace) {
            continue;
        }
        let len = stripped.chars().count();
        if !(2..=80).contains(&len) {
            continue;
        }
        candidate = Some(stripped.to_string());
    }
    candidate
}

pub fn sanitize_workspace_title(raw: &str) -> Option<String> {
    let line = raw.lines().map(str::trim).rev().find(|l| !l.is_empty())?;
    let mut title = line
        .trim_matches(|c: char| matches!(c, '`' | '*' | '_' | '#' | '"' | '\'' | '“' | '”'))
        .trim();
    if let Some(rest) = title
        .get(..6)
        .filter(|prefix| prefix.eq_ignore_ascii_case("title:"))
        .map(|_| &title[6..])
    {
        title = rest.trim_matches(|c: char| matches!(c, '`' | '*' | '"' | '\'' | ' '));
    }
    let title = title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_end_matches(['.', ',', ':', ';', '!'])
        .to_string();
    let len = title.chars().count();
    if len < 2 || len > TITLE_MAX_CHARS {
        return None;
    }
    Some(title)
}

async fn run_naming_prompt(
    selection: &UtilityModelSelection,
    prompt: &str,
) -> Result<String, String> {
    tokio::time::timeout(AI_NAME_TIMEOUT, generate_utility_text(selection, prompt))
        .await
        .map_err(|_| format!("timed out after {}s", AI_NAME_TIMEOUT.as_secs()))?
}

pub async fn generate_ai_name(
    prompt: &str,
    repo_path: &Path,
    selection: Option<&UtilityModelSelection>,
) -> String {
    let Some(selection) = selection else {
        return generate_random_name(repo_path);
    };
    let task = truncate_on_char_boundary(prompt, TASK_PROMPT_MAX_CHARS);
    let naming_prompt = format!(
        "{BRANCH_NAME_INSTRUCTIONS}\n\nGenerate a git branch name for this task: {task}"
    );

    match run_naming_prompt(selection, &naming_prompt).await {
        Ok(raw) => match extract_branch_candidate(&raw) {
            Some(candidate) => {
                let sanitized = sanitize_branch_name(&candidate);
                if !sanitized.is_empty() {
                    return deconflict_branch_name(&sanitized, repo_path);
                }
            }
            None => {
                let excerpt: String = raw.trim().chars().take(120).collect();
                log::warn!(
                    "AI branch naming produced no usable name, falling back to random: {excerpt:?}"
                );
            }
        },
        Err(reason) => {
            log::warn!("AI branch naming failed, falling back to random name: {reason}");
        }
    }

    generate_random_name(repo_path)
}

pub async fn generate_ai_title(
    prompt: &str,
    selection: Option<&UtilityModelSelection>,
) -> Option<String> {
    let selection = selection?;
    let message = truncate_on_char_boundary(prompt.trim(), TITLE_PROMPT_MAX_CHARS);
    if message.is_empty() {
        return None;
    }
    let naming_prompt = format!("{WORKSPACE_TITLE_INSTRUCTIONS}\n\nUser message:\n{message}");

    match run_naming_prompt(selection, &naming_prompt).await {
        Ok(raw) => {
            let title = sanitize_workspace_title(&raw);
            if title.is_none() {
                let excerpt: String = raw.trim().chars().take(120).collect();
                log::warn!("AI workspace title produced no usable title: {excerpt:?}");
            }
            title
        }
        Err(reason) => {
            log::warn!("AI workspace title failed: {reason}");
            None
        }
    }
}

pub fn prepare_agent_command(
    base_command: &str,
    initial_prompt: Option<&str>,
) -> (String, bool) {
    (
        base_command.to_string(),
        initial_prompt.is_some_and(|prompt| !prompt.trim().is_empty()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_launch_never_embeds_a_starting_prompt() {
        let base = "claude --dangerously-skip-permissions";
        for prompt in ["fix the issue", "--mcp-config x", "$(id)\n&calc"] {
            assert_eq!(prepare_agent_command(base, Some(prompt)), (base.to_string(), true));
        }
        assert_eq!(prepare_agent_command(base, None), (base.to_string(), false));
        assert_eq!(prepare_agent_command(base, Some("  ")), (base.to_string(), false));
    }

    #[test]
    fn sanitize_branch_name_cases() {
        for (input, expected) in [
            ("Fix Login Bug", "Fix-Login-Bug"),
            ("feat: add @user auth!", "feat-add-user-auth"),
            ("v1.2-beta", "v1.2-beta"),
            ("foo---bar", "foo-bar"),
            ("foo...bar", "foo.bar"),
            ("-foo-bar-", "foo-bar"),
            (".foo.bar.", "foo.bar"),
            ("update.lock", "update"),
            ("hotfix.lock.lock", "hotfix"),
            ("my.lockfile", "my.lockfile"),
            ("FIX-BUG", "FIX-BUG"),
            ("Feature/MyBranch", "FeatureMyBranch"),
            ("fixLoginPage", "fixLoginPage"),
            ("", ""),
        ] {
            assert_eq!(sanitize_branch_name(input), expected, "input {input:?}");
        }
        assert!(sanitize_branch_name(&"a-".repeat(60)).len() <= 50);
    }

    #[test]
    fn random_name_pair_is_adjective_noun() {
        let names: Vec<String> = (0..20).map(|_| random_name_pair()).collect();
        for name in &names {
            let (adjective, noun) = name.split_once('-').expect("adjective-noun");
            assert!(ADJECTIVES.contains(&adjective) && NOUNS.contains(&noun), "{name}");
        }
        assert!(names.iter().collect::<HashSet<_>>().len() >= 2);
    }

    #[test]
    fn deconflict_appends_first_free_suffix() {
        let existing: HashSet<String> =
            ["foo", "foo-2", "foo-3"].iter().map(|s| s.to_string()).collect();
        assert_eq!(deconflict_against("bar", &existing), "bar");
        assert_eq!(deconflict_against("foo", &existing), "foo-4");
        let only_base: HashSet<String> = ["foo".to_string()].into();
        assert_eq!(deconflict_against("foo", &only_base), "foo-2");
    }

    #[tokio::test]
    async fn ai_naming_without_utility_model_never_calls_a_cli() {
        let repo = std::env::temp_dir();
        let name = generate_ai_name("Fix the login bug", &repo, None).await;
        assert!(name.contains('-'), "expected a random adjective-noun name, got {name}");
        assert_eq!(generate_ai_title("Fix the login bug", None).await, None);
    }

    #[test]
    fn sanitize_workspace_title_cases() {
        for (input, expected) in [
            (
                "Collapse Settled Workspaces by Default",
                Some("Collapse Settled Workspaces by Default"),
            ),
            (
                "Here is a title:\n\n**\"Hide Unconfigured   Agents.\"**",
                Some("Hide Unconfigured Agents"),
            ),
            ("Title: Seamless HTML Previews", Some("Seamless HTML Previews")),
            ("  \n ", None),
            (
                "I would suggest naming this workspace after the sidebar naming change you described",
                None,
            ),
        ] {
            assert_eq!(
                sanitize_workspace_title(input).as_deref(),
                expected,
                "input {input:?}"
            );
        }
    }

    #[test]
    fn extract_branch_candidate_cases() {
        for (input, expected) in [
            ("add-user-auth", Some("add-user-auth")),
            ("Branch name only, as requested:\n\nsome-feature-name", Some("some-feature-name")),
            (
                "The user only wants a branch name back.\n\n`fix-review-feedback`",
                Some("fix-review-feedback"),
            ),
            ("**investigate-full-access-approvals**", Some("investigate-full-access-approvals")),
            ("some-name\nHope that helps!", Some("some-name")),
            ("Sure, here you go.\nHappy to help with that.", None),
            ("", None),
            ("   \n\t\n  ", None),
        ] {
            assert_eq!(
                extract_branch_candidate(input).as_deref(),
                expected,
                "input {input:?}"
            );
        }
    }

    #[test]
    fn truncate_on_char_boundary_cases() {
        assert_eq!(truncate_on_char_boundary("short task", 400), "short task");
        let out = truncate_on_char_boundary(&"a".repeat(500), 400);
        assert_eq!(out.chars().count(), 401);
        assert!(out.ends_with('…'));
        assert_eq!(truncate_on_char_boundary(&"🚀".repeat(10), 4), "🚀🚀🚀🚀…");
    }
}
