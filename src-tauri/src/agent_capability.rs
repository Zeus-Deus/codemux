//! Launch-time model selection for CLI agent presets.
//!
//! The New Workspace dialog lets the user pick a model (and, where the
//! CLI supports it, a reasoning effort) *before* the agent launches.
//! This module is the backend half: it detects which agent family a
//! preset command belongs to and splices the corresponding flags into
//! the command string.
//!
//! # Design
//!
//! Detection keys off the command's first real binary token, so a
//! brand-new preset that launches an already-modeled CLI (`claude`,
//! `codex`, `opencode`, `gemini`) picks up model selection with zero
//! extra wiring. A preset whose binary is unknown is returned
//! unchanged — the dialog simply hides the model pill for it.
//!
//! # Flag matrix (verified against the installed CLIs)
//!
//! | Family   | Model flag                 | Reasoning flag                       |
//! |----------|----------------------------|--------------------------------------|
//! | Claude   | `--model <id>`             | `--effort <low..max>` + `--settings` |
//! | Codex    | `--model <id>`             | `-c model_reasoning_effort=<id>`     |
//! | OpenCode | `--model <provider/model>` | — (TUI exposes none)                 |
//! | Gemini   | `--model <id>`             | — (CLI exposes none)                 |
//!
//! Claude's `ultracode` is the one reasoning level that is not itself an
//! `--effort` value on older CLIs: it is xhigh effort plus a setting, so
//! by default it splices as
//! `--effort xhigh --settings '{"ultracode":true}'`. Every other level
//! emits `--effort` alone and no `--settings`.
//!
//! That default only holds when the preset carries no `--settings` of its
//! own, because the CLI resolves a repeated `--settings` **last-wins**
//! rather than merging: appending ours would silently drop the user's
//! hooks / permissions / env layer for the session. So when the preset
//! already has one, the splice instead
//!
//! * folds `"ultracode": true` into the user's value when it is inline
//!   JSON, emitting a single merged `--settings` (plus `--effort xhigh`);
//! * emits `--effort ultracode` and leaves the flag untouched when the
//!   value is a file path (or anything else that is not a JSON object).
//!   Current CLIs accept that level natively; older ones warn and fall
//!   back to the default effort — a degradation, but never a silent loss
//!   of the user's settings.
//!
//! Injection happens on the raw preset command *before*
//! [`crate::agent_context::inject_agent_context`] wraps it, so the
//! Gemini env-prefix wrapper and the Claude/Codex `--system-prompt`
//! suffix all compose correctly.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelSelection {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub context: Option<String>,
}

impl ModelSelection {
    pub fn is_empty(&self) -> bool {
        field_value(&self.model).is_none()
            && field_value(&self.reasoning).is_none()
            && field_value(&self.context).is_none()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentFamily {
    Claude,
    Codex,
    OpenCode,
    Gemini,
}

impl AgentFamily {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentFamily::Claude => "claude",
            AgentFamily::Codex => "codex",
            AgentFamily::OpenCode => "opencode",
            AgentFamily::Gemini => "gemini",
        }
    }
}

fn field_value(field: &Option<String>) -> Option<&str> {
    field
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn binary_token(command: &str) -> Option<&str> {
    for tok in command.split_whitespace() {
        if !tok.starts_with('-') && tok.contains('=') {
            continue;
        }
        let base = tok.rsplit(['/', '\\']).next().unwrap_or(tok);
        return Some(base);
    }
    None
}

pub fn detect_family(command: &str) -> Option<AgentFamily> {
    match binary_token(command)? {
        "claude" => Some(AgentFamily::Claude),
        "codex" => Some(AgentFamily::Codex),
        "opencode" => Some(AgentFamily::OpenCode),
        "gemini" => Some(AgentFamily::Gemini),
        _ => None,
    }
}

fn is_safe_arg(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':'))
}

