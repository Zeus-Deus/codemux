//! Hand-maintained chat-side capability data for Claude models.
//!
//! The Claude Agent SDK exposes a live `supportedModels()` API, but it
//! doesn't report `promptInjectedEffortLevels` or `contextWindowOptions`
//! — those are product decisions rather than SDK metadata. We therefore
//! keep a hand-maintained per-model map and, when live data arrives,
//! merge the SDK's model list with our hand-maintained extras by id.
//!
//! Mirrors a reference multi-provider client's `BUILT_IN_MODELS`
//! table (`apps/server/src/provider/Layers/ClaudeProvider.ts:48-141`).

use std::collections::HashMap;
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use tokio::sync::Mutex;

use crate::agent_provider::{
    ChatModelInfo, ContextWindowOption, EffortGranularity, PermissionModeOption,
    ProviderChatCapabilities,
};
use crate::json_rpc_child::{JsonRpcChild, SpawnConfig};

fn ctx_200k() -> ContextWindowOption {
    ContextWindowOption {
        value: "200k".into(),
        label: "200k".into(),
        is_default: false,
        context_window_tokens: Some(200_000),
    }
}

fn ctx_1m_default() -> ContextWindowOption {
    ContextWindowOption {
        value: "1m".into(),
        label: "1M".into(),
        is_default: true,
        context_window_tokens: Some(1_000_000),
    }
}

fn claude_effort_label_map() -> HashMap<String, String> {
    let pairs = [
        ("low", "Low"),
        ("medium", "Medium"),
        ("high", "High"),
        ("xhigh", "Extra High"),
        ("max", "Max"),
        ("ultracode", "Ultracode"),
        ("ultrathink", "Ultrathink"),
    ];
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn ensure_ultracode_effort(model: &mut ChatModelInfo) {
    let has_xhigh = model.effort_levels.iter().any(|l| l == "xhigh");
    let has_ultracode = model.effort_levels.iter().any(|l| l == "ultracode");
    if has_xhigh && !has_ultracode {
        model.effort_levels.push("ultracode".into());
    }
}

// Model-level `max_context_tokens` stays `None` across this table on
// purpose. Every entry that has a known window exposes it through its
// `context_window_options` picker, where the effective window depends
// on which option is selected — so the number belongs on the option,
// not the model. Entries with no picker (Opus 4.5, Haiku 4.5) have no
// window stated anywhere in the registry, and a guessed denominator is
// worse than none: the meter degrades to a bare token count until the
// provider reports its own figure at turn end.
//
// `effort_descriptions` likewise stays empty across this table: the
// Claude SDK's model catalog carries no per-effort blurbs, so the
// picker falls back to its own built-in descriptions.
fn models() -> Vec<ChatModelInfo> {
    let mut maintained = vec![
        // Opus 4.8 — the recommended default, effort defaults to high
        // (the level Claude Code's own `/model` slider marks as
        // "(default)"), supports ultrathink + 1M. The CLI's picker
        // calls this row "Default (recommended)".
        ChatModelInfo {
            id: "claude-opus-4-8".into(),
            label: "Claude Opus 4.8".into(),
            description: Some("Best for everyday, complex tasks".into()),
            effort_levels: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
                "max".into(),
            ],
            default_effort: Some("high".into()),
            prompt_injected_effort_levels: vec!["ultrathink".into()],
            context_window_options: vec![ctx_200k(), ctx_1m_default()],
            supports_adaptive_thinking: true,
            supports_thinking_toggle: false,
            supports_fast_mode: false,
            service_tiers: vec![],
            supports_images: true,
            sub_provider: None,
            is_free: false,
            effort_descriptions: Default::default(),
            max_context_tokens: None,
        },
        ChatModelInfo {
            id: "claude-fable-5".into(),
            label: "Claude Fable 5".into(),
            description: Some("Most capable for the hardest, longest-running tasks".into()),
            effort_levels: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
                "max".into(),
            ],
            default_effort: Some("high".into()),
            prompt_injected_effort_levels: vec!["ultrathink".into()],
            context_window_options: vec![ctx_200k(), ctx_1m_default()],
            supports_adaptive_thinking: true,
            supports_thinking_toggle: false,
            supports_fast_mode: false,
            service_tiers: vec![],
            supports_images: true,
            sub_provider: None,
            is_free: false,
            effort_descriptions: Default::default(),
            max_context_tokens: None,
        },
        ChatModelInfo {
            id: "claude-opus-4-7".into(),
            label: "Claude Opus 4.7".into(),
            description: Some("Previous Opus generation".into()),
            effort_levels: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
                "max".into(),
            ],
            default_effort: Some("high".into()),
            prompt_injected_effort_levels: vec!["ultrathink".into()],
            context_window_options: vec![ctx_200k(), ctx_1m_default()],
            supports_adaptive_thinking: true,
            supports_thinking_toggle: false,
            supports_fast_mode: false,
            service_tiers: vec![],
            supports_images: true,
            sub_provider: None,
            is_free: false,
            effort_descriptions: Default::default(),
            max_context_tokens: None,
        },
        ChatModelInfo {
            id: "claude-opus-4-6".into(),
            label: "Claude Opus 4.6".into(),
            description: Some("Previous Opus generation".into()),
            effort_levels: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "max".into(),
            ],
            default_effort: Some("high".into()),
            prompt_injected_effort_levels: vec!["ultrathink".into()],
            context_window_options: vec![ctx_200k(), ctx_1m_default()],
            supports_adaptive_thinking: true,
            supports_thinking_toggle: false,
            supports_fast_mode: false,
            service_tiers: vec![],
            supports_images: true,
            sub_provider: None,
            is_free: false,
            effort_descriptions: Default::default(),
            max_context_tokens: None,
        },
        ChatModelInfo {
            id: "claude-opus-4-5".into(),
            label: "Claude Opus 4.5".into(),
            description: Some("Previous Opus generation".into()),
            effort_levels: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "max".into(),
            ],
            default_effort: Some("high".into()),
            prompt_injected_effort_levels: vec![],
            context_window_options: vec![],
            supports_adaptive_thinking: false,
            supports_thinking_toggle: false,
            supports_fast_mode: false,
            service_tiers: vec![],
            supports_images: true,
            sub_provider: None,
            is_free: false,
            effort_descriptions: Default::default(),
            max_context_tokens: None,
        },
        ChatModelInfo {
            id: "claude-sonnet-4-6".into(),
            label: "Claude Sonnet 4.6".into(),
            description: Some("Fast and capable".into()),
            effort_levels: vec!["low".into(), "medium".into(), "high".into()],
            default_effort: Some("high".into()),
            prompt_injected_effort_levels: vec!["ultrathink".into()],
            context_window_options: vec![ctx_200k(), ctx_1m_default()],
            supports_adaptive_thinking: false,
            supports_thinking_toggle: false,
            supports_fast_mode: false,
            service_tiers: vec![],
            supports_images: true,
            sub_provider: None,
            is_free: false,
            effort_descriptions: Default::default(),
            max_context_tokens: None,
        },
        ChatModelInfo {
            id: "claude-haiku-4-5".into(),
            label: "Claude Haiku 4.5".into(),
            description: Some("Fastest and cheapest".into()),
            effort_levels: vec![],
            default_effort: None,
            prompt_injected_effort_levels: vec![],
            context_window_options: vec![],
            supports_adaptive_thinking: false,
            supports_thinking_toggle: true,
            supports_fast_mode: false,
            service_tiers: vec![],
            supports_images: true,
            sub_provider: None,
            is_free: false,
            effort_descriptions: Default::default(),
            max_context_tokens: None,
        },
    ];
    for m in &mut maintained {
        ensure_ultracode_effort(m);
    }
    maintained
}

fn claude_permission_modes() -> Vec<PermissionModeOption> {
    vec![
        PermissionModeOption {
            value: "default".into(),
            label: "Supervised".into(),
            description: "Ask before commands and file changes.".into(),
            is_default: false,
        },
        PermissionModeOption {
            value: "acceptEdits".into(),
            label: "Auto-accept edits".into(),
            description: "Auto-approve edits, ask before other actions.".into(),
            is_default: false,
        },
        PermissionModeOption {
            value: "bypassPermissions".into(),
            label: "Full access".into(),
            description: "Allow commands and edits without prompts.".into(),
            is_default: true,
        },
    ]
}

pub fn claude_fallback_capabilities() -> ProviderChatCapabilities {
    ProviderChatCapabilities {
        supports_steering: false,
        models: models(),
        effort_granularity: EffortGranularity::PerSession,
        effort_label_map: claude_effort_label_map(),
        permission_modes: claude_permission_modes(),
        default_permission_mode: Some("bypassPermissions".into()),
        permission_granularity: EffortGranularity::PerSession,
    }
}

fn split_context_suffix(id: &str) -> (&str, Option<&str>) {
    if let Some(open) = id.find('[') {
        if id.ends_with(']') {
            return (&id[..open], Some(&id[open..]));
        }
    }
    (id, None)
}

