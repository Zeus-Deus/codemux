//! Small, forward-compatible helpers around ACP and provider extensions.
//!
//! ACP config options are intentionally open-ended.  Keeping them as JSON at
//! the protocol boundary means a newer Cursor CLI can add an option without
//! making this adapter fail to decode the entire session response.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use crate::agent_provider::TaskStatus;

/// A read-only turn can only grant approvals for known read operations.
pub(crate) fn ask_permission_denial(params: &Value) -> Option<Value> {
    match params.pointer("/toolCall/kind").and_then(Value::as_str) {
        Some("read" | "search" | "fetch" | "think") => return None,
        _ => {}
    }
    let reject = params["options"].as_array().and_then(|options| {
        options.iter().find_map(|option| {
            (option["kind"] == "reject_once")
                .then(|| option["optionId"].as_str())
                .flatten()
        })
    });
    let outcome = match reject {
        Some(option_id) => json!({"outcome": "selected", "optionId": option_id}),
        None => json!({"outcome": "cancelled"}),
    };
    Some(json!({"outcome": outcome}))
}

/// ACP initialize payload shared by every Codemux ACP driver.
///
/// `configOptions.boolean` lets newer agents advertise boolean selectors,
/// while the metadata flag opts into parameterized model catalogs used by
/// Cursor. Unknown capabilities are deliberately omitted rather than guessed.
pub fn initialize_params(client_name: &str) -> Value {
    json!({
        "protocolVersion": 1,
        "clientCapabilities": {
            "session": { "configOptions": { "boolean": {} } },
            "_meta": { "parameterizedModelPicker": true }
        },
        "clientInfo": {
            "name": client_name,
            "title": "Codemux",
            "version": env!("CARGO_PKG_VERSION")
        }
    })
}

/// Pick the non-interactive authentication method for Grok Build.
///
/// Current CLIs advertise their policy-selected `defaultAuthMethodId`; that
/// takes precedence over ambient credentials as long as it is also present in
/// `authMethods` and is not the browser flow. Older CLIs without that metadata
/// fall back to an advertised API key or cached login. We never select (or
/// silently bypass) the browser default from an invisible child process.
///
/// `ambient_api_key` says whether the environment the agent runs in exports
/// a non-empty `XAI_API_KEY` that `env` doesn't set: Codemux's own for a
/// local agent ([`local_xai_api_key_set`]), the device's login environment
/// for one on a device — never this computer's, which a device doesn't
/// inherit. Only older CLIs read it; see [`grok_auth_reads_ambient_api_key`].
pub fn grok_auth_method(
    initialize: &Value,
    env: &HashMap<String, String>,
    ambient_api_key: bool,
) -> Option<String> {
    let has_api_key = env
        .get("XAI_API_KEY")
        .map(|value| !value.trim().is_empty())
        .unwrap_or(ambient_api_key);
    let methods = grok_auth_methods(initialize);
    if let Some(default_id) = grok_default_auth_method(initialize) {
        return (methods.contains(default_id) && !is_grok_browser_auth(default_id))
            .then(|| default_id.to_string());
    }

    // Compatibility for older CLIs. Follow the advertised surface so
    // enterprise policy can hide API-key auth even when a stale environment
    // variable remains in the parent process.
    if has_api_key && methods.contains("xai.api_key") {
        return Some("xai.api_key".into());
    }
    if methods.contains("cached_token") {
        return Some("cached_token".into());
    }
    None
}

/// Whether [`grok_auth_method`]'s choice depends on `ambient_api_key`: an
/// older CLI (no advertised default) that offers API-key auth, with no key
/// in `env`. Lets a caller skip asking a device about its environment when
/// the answer can't change the method.
pub fn grok_auth_reads_ambient_api_key(initialize: &Value, env: &HashMap<String, String>) -> bool {
    grok_default_auth_method(initialize).is_none()
        && !env.contains_key("XAI_API_KEY")
        && grok_auth_methods(initialize).contains("xai.api_key")
}

/// Whether Codemux's own environment exports a non-empty `XAI_API_KEY`,
/// which a local Grok agent inherits.
pub fn local_xai_api_key_set() -> bool {
    std::env::var("XAI_API_KEY").is_ok_and(|value| !value.trim().is_empty())
}

fn grok_auth_methods(initialize: &Value) -> HashSet<&str> {
    initialize
        .get("authMethods")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|method| method.get("id").and_then(Value::as_str))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .collect()
}

