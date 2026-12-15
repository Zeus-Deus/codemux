use super::client::{
    OpenCodeClient, OpenCodeClientConfig, OpenCodeModel, OpenCodeProviderEntry,
};
use super::manager::OpenCodeServerManager;
use crate::agent_provider::types::{
    ChatModelInfo, EffortGranularity, ProviderChatCapabilities,
};

pub fn opencode_stage1_placeholder() -> ProviderChatCapabilities {
    ProviderChatCapabilities {
        supports_steering: false,
        models: Vec::new(),
        effort_granularity: EffortGranularity::PerTurn,
        effort_label_map: Default::default(),
        permission_modes: Vec::new(),
        default_permission_mode: None,
        permission_granularity: EffortGranularity::PerTurn,
    }
}

pub async fn harvest_opencode_capabilities(
    manager: &OpenCodeServerManager,
) -> Result<ProviderChatCapabilities, String> {
    let handle = manager.ensure_running().await?;
    let mut config = OpenCodeClientConfig::new(handle.base_url);
    config.api = handle.api;
    config.server_password = Some(handle.server_password);
    let client = OpenCodeClient::new(config)?;
    let providers = list_models_with_cold_retries(&client).await?;
    let capabilities = build_capabilities(providers);
    manager.remember_catalog(handle.api, capabilities.clone());
    Ok(capabilities)
}

async fn list_models_with_cold_retries(
    client: &OpenCodeClient,
) -> Result<Vec<OpenCodeProviderEntry>, String> {
    let mut retries_left = 2;
    loop {
        match client.list_models().await {
            Err(error) if error == "request_timed_out" && retries_left > 0 => {
                retries_left -= 1;
            }
            result => return result,
        }
    }
}

pub fn build_capabilities(providers: Vec<OpenCodeProviderEntry>) -> ProviderChatCapabilities {
    ProviderChatCapabilities {
        supports_steering: false,
        models: flatten_into_chat_models(&providers),
        effort_granularity: EffortGranularity::PerTurn,
        effort_label_map: Default::default(),
        permission_modes: Vec::new(),
        default_permission_mode: None,
        permission_granularity: EffortGranularity::PerTurn,
    }
}

/// Flatten the wire-format `Vec<OpenCodeProviderEntry>` into a
/// chat-side `ChatModelInfo` list.
///
/// Filters out providers with `connected: false` so the picker only
/// surfaces models whose upstream credentials are configured. Without
/// this filter the dev box's response (116 providers / ~4 354 models)
/// would overwhelm the picker; with it, the user sees only the
/// providers they've actually authenticated against (5 on the same
/// box).
///
/// Pure — extracted so unit tests can pin the transformation without
/// HTTP plumbing.
pub fn flatten_into_chat_models(
    providers: &[OpenCodeProviderEntry],
) -> Vec<ChatModelInfo> {
    let mut out = Vec::new();
    for provider in providers {
        if !provider.connected {
            continue;
        }
        for (model_id, model) in &provider.models {
            out.push(flatten_model(provider, model_id, model));
        }
    }
    out
}

/// Upstream provider id whose `cost: {input: 0, output: 0}` reliably
/// means "free to the user." Restricted because the cost field is
/// unreliable for every other upstream:
///
/// * User-supplied API-key providers (OpenAI / Anthropic / Google /
///   most of the long tail) — OpenCode doesn't track the user's
///   billing tier, so it reports cost as 0 even when the user pays
///   per-token to the upstream directly.
/// * Subscription-based providers (GitHub Copilot, ChatGPT
///   subscriptions) — flat billing, so per-token cost is always 0
///   even though the user pays a monthly fee.
/// * OpenRouter free models — the upstream already suffixes the
///   model name with `(free)`, so a redundant badge would just add
///   noise.
///
/// `opencode` upstream specifically maps to OpenCode Zen, OpenCode's
/// own hosted free-tier service. Cost-zero from that upstream IS
/// reliable.
const FREE_BADGE_PROVIDER_ID: &str = "opencode";