fn pinned_window(id: &str) -> Option<&str> {
    split_context_suffix(id)
        .1
        .map(|s| s.trim_start_matches('[').trim_end_matches(']'))
}

fn with_pinned_default(
    mut opts: Vec<ContextWindowOption>,
    pinned: Option<&str>,
) -> Vec<ContextWindowOption> {
    if let Some(win) = pinned {
        if opts.iter().any(|o| o.value == win) {
            for o in &mut opts {
                o.is_default = o.value == win;
            }
        }
    }
    opts
}

/// Apply the reference impl's `resolveClaudeApiModelId` trick: when
/// the context window is `"1m"`, the Anthropic API expects the model
/// id to carry a `[1m]` bracket suffix. Any other value (or `None`)
/// returns the id unchanged — as does an id that already carries a
/// bracket suffix (e.g. the SDK-reported `claude-fable-5[1m]`), so a
/// pinned model never double-appends.
pub fn resolve_claude_api_model_id(
    model_id: &str,
    context_window: Option<&str>,
) -> String {
    let already_pinned = split_context_suffix(model_id).1.is_some();
    match context_window {
        Some("1m") if !already_pinned => format!("{model_id}[1m]"),
        _ => model_id.to_string(),
    }
}

const ANTHROPIC_API_BASE: &str = "https://api.anthropic.com";
const ANTHROPIC_API_VERSION: &str = "2023-06-01";
const HARVEST_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Deserialize)]
struct ApiModel {
    id: String,
    #[serde(default)]
    display_name: String,
}

#[derive(Debug, Deserialize)]
struct ApiModelsResponse {
    data: Vec<ApiModel>,
}

#[derive(Debug, Clone)]
pub enum HarvestError {
    NoApiKey,
    HarvestFailed { message: String },
}

impl HarvestError {
    pub fn to_command_string(&self) -> String {
        match self {
            Self::NoApiKey => "claude_no_api_key".into(),
            Self::HarvestFailed { message } => {
                format!("claude_harvest_failed: {message}")
            }
        }
    }
}

#[derive(Default)]
pub struct ClaudeCapabilityCache {
    inner: Mutex<Option<ProviderChatCapabilities>>,
}

impl ClaudeCapabilityCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Return the cached value if present; otherwise run a live
    /// harvest, cache it, and return. Cascades the harvest paths:
    ///
    ///   1. **Sidecar** — calls the SDK's `supportedModels()` via the
    ///      `list-models` RPC method on the claude-agent sidecar.
    ///      Works for every Claude Code user (subscription, OAuth, or
    ///      API key) and surfaces the *deployed* CLI's actual
    ///      effort vocabulary (including levels like `ultracode` the
    ///      bundled SDK type union doesn't enumerate yet).
    ///   2. **Anthropic `/v1/models`** — only when
    ///      `ANTHROPIC_API_KEY` is set. Kept as a fallback for the
    ///      narrow case where the sidecar can't reach the SDK but the
    ///      user has an API key handy.
    ///
    /// The dispatcher falls back to the hand-maintained
    /// [`claude_fallback_capabilities`] when both paths fail.
    pub async fn get_or_harvest(
        &self,
    ) -> Result<ProviderChatCapabilities, HarvestError> {
        {
            let guard = self.inner.lock().await;
            if let Some(cached) = guard.clone() {
                return Ok(cached);
            }
        }
        let result = match harvest_via_sidecar().await {
            Ok(caps) => Ok(caps),
            Err(sidecar_err) => match harvest_via_api().await {
                Ok(caps) => Ok(caps),
                Err(api_err) => {
                    // If the API path bailed only because there's no
                    // key, surface the sidecar's error (more
                    // actionable: install / log into Claude Code);
                    // otherwise surface the API's error.
                    eprintln!(
                        "[claude] sidecar harvest failed: {}",
                        sidecar_err.to_command_string()
                    );
                    Err(match api_err {
                        HarvestError::NoApiKey => sidecar_err,
                        other => other,
                    })
                }
            },
        };
        if let Ok(ref caps) = result {
            let mut guard = self.inner.lock().await;
            *guard = Some(caps.clone());
        }
        result
    }

    pub async fn cached(&self) -> Option<ProviderChatCapabilities> {
        self.inner.lock().await.clone()
    }

    pub async fn invalidate(&self) {
        let mut guard = self.inner.lock().await;
        *guard = None;
    }
}

/// Live-harvest the Claude model list from Anthropic's REST API.
/// Uses the configured API key or bearer token and endpoint; returns
/// [`HarvestError::NoApiKey`] otherwise so the caller (`get_or_harvest`)
/// can fall through to the maintained bundle.
async fn harvest_via_api() -> Result<ProviderChatCapabilities, HarvestError> {
    let settings = super::auth::config_home().and_then(|home| super::auth::read_settings(&home));
    let configured = |name: &str| {
        settings
            .as_ref()
            .and_then(|settings| settings.get("env"))
            .and_then(|env| env.get(name))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
            .or_else(|| std::env::var(name).ok())
    };
    let base = configured("ANTHROPIC_BASE_URL");
    let key = configured("ANTHROPIC_API_KEY");
    let token = configured("ANTHROPIC_AUTH_TOKEN");
    let client = reqwest::Client::builder()
        // A proxy redirect must not forward its x-api-key to another host.
        .redirect(reqwest::redirect::Policy::none())
        .timeout(HARVEST_TIMEOUT)
        .build()
        .map_err(|e| HarvestError::HarvestFailed {
            message: format!("client build: {e}"),
        })?;
    let resp = api_models_request(&client, base.as_deref(), key.as_deref(), token.as_deref())?
        .send()
        .await
        .map_err(|e| HarvestError::HarvestFailed {
            message: format!("request: {e}"),
        })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(HarvestError::HarvestFailed {
            message: format!("HTTP {status}: {body}"),
        });
    }
    let parsed: ApiModelsResponse = resp.json().await.map_err(|e| HarvestError::HarvestFailed {
        message: format!("decode: {e}"),
    })?;
    let caps = build_capabilities_from_live(parsed.data);
    nonempty_catalog(caps)
}

fn nonempty_catalog(caps: ProviderChatCapabilities) -> Result<ProviderChatCapabilities, HarvestError> {
    if caps.models.is_empty() {
        return Err(HarvestError::HarvestFailed {
            message: "API returned an empty model list".into(),
        });
    }
    Ok(caps)
}

fn api_models_request(
    client: &reqwest::Client,
    base: Option<&str>,
    api_key: Option<&str>,
    auth_token: Option<&str>,
) -> Result<reqwest::RequestBuilder, HarvestError> {
    let nonempty = |value: Option<&str>| {
        value
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let key = nonempty(api_key);
    let token = nonempty(auth_token);
    if key.is_none() && token.is_none() {
        return Err(HarvestError::NoApiKey);
    }
    let base = nonempty(base).unwrap_or_else(|| ANTHROPIC_API_BASE.into());
    let endpoint = reqwest::Url::parse(&format!(
        "{}/v1/models?limit=1000",
        base.trim_end_matches('/')
    ))
    .ok()
    .filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some())
    .ok_or_else(|| HarvestError::HarvestFailed {
        message: "invalid ANTHROPIC_BASE_URL".into(),
    })?;
    let request = client
        .get(endpoint)
        .header("anthropic-version", ANTHROPIC_API_VERSION);
    Ok(match token {
        Some(token) => request.bearer_auth(token),
        None => request.header("x-api-key", key.expect("credentials checked above")),
    })
}

fn build_capabilities_from_live(live: Vec<ApiModel>) -> ProviderChatCapabilities {
    let maintained: HashMap<String, ChatModelInfo> = models()
        .into_iter()
        .map(|m| (m.id.clone(), m))
        .collect();
    let merged: Vec<ChatModelInfo> = live
        .into_iter()
        .filter(|m| !m.id.is_empty())
        .map(|m| {
            maintained
                .get(&m.id)
                .cloned()
                .unwrap_or_else(|| infer_model_info(&m.id, &m.display_name))
        })
        .collect();
    ProviderChatCapabilities {
        supports_steering: false,
        models: merged,
        effort_granularity: EffortGranularity::PerSession,
        effort_label_map: claude_effort_label_map(),
        permission_modes: claude_permission_modes(),
        default_permission_mode: Some("bypassPermissions".into()),
        permission_granularity: EffortGranularity::PerSession,
    }
}