/// Model ids may legitimately carry a bracket context suffix — the
/// deployed Claude CLI reports e.g. `claude-fable-5[1m]`. Validate the
/// base id with the ordinary charset and require the suffix interior
/// to be plain alphanumerics. Bracketed values are single-quoted at
/// injection time, so the glob metacharacters never reach the shell
/// unquoted.
fn is_safe_model_arg(value: &str) -> bool {
    match value.find('[') {
        Some(open) if value.ends_with(']') => {
            let inner = &value[open + 1..value.len() - 1];
            is_safe_arg(&value[..open])
                && !inner.is_empty()
                && inner.chars().all(|c| c.is_ascii_alphanumeric())
        }
        _ => is_safe_arg(value),
    }
}

fn strip_flag(tokens: &mut Vec<String>, long: &str, short: Option<&str>) {
    let eq_prefix = format!("{long}=");
    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];
        if tok == long || short.is_some_and(|s| tok == s) {
            tokens.remove(i);
            if i < tokens.len() {
                tokens.remove(i);
            }
        } else if tok.starts_with(&eq_prefix) {
            tokens.remove(i);
        } else {
            i += 1;
        }
    }
}

/// The `--settings` value that switches Claude's `ultracode` level on:
/// compact JSON (no spaces, so it survives the whitespace tokenization
/// this module does), single-quoted so the braces and inner double
/// quotes reach the CLI intact.
///
/// Quoting note — the spliced command is typed into the user's own
/// interactive shell, so the quoting has to hold there rather than in an
/// argv vector. Single quotes are a literal-string quote in every shell
/// Codemux launches into except the two already documented as
/// unsupported for shell-expanded flags (`cmd.exe`, and Windows
/// PowerShell 5.1, whose native-argument passing drops the inner double
/// quotes instead of re-escaping them). This is the same trade-off the
/// `[1m]` model suffix above already makes.
const ULTRACODE_SETTINGS_ARG: &str = "'{\"ultracode\":true}'";

fn strip_ultracode_settings(tokens: &mut Vec<String>) {
    let mut i = 0;
    while i + 1 < tokens.len() {
        if tokens[i] == "--settings" && tokens[i + 1] == ULTRACODE_SETTINGS_ARG {
            tokens.drain(i..i + 2);
        } else {
            i += 1;
        }
    }
}

fn find_settings_slot(tokens: &[String]) -> Option<(usize, &'static str)> {
    for (i, tok) in tokens.iter().enumerate() {
        if tok == "--settings" && i + 1 < tokens.len() {
            return Some((i + 1, ""));
        }
        if tok.starts_with("--settings=") {
            return Some((i, "--settings="));
        }
    }
    None
}

fn unquote(value: &str) -> &str {
    let mut chars = value.chars();
    match (chars.next(), chars.next_back()) {
        (Some(open @ ('\'' | '"')), Some(close)) if open == close => chars.as_str(),
        _ => value,
    }
}

fn parse_settings_object(value: &str) -> Option<serde_json::Map<String, serde_json::Value>> {
    match serde_json::from_str(unquote(value)) {
        Ok(serde_json::Value::Object(object)) => Some(object),
        _ => None,
    }
}

fn render_settings_arg(object: &serde_json::Map<String, serde_json::Value>) -> Option<String> {
    let json = serde_json::to_string(object).ok()?;
    if json.contains(char::is_whitespace) || json.contains('\'') {
        return None;
    }
    Some(format!("'{json}'"))
}

enum UltracodeSettings {
    Absent,
    Merged,
    Opaque,
}

fn fold_ultracode_into_settings(tokens: &mut [String]) -> UltracodeSettings {
    let (idx, prefix) = match find_settings_slot(tokens) {
        Some(slot) => slot,
        None => return UltracodeSettings::Absent,
    };
    let mut object = match parse_settings_object(&tokens[idx][prefix.len()..]) {
        Some(object) => object,
        None => return UltracodeSettings::Opaque,
    };
    object.insert("ultracode".into(), serde_json::Value::Bool(true));
    match render_settings_arg(&object) {
        Some(arg) => {
            tokens[idx] = format!("{prefix}{arg}");
            UltracodeSettings::Merged
        }
        None => UltracodeSettings::Opaque,
    }
}

