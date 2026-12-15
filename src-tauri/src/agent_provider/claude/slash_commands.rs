//! Live discovery of the deployed Claude Code CLI's slash commands.
//!
//! Codemux never hardcodes the CLI's command vocabulary — `/compact`,
//! `/init`, `/review`, custom `~/.claude/commands` entries, project
//! `.claude/commands` entries, … all come from the SDK's
//! `supportedCommands()` API via the sidecar's `list-commands`
//! JSON-RPC method (a transient `query()` probe, same lifecycle as
//! `list-models`). This is entirely data-driven, mirroring how a
//! reference multi-provider client populates its provider-command
//! menu from the SDK init result rather than a static table.
//!
//! Results are cached per working directory for one minute —
//! commands are cwd-sensitive because project-scoped custom commands
//! resolve relative to it. The composer's slash popup triggers the
//! harvest lazily on open, so the CLI spawn cost is paid once per
//! project per cache interval unless explicitly refreshed.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::Mutex;

use crate::json_rpc_child::{JsonRpcChild, SpawnConfig};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSlashCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub argument_hint: String,
}

#[derive(Debug, Deserialize)]
struct SdkSlashCommand {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default, rename = "argumentHint")]
    argument_hint: String,
}

#[derive(Debug, Deserialize)]
struct ListCommandsResponse {
    #[serde(default)]
    commands: Vec<SdkSlashCommand>,
}

/// Process-wide cache of harvested command lists, keyed by cwd.
/// Populated lazily per cwd, expiring after one minute or bypassed by
/// an explicit refresh so newly added project commands become visible.
#[derive(Default)]
pub struct ClaudeSlashCommandCache {
    inner: Mutex<HashMap<String, (Instant, Vec<ProviderSlashCommand>)>>,
}

impl ClaudeSlashCommandCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn get_or_harvest(&self, cwd: &str) -> Result<Vec<ProviderSlashCommand>, String> {
        self.get_or_harvest_with_refresh(cwd, false).await
    }

    pub async fn get_or_harvest_with_refresh(
        &self,
        cwd: &str,
        force: bool,
    ) -> Result<Vec<ProviderSlashCommand>, String> {
        if !force {
            let guard = self.inner.lock().await;
            if let Some((at, cached)) = guard.get(cwd) {
                if at.elapsed() < Duration::from_secs(60) {
                    return Ok(cached.clone());
                }
            }
        }
        let commands = harvest_via_sidecar(cwd).await?;
        self.inner
            .lock()
            .await
            .insert(cwd.to_string(), (Instant::now(), commands.clone()));
        Ok(commands)
    }
}

/// Commands the CLI itself marks `isHidden` but which the SDK's
/// command list reports anyway. They are unusable from a Codemux chat
/// thread — each is either a debug affordance or gated on a session
/// kind Codemux never creates — so offering them is pure menu noise.
///
/// Verified against the deployed CLI's command registry: every name
/// here carries `isHidden` upstream, and the two `*workflow*` entries
/// describe their own gate ("server-launched sessions only",
/// "workflow_launch event sessions only").
///
/// This is deliberately a small, evidence-backed denylist rather than
/// a broad heuristic: a custom user command is never dropped by it.
const HIDDEN_COMMAND_NAMES: &[&str] = &[
    "heapdump",
    "workflow-launch-exec",
    "design-consent",
    "design-revoke",
    // Renamed upstream to `usage-credits`, kept only as a hidden alias.
    "extra-usage",
    "pro-trial-expired",
    "rate-limit-options",
];

fn is_internal_command(name: &str) -> bool {
    if name.starts_with("__") {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    HIDDEN_COMMAND_NAMES.contains(&lower.as_str())
}

fn dedupe_commands(commands: Vec<SdkSlashCommand>) -> Vec<ProviderSlashCommand> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(commands.len());
    for c in commands {
        let name = c.name.trim().trim_start_matches('/').to_string();
        if name.is_empty() {
            continue;
        }
        if is_internal_command(&name) {
            continue;
        }
        if !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        out.push(ProviderSlashCommand {
            name,
            description: c.description,
            argument_hint: c.argument_hint,
        });
    }
    out
}