fn infer_model_info(id: &str, display_name: &str) -> ChatModelInfo {
    let label = if display_name.trim().is_empty() {
        id.to_string()
    } else {
        display_name.to_string()
    };
    let (base_id, _) = split_context_suffix(id);
    let family = ClaudeFamily::from_id(id);
    let (effort_levels, default_effort, prompt_injected, ctx) = match family {
        f if f.is_flagship() => (
            vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
                "max".into(),
            ],
            Some("high".into()),
            vec!["ultrathink".into()],
            if family == ClaudeFamily::DefaultAlias {
                vec![]
            } else {
                vec![ctx_200k(), ctx_1m_default()]
            },
        ),
        ClaudeFamily::Sonnet => (
            vec!["low".into(), "medium".into(), "high".into()],
            Some("high".into()),
            vec!["ultrathink".into()],
            vec![ctx_200k(), ctx_1m_default()],
        ),
        _ => (vec![], None, vec![], vec![]),
    };
    let context_window_options = with_pinned_default(ctx, pinned_window(id));
    let mut info = ChatModelInfo {
        id: base_id.to_string(),
        label,
        description: None,
        effort_levels,
        default_effort,
        prompt_injected_effort_levels: prompt_injected,
        context_window_options,
        supports_adaptive_thinking: family.is_flagship(),
        supports_thinking_toggle: matches!(family, ClaudeFamily::Haiku),
        supports_fast_mode: false,
        service_tiers: vec![],
        supports_images: true,
        sub_provider: None,
        is_free: false,
        effort_descriptions: Default::default(),
        max_context_tokens: None,
    };
    ensure_ultracode_effort(&mut info);
    info
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum ClaudeFamily {
    Fable,
    Opus,
    Sonnet,
    Haiku,
    DefaultAlias,
    Other,
}

impl ClaudeFamily {
    fn from_id(id: &str) -> Self {
        let (base, _) = split_context_suffix(id);
        let lower = base.to_ascii_lowercase();
        if lower == "default" {
            Self::DefaultAlias
        } else if lower.contains("fable") {
            Self::Fable
        } else if lower.contains("opus") {
            Self::Opus
        } else if lower.contains("sonnet") {
            Self::Sonnet
        } else if lower.contains("haiku") {
            Self::Haiku
        } else {
            Self::Other
        }
    }

    fn is_flagship(self) -> bool {
        matches!(self, Self::Fable | Self::Opus | Self::DefaultAlias)
    }
}

#[derive(Debug, Deserialize)]
struct SdkModelInfo {
    value: String,
    #[serde(default, rename = "displayName")]
    display_name: String,
    #[serde(default)]
    description: String,
    #[serde(default, rename = "supportedEffortLevels")]
    supported_effort_levels: Vec<String>,
    #[serde(default, rename = "supportsAdaptiveThinking")]
    supports_adaptive_thinking: Option<bool>,
    #[allow(dead_code)]
    #[serde(default, rename = "supportsFastMode")]
    supports_fast_mode: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct ListModelsResponse {
    #[serde(default)]
    models: Vec<SdkModelInfo>,
}

/// Live-harvest the Claude model list via the SDK, by sending a
/// `list-models` JSON-RPC request to a transient claude-agent sidecar.
/// Works for every Claude Code user — the SDK uses whatever auth
/// Claude Code already has — and returns the deployed CLI's actual
/// supported model + effort vocabulary.
async fn harvest_via_sidecar() -> Result<ProviderChatCapabilities, HarvestError> {
    let sidecar = crate::agent_provider::claude::sidecar_path::resolve_sidecar_path()
        .map_err(|e| HarvestError::HarvestFailed {
            message: format!("resolve sidecar: {e:?}"),
        })?;
    let claude_binary = which::which("claude").map_err(|_| HarvestError::HarvestFailed {
        message: "claude binary not on PATH (install Claude Code or sign in to it)".into(),
    })?;
    let cwd = std::env::temp_dir().to_string_lossy().to_string();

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
    .map_err(|_| HarvestError::HarvestFailed {
        message: "sidecar spawn timed out".into(),
    })?
    .map_err(|e| HarvestError::HarvestFailed {
        message: format!("sidecar spawn: {e}"),
    })?;

    let response = child
        .request(
            "list-models",
            json!({
                "cwd": cwd,
                "pathToClaudeCodeExecutable": claude_binary.to_string_lossy(),
            }),
        )
        .await;
    let _ = child.shutdown().await;
    let response = response.map_err(|e| HarvestError::HarvestFailed {
        message: format!("list-models RPC: {e}"),
    })?;

    let parsed: ListModelsResponse =
        serde_json::from_value(response).map_err(|e| HarvestError::HarvestFailed {
            message: format!("decode: {e}"),
        })?;

    if parsed.models.is_empty() {
        return Err(HarvestError::HarvestFailed {
            message: "SDK returned an empty model list".into(),
        });
    }

    Ok(build_capabilities_from_sdk(parsed.models))
}

/// The deployed CLI's `supportedModels()` is a *curated picker roster*,
/// not the full launchable surface — Claude Code accepts previous model
/// names via `--model` even when its picker no longer lists them (the
/// `/model` menu itself says "For other/previous model names, specify
/// with --model"). When the live roster carries no entry of a
/// maintained family (e.g. the CLI demoted Opus into its `default`
/// alias), append that family's maintained entries so every launchable
/// model stays individually selectable.
///
/// The `default` alias deliberately does NOT mark any concrete family
/// as present: it tracks the *user's own* configured default (whatever
/// they last picked in `/model`), so it can't stand in for Opus — or
/// any other family.
fn append_missing_maintained_families(merged: &mut Vec<ChatModelInfo>) {
    use std::collections::HashSet;
    let present: HashSet<ClaudeFamily> = merged
        .iter()
        .map(|m| ClaudeFamily::from_id(&m.id))
        .filter(|f| !matches!(f, ClaudeFamily::DefaultAlias | ClaudeFamily::Other))
        .collect();
    for m in models() {
        let family = ClaudeFamily::from_id(&m.id);
        if !matches!(family, ClaudeFamily::DefaultAlias | ClaudeFamily::Other)
            && !present.contains(&family)
        {
            merged.push(m);
        }
    }
}

fn base_model_name(label: &str) -> &str {
    label.split(" (").next().unwrap_or(label).trim()
}

fn dedupe_default_alias(merged: &mut Vec<ChatModelInfo>) {
    let Some(default_idx) = merged
        .iter()
        .position(|m| m.id.eq_ignore_ascii_case("default"))
    else {
        return;
    };
    let default_base = base_model_name(&merged[default_idx].label).to_string();
    let twin_idx = merged.iter().enumerate().position(|(i, m)| {
        i != default_idx && base_model_name(&m.label) == default_base
    });
    let Some(twin_idx) = twin_idx else { return };

    merged.remove(default_idx);
    let twin_pos = if twin_idx > default_idx { twin_idx - 1 } else { twin_idx };
    let twin = &mut merged[twin_pos];
    let already_marked = twin
        .description
        .as_deref()
        .is_some_and(|d| d.starts_with("Recommended"));
    if !already_marked {
        twin.description = Some(match twin.description.take() {
            Some(d) => format!("Recommended · {d}"),
            None => "Recommended".to_string(),
        });
    }
    let twin_row = merged.remove(twin_pos);
    merged.insert(0, twin_row);
}

fn build_capabilities_from_sdk(
    sdk_models: Vec<SdkModelInfo>,
) -> ProviderChatCapabilities {
    let maintained: HashMap<String, ChatModelInfo> = models()
        .into_iter()
        .map(|m| (m.id.clone(), m))
        .collect();
    let mut merged: Vec<ChatModelInfo> = sdk_models
        .into_iter()
        .filter(|m| !m.value.is_empty())
        .map(|sdk| merge_sdk_with_maintained(sdk, &maintained))
        .collect();
    // Order matters: append the missing maintained families FIRST, then
    // fold the `default` alias. The append exists precisely for the
    // roster shape where the CLI demoted a family into its `default`
    // alias (alias present, no concrete row) — deduping first would keep
    // the promoted alias row and the append would then re-add the same
    // concrete model, recreating the duplicate pair the dedupe exists to
    // remove.
    append_missing_maintained_families(&mut merged);
    dedupe_default_alias(&mut merged);
    ProviderChatCapabilities {
        supports_steering: false,
        models: merged,
        effort_granularity: EffortGranularity::PerSession,
        effort_label_map: claude_effort_label_map(),
        permission_modes: claude_permission_modes(),
        default_permission_mode: Some("bypassPermissions".into()),
        permission_granularity: EffortGranularity::PerSession,
    }
}

const ALIAS_CANONICAL_IDS: &[(&str, &str)] = &[
    ("default", "claude-opus-4-8"),
    ("opus", "claude-opus-4-8"),
    ("fable", "claude-fable-5"),
    ("sonnet", "claude-sonnet-4-6"),
    ("haiku", "claude-haiku-4-5"),
];

fn canonical_id_for_alias(id: &str) -> Option<&'static str> {
    let lower = id.to_ascii_lowercase();
    ALIAS_CANONICAL_IDS
        .iter()
        .find(|(alias, _)| *alias == lower)
        .map(|(_, canonical)| *canonical)
}

fn alias_description_from_canonical(canonical: &ChatModelInfo) -> Option<String> {
    let blurb = canonical.description.as_deref()?;
    let version = canonical
        .label
        .strip_prefix("Claude ")
        .unwrap_or(canonical.label.as_str());
    let defaults_to_1m = canonical
        .context_window_options
        .iter()
        .any(|o| o.is_default && o.value == "1m");
    let prefix = if defaults_to_1m {
        format!("{version} with 1M context")
    } else {
        version.to_string()
    };
    Some(format!("{prefix} · {blurb}"))
}