fn clear_ultracode_from_settings(tokens: &mut Vec<String>) {
    let (idx, prefix) = match find_settings_slot(tokens) {
        Some(slot) => slot,
        None => return,
    };
    let mut object = match parse_settings_object(&tokens[idx][prefix.len()..]) {
        Some(object) => object,
        None => return,
    };
    if object.remove("ultracode").is_none() {
        return;
    }
    if object.is_empty() {
        if prefix.is_empty() {
            tokens.drain(idx - 1..=idx);
        } else {
            tokens.remove(idx);
        }
        return;
    }
    if let Some(arg) = render_settings_arg(&object) {
        tokens[idx] = format!("{prefix}{arg}");
    }
}

fn strip_codex_reasoning(tokens: &mut Vec<String>) {
    let mut i = 0;
    while i < tokens.len() {
        if tokens[i].starts_with("model_reasoning_effort=") {
            tokens.remove(i);
            if i > 0 && (tokens[i - 1] == "-c" || tokens[i - 1] == "--config") {
                tokens.remove(i - 1);
                i -= 1;
            }
        } else {
            i += 1;
        }
    }
}

pub fn apply_model_selection(command: &str, selection: Option<&ModelSelection>) -> String {
    let selection = match selection {
        Some(sel) if !sel.is_empty() => sel,
        _ => return command.to_string(),
    };
    let family = match detect_family(command) {
        Some(family) => family,
        None => return command.to_string(),
    };

    let mut tokens: Vec<String> = command.split_whitespace().map(String::from).collect();
    let mut changed = false;

    if let Some(model) = field_value(&selection.model) {
        if is_safe_model_arg(model) {
            strip_flag(&mut tokens, "--model", Some("-m"));
            let model_arg = if family == AgentFamily::Claude {
                crate::agent_provider::claude::capabilities::resolve_claude_api_model_id(
                    model,
                    field_value(&selection.context),
                )
            } else {
                model.to_string()
            };
            tokens.push("--model".into());
            tokens.push(if model_arg.contains('[') {
                format!("'{model_arg}'")
            } else {
                model_arg
            });
            changed = true;
        }
    }

    if let Some(reasoning) = field_value(&selection.reasoning) {
        if is_safe_arg(reasoning) {
            match family {
                AgentFamily::Claude => {
                    strip_flag(&mut tokens, "--effort", None);
                    strip_ultracode_settings(&mut tokens);
                    if reasoning == "ultracode" {
                        match fold_ultracode_into_settings(&mut tokens) {
                            UltracodeSettings::Absent => {
                                tokens.push("--effort".into());
                                tokens.push("xhigh".into());
                                tokens.push("--settings".into());
                                tokens.push(ULTRACODE_SETTINGS_ARG.into());
                            }
                            UltracodeSettings::Merged => {
                                tokens.push("--effort".into());
                                tokens.push("xhigh".into());
                            }
                            UltracodeSettings::Opaque => {
                                tokens.push("--effort".into());
                                tokens.push("ultracode".into());
                            }
                        }
                    } else {
                        clear_ultracode_from_settings(&mut tokens);
                        tokens.push("--effort".into());
                        tokens.push(reasoning.to_string());
                    }
                    changed = true;
                }
                AgentFamily::Codex => {
                    strip_codex_reasoning(&mut tokens);
                    tokens.push("-c".into());
                    tokens.push(format!("model_reasoning_effort={reasoning}"));
                    changed = true;
                }
                AgentFamily::OpenCode | AgentFamily::Gemini => {}
            }
        }
    }

    if changed {
        tokens.join(" ")
    } else {
        command.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sel(model: Option<&str>, reasoning: Option<&str>) -> ModelSelection {
        ModelSelection {
            model: model.map(String::from),
            reasoning: reasoning.map(String::from),
            context: None,
        }
    }

    fn sel_ctx(
        model: Option<&str>,
        reasoning: Option<&str>,
        context: Option<&str>,
    ) -> ModelSelection {
        ModelSelection {
            model: model.map(String::from),
            reasoning: reasoning.map(String::from),
            context: context.map(String::from),
        }
    }

    #[test]
    fn detect_family_reads_the_program_name() {
        for (cmd, expected) in [
            ("claude --dangerously-skip-permissions", Some(AgentFamily::Claude)),
            ("codex --full-auto", Some(AgentFamily::Codex)),
            ("opencode", Some(AgentFamily::OpenCode)),
            ("gemini --yolo", Some(AgentFamily::Gemini)),
            ("/usr/local/bin/claude --foo", Some(AgentFamily::Claude)),
            ("FOO=bar BAZ=qux codex --full-auto", Some(AgentFamily::Codex)),
            ("pi", None),
            ("npx some-agent", None),
            ("", None),
        ] {
            assert_eq!(detect_family(cmd), expected, "{cmd:?}");
        }
    }

    #[test]
    fn empty_selection_or_unknown_family_leaves_the_command_alone() {
        for cmd in ["claude --dangerously-skip-permissions", "claude --model opus --effort max"] {
            assert_eq!(apply_model_selection(cmd, None), cmd);
            assert_eq!(apply_model_selection(cmd, Some(&ModelSelection::default())), cmd);
            assert_eq!(apply_model_selection(cmd, Some(&sel(Some("  "), Some("")))), cmd);
        }
        assert_eq!(apply_model_selection("pi", Some(&sel(Some("some-model"), None))), "pi");
    }

    #[test]
    fn claude_injects_model_and_effort() {
        let out = apply_model_selection(
            "claude --dangerously-skip-permissions",
            Some(&sel(Some("opus"), Some("high"))),
        );
        assert_eq!(
            out,
            "claude --dangerously-skip-permissions --model opus --effort high"
        );
    }

    #[test]
    fn claude_ultracode_splices_xhigh_plus_the_settings_flag() {
        let out = apply_model_selection(
            "claude --dangerously-skip-permissions",
            Some(&sel(Some("opus"), Some("ultracode"))),
        );
        assert_eq!(
            out,
            "claude --dangerously-skip-permissions --model opus \
             --effort xhigh --settings '{\"ultracode\":true}'"
        );
    }

    #[test]
    fn claude_ultracode_splice_is_idempotent() {
        let once = apply_model_selection(
            "claude --foo",
            Some(&sel(None, Some("ultracode"))),
        );
        let twice = apply_model_selection(&once, Some(&sel(None, Some("ultracode"))));
        assert_eq!(twice, once);
        assert_eq!(
            once,
            "claude --foo --effort xhigh --settings '{\"ultracode\":true}'"
        );
    }

    #[test]
    fn switching_off_ultracode_clears_the_settings_flag() {
        let ultra = apply_model_selection(
            "claude --foo",
            Some(&sel(None, Some("ultracode"))),
        );
        let plain = apply_model_selection(&ultra, Some(&sel(None, Some("high"))));
        assert_eq!(plain, "claude --foo --effort high");
    }

    #[test]
    fn ultracode_never_shadows_a_user_settings_file() {
        let out = apply_model_selection(
            "claude --settings ~/my-settings.json",
            Some(&sel(None, Some("ultracode"))),
        );
        assert_eq!(
            out,
            "claude --settings ~/my-settings.json --effort ultracode"
        );
        assert_eq!(out.matches("--settings").count(), 1);
    }

    #[test]
    fn ultracode_merges_into_inline_json_settings() {
        let out = apply_model_selection(
            "claude --settings '{\"env\":{\"FOO\":\"bar\"},\"permissions\":{\"deny\":[]}}'",
            Some(&sel(None, Some("ultracode"))),
        );
        assert_eq!(
            out,
            "claude --settings \
             '{\"env\":{\"FOO\":\"bar\"},\"permissions\":{\"deny\":[]},\"ultracode\":true}' \
             --effort xhigh"
        );
        assert_eq!(out.matches("--settings").count(), 1);
    }

    #[test]
    fn ultracode_merge_overwrites_a_user_ultracode_key() {
        let out = apply_model_selection(
            "claude --settings '{\"env\":{},\"ultracode\":false}'",
            Some(&sel(None, Some("ultracode"))),
        );
        assert_eq!(
            out,
            "claude --settings '{\"env\":{},\"ultracode\":true}' --effort xhigh"
        );
    }

    #[test]
    fn ultracode_merges_into_the_eq_form_settings_flag() {
        let out = apply_model_selection(
            "claude --settings={\"env\":{}}",
            Some(&sel(None, Some("ultracode"))),
        );
        assert_eq!(
            out,
            "claude --settings='{\"env\":{},\"ultracode\":true}' --effort xhigh"
        );
    }

    #[test]
    fn unparseable_inline_settings_falls_back_to_the_native_level() {
        for cmd in [
            "claude --settings '{\"env\":'",
            "claude --settings '[1,2]'",
            "claude --settings ./team-settings.json",
        ] {
            let out = apply_model_selection(cmd, Some(&sel(None, Some("ultracode"))));
            assert_eq!(out, format!("{cmd} --effort ultracode"));
        }
    }

    #[test]
    fn ultracode_splice_is_idempotent_across_every_settings_shape() {
        for cmd in [
            "claude --foo",
            "claude --settings ~/my-settings.json",
            "claude --settings '{\"env\":{\"FOO\":\"bar\"}}'",
            "claude --settings={\"env\":{}}",
            "claude --settings '{\"env\":'",
        ] {
            let once = apply_model_selection(cmd, Some(&sel(None, Some("ultracode"))));
            let twice = apply_model_selection(&once, Some(&sel(None, Some("ultracode"))));
            assert_eq!(twice, once, "second pass changed {cmd}");
            let thrice = apply_model_selection(&twice, Some(&sel(None, Some("ultracode"))));
            assert_eq!(thrice, once, "third pass changed {cmd}");
            assert_eq!(
                once.matches("--settings").count(),
                cmd.matches("--settings").count().max(1),
                "flag count drifted for {cmd}: {once}"
            );
        }
    }

    #[test]
    fn switching_off_ultracode_clears_a_merged_settings_key() {
        let ultra = apply_model_selection(
            "claude --settings '{\"env\":{\"FOO\":\"bar\"}}'",
            Some(&sel(None, Some("ultracode"))),
        );
        let plain = apply_model_selection(&ultra, Some(&sel(None, Some("high"))));
        assert_eq!(
            plain,
            "claude --settings '{\"env\":{\"FOO\":\"bar\"}}' --effort high"
        );
    }

    #[test]
    fn switching_off_ultracode_leaves_a_user_settings_file_alone() {
        let ultra = apply_model_selection(
            "claude --settings ~/my-settings.json",
            Some(&sel(None, Some("ultracode"))),
        );
        let plain = apply_model_selection(&ultra, Some(&sel(None, Some("high"))));
        assert_eq!(plain, "claude --settings ~/my-settings.json --effort high");
    }

    #[test]
    fn non_claude_families_never_see_the_ultracode_settings_flag() {
        for cmd in ["codex --full-auto", "opencode", "gemini --yolo"] {
            let out = apply_model_selection(cmd, Some(&sel(None, Some("ultracode"))));
            assert!(
                !out.contains("--settings"),
                "{cmd} must not receive Claude's ultracode setting, got: {out}"
            );
        }
    }

    #[test]
    fn apply_model_selection_injects_and_overrides_flags() {
        let cases: &[(&str, ModelSelection, &str)] = &[
            (
                "codex --full-auto",
                sel(Some("gpt-5.4"), Some("xhigh")),
                "codex --full-auto --model gpt-5.4 -c model_reasoning_effort=xhigh",
            ),
            (
                "opencode",
                sel(Some("anthropic/claude-sonnet-4-6"), Some("high")),
                "opencode --model anthropic/claude-sonnet-4-6",
            ),
            ("gemini --yolo", sel(Some("gemini-2.5-pro"), Some("high")), "gemini --yolo --model gemini-2.5-pro"),
            ("claude --foo", sel(Some("sonnet"), None), "claude --foo --model sonnet"),
            ("claude --foo", sel(None, Some("max")), "claude --foo --effort max"),
            (
                "claude --model opus --dangerously-skip-permissions",
                sel(Some("sonnet"), Some("high")),
                "claude --dangerously-skip-permissions --model sonnet --effort high",
            ),
            ("codex -m gpt-5.4 --full-auto", sel(Some("gpt-other"), None), "codex --full-auto --model gpt-other"),
            ("claude --model=opus", sel(Some("sonnet"), None), "claude --model sonnet"),
            ("claude --effort low", sel(None, Some("high")), "claude --effort high"),
            (
                "codex -c model_reasoning_effort=low --dangerously-bypass-approvals-and-sandbox",
                sel(None, Some("high")),
                "codex --dangerously-bypass-approvals-and-sandbox -c model_reasoning_effort=high",
            ),
            (
                "codex -c model_reasoning_effort=low -c model_reasoning_effort=medium",
                sel(None, Some("high")),
                "codex -c model_reasoning_effort=high",
            ),
            ("claude --foo", sel(Some("opus; rm -rf /"), Some("high$(whoami)")), "claude --foo"),
            (
                "claude --dangerously-skip-permissions",
                sel_ctx(Some("claude-sonnet-4-6"), None, Some("1m")),
                "claude --dangerously-skip-permissions --model 'claude-sonnet-4-6[1m]'",
            ),
            ("claude", sel_ctx(Some("claude-fable-5[1m]"), None, Some("1m")), "claude --model 'claude-fable-5[1m]'"),
            (
                "claude",
                sel_ctx(Some("claude-opus-4-7"), Some("high"), Some("1m")),
                "claude --model 'claude-opus-4-7[1m]' --effort high",
            ),
            ("claude", sel_ctx(Some("claude-sonnet-4-6"), None, Some("200k")), "claude --model claude-sonnet-4-6"),
            ("claude --x", sel_ctx(None, None, Some("1m")), "claude --x"),
            ("codex --full-auto", sel_ctx(Some("gpt-5.4"), None, Some("1m")), "codex --full-auto --model gpt-5.4"),
        ];
        for (cmd, selection, expected) in cases {
            assert_eq!(apply_model_selection(cmd, Some(selection)), *expected, "{cmd:?} {selection:?}");
        }
    }

    #[test]
    fn safe_model_arg_accepts_pinned_suffix_but_rejects_malformed_brackets() {
        assert!(is_safe_model_arg("claude-fable-5[1m]"));
        assert!(is_safe_model_arg("claude-opus-4-8"));
        assert!(!is_safe_model_arg("claude[1m"));
        assert!(!is_safe_model_arg("claude[]")); // empty suffix
        assert!(!is_safe_model_arg("claude[$(rm)]")); // unsafe interior
        assert!(!is_safe_model_arg("[1m]"));
    }

    #[test]
    fn family_ids_match_the_frontend_launch_family() {
        for (family, id) in [
            (AgentFamily::Claude, "claude"),
            (AgentFamily::Codex, "codex"),
            (AgentFamily::OpenCode, "opencode"),
            (AgentFamily::Gemini, "gemini"),
        ] {
            assert_eq!(family.as_str(), id);
        }
    }
}