fn grok_default_auth_method(initialize: &Value) -> Option<&str> {
    initialize
        .pointer("/_meta/defaultAuthMethodId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

fn is_grok_browser_auth(method_id: &str) -> bool {
    method_id.eq_ignore_ascii_case("grok.com")
}

pub fn looks_unauthenticated(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("authentication required")
        || lower.contains("not authenticated")
        || lower.contains("not logged in")
        || lower.contains("login required")
        || lower.contains("no auth method")
}

/// Current model from either the standard session model state or Grok's
/// initialize-time metadata mirror.
pub fn current_model_id(response: &Value) -> Option<String> {
    response
        .pointer("/models/currentModelId")
        .or_else(|| response.pointer("/_meta/modelState/currentModelId"))
        .or_else(|| response.get("currentModelId"))
        .or_else(|| response.pointer("/modelState/currentModelId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Grok's ACP dialect applies both model and reasoning effort through the
/// unstable `session/set_model` request. Effort values stay opaque: the
/// provider's live catalog is the authority, including future values.
pub fn set_model_params(session_id: &str, model_id: &str, effort: Option<&str>) -> Value {
    let mut params = json!({
        "sessionId": session_id,
        "modelId": model_id,
    });
    if let Some(effort) = effort.map(str::trim).filter(|value| !value.is_empty()) {
        params["_meta"] = json!({ "reasoningEffort": effort });
    }
    params
}

/// Reasoning-effort values advertised per Grok model. `Some(set)` means the
/// CLI supplied an authoritative list (including an explicitly empty one);
/// `None` means the model is known but the extension did not describe its
/// efforts, so callers must preserve opaque future values.
pub type GrokModelEffortCatalog = HashMap<String, Option<HashSet<String>>>;

pub fn grok_model_effort_catalog(response: &Value) -> GrokModelEffortCatalog {
    let mut catalog = HashMap::new();
    for model in grok_available_models(response) {
        let Some(model_id) = ["modelId", "id", "value"]
            .iter()
            .find_map(|key| model.get(*key).and_then(Value::as_str))
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
        else {
            continue;
        };
        let supports_reasoning = model
            .pointer("/_meta/supportsReasoningEffort")
            .or_else(|| model.get("supportsReasoningEffort"))
            .and_then(Value::as_bool);
        let efforts = grok_reasoning_efforts(&model).map(|entries| {
            entries
                .iter()
                .filter_map(|effort| match effort {
                    Value::String(value) => Some(value.as_str()),
                    Value::Object(_) => effort
                        .get("value")
                        .or_else(|| effort.get("id"))
                        .and_then(Value::as_str),
                    _ => None,
                })
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .collect::<HashSet<_>>()
        });
        let authoritative = match supports_reasoning {
            Some(false) => Some(HashSet::new()),
            _ => efforts,
        };
        catalog.insert(model_id, authoritative);
    }
    catalog
}

fn grok_available_models(response: &Value) -> Vec<Value> {
    for pointer in [
        "/_meta/modelState/availableModels",
        "/modelState/availableModels",
        "/models/availableModels",
        "/_meta/models/availableModels",
        "/availableModels",
        "/models",
        "/_meta/models",
    ] {
        if let Some(models) = response.pointer(pointer).and_then(Value::as_array) {
            return models.clone();
        }
    }
    Vec::new()
}

fn grok_reasoning_efforts(model: &Value) -> Option<&Vec<Value>> {
    [
        "/_meta/reasoningEfforts",
        "/reasoningEfforts",
        "/_meta/supportedReasoningEfforts",
        "/supportedReasoningEfforts",
    ]
    .iter()
    .find_map(|pointer| model.pointer(pointer).and_then(Value::as_array))
}

pub fn config_options(response: &Value) -> Vec<Value> {
    response
        .get("configOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

pub fn session_id(response: &Value) -> Option<String> {
    response
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

pub fn config_id_for(options: &[Value], kind: ConfigKind) -> Option<String> {
    let exact = match kind {
        ConfigKind::Model => &["model"][..],
        ConfigKind::Effort => &["effort", "reasoning"][..],
        ConfigKind::Context => &["context", "context_size"][..],
        ConfigKind::Fast => &["fast"][..],
        ConfigKind::Thinking => &["thinking"][..],
        ConfigKind::Mode => &["mode"][..],
    };
    options.iter().find_map(|option| {
        let id = option.get("id")?.as_str()?.trim();
        let name = option
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let normalized_id = token(id);
        let normalized_name = token(name);
        let category = option
            .get("category")
            .and_then(Value::as_str)
            .map(token)
            .unwrap_or_default();
        let semantic_match = exact.iter().any(|needle| {
            normalized_id == *needle
                || normalized_name == *needle
                || normalized_name.contains(needle)
        });
        let category_match = match kind {
            ConfigKind::Model => category == "model",
            ConfigKind::Mode => category == "mode",
            ConfigKind::Effort => {
                matches!(category.as_str(), "thought_level" | "model_option") && semantic_match
            }
            ConfigKind::Thinking => category == "thought_level" && semantic_match,
            ConfigKind::Context | ConfigKind::Fast => category == "model_config" && semantic_match,
        };
        (semantic_match || category_match).then(|| id.to_string())
    })
}

#[derive(Debug, Clone, Copy)]
pub enum ConfigKind {
    Model,
    Effort,
    Context,
    Fast,
    Thinking,
    Mode,
}

pub fn set_config_params(session_id: &str, config_id: &str, value: Value) -> Value {
    match value {
        Value::Bool(value) => json!({
            "sessionId": session_id,
            "configId": config_id,
            "type": "boolean",
            "value": value
        }),
        other => json!({
            "sessionId": session_id,
            "configId": config_id,
            "value": other.as_str().map(str::to_string).unwrap_or_else(|| other.to_string())
        }),
    }
}

pub fn resolve_select_value(option: &Value, requested: &str) -> Option<String> {
    let requested = token(requested);
    select_entries(option)
        .into_iter()
        .find_map(|(value, name)| {
            (token(&value) == requested || token(&name) == requested).then_some(value)
        })
}

pub fn resolve_effort_value(option: &Value, requested: &str) -> Option<String> {
    let requested = normalize_effort(requested)?;
    select_entries(option)
        .into_iter()
        .find_map(|(value, name)| {
            let candidate = normalize_effort(&value).or_else(|| normalize_effort(&name));
            (candidate.as_deref() == Some(requested.as_str())).then_some(value)
        })
}

pub fn resolve_boolean_value(option: &Value, requested: bool) -> Option<Value> {
    if option.get("type").and_then(Value::as_str) == Some("boolean") {
        return Some(Value::Bool(requested));
    }
    resolve_select_value(option, if requested { "true" } else { "false" }).map(Value::String)
}

pub fn option_by_id<'a>(options: &'a [Value], id: &str) -> Option<&'a Value> {
    options.iter().find(|option| {
        option
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|candidate| candidate == id)
    })
}

fn select_entries(option: &Value) -> Vec<(String, String)> {
    let Some(entries) = option.get("options").and_then(Value::as_array) else {
        return vec![];
    };
    entries
        .iter()
        .flat_map(|entry| {
            if let Some(value) = entry.get("value").and_then(Value::as_str) {
                return vec![(
                    value.to_string(),
                    entry
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(value)
                        .to_string(),
                )];
            }
            entry
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|nested| {
                    let value = nested.get("value")?.as_str()?;
                    Some((
                        value.to_string(),
                        nested
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(value)
                            .to_string(),
                    ))
                })
                .collect()
        })
        .collect()
}

fn normalize_effort(value: &str) -> Option<String> {
    let normalized = token(value);
    if normalized.is_empty() {
        return None;
    }
    match normalized.as_str() {
        "low" => Some("low".into()),
        "medium" => Some("medium".into()),
        "high" => Some("high".into()),
        "max" => Some("max".into()),
        "xhigh" | "extra_high" => Some("xhigh".into()),
        // ACP config options are open-ended. Preserve any future Cursor
        // effort identifier so a newly-added level remains selectable
        // without waiting for a Codemux release.
        _ => Some(normalized),
    }
}

fn token(value: &str) -> String {
    value.trim().to_ascii_lowercase().replace([' ', '-'], "_")
}

/// Whether a tool call `status` ends the call, and if so whether it ended in
/// error. A cancelled call never resumes, so it settles as an error.
pub fn tool_call_outcome(status: Option<&str>) -> Option<bool> {
    match status? {
        "completed" => Some(false),
        "failed" | "cancelled" => Some(true),
        _ => None,
    }
}

/// Map a plan entry status. A cancelled step will not run, so it is settled
/// rather than left pending.
pub fn plan_entry_status(status: Option<&str>) -> TaskStatus {
    match status {
        Some("completed" | "cancelled") => TaskStatus::Completed,
        Some("in_progress" | "inProgress") => TaskStatus::InProgress,
        _ => TaskStatus::Pending,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ask_turn_policy_rejects_mutations_without_remembering_a_rule() {
        let params = |kind| json!({
            "toolCall": {"kind": kind},
            "options": [
                {"kind": "allow_once", "optionId": "allow"},
                {"kind": "reject_always", "optionId": "remember"},
                {"kind": "reject_once", "optionId": "deny"}
            ]
        });
        for kind in ["edit", "execute", "delete", "move", "other"] {
            assert_eq!(
                ask_permission_denial(&params(kind)),
                Some(json!({"outcome": {"outcome": "selected", "optionId": "deny"}})),
            );
        }
        assert!(ask_permission_denial(&params("search")).is_none());
        assert_eq!(
            ask_permission_denial(&json!({"options": []})),
            Some(json!({"outcome": {"outcome": "cancelled"}})),
        );
    }

    #[test]
    fn cancelled_tool_calls_and_plan_steps_settle() {
        assert_eq!(tool_call_outcome(Some("completed")), Some(false));
        assert_eq!(tool_call_outcome(Some("failed")), Some(true));
        assert_eq!(tool_call_outcome(Some("cancelled")), Some(true));
        assert_eq!(tool_call_outcome(Some("in_progress")), None);
        assert_eq!(tool_call_outcome(None), None);
        assert_eq!(plan_entry_status(Some("cancelled")), TaskStatus::Completed);
        assert_eq!(plan_entry_status(Some("completed")), TaskStatus::Completed);
        assert_eq!(plan_entry_status(Some("inProgress")), TaskStatus::InProgress);
        assert_eq!(plan_entry_status(Some("pending")), TaskStatus::Pending);
        assert_eq!(plan_entry_status(None), TaskStatus::Pending);
    }

    #[test]
    fn resolves_current_and_future_effort_values() {
        let option = json!({
            "id": "reasoning",
            "type": "select",
            "options": [
                {"value": "none", "name": "None"},
                {"value": "extra-high", "name": "Extra High"},
                {"value": "adaptive", "name": "Adaptive"}
            ]
        });
        assert_eq!(
            resolve_effort_value(&option, "none").as_deref(),
            Some("none")
        );
        assert_eq!(
            resolve_effort_value(&option, "xhigh").as_deref(),
            Some("extra-high")
        );
        assert_eq!(
            resolve_effort_value(&option, "adaptive").as_deref(),
            Some("adaptive")
        );
    }

    #[test]
    fn serializes_boolean_config_options_with_the_acp_type_tag() {
        assert_eq!(
            set_config_params("session-1", "fast", Value::Bool(false)),
            json!({
                "sessionId": "session-1",
                "configId": "fast",
                "type": "boolean",
                "value": false
            })
        );
    }

    #[test]
    fn grok_model_selection_preserves_provider_owned_effort_values() {
        assert_eq!(
            set_model_params("session-1", "grok-future", Some("adaptive-deep")),
            json!({
                "sessionId": "session-1",
                "modelId": "grok-future",
                "_meta": { "reasoningEffort": "adaptive-deep" }
            })
        );
    }

    #[test]
    fn grok_effort_catalog_distinguishes_authoritative_and_unknown_values() {
        let catalog = grok_model_effort_catalog(&json!({
            "_meta": { "modelState": { "availableModels": [{
                "modelId": "grok-live",
                "_meta": {
                    "supportsReasoningEffort": true,
                    "reasoningEfforts": [
                        { "value": "future/deep" },
                        { "id": "fallback-id" }
                    ]
                }
            }, {
                "modelId": "grok-no-reasoning",
                "_meta": { "supportsReasoningEffort": false }
            }, {
                "modelId": "grok-opaque"
            }] } }
        }));
        assert_eq!(
            catalog.get("grok-live").and_then(Option::as_ref),
            Some(&HashSet::from([
                "future/deep".to_string(),
                "fallback-id".to_string()
            ]))
        );
        assert!(catalog
            .get("grok-no-reasoning")
            .and_then(Option::as_ref)
            .is_some_and(HashSet::is_empty));
        assert_eq!(catalog.get("grok-opaque"), Some(&None));
    }

    #[test]
    fn reads_standard_and_xai_model_state_shapes() {
        assert_eq!(
            current_model_id(&json!({ "models": { "currentModelId": "grok-4" } })).as_deref(),
            Some("grok-4")
        );
        assert_eq!(
            current_model_id(&json!({
                "_meta": { "modelState": { "currentModelId": "grok-next" } }
            }))
            .as_deref(),
            Some("grok-next")
        );
    }

    #[test]
    fn grok_advertised_default_wins_over_mixed_credentials() {
        let initialized = json!({
            "authMethods": [
                {"id": "grok.com"},
                {"id": "cached_token"},
                {"id": "xai.api_key"}
            ],
            "_meta": { "defaultAuthMethodId": "cached_token" }
        });
        let env = HashMap::from([("XAI_API_KEY".into(), "secret".into())]);
        assert_eq!(
            grok_auth_method(&initialized, &env, true).as_deref(),
            Some("cached_token")
        );
    }

    #[test]
    fn grok_legacy_auth_prefers_present_api_key() {
        let initialized = json!({
            "authMethods": [
                {"id": "grok.com"},
                {"id": "cached_token"},
                {"id": "xai.api_key"}
            ]
        });
        let env = HashMap::from([("XAI_API_KEY".into(), "secret".into())]);
        assert_eq!(
            grok_auth_method(&initialized, &env, true).as_deref(),
            Some("xai.api_key")
        );
    }

    #[test]
    fn grok_legacy_policy_does_not_force_hidden_api_key_auth() {
        let initialized = json!({
            "authMethods": [{"id": "grok.com"}, {"id": "cached_token"}]
        });
        let env = HashMap::from([("XAI_API_KEY".into(), "stale-secret".into())]);
        assert_eq!(
            grok_auth_method(&initialized, &env, true).as_deref(),
            Some("cached_token")
        );
    }

    #[test]
    fn grok_accepts_future_advertised_non_browser_default() {
        let initialized = json!({
            "authMethods": [
                {"id": "grok.com"},
                {"id": "enterprise_sso_token"}
            ],
            "_meta": { "defaultAuthMethodId": "enterprise_sso_token" }
        });
        assert_eq!(
            grok_auth_method(&initialized, &HashMap::new(), true).as_deref(),
            Some("enterprise_sso_token")
        );
    }

    #[test]
    fn grok_never_auto_picks_or_bypasses_browser_default() {
        let initialized = json!({
            "authMethods": [
                {"id": "grok.com"},
                {"id": "cached_token"},
                {"id": "xai.api_key"}
            ],
            "_meta": { "defaultAuthMethodId": "grok.com" }
        });
        let env = HashMap::from([("XAI_API_KEY".into(), "secret".into())]);
        assert_eq!(grok_auth_method(&initialized, &env, true), None);
    }

    #[test]
    fn grok_rejects_unadvertised_policy_default() {
        let initialized = json!({
            "authMethods": [{"id": "cached_token"}],
            "_meta": { "defaultAuthMethodId": "removed_by_policy" }
        });
        assert_eq!(grok_auth_method(&initialized, &HashMap::new(), true), None);
    }

    #[test]
    fn grok_legacy_api_key_follows_the_agents_own_environment() {
        let initialized = json!({
            "authMethods": [{"id": "grok.com"}, {"id": "xai.api_key"}]
        });
        // Nothing in the env sent to the agent, and none where it runs (a
        // device ignores whatever this computer exports): no API-key auth.
        assert_eq!(grok_auth_method(&initialized, &HashMap::new(), false), None);
        // A device whose login environment exports the key gets it.
        assert_eq!(
            grok_auth_method(&initialized, &HashMap::new(), true).as_deref(),
            Some("xai.api_key")
        );
        // A key in the env sent to the agent counts on its own.
        let env = HashMap::from([("XAI_API_KEY".into(), "device-secret".into())]);
        assert_eq!(
            grok_auth_method(&initialized, &env, false).as_deref(),
            Some("xai.api_key")
        );
    }

    #[test]
    fn grok_reads_the_ambient_key_only_when_it_can_change_the_method() {
        let legacy = json!({
            "authMethods": [{"id": "cached_token"}, {"id": "xai.api_key"}]
        });
        assert!(grok_auth_reads_ambient_api_key(&legacy, &HashMap::new()));
        // A key sent along decides on its own.
        let env = HashMap::from([("XAI_API_KEY".into(), "secret".into())]);
        assert!(!grok_auth_reads_ambient_api_key(&legacy, &env));
        // API-key auth hidden by policy.
        let no_api_key = json!({ "authMethods": [{"id": "cached_token"}] });
        assert!(!grok_auth_reads_ambient_api_key(
            &no_api_key,
            &HashMap::new()
        ));
        // Current CLIs name their default themselves.
        let current = json!({
            "authMethods": [{"id": "cached_token"}, {"id": "xai.api_key"}],
            "_meta": { "defaultAuthMethodId": "cached_token" }
        });
        assert!(!grok_auth_reads_ambient_api_key(&current, &HashMap::new()));
    }
}