fn flatten_model(
    provider: &OpenCodeProviderEntry,
    slug_tail: &str,
    model: &OpenCodeModel,
) -> ChatModelInfo {
    ChatModelInfo {
        id: format!("{}/{}", provider.id, slug_tail),
        // Surface only the human-readable model name; the upstream
        // provider label rides in `sub_provider` so the picker can
        // render it as a secondary chip / rail group rather than
        // wedged into the primary label.
        label: if model.name.is_empty() {
            slug_tail.to_string()
        } else {
            model.name.clone()
        },
        description: model.description.clone(),
        effort_levels: model.variants.clone(),
        default_effort: model.variants.first().cloned(),
        prompt_injected_effort_levels: Vec::new(),
        context_window_options: Vec::new(),
        supports_adaptive_thinking: false,
        supports_thinking_toggle: false,
        supports_fast_mode: false,
        service_tiers: vec![],
        supports_images: model.supports_images,
        sub_provider: Some(provider.id.clone()),
        is_free: model.is_free && provider.id == FREE_BADGE_PROVIDER_ID,
        // Harvested live from the upstream's `limit.context` (decoded
        // in `client.rs`). OpenCode federates hundreds of models with
        // wildly different windows, so this is the only trustworthy
        // source — `None` whenever the upstream stays silent.
        // OpenCode reports no per-effort text; the picker falls back
        // to its built-in descriptions.
        effort_descriptions: Default::default(),
        max_context_tokens: model.context_window,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_provider(
        id: &str,
        name: &str,
        connected: bool,
        models: &[(&str, OpenCodeModel)],
    ) -> OpenCodeProviderEntry {
        let mut map = std::collections::BTreeMap::new();
        for (slug, model) in models {
            map.insert((*slug).to_string(), model.clone());
        }
        OpenCodeProviderEntry {
            id: id.to_string(),
            name: name.to_string(),
            connected,
            models: map,
        }
    }

    fn make_model(
        id: &str,
        name: &str,
        variants: &[&str],
        context_window: Option<u64>,
    ) -> OpenCodeModel {
        make_model_vision(id, name, variants, context_window, false)
    }

    fn make_model_vision(
        id: &str,
        name: &str,
        variants: &[&str],
        context_window: Option<u64>,
        supports_images: bool,
    ) -> OpenCodeModel {
        OpenCodeModel {
            id: id.to_string(),
            name: name.to_string(),
            description: Some("test-family".into()),
            variants: variants.iter().map(|s| (*s).to_string()).collect(),
            context_window,
            supports_images,
            is_free: false,
            cost: None,
        }
    }

    #[tokio::test]
    async fn cold_catalog_retries_a_timed_out_request() {
        use std::time::Duration;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for request_number in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut request = [0u8; 1024];
                    stream.read(&mut request).await.unwrap();
                    if request_number == 0 {
                        tokio::time::sleep(Duration::from_millis(2500)).await;
                    }
                    let body = r#"{"all":[],"default":{},"connected":[]}"#;
                    let response = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        let mut config = OpenCodeClientConfig::new(format!("http://{address}"));
        config.request_timeout = Duration::from_secs(1);
        let client = OpenCodeClient::new(config).unwrap();

        assert!(list_models_with_cold_retries(&client)
            .await
            .unwrap()
            .is_empty());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn cold_catalog_retries_stalled_response_bodies() {
        use super::super::api::OpenCodeApi;
        use std::time::Duration;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let legacy_body = r#"{"all":[],"default":{},"connected":[]}"#;
        let v2_body = r#"{"data":[]}"#;
        for api in [OpenCodeApi::Legacy, OpenCodeApi::V2] {
            let replies = match api {
                OpenCodeApi::Legacy => vec![
                    ("/provider", legacy_body, true),
                    ("/provider", legacy_body, false),
                ],
                OpenCodeApi::V2 => vec![
                    ("/api/provider", v2_body, false),
                    ("/api/model", v2_body, true),
                    ("/api/provider", v2_body, false),
                    ("/api/model", v2_body, false),
                ],
            };
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                for (path, body, stalled) in replies {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let mut request = [0u8; 1024];
                    let length = stream.read(&mut request).await.unwrap();
                    assert!(
                        String::from_utf8_lossy(&request[..length])
                            .starts_with(&format!("GET {path} HTTP/1.1")),
                        "Unexpected catalog request for {api:?}"
                    );
                    let headers = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    stream.write_all(headers.as_bytes()).await.unwrap();
                    if stalled {
                        stream.write_all(&body.as_bytes()[..body.len() / 2]).await.unwrap();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            drop(stream);
                        });
                    } else {
                        stream.write_all(body.as_bytes()).await.unwrap();
                    }
                }
            });
            let mut config = OpenCodeClientConfig::new(format!("http://{address}"));
            config.api = api;
            config.request_timeout = Duration::from_secs(1);
            let client = OpenCodeClient::new(config).unwrap();

            assert!(list_models_with_cold_retries(&client)
                .await
                .unwrap()
                .is_empty());
            server.await.unwrap();
        }
    }

    #[test]
    fn stage1_placeholder_is_empty_and_per_turn() {
        let caps = opencode_stage1_placeholder();
        assert!(caps.models.is_empty());
        assert!(caps.permission_modes.is_empty());
        assert_eq!(caps.default_permission_mode, None);
        assert!(matches!(
            caps.effort_granularity,
            EffortGranularity::PerTurn
        ));
        assert!(matches!(
            caps.permission_granularity,
            EffortGranularity::PerTurn
        ));
    }

    #[test]
    fn flatten_emits_namespaced_slug_with_sub_provider() {
        let openai = make_provider(
            "openai",
            "OpenAI",
            true,
            &[("gpt-5", make_model("gpt-5", "GPT-5", &["low", "medium", "high"], Some(200_000)))],
        );

        let models = flatten_into_chat_models(&[openai]);
        assert_eq!(models.len(), 1);
        let m = &models[0];
        assert_eq!(m.id, "openai/gpt-5");
        assert_eq!(m.label, "GPT-5");
        assert_eq!(m.sub_provider.as_deref(), Some("openai"));
        assert_eq!(m.effort_levels, vec!["low", "medium", "high"]);
        assert_eq!(m.default_effort.as_deref(), Some("low"));
        assert_eq!(m.description.as_deref(), Some("test-family"));
        // The upstream `limit.context` figure is the only trustworthy
        // window source for OpenCode's federated catalogue, and it is
        // what seeds the chat context meter's denominator.
        assert_eq!(m.max_context_tokens, Some(200_000));
    }

    #[test]
    fn flatten_skips_disconnected_providers() {
        let openai = make_provider(
            "openai",
            "OpenAI",
            true,
            &[("gpt-5", make_model("gpt-5", "GPT-5", &[], None))],
        );
        let unconfigured = make_provider(
            "anthropic",
            "Anthropic",
            false,
            &[("claude-sonnet-4-6", make_model("claude-sonnet-4-6", "Sonnet", &[], None))],
        );

        let models = flatten_into_chat_models(&[openai, unconfigured]);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "openai/gpt-5");
    }

    #[test]
    fn flatten_carries_live_vision_flag_per_model() {
        let p = make_provider(
            "anthropic",
            "Anthropic",
            true,
            &[
                (
                    "claude-sonnet-4-6",
                    make_model_vision("claude-sonnet-4-6", "Sonnet", &["high"], Some(200_000), true),
                ),
                (
                    "text-only",
                    make_model_vision("text-only", "Text Only", &[], None, false),
                ),
            ],
        );
        let models = flatten_into_chat_models(&[p]);
        let sonnet = models.iter().find(|m| m.id.ends_with("claude-sonnet-4-6")).unwrap();
        let text_only = models.iter().find(|m| m.id.ends_with("text-only")).unwrap();
        assert!(sonnet.supports_images, "vision model must report supports_images");
        assert!(!text_only.supports_images, "text-only model must not");
    }

    #[test]
    fn flatten_handles_models_with_no_variants() {
        let p = make_provider(
            "ollama",
            "Ollama",
            true,
            &[("llama3", make_model("llama3", "Llama 3", &[], None))],
        );
        let models = flatten_into_chat_models(&[p]);
        assert_eq!(models.len(), 1);
        assert!(models[0].effort_levels.is_empty());
        assert!(models[0].default_effort.is_none());
        assert!(models[0].max_context_tokens.is_none());
    }

    #[test]
    fn flatten_falls_back_to_slug_when_name_empty() {
        let p = make_provider(
            "openrouter",
            "OpenRouter",
            true,
            &[(
                "x-ai/grok-2",
                OpenCodeModel {
                    id: "x-ai/grok-2".into(),
                    name: String::new(),
                    description: None,
                    variants: Vec::new(),
                    context_window: None,
                    supports_images: false,
                    is_free: false,
                    cost: None,
                },
            )],
        );
        let models = flatten_into_chat_models(&[p]);
        assert_eq!(models[0].id, "openrouter/x-ai/grok-2");
        assert_eq!(models[0].label, "x-ai/grok-2");
    }

    #[test]
    fn build_capabilities_wraps_flatten_with_per_turn_grants() {
        let p = make_provider(
            "openai",
            "OpenAI",
            true,
            &[("gpt-5", make_model("gpt-5", "GPT-5", &["medium"], None))],
        );
        let caps = build_capabilities(vec![p]);
        assert_eq!(caps.models.len(), 1);
        assert!(matches!(caps.effort_granularity, EffortGranularity::PerTurn));
        assert!(caps.permission_modes.is_empty());
        assert!(caps.default_permission_mode.is_none());
    }

    fn cost_zero_model(id: &str, name: &str) -> OpenCodeModel {
        OpenCodeModel {
            is_free: true,
            ..make_model(id, name, &[], None)
        }
    }

    #[test]
    fn is_free_only_propagates_for_opencode_provider() {
        let opencode_zen = make_provider(
            "opencode",
            "OpenCode",
            true,
            &[(
                "free-thinker",
                cost_zero_model("free-thinker", "Free Thinker"),
            )],
        );
        let openrouter = make_provider(
            "openrouter",
            "OpenRouter",
            true,
            &[(
                "x-ai/grok-2:free",
                cost_zero_model("x-ai/grok-2:free", "Grok 2 (free)"),
            )],
        );
        let copilot = make_provider(
            "github-copilot",
            "GitHub Copilot",
            true,
            &[(
                "claude-haiku-4-5",
                cost_zero_model("claude-haiku-4-5", "Claude Haiku 4.5"),
            )],
        );
        let openai_user_creds = make_provider(
            "openai",
            "OpenAI",
            true,
            &[(
                "gpt-5",
                cost_zero_model("gpt-5", "GPT-5"),
            )],
        );

        let models = flatten_into_chat_models(&[
            opencode_zen,
            openrouter,
            copilot,
            openai_user_creds,
        ]);

        let by_id: std::collections::HashMap<_, _> =
            models.iter().map(|m| (m.id.as_str(), m)).collect();

        assert!(
            by_id["opencode/free-thinker"].is_free,
            "opencode upstream + cost-zero → is_free true"
        );
        assert!(
            !by_id["openrouter/x-ai/grok-2:free"].is_free,
            "openrouter cost-zero → is_free false (model name already \
             carries '(free)' suffix; badge would be redundant)"
        );
        assert!(
            !by_id["github-copilot/claude-haiku-4-5"].is_free,
            "github-copilot cost-zero → is_free false (subscription \
             billing makes cost-zero meaningless)"
        );
        assert!(
            !by_id["openai/gpt-5"].is_free,
            "openai cost-zero → is_free false (user-supplied creds \
             billed directly to user, OpenCode doesn't track tier)"
        );
    }

    #[test]
    fn flatten_preserves_alphabetical_order_within_provider() {
        let p = make_provider(
            "openai",
            "OpenAI",
            true,
            &[
                ("gpt-3.5", make_model("gpt-3.5", "GPT-3.5", &[], None)),
                ("gpt-5", make_model("gpt-5", "GPT-5", &[], None)),
                ("gpt-4o", make_model("gpt-4o", "GPT-4o", &[], None)),
            ],
        );
        let models = flatten_into_chat_models(&[p]);
        let ids: Vec<_> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["openai/gpt-3.5", "openai/gpt-4o", "openai/gpt-5"]);
    }
}