async fn harvest_via_sidecar(cwd: &str) -> Result<Vec<ProviderSlashCommand>, String> {
    let sidecar = super::sidecar_path::resolve_sidecar_path()
        .map_err(|e| format!("resolve sidecar: {e:?}"))?;
    let claude_binary = which::which("claude").map_err(|_| {
        "claude binary not on PATH (install Claude Code or sign in to it)".to_string()
    })?;

    let child = tokio::time::timeout(
        Duration::from_secs(20),
        JsonRpcChild::spawn(SpawnConfig {
            program: sidecar,
            args: vec![],
            env: HashMap::new(),
            cwd: None,
            default_timeout: Duration::from_secs(20),
        }),
    )
    .await
    .map_err(|_| "sidecar spawn timed out".to_string())?
    .map_err(|e| format!("sidecar spawn: {e}"))?;

    let response = child
        .request(
            "list-commands",
            json!({
                "cwd": cwd,
                "pathToClaudeCodeExecutable": claude_binary.to_string_lossy(),
            }),
        )
        .await;
    let _ = child.shutdown().await;
    let response = response.map_err(|e| format!("list-commands RPC: {e}"))?;

    let parsed: ListCommandsResponse =
        serde_json::from_value(response).map_err(|e| format!("decode: {e}"))?;

    Ok(dedupe_commands(parsed.commands))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sdk(name: &str, description: &str, hint: &str) -> SdkSlashCommand {
        SdkSlashCommand {
            name: name.into(),
            description: description.into(),
            argument_hint: hint.into(),
        }
    }

    #[test]
    fn dedupe_is_case_insensitive_first_wins() {
        let out = dedupe_commands(vec![
            sdk("compact", "Compact the conversation", ""),
            sdk("Compact", "duplicate", ""),
            sdk("review", "Review a PR", "<pr-url>"),
        ]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].name, "compact");
        assert_eq!(out[0].description, "Compact the conversation");
        assert_eq!(out[1].name, "review");
        assert_eq!(out[1].argument_hint, "<pr-url>");
    }

    #[test]
    fn dedupe_strips_leading_slash_and_drops_empty_names() {
        let out = dedupe_commands(vec![
            sdk("/init", "Initialise CLAUDE.md", ""),
            sdk("", "nameless", ""),
            sdk("   ", "blank", ""),
        ]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "init");
    }

    #[test]
    fn drops_internal_and_cli_hidden_commands_the_sdk_still_reports() {
        let out = dedupe_commands(vec![
            sdk(
                "__remote-workflow",
                "Run the workflow script delivered in this session environment",
                "",
            ),
            sdk("/HeapDump", "Dump the JS heap to ~/Desktop", ""),
            sdk("workflow-launch-exec", "Execute a handoff", ""),
            sdk("design-consent", "Grant access", ""),
            sdk("design-revoke", "Revoke access", ""),
            sdk("extra-usage", "Renamed to /usage-credits", ""),
            sdk("usage-credits", "Configure usage credits", ""),
        ]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "usage-credits");
    }

    #[test]
    fn keeps_user_commands_that_merely_resemble_hidden_ones() {
        let out = dedupe_commands(vec![
            sdk("design", "Real user command", ""),
            sdk("heapdump-report", "Custom command", ""),
            sdk("my__internal", "Underscores not at the start", ""),
        ]);
        assert_eq!(out.len(), 3);
    }

    #[test]
    fn decode_tolerates_missing_optional_fields() {
        let parsed: ListCommandsResponse = serde_json::from_value(json!({
            "commands": [
                { "name": "compact" },
                { "name": "review", "description": "Review", "argumentHint": "<url>" }
            ]
        }))
        .expect("decodes");
        let out = dedupe_commands(parsed.commands);
        assert_eq!(out[0].description, "");
        assert_eq!(out[1].argument_hint, "<url>");
    }
}