fn concrete_name_from_description(description: &str) -> Option<String> {
    let first = description.split(" · ").next()?.trim();
    let stripped = first.strip_suffix(" with 1M context").unwrap_or(first);
    let mut words = stripped.split_whitespace();
    let family = words.next()?;
    let version = words.next()?;
    if words.next().is_some() {
        return None;
    }
    let family_ok = family
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_uppercase())
        && family.chars().all(|c| c.is_ascii_alphabetic());
    let version_ok = version.chars().any(|c| c.is_ascii_digit())
        && version.chars().all(|c| c.is_ascii_digit() || c == '.');
    (family_ok && version_ok).then(|| format!("Claude {family} {version}"))
}

fn split_currently_clause(description: &str) -> Option<(String, String)> {
    const OPEN: &str = "(currently ";
    let start = description.find(OPEN)?;
    let rest = &description[start + OPEN.len()..];
    let end = rest.find(')')?;
    let concrete = concrete_name_from_description(rest[..end].trim())?;
    let remainder = format!(
        "{} {}",
        description[..start].trim_end(),
        rest[end + 1..].trim_start()
    );
    Some((remainder.trim().to_string(), concrete))
}

fn promote_alias_row(
    base_id: &str,
    label: String,
    description: Option<String>,
    maintained: &HashMap<String, ChatModelInfo>,
) -> (String, Option<String>) {
    let alias_canonical = canonical_id_for_alias(base_id);
    let label_is_versionless = !label.chars().any(|c| c.is_ascii_digit());
    if alias_canonical.is_none() && !label_is_versionless {
        return (label, description);
    }
    let from_desc = description
        .as_deref()
        .and_then(concrete_name_from_description);
    let desc_carries_name = from_desc.is_some();
    let currently = (!desc_carries_name)
        .then(|| description.as_deref().and_then(split_currently_clause))
        .flatten();
    let from_label = (!label_is_versionless)
        .then(|| base_model_name(&label))
        .map(|name| name.strip_prefix("Claude ").unwrap_or(name))
        .and_then(concrete_name_from_description);
    let from_currently = currently.as_ref().map(|(_, name)| name.clone());
    let Some(concrete) = from_desc.or(from_currently).or(from_label).or_else(|| {
        alias_canonical
            .and_then(|cid| maintained.get(cid))
            .or_else(|| maintained.get(base_id))
            .map(|c| c.label.clone())
    }) else {
        return (label, description);
    };
    let qualifier = label.find('(').map(|i| label[i..].trim().to_string());
    let recommended = base_id.eq_ignore_ascii_case("default")
        || qualifier
            .as_deref()
            .is_some_and(|q| q.eq_ignore_ascii_case("(recommended)"));
    let promoted_label = match &qualifier {
        Some(q) if !recommended => format!("{concrete} {q}"),
        _ => concrete,
    };
    let blurb = description
        .as_deref()
        .map(|d| {
            if let Some((remainder, _)) = &currently {
                remainder.clone()
            } else if desc_carries_name {
                d.split_once(" · ")
                    .map(|(_, rest)| rest.to_string())
                    .unwrap_or_default()
            } else {
                d.to_string()
            }
        })
        .filter(|s| !s.is_empty());
    let promoted_description = if recommended {
        Some(match blurb {
            Some(b) => format!("Recommended · {b}"),
            None => "Recommended".to_string(),
        })
    } else {
        blurb
    };
    (promoted_label, promoted_description)
}

/// Merge a single SDK model record with hand-maintained metadata. The
/// SDK is authoritative for the live model id, display name, and
/// effort vocabulary (since the deployed CLI is sometimes ahead of
/// the bundled types); the maintained map fills in Codemux-specific
/// UX bits the SDK doesn't surface (context windows, prompt-injected
/// `ultrathink`, default effort, the Haiku thinking toggle). Family
/// inference covers ids the maintained map doesn't know — including
/// the CLI's alias ids (`default`, `sonnet`, `haiku`) and ids with a
/// pinned context suffix (`claude-fable-5[1m]`, looked up by base id).
fn merge_sdk_with_maintained(
    sdk: SdkModelInfo,
    maintained: &HashMap<String, ChatModelInfo>,
) -> ChatModelInfo {
    let base_id = split_context_suffix(&sdk.value).0.to_string();
    let pinned = pinned_window(&sdk.value).map(str::to_string);
    let known = maintained.get(&base_id).cloned();
    let inferred = infer_model_info(&sdk.value, &sdk.display_name);

    let effort_levels = if !sdk.supported_effort_levels.is_empty() {
        sdk.supported_effort_levels.clone()
    } else {
        known
            .as_ref()
            .map(|k| k.effort_levels.clone())
            .unwrap_or_else(|| inferred.effort_levels.clone())
    };
    let supported = |cand: Option<String>| cand.filter(|c| effort_levels.contains(c));
    let default_effort = supported(known.as_ref().and_then(|k| k.default_effort.clone()))
        .or_else(|| supported(inferred.default_effort.clone()))
        .or_else(|| supported(Some("high".into())))
        .or_else(|| effort_levels.first().cloned());
    let prompt_injected_effort_levels = known
        .as_ref()
        .map(|k| k.prompt_injected_effort_levels.clone())
        .unwrap_or_else(|| inferred.prompt_injected_effort_levels.clone());
    let context_window_options = with_pinned_default(
        known
            .as_ref()
            .map(|k| k.context_window_options.clone())
            .unwrap_or_else(|| inferred.context_window_options.clone()),
        pinned.as_deref(),
    );

    let label = if sdk.display_name.trim().is_empty() {
        base_id.clone()
    } else {
        sdk.display_name
    };
    let description = if !sdk.description.trim().is_empty() {
        Some(sdk.description)
    } else if let Some(known_desc) = known.as_ref().and_then(|k| k.description.clone()) {
        Some(known_desc)
    } else {
        canonical_id_for_alias(&base_id)
            .and_then(|cid| maintained.get(cid))
            .and_then(alias_description_from_canonical)
    };
    let (label, description) = promote_alias_row(&base_id, label, description, maintained);

    let mut merged = ChatModelInfo {
        id: base_id,
        label,
        description,
        effort_levels,
        default_effort,
        prompt_injected_effort_levels,
        context_window_options,
        supports_adaptive_thinking: sdk.supports_adaptive_thinking.unwrap_or_else(|| {
            known
                .as_ref()
                .map(|k| k.supports_adaptive_thinking)
                .unwrap_or(inferred.supports_adaptive_thinking)
        }),
        supports_thinking_toggle: known
            .as_ref()
            .map(|k| k.supports_thinking_toggle)
            .unwrap_or(inferred.supports_thinking_toggle),
        supports_fast_mode: false,
        service_tiers: vec![],
        supports_images: true,
        sub_provider: None,
        is_free: false,
        effort_descriptions: Default::default(),
        max_context_tokens: None,
    };
    ensure_ultracode_effort(&mut merged);
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_readiness_empty_api_catalog_falls_back() {
        for response in [json!({"data": []}), json!({"data": [{"id":""}]})] {
            let response: ApiModelsResponse = serde_json::from_value(response).unwrap();
            assert!(matches!(
                nonempty_catalog(build_capabilities_from_live(response.data)),
                Err(HarvestError::HarvestFailed { .. })
            ));
        }
        assert!(
            nonempty_catalog(build_capabilities_from_live(vec![ApiModel {
                id: "claude-haiku-4-5".into(),
                display_name: "Haiku".into(),
            }]))
            .is_ok()
        );
    }

    #[test]
    fn proxy_readiness_api_harvest_uses_endpoint_and_auth_precedence() {
        let client = reqwest::Client::new();
        for (base, key, token, header, expected, url) in [
            (
                Some("http://localhost:8080/proxy/"),
                Some("test-key"),
                Some("test-token"),
                "authorization",
                "Bearer test-token",
                "http://localhost:8080/proxy/v1/models?limit=1000",
            ),
            (
                Some("https://proxy.example"),
                None,
                Some("test-token"),
                "authorization",
                "Bearer test-token",
                "https://proxy.example/v1/models?limit=1000",
            ),
            (
                None,
                Some("test-key"),
                None,
                "x-api-key",
                "test-key",
                "https://api.anthropic.com/v1/models?limit=1000",
            ),
        ] {
            let request = api_models_request(&client, base, key, token)
                .unwrap()
                .build()
                .unwrap();
            assert_eq!(request.url().as_str(), url);
            assert_eq!(request.headers()[header], expected);
            if header == "authorization" {
                assert!(!request.headers().contains_key("x-api-key"));
            } else {
                assert!(!request.headers().contains_key("authorization"));
            }
        }
        assert!(matches!(
            api_models_request(&client, Some("https://proxy.example"), None, Some(" ")),
            Err(HarvestError::NoApiKey)
        ));
        assert!(matches!(
            api_models_request(&client, Some("invalid endpoint"), Some("test-key"), None),
            Err(HarvestError::HarvestFailed { .. })
        ));
    }

    #[test]
    fn fallback_includes_core_roster() {
        let caps = claude_fallback_capabilities();
        let ids: Vec<&str> = caps.models.iter().map(|m| m.id.as_str()).collect();
        for id in ["claude-fable-5", "claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-4-6", "claude-haiku-4-5"] {
            assert!(ids.contains(&id), "{id} should be in the maintained list");
        }
        assert_eq!(caps.effort_granularity, EffortGranularity::PerSession);
        assert_eq!(caps.models[0].id, "claude-opus-4-8");
        let find = |id: &str| caps.models.iter().find(|m| m.id == id).unwrap();
        for id in ["claude-fable-5", "claude-opus-4-7"] {
            assert!(
                find(id).prompt_injected_effort_levels.contains(&"ultrathink".to_string()),
                "{id} should offer ultrathink"
            );
        }
        assert!(find("claude-fable-5").supports_adaptive_thinking);
    }

    #[test]
    fn every_multi_option_model_defaults_to_the_largest_context_window() {
        fn size_rank(value: &str) -> u32 {
            match value {
                "200k" => 200_000,
                "1m" => 1_000_000,
                other => other
                    .trim_end_matches(|c: char| !c.is_ascii_digit())
                    .parse()
                    .unwrap_or(0),
            }
        }

        let caps = claude_fallback_capabilities();
        for model in &caps.models {
            if model.context_window_options.len() <= 1 {
                continue;
            }
            let default_option = model
                .context_window_options
                .iter()
                .find(|o| o.is_default)
                .unwrap_or_else(|| {
                    panic!(
                        "model {} has multiple context windows but no default",
                        model.id
                    )
                });
            let max_rank = model
                .context_window_options
                .iter()
                .map(|o| size_rank(&o.value))
                .max()
                .unwrap();
            assert_eq!(
                size_rank(&default_option.value),
                max_rank,
                "model {} default context window must be the largest option",
                model.id,
            );
        }
    }

    #[test]
    fn haiku_has_no_effort_or_context_window() {
        let caps = claude_fallback_capabilities();
        let haiku = caps.models.iter().find(|m| m.id == "claude-haiku-4-5").unwrap();
        assert!(haiku.effort_levels.is_empty());
        assert!(haiku.prompt_injected_effort_levels.is_empty());
        assert!(haiku.context_window_options.is_empty());
        assert!(haiku.supports_thinking_toggle);
    }

    #[test]
    fn opus_45_has_no_ultrathink_no_1m() {
        let caps = claude_fallback_capabilities();
        let opus45 = caps.models.iter().find(|m| m.id == "claude-opus-4-5").unwrap();
        assert!(opus45.prompt_injected_effort_levels.is_empty());
        assert!(opus45.context_window_options.is_empty());
    }

    #[test]
    fn resolve_api_model_id_appends_only_a_non_default_1m_bracket() {
        for (id, window, expected) in [
            ("claude-opus-4-7", Some("1m"), "claude-opus-4-7[1m]"),
            ("claude-opus-4-7", Some("200k"), "claude-opus-4-7"),
            ("claude-opus-4-7", None, "claude-opus-4-7"),
            ("claude-sonnet-4-6", Some(""), "claude-sonnet-4-6"),
            ("claude-fable-5[1m]", Some("1m"), "claude-fable-5[1m]"),
        ] {
            assert_eq!(resolve_claude_api_model_id(id, window), expected, "{id} {window:?}");
        }
    }

    #[test]
    fn split_context_suffix_handles_pinned_and_bare_ids() {
        assert_eq!(
            split_context_suffix("claude-fable-5[1m]"),
            ("claude-fable-5", Some("[1m]"))
        );
        assert_eq!(split_context_suffix("claude-opus-4-8"), ("claude-opus-4-8", None));
        assert_eq!(split_context_suffix("weird[id"), ("weird[id", None));
    }

    #[test]
    fn every_listed_model_supports_images() {
        let caps = claude_fallback_capabilities();
        for model in &caps.models {
            assert!(
                model.supports_images,
                "{} should expose supports_images=true",
                model.id
            );
        }
    }

    #[test]
    fn label_map_covers_all_effort_levels() {
        let caps = claude_fallback_capabilities();
        assert_eq!(caps.effort_label_map.get("xhigh").map(String::as_str), Some("Extra High"));
        assert_eq!(caps.effort_label_map.get("ultracode").map(String::as_str), Some("Ultracode"));
        assert_eq!(caps.effort_label_map.get("ultrathink").map(String::as_str), Some("Ultrathink"));
    }

    #[test]
    fn maintained_effort_vocab_matches_the_deployed_cli() {
        let caps = claude_fallback_capabilities();
        for id in ["claude-fable-5", "claude-opus-4-8", "claude-opus-4-7"] {
            let m = caps
                .models
                .iter()
                .find(|m| m.id == id)
                .unwrap_or_else(|| panic!("{id} should be in the maintained list"));
            assert_eq!(
                m.effort_levels,
                vec!["low", "medium", "high", "xhigh", "max", "ultracode"],
                "{id} effort vocabulary must mirror the deployed CLI"
            );
            assert_eq!(
                m.default_effort.as_deref(),
                Some("high"),
                "{id} default effort must match the CLI's `(default)` marker"
            );
            let default_ctx = m.context_window_options.iter().find(|o| o.is_default);
            assert_eq!(default_ctx.map(|o| o.value.as_str()), Some("1m"), "{id} default window");
        }
    }

    #[test]
    fn family_inference_from_id_handles_each_known_prefix() {
        assert_eq!(ClaudeFamily::from_id("claude-fable-5"), ClaudeFamily::Fable);
        assert_eq!(ClaudeFamily::from_id("claude-opus-9-0"), ClaudeFamily::Opus);
        assert_eq!(ClaudeFamily::from_id("claude-sonnet-5-0"), ClaudeFamily::Sonnet);
        assert_eq!(ClaudeFamily::from_id("claude-haiku-5-0"), ClaudeFamily::Haiku);
        assert_eq!(ClaudeFamily::from_id("default"), ClaudeFamily::DefaultAlias);
        assert_eq!(ClaudeFamily::from_id("xyzzy-thing"), ClaudeFamily::Other);
        assert_eq!(ClaudeFamily::from_id("Claude-OPUS-9"), ClaudeFamily::Opus);
        assert_eq!(
            ClaudeFamily::from_id("claude-fable-5[1m]"),
            ClaudeFamily::Fable
        );
    }

    #[test]
    fn infer_opus_gets_full_effort_and_1m() {
        let info = infer_model_info("claude-opus-9-9", "Claude Opus 9.9");
        assert_eq!(
            info.effort_levels,
            vec!["low", "medium", "high", "xhigh", "max", "ultracode"]
        );
        assert_eq!(info.default_effort.as_deref(), Some("high"));
        assert!(
            info.prompt_injected_effort_levels
                .contains(&"ultrathink".to_string())
        );
        assert!(info.context_window_options.iter().any(|o| o.value == "1m"));
        assert!(info.supports_adaptive_thinking);
        assert_eq!(info.label, "Claude Opus 9.9");
    }

    #[test]
    fn infer_fable_is_flagship_tier() {
        let info = infer_model_info("claude-fable-6", "Claude Fable 6");
        assert_eq!(info.default_effort.as_deref(), Some("high"));
        assert!(info.supports_adaptive_thinking);
        assert!(
            info.prompt_injected_effort_levels
                .contains(&"ultrathink".to_string())
        );
        assert!(info.context_window_options.iter().any(|o| o.value == "1m"));
    }

    #[test]
    fn infer_default_alias_is_flagship_without_context_picker() {
        let info = infer_model_info("default", "Default (recommended)");
        assert_eq!(info.default_effort.as_deref(), Some("high"));
        assert!(info.supports_adaptive_thinking);
        assert!(info.context_window_options.is_empty());
    }

    #[test]
    fn infer_pinned_suffix_normalizes_id_and_keeps_a_consistent_picker() {
        let info = infer_model_info("claude-fable-5[1m]", "Fable 5");
        assert_eq!(info.id, "claude-fable-5", "id must be normalized to base");
        let values: Vec<&str> = info
            .context_window_options
            .iter()
            .map(|o| o.value.as_str())
            .collect();
        assert_eq!(values, vec!["200k", "1m"]);
        let default = info
            .context_window_options
            .iter()
            .find(|o| o.is_default)
            .unwrap();
        assert_eq!(default.value, "1m", "pinned window must be the default");
        assert_eq!(info.default_effort.as_deref(), Some("high"));
    }

    #[test]
    fn infer_pinned_non_default_window_becomes_the_picker_default() {
        let info = infer_model_info("claude-opus-9-9[200k]", "Opus 9.9");
        assert_eq!(info.id, "claude-opus-9-9");
        let default = info
            .context_window_options
            .iter()
            .find(|o| o.is_default)
            .unwrap();
        assert_eq!(default.value, "200k");
    }

    #[test]
    fn infer_sonnet_gets_three_efforts_and_1m_and_falls_back_to_id_when_label_empty() {
        let info = infer_model_info("claude-sonnet-5-0", "");
        assert_eq!(info.effort_levels, vec!["low", "medium", "high"]);
        assert_eq!(info.default_effort.as_deref(), Some("high"));
        assert!(info.context_window_options.iter().any(|o| o.value == "1m"));
        assert_eq!(info.label, "claude-sonnet-5-0");
    }

    #[test]
    fn infer_haiku_is_conservative_no_effort_no_1m() {
        let info = infer_model_info("claude-haiku-9-0", "Haiku 9");
        assert!(info.effort_levels.is_empty());
        assert!(info.context_window_options.is_empty());
        assert!(info.supports_thinking_toggle);
        assert!(!info.supports_adaptive_thinking);
    }

    #[test]
    fn infer_unknown_family_gets_minimal_metadata() {
        let info = infer_model_info("some-future-model", "Future Model");
        assert!(info.effort_levels.is_empty());
        assert!(info.context_window_options.is_empty());
    }

    #[test]
    fn merge_uses_maintained_metadata_for_known_ids() {
        let live = vec![ApiModel {
            id: "claude-opus-4-7".into(),
            display_name: "DIFFERENT NAME".into(),
        }];
        let caps = build_capabilities_from_live(live);
        let opus47 = &caps.models[0];
        assert_eq!(opus47.id, "claude-opus-4-7");
        assert_eq!(opus47.label, "Claude Opus 4.7");
    }

    #[test]
    fn merge_surfaces_unknown_ids_via_inference() {
        let live = vec![ApiModel {
            id: "claude-opus-9-9".into(),
            display_name: "Claude Opus 9.9".into(),
        }];
        let caps = build_capabilities_from_live(live);
        let new = &caps.models[0];
        assert_eq!(new.id, "claude-opus-9-9");
        assert_eq!(new.label, "Claude Opus 9.9");
        assert_eq!(
            new.effort_levels,
            vec!["low", "medium", "high", "xhigh", "max", "ultracode"]
        );
    }

    #[test]
    fn merge_skips_empty_ids() {
        let live = vec![
            ApiModel { id: "".into(), display_name: "".into() },
            ApiModel {
                id: "claude-opus-4-7".into(),
                display_name: "Opus 4.7".into(),
            },
        ];
        let caps = build_capabilities_from_live(live);
        assert_eq!(caps.models.len(), 1);
    }

    #[test]
    fn merge_carries_the_correct_provider_chrome() {
        for caps in [build_capabilities_from_live(vec![]), build_capabilities_from_sdk(vec![])] {
            assert_eq!(caps.effort_granularity, EffortGranularity::PerSession);
            assert_eq!(caps.default_permission_mode.as_deref(), Some("bypassPermissions"));
            assert!(caps.permission_modes.iter().any(|m| m.value == "bypassPermissions"));
        }
    }

    #[test]
    fn harvest_error_command_strings_have_stable_prefixes() {
        assert_eq!(HarvestError::NoApiKey.to_command_string(), "claude_no_api_key");
        assert!(
            HarvestError::HarvestFailed { message: "x".into() }
                .to_command_string()
                .starts_with("claude_harvest_failed:")
        );
    }

    fn sdk_model(
        value: &str,
        display: &str,
        effort: &[&str],
        adaptive: Option<bool>,
        fast: Option<bool>,
    ) -> SdkModelInfo {
        SdkModelInfo {
            value: value.into(),
            display_name: display.into(),
            description: "".into(),
            supported_effort_levels: effort.iter().map(|s| s.to_string()).collect(),
            supports_adaptive_thinking: adaptive,
            supports_fast_mode: fast,
        }
    }

    #[test]
    fn concrete_name_parses_only_version_segments() {
        assert_eq!(
            concrete_name_from_description("Opus 4.8 with 1M context · Best for everyday, complex tasks")
                .as_deref(),
            Some("Claude Opus 4.8"),
        );
        assert_eq!(
            concrete_name_from_description("Haiku 4.5 · Fastest for quick answers").as_deref(),
            Some("Claude Haiku 4.5"),
        );
        assert_eq!(
            concrete_name_from_description("Fable 5 · Most capable for your hardest tasks")
                .as_deref(),
            Some("Claude Fable 5"),
        );
        assert!(concrete_name_from_description("Best for everyday, complex tasks").is_none());
        assert!(concrete_name_from_description("Fast responses").is_none());
        assert!(concrete_name_from_description("").is_none());
    }

    #[test]
    fn sdk_merge_promotes_alias_rows_to_concrete_names() {
        let efforts = &["low", "medium", "high", "xhigh", "max"];
        let mut default_row =
            sdk_model("default", "Default (recommended)", efforts, Some(true), Some(false));
        default_row.description =
            "Opus 5 with 1M context · Best for everyday, complex tasks".into();
        let mut opus_row = sdk_model("opus", "Opus (1M context)", efforts, Some(true), Some(false));
        opus_row.description = "Opus 5 with 1M context · Best for everyday, complex tasks".into();
        let mut fable_row = sdk_model("fable", "Fable", efforts, Some(true), None);
        fable_row.description =
            "Fable 5 · Most capable for your hardest and longest-running tasks".into();

        let caps = build_capabilities_from_sdk(vec![default_row, opus_row, fable_row]);

        assert!(caps.models.iter().all(|m| m.id != "default"));
        let opus_m = &caps.models[0];
        assert_eq!(opus_m.id, "opus");
        assert_eq!(opus_m.label, "Claude Opus 5 (1M context)");
        assert_eq!(
            opus_m.description.as_deref(),
            Some("Recommended · Best for everyday, complex tasks"),
        );

        let fable_m = caps.models.iter().find(|m| m.id == "fable").unwrap();
        assert_eq!(fable_m.label, "Claude Fable 5");
        assert_eq!(
            fable_m.description.as_deref(),
            Some("Most capable for your hardest and longest-running tasks"),
        );
    }

    #[test]
    fn sdk_merge_promotes_full_id_rows_with_nickname_labels() {
        let mut fable = sdk_model(
            "claude-fable-5",
            "Fable",
            &["low", "medium", "high", "xhigh", "max"],
            Some(true),
            None,
        );
        fable.description =
            "Fable 5 · Most capable for your hardest and longest-running tasks".into();
        let caps = build_capabilities_from_sdk(vec![fable]);
        let m = caps.models.iter().find(|m| m.id == "claude-fable-5").unwrap();
        assert_eq!(m.label, "Claude Fable 5");
        assert_eq!(
            m.description.as_deref(),
            Some("Most capable for your hardest and longest-running tasks"),
        );
    }

    #[test]
    fn dedupe_keeps_default_row_when_no_twin_exists() {
        let mut default_row = sdk_model(
            "default",
            "Default (recommended)",
            &["low", "medium", "high"],
            Some(true),
            None,
        );
        default_row.description = "Opus 5 with 1M context · Best for everyday, complex tasks".into();
        let mut haiku = sdk_model("haiku", "Haiku", &["low"], Some(false), None);
        haiku.description = "Haiku 4.5 · Fastest for quick answers".into();
        let caps = build_capabilities_from_sdk(vec![default_row, haiku]);
        let m = caps.models.iter().find(|m| m.id == "default").unwrap();
        assert_eq!(m.label, "Claude Opus 5");
        assert_eq!(
            m.description.as_deref(),
            Some("Recommended · Best for everyday, complex tasks"),
        );
    }

    #[test]
    fn sdk_merge_promotes_description_less_alias_from_canonical() {
        let sonnet = sdk_model("sonnet", "Sonnet", &["low", "medium", "high"], Some(true), None);
        let caps = build_capabilities_from_sdk(vec![sonnet]);
        let m = caps.models.iter().find(|m| m.id == "sonnet").unwrap();
        assert_eq!(m.label, "Claude Sonnet 4.6");
        assert_eq!(m.description.as_deref(), Some("Fast and capable"));
    }

    #[test]
    fn sdk_merge_leaves_full_id_rows_unpromoted() {
        let mut row = sdk_model(
            "claude-opus-4-8",
            "Claude Opus 4.8",
            &["low", "medium", "high", "xhigh", "max"],
            Some(true),
            Some(true),
        );
        row.description = "Best for everyday, complex tasks".into();
        let caps = build_capabilities_from_sdk(vec![row]);
        let m = caps.models.iter().find(|m| m.id == "claude-opus-4-8").unwrap();
        assert_eq!(m.label, "Claude Opus 4.8");
        assert_eq!(m.description.as_deref(), Some("Best for everyday, complex tasks"));
    }

    #[test]
    fn sdk_merge_uses_sdk_effort_levels_for_a_known_id() {
        let live = vec![sdk_model(
            "claude-opus-4-7",
            "Claude Opus 4.7",
            &["low", "medium", "high", "xhigh", "max", "ultracode", "newlevel"],
            Some(true),
            Some(false),
        )];
        let caps = build_capabilities_from_sdk(live);
        let opus = &caps.models[0];
        assert!(opus.effort_levels.contains(&"newlevel".to_string()));
        assert_eq!(
            opus.effort_levels.iter().filter(|l| *l == "ultracode").count(),
            1,
            "an SDK-reported `ultracode` must not be appended a second time"
        );
        assert!(opus.context_window_options.iter().any(|o| o.value == "1m"));
        assert!(
            opus.prompt_injected_effort_levels
                .contains(&"ultrathink".to_string())
        );
    }

    #[test]
    fn sdk_merge_surfaces_unknown_id_with_inferred_metadata() {
        let live = vec![sdk_model(
            "claude-opus-5-0",
            "Claude Opus 5.0",
            &["low", "medium", "high", "xhigh", "max"],
            Some(true),
            Some(false),
        )];
        let caps = build_capabilities_from_sdk(live);
        let new = &caps.models[0];
        assert_eq!(new.id, "claude-opus-5-0");
        assert_eq!(new.label, "Claude Opus 5.0");
        assert_eq!(
            new.effort_levels,
            vec!["low", "medium", "high", "xhigh", "max", "ultracode"]
        );
        assert!(new.context_window_options.iter().any(|o| o.value == "1m"));
        assert!(
            new.prompt_injected_effort_levels
                .contains(&"ultrathink".to_string())
        );
    }

    #[test]
    fn sdk_merge_withholds_ultracode_without_xhigh() {
        let live = vec![sdk_model(
            "claude-sonnet-4-6",
            "Claude Sonnet 4.6",
            &["low", "medium", "high"],
            Some(false),
            None,
        )];
        let caps = build_capabilities_from_sdk(live);
        let sonnet = caps
            .models
            .iter()
            .find(|m| m.id == "claude-sonnet-4-6")
            .expect("the live Sonnet row should survive the merge");
        assert_eq!(sonnet.effort_levels, vec!["low", "medium", "high"]);
    }

    #[test]
    fn sdk_merge_falls_back_to_maintained_when_sdk_reports_no_effort() {
        let live = vec![sdk_model("claude-opus-4-7", "Claude Opus 4.7", &[], None, None)];
        let caps = build_capabilities_from_sdk(live);
        let opus = &caps.models[0];
        assert_eq!(
            opus.effort_levels,
            vec!["low", "medium", "high", "xhigh", "max", "ultracode"]
        );
    }

    #[test]
    fn sdk_merge_skips_empty_value_records() {
        let live = vec![
            sdk_model("", "", &["low"], None, None),
            sdk_model("claude-opus-4-7", "Claude Opus 4.7", &["low"], None, None),
        ];
        let caps = build_capabilities_from_sdk(live);
        assert!(caps.models.iter().all(|m| !m.id.is_empty()));
        assert_eq!(caps.models[0].id, "claude-opus-4-7");
        assert_eq!(
            caps.models
                .iter()
                .filter(|m| ClaudeFamily::from_id(&m.id) == ClaudeFamily::Opus)
                .count(),
            1,
        );
    }

    #[test]
    fn sdk_merge_normalizes_pinned_fable_id_to_a_consistent_picker() {
        let live = vec![sdk_model(
            "claude-fable-5[1m]",
            "Fable 5",
            &["low", "medium", "high", "xhigh", "max"],
            Some(true),
            None,
        )];
        let caps = build_capabilities_from_sdk(live);
        let fable = caps
            .models
            .iter()
            .find(|m| m.id == "claude-fable-5")
            .expect("pinned id must be normalized to base");
        assert_eq!(fable.label, "Fable 5");
        assert_eq!(fable.default_effort.as_deref(), Some("high"));
        let values: Vec<&str> = fable
            .context_window_options
            .iter()
            .map(|o| o.value.as_str())
            .collect();
        assert_eq!(values, vec!["200k", "1m"]);
        assert_eq!(
            fable
                .context_window_options
                .iter()
                .find(|o| o.is_default)
                .unwrap()
                .value,
            "1m",
        );
        assert!(
            fable
                .prompt_injected_effort_levels
                .contains(&"ultrathink".to_string())
        );
        assert!(fable.supports_adaptive_thinking);
        assert_eq!(
            caps.models.iter().filter(|m| m.id == "claude-fable-5").count(),
            1,
        );
    }

    #[test]
    fn sdk_merge_alias_ids_get_family_default_effort_not_first_level() {
        let live = vec![
            sdk_model(
                "default",
                "Default (recommended)",
                &["low", "medium", "high", "xhigh", "max"],
                Some(true),
                Some(true),
            ),
            sdk_model(
                "sonnet",
                "Sonnet",
                &["low", "medium", "high", "max"],
                Some(true),
                None,
            ),
            sdk_model("haiku", "Haiku", &[], None, None),
        ];
        let caps = build_capabilities_from_sdk(live);
        assert!(caps.models.iter().all(|m| m.id != "default"));
        assert_eq!(caps.models[0].id, "claude-opus-4-8");
        assert!(
            caps.models[0]
                .description
                .as_deref()
                .is_some_and(|d| d.starts_with("Recommended")),
        );
        assert!(!caps.models[0].supports_fast_mode);
        let sonnet = caps.models.iter().find(|m| m.id == "sonnet").unwrap();
        assert_eq!(sonnet.default_effort.as_deref(), Some("high"));
        let haiku = caps.models.iter().find(|m| m.id == "haiku").unwrap();
        assert_eq!(haiku.default_effort, None);
        assert!(haiku.supports_thinking_toggle);
    }

    #[test]
    fn sdk_merge_default_effort_must_be_in_the_live_vocabulary() {
        let live = vec![sdk_model(
            "claude-opus-4-8",
            "Claude Opus 4.8",
            &["low", "medium", "high"],
            Some(true),
            None,
        )];
        let caps = build_capabilities_from_sdk(live);
        assert_eq!(caps.models[0].default_effort.as_deref(), Some("high"));
    }

    #[test]
    fn sdk_merge_appends_opus_when_live_roster_omits_the_family() {
        let live = vec![
            sdk_model("default", "Default (recommended)", &["low", "medium", "high", "xhigh", "max"], Some(true), Some(true)),
            sdk_model("claude-fable-5[1m]", "Fable 5", &["low", "medium", "high", "xhigh", "max"], Some(true), None),
            sdk_model("sonnet", "Sonnet", &["low", "medium", "high", "max"], Some(true), None),
            sdk_model("haiku", "Haiku", &[], None, None),
        ];
        let caps = build_capabilities_from_sdk(live);
        let ids: Vec<&str> = caps.models.iter().map(|m| m.id.as_str()).collect();
        assert!(!ids.contains(&"default"));
        assert_eq!(ids[0], "claude-opus-4-8");
        assert_eq!(&ids[1..4], &["claude-fable-5", "sonnet", "haiku"]);
        for opus in ["claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5"] {
            assert!(ids.contains(&opus), "{opus} should be appended");
        }
        assert_eq!(
            ids.iter().filter(|id| **id == "claude-opus-4-8").count(),
            1,
            "the alias fold must not leave a duplicate Opus 4.8 row"
        );
        assert!(!ids.contains(&"claude-sonnet-4-6"));
        assert!(!ids.contains(&"claude-haiku-4-5"));
        let opus48 = caps.models.iter().find(|m| m.id == "claude-opus-4-8").unwrap();
        assert_eq!(opus48.label, "Claude Opus 4.8");
        assert_eq!(opus48.default_effort.as_deref(), Some("high"));
        assert!(opus48.context_window_options.iter().any(|o| o.value == "1m"));
        assert_eq!(
            opus48.description.as_deref(),
            Some("Recommended · Best for everyday, complex tasks"),
        );
    }

    #[test]
    fn sdk_merge_does_not_append_a_family_the_live_roster_already_has() {
        let live = vec![sdk_model("opus", "Opus", &["low", "medium", "high"], Some(true), None)];
        let caps = build_capabilities_from_sdk(live);
        let opus_rows = caps
            .models
            .iter()
            .filter(|m| ClaudeFamily::from_id(&m.id) == ClaudeFamily::Opus)
            .count();
        assert_eq!(opus_rows, 1, "live opus row must suppress maintained opus entries");
    }

    #[test]
    fn sdk_merge_uses_id_as_label_when_displayname_is_blank() {
        let live = vec![sdk_model("claude-opus-9-9", "", &["high"], None, None)];
        let caps = build_capabilities_from_sdk(live);
        assert_eq!(caps.models[0].label, "claude-opus-9-9");
    }

    #[test]
    fn every_maintained_model_has_a_description() {
        for model in models() {
            assert!(
                model.description.as_deref().is_some_and(|d| !d.trim().is_empty()),
                "{} must carry a non-empty description",
                model.id
            );
        }
    }

    #[test]
    fn sdk_merge_alias_rows_backfill_version_bearing_description() {
        let live = vec![
            sdk_model(
                "default",
                "Default (recommended)",
                &["low", "medium", "high", "xhigh", "max"],
                Some(true),
                Some(true),
            ),
            sdk_model(
                "opus",
                "Opus",
                &["low", "medium", "high", "xhigh", "max"],
                Some(true),
                None,
            ),
            sdk_model(
                "fable",
                "Fable",
                &["low", "medium", "high", "xhigh", "max"],
                Some(true),
                None,
            ),
            sdk_model("sonnet", "Sonnet", &["low", "medium", "high"], Some(true), None),
            sdk_model("haiku", "Haiku", &[], None, None),
        ];
        let caps = build_capabilities_from_sdk(live);
        let row = |id: &str| {
            caps.models
                .iter()
                .find(|m| m.id == id)
                .unwrap_or_else(|| panic!("{id} row must exist"))
        };
        assert!(caps.models.iter().all(|m| m.id != "default"));
        assert_eq!(caps.models[0].id, "opus");
        assert_eq!(caps.models[0].label, "Claude Opus 4.8");
        assert_eq!(
            caps.models[0].description.as_deref(),
            Some("Recommended · Best for everyday, complex tasks"),
        );
        assert_eq!(row("fable").label, "Claude Fable 5");
        assert_eq!(
            row("fable").description.as_deref(),
            Some("Most capable for the hardest, longest-running tasks"),
        );
        assert_eq!(row("sonnet").label, "Claude Sonnet 4.6");
        assert_eq!(row("sonnet").description.as_deref(), Some("Fast and capable"));
        assert_eq!(row("haiku").label, "Claude Haiku 4.5");
        assert_eq!(
            row("haiku").description.as_deref(),
            Some("Fastest and cheapest"),
        );
    }

    #[test]
    fn alias_row_keeps_versioned_display_name_over_canonical_table() {
        // Roster shape reported by Claude Code 2.1.282: alias versions
        // live in `displayName`, descriptions are version-free blurbs.
        // Rows must render the CLI's versions, not the maintained
        // table's stale Opus 4.8 / Sonnet 4.6.
        let live: ListModelsResponse = serde_json::from_value(json!({ "models": [
            { "value": "default", "displayName": "Default (recommended)",
              "description": "Opus 5.5 · Best for everyday, complex tasks" },
            { "value": "opus", "displayName": "Opus 5.5",
              "description": "Most capable for ambitious work" },
            { "value": "sonnet", "displayName": "Sonnet 5",
              "description": "Most efficient for everyday tasks" },
            { "value": "claude-opus-4-8", "displayName": "Opus 4.8",
              "description": "Best for everyday, complex tasks" },
        ]}))
        .unwrap();
        let caps = build_capabilities_from_sdk(live.models);
        let label = |id: &str| caps.models.iter().find(|m| m.id == id).unwrap().label.as_str();

        assert!(caps.models.iter().all(|m| m.id != "default"));
        assert_eq!(caps.models[0].id, "opus");
        assert_eq!(caps.models[0].label, "Claude Opus 5.5");
        assert_eq!(
            caps.models[0].description.as_deref(),
            Some("Recommended · Most capable for ambitious work"),
        );
        assert_eq!(label("sonnet"), "Claude Sonnet 5");
        assert_eq!(label("claude-opus-4-8"), "Opus 4.8");
    }

    #[test]
    fn default_row_resolves_its_currently_clause() {
        let live: ListModelsResponse = serde_json::from_value(json!({ "models": [
            { "value": "default", "displayName": "Default (recommended)",
              "description": "Use the default model (currently Opus 5.5)" },
            { "value": "opus", "displayName": "Opus 5.5",
              "description": "Most capable for ambitious work" },
            { "value": "haiku", "displayName": "Haiku 4.5",
              "description": "Fastest for quick answers" },
        ]}))
        .unwrap();
        let caps = build_capabilities_from_sdk(live.models);
        assert!(caps.models.iter().all(|m| m.id != "default"));
        assert_eq!(caps.models[0].id, "opus");
        assert_eq!(caps.models[0].label, "Claude Opus 5.5");
        assert_eq!(
            caps.models[0].description.as_deref(),
            Some("Recommended · Most capable for ambitious work"),
        );
        assert!(caps.models.iter().all(|m| !m.label.contains("4.8")));
    }

    #[test]
    fn default_row_without_twin_keeps_currently_name_and_drops_clause() {
        let mut default_row =
            sdk_model("default", "Default (recommended)", &["high"], Some(true), None);
        default_row.description = "Use the default model (currently Opus 5.5)".into();
        let caps = build_capabilities_from_sdk(vec![default_row]);
        let m = caps.models.iter().find(|m| m.id == "default").unwrap();
        assert_eq!(m.label, "Claude Opus 5.5");
        assert_eq!(
            m.description.as_deref(),
            Some("Recommended · Use the default model"),
        );
    }

    #[test]
    fn split_currently_clause_requires_a_versioned_name() {
        assert_eq!(
            split_currently_clause("Use the default model (currently Opus 5.5)"),
            Some(("Use the default model".into(), "Claude Opus 5.5".into())),
        );
        assert_eq!(
            split_currently_clause("Pick (currently Sonnet 5) for speed"),
            Some(("Pick for speed".into(), "Claude Sonnet 5".into())),
        );
        assert_eq!(split_currently_clause("Use the default model"), None);
        assert_eq!(split_currently_clause("(currently whatever you set)"), None);
    }

    #[test]
    fn sdk_merge_full_id_rows_keep_blurb_only_description() {
        let live = vec![
            sdk_model(
                "claude-opus-4-8",
                "Claude Opus 4.8",
                &["low", "medium", "high", "xhigh", "max"],
                Some(true),
                None,
            ),
            sdk_model(
                "claude-opus-4-7",
                "Claude Opus 4.7",
                &["low", "medium", "high", "xhigh", "max"],
                Some(true),
                None,
            ),
        ];
        let caps = build_capabilities_from_sdk(live);
        let opus48 = caps.models.iter().find(|m| m.id == "claude-opus-4-8").unwrap();
        assert_eq!(
            opus48.description.as_deref(),
            Some("Best for everyday, complex tasks")
        );
        let opus47 = caps.models.iter().find(|m| m.id == "claude-opus-4-7").unwrap();
        assert_eq!(opus47.description.as_deref(), Some("Previous Opus generation"));
    }

    #[test]
    fn sdk_description_wins_verbatim_over_backfill() {
        let sdk = SdkModelInfo {
            value: "opus".into(),
            display_name: "Opus".into(),
            description: "Opus 4.9 with 1M context · Freshest blurb from the CLI".into(),
            supported_effort_levels: vec!["low".into(), "high".into()],
            supports_adaptive_thinking: Some(true),
            supports_fast_mode: None,
        };
        let caps = build_capabilities_from_sdk(vec![sdk]);
        let opus = caps.models.iter().find(|m| m.id == "opus").unwrap();
        assert_eq!(opus.label, "Claude Opus 4.9");
        assert_eq!(
            opus.description.as_deref(),
            Some("Freshest blurb from the CLI")
        );
    }

    #[test]
    fn canonical_id_for_alias_maps_every_alias_and_ignores_full_ids() {
        assert_eq!(canonical_id_for_alias("default"), Some("claude-opus-4-8"));
        assert_eq!(canonical_id_for_alias("opus"), Some("claude-opus-4-8"));
        assert_eq!(canonical_id_for_alias("fable"), Some("claude-fable-5"));
        assert_eq!(canonical_id_for_alias("sonnet"), Some("claude-sonnet-4-6"));
        assert_eq!(canonical_id_for_alias("haiku"), Some("claude-haiku-4-5"));
        assert_eq!(canonical_id_for_alias("OPUS"), Some("claude-opus-4-8"));
        assert_eq!(canonical_id_for_alias("claude-opus-4-8"), None);
        assert_eq!(canonical_id_for_alias("mystery"), None);
        let maintained: std::collections::HashSet<String> =
            models().into_iter().map(|m| m.id).collect();
        for (alias, canonical) in ALIAS_CANONICAL_IDS {
            assert!(
                maintained.contains(*canonical),
                "alias {alias} maps to unknown canonical id {canonical}",
            );
        }
    }

    #[test]
    fn context_window_options_carry_their_numeric_size() {
        assert_eq!(ctx_200k().context_window_tokens, Some(200_000));
        assert_eq!(ctx_1m_default().context_window_tokens, Some(1_000_000));
    }

    #[test]
    fn every_offered_context_window_states_a_number() {
        let caps = claude_fallback_capabilities();
        for model in &caps.models {
            for option in &model.context_window_options {
                assert!(
                    option.context_window_tokens.is_some(),
                    "model {} option {} has no numeric window",
                    model.id,
                    option.value
                );
            }
        }
    }

    #[test]
    fn models_leave_max_context_tokens_unset() {
        let caps = claude_fallback_capabilities();
        for model in &caps.models {
            assert!(
                model.max_context_tokens.is_none(),
                "model {} should not assert a model-level window",
                model.id
            );
        }
    }
}
