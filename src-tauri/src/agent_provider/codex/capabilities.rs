use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio::sync::Mutex;

use crate::agent_provider::{
    ChatModelInfo, EffortGranularity, PermissionModeOption, ProviderChatCapabilities,
};
use crate::json_rpc_child::{JsonRpcChild, SpawnConfig};

use super::protocol::{
    AccountReadResponse, Capabilities, ClientInfo, InitializeParams, ModelEntry,
};

const HARVEST_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone)]
pub enum HarvestError {
    NotInstalled { hint: String },
    NotAuthenticated { hint: String },
    HarvestFailed { message: String },
}

impl HarvestError {
    pub fn to_command_string(&self) -> String {
        match self {
            Self::NotInstalled { hint } => format!("codex_not_installed: {hint}"),
            Self::NotAuthenticated { hint } => format!("codex_not_authenticated: {hint}"),
            Self::HarvestFailed { message } => format!("codex_harvest_failed: {message}"),
        }
    }
}

#[derive(Default)]
pub struct CodexCapabilityCache {
    inner: Mutex<Option<ProviderChatCapabilities>>,
    generation: std::sync::atomic::AtomicU64,
    key: Mutex<Option<String>>,
    accounts: Mutex<HashMap<String, (Option<LoginRevision>, ProviderChatCapabilities)>>,
}

impl CodexCapabilityCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
            generation: std::sync::atomic::AtomicU64::new(0),
            key: Mutex::new(None),
            accounts: Mutex::new(HashMap::new()),
        }
    }

    pub async fn get_or_harvest_account(
        &self,
        binary_path: &std::path::Path,
        account_id: &str,
        home: &std::path::Path,
        force: bool,
    ) -> Result<ProviderChatCapabilities, HarvestError> {
        let login = login_revision(home);
        if !force {
            if let Some((read_under, cached)) = self.accounts.lock().await.get(account_id) {
                if read_under.is_some() && *read_under == login {
                    return Ok(cached.clone());
                }
            }
        }
        let fresh = harvest_codex_capabilities(binary_path, Some(home)).await?;
        self.accounts.lock().await.insert(account_id.to_string(), (login, fresh.clone()));
        Ok(fresh)
    }

    pub async fn get_or_harvest(
        &self,
        binary_path: &std::path::Path,
        codex_home: Option<&std::path::Path>,
    ) -> Result<ProviderChatCapabilities, HarvestError> {
        let generation={
            let guard=self.inner.lock().await;
            if self.key.lock().await.is_none(){if let Some(cached)=guard.clone(){return Ok(cached)}}
            self.generation.load(std::sync::atomic::Ordering::Acquire)
        };
        let fresh=harvest_codex_capabilities(binary_path,codex_home).await?;
        let mut guard=self.inner.lock().await;
        if self.generation.load(std::sync::atomic::Ordering::Acquire)!=generation{return Err(HarvestError::HarvestFailed{message:"Codex catalog changed while it was loading. Try again.".into()})}
        *self.key.lock().await=None;*guard=Some(fresh.clone());Ok(fresh)
    }

    pub(crate) async fn get_or_harvest_owned(&self,binary:&std::path::Path,owner:&Arc<super::chatgpt::Owner>)->Result<ProviderChatCapabilities,HarvestError>{
        let _lease=owner.acquire_runtime().map(Arc::new).map_err(|message|HarvestError::HarvestFailed{message})?;
        let grant=owner.usable().await.map_err(|hint|HarvestError::NotAuthenticated{hint})?;
        let key=match grant.as_ref(){Some(grant)=>grant.cache_key.clone(),None=>owner.cache_key().await.map_err(|hint|HarvestError::NotAuthenticated{hint})?};
        let generation={
            let mut guard=self.inner.lock().await;let mut stored_key=self.key.lock().await;
            if stored_key.as_ref()==Some(&key){if let Some(cached)=guard.clone(){return Ok(cached)}}
            *guard=None;*stored_key=Some(key.clone());self.generation.fetch_add(1,std::sync::atomic::Ordering::AcqRel)+1
        };
        let fresh=harvest_codex_capabilities_with_grant(binary,None,grant.as_ref(),Some(_lease.clone())).await?;
        if owner.cache_key().await.map_err(|hint|HarvestError::NotAuthenticated{hint})?!=key{return Err(HarvestError::HarvestFailed{message:"ChatGPT credentials changed while the catalog was loading. Refresh the catalog.".into()})}
        let mut guard=self.inner.lock().await;
        if self.generation.load(std::sync::atomic::Ordering::Acquire)!=generation{return Err(HarvestError::HarvestFailed{message:"ChatGPT catalog changed while it was loading. Refresh the catalog.".into()})}
        *guard=Some(fresh.clone());Ok(fresh)
    }

    pub async fn cached_account(
        &self,
        account_id: &str,
        home: &std::path::Path,
    ) -> Option<ProviderChatCapabilities> {
        let login = login_revision(home);
        let accounts = self.accounts.lock().await;
        let (read_under, cached) = accounts.get(account_id)?;
        (read_under.is_some() && *read_under == login).then(|| cached.clone())
    }

    pub(crate) async fn cached_owned(
        &self,
        owner: &Arc<super::chatgpt::Owner>,
    ) -> Option<ProviderChatCapabilities> {
        self.inner.lock().await.as_ref()?;
        let key = owner.cache_key().await.ok()?;
        let guard = self.inner.lock().await;
        let stored = self.key.lock().await;
        (stored.as_ref() == Some(&key)).then(|| guard.clone()).flatten()
    }

    pub async fn invalidate(&self) {
        let mut guard = self.inner.lock().await;
        self.generation.fetch_add(1,std::sync::atomic::Ordering::AcqRel);
        *self.key.lock().await=None;
        *guard = None;
    }
}

type LoginRevision = (u64, std::time::SystemTime);

fn login_revision(home: &std::path::Path) -> Option<LoginRevision> {
    let meta = std::fs::metadata(home.join("auth.json")).ok()?;
    Some((meta.len(), meta.modified().ok()?))
}

pub async fn harvest_codex_capabilities(
    binary_path: &std::path::Path,
    codex_home: Option<&std::path::Path>,
) -> Result<ProviderChatCapabilities, HarvestError> {
    harvest_codex_capabilities_with_grant(binary_path,codex_home,None,None).await
}
async fn harvest_codex_capabilities_with_grant(binary_path:&std::path::Path,codex_home:Option<&std::path::Path>,grant:Option<&super::chatgpt::ManagedGrant>,lease:Option<Arc<std::fs::File>>)->Result<ProviderChatCapabilities,HarvestError>{
    let mut env=HashMap::new();if let Some(home)=codex_home{env.insert("CODEX_HOME".into(),home.to_string_lossy().into_owned());}
    let (args,env)=match grant{Some(grant)=>grant.launch(env),None=>(vec!["app-server".into()],env)};
    let config=SpawnConfig{program:PathBuf::from(binary_path),args,env,cwd:None,default_timeout:HARVEST_TIMEOUT};
    let owned=lease.is_some();let child=match lease{Some(lease)=>JsonRpcChild::spawn_owned(config,grant.is_some(),lease).await,None=>if grant.is_some(){JsonRpcChild::spawn_isolated(config).await}else{JsonRpcChild::spawn(config).await}}.map_err(|e|HarvestError::HarvestFailed{message:format!("Codex catalog child failed: {e}")})?;
    let child=Arc::new(child);
    let harvested=async {
    let init_params = serde_json::to_value(InitializeParams {
        client_info: ClientInfo {
            name: "codemux".into(),
            title: "Codemux".into(),
            version: env!("CARGO_PKG_VERSION").into(),
        },
        capabilities: Capabilities {
            experimental_api: true,
        },
    })
    .map_err(|err| HarvestError::HarvestFailed {
        message: format!("initialize serialize failed: {err}"),
    })?;
    child
        .request("initialize", init_params)
        .await
        .map_err(|err| HarvestError::HarvestFailed {
            message: format!("initialize failed: {err}"),
        })?;
    child
        .notify("initialized", json!({}))
        .await
        .map_err(|err| HarvestError::HarvestFailed {
            message: format!("initialized notify failed: {err}"),
        })?;

    // Auth gate. `requires_openai_auth` describes the active provider, not
    // whether an account exists: the normal logged-in ChatGPT response has
    // both `account: Some(...)` and `requires_openai_auth: true`. Only the
    // combination of a missing account and a provider that requires OpenAI
    // auth is an unauthenticated state.
    if grant.is_none(){
    let account_resp = child
        .request("account/read", json!({}))
        .await
        .map_err(|err| HarvestError::HarvestFailed {
            message: format!("account/read failed: {err}"),
        })?;
    let account: AccountReadResponse = serde_json::from_value(account_resp).map_err(|err| {
        HarvestError::HarvestFailed {
            message: format!("account/read decode failed: {err}"),
        }
    })?;
    if account.needs_login() {
        let _ = child.shutdown().await;
        return Err(HarvestError::NotAuthenticated {
            hint: "Run `codex login` and try again.".into(),
        });
    }

    }
    let models=super::session::read_model_catalog(&child).await.map_err(|message|HarvestError::HarvestFailed{message})?;
    Ok(build_capabilities(models))
    }.await;
    if owned{let _=child.shutdown_owned().await;}else{let _=child.shutdown().await;}
    harvested
}

pub fn build_capabilities(entries: Vec<ModelEntry>) -> ProviderChatCapabilities {
    let models: Vec<ChatModelInfo> = entries
        .into_iter()
        .filter(|m| !m.hidden)
        .map(model_entry_to_chat_info)
        .collect();
    ProviderChatCapabilities {
        supports_steering: false,
        models,
        effort_granularity: EffortGranularity::PerTurn,
        effort_label_map: codex_effort_label_map(),
        permission_modes: codex_permission_modes(),
        default_permission_mode: Some("danger-full-access".into()),
        permission_granularity: EffortGranularity::PerSession,
    }
}

/// Prefer the current catalog, with compatibility for older Codex binaries.
pub fn service_tiers_for_model(
    entry: &ModelEntry,
) -> Vec<crate::agent_provider::types::ServiceTierOption> {
    use crate::agent_provider::types::ServiceTierOption;
    if !entry.service_tiers.is_empty() {
        return entry
            .service_tiers
            .iter()
            .map(|tier| ServiceTierOption {
                value: tier.id.clone(),
                label: tier.name.clone(),
                description: tier.description.clone(),
            })
            .collect();
    }
    entry
        .additional_speed_tiers
        .iter()
        .map(|id| ServiceTierOption {
            value: id.clone(),
            label: match id.as_str() {
                "fast" => "Fast",
                "ultrafast" => "Ultrafast",
                _ => id,
            }
            .into(),
            description: match id.as_str() {
                "fast" => "Faster output at a premium usage rate",
                "ultrafast" => "Even faster output at a higher usage rate",
                _ => "",
            }.into(),
        })
        .collect()
}

fn model_entry_to_chat_info(entry: ModelEntry) -> ChatModelInfo {
    let supports_images = entry.input_modalities.iter().any(|modality| modality == "image");
    let service_tiers = service_tiers_for_model(&entry);
    let supports_fast_mode = service_tiers.iter().any(|tier| tier.value == "fast" || tier.value == "priority");
    let effort_levels: Vec<String> = entry
        .supported_reasoning_efforts
        .iter()
        .map(|opt| opt.reasoning_effort.clone())
        .filter(|level| level != "none")
        .collect();
    let effort_descriptions: HashMap<String, String> = entry
        .supported_reasoning_efforts
        .iter()
        .filter(|opt| !opt.description.is_empty())
        .map(|opt| (opt.reasoning_effort.clone(), opt.description.clone()))
        .collect();
    let default_effort = if effort_levels.is_empty() {
        None
    } else if entry.default_reasoning_effort != "none"
        && effort_levels.contains(&entry.default_reasoning_effort)
    {
        Some(entry.default_reasoning_effort)
    } else {
        Some(effort_levels[0].clone())
    };
    let label = if entry.display_name.is_empty() {
        entry.id.clone()
    } else {
        entry.display_name
    };
    ChatModelInfo {
        id: entry.id,
        label,
        description: if entry.description.is_empty() {
            None
        } else {
            Some(entry.description)
        },
        effort_levels,
        default_effort,
        effort_descriptions,
        prompt_injected_effort_levels: vec![],
        context_window_options: vec![],
        supports_adaptive_thinking: false,
        supports_thinking_toggle: false,
        supports_fast_mode,
        service_tiers,
        supports_images,
        sub_provider: None,
        is_free: false,
        max_context_tokens: None,
    }
}

pub fn codex_effort_label_map() -> HashMap<String, String> {
    let pairs = [
        ("none", "None"),
        ("minimal", "Minimal"),
        ("low", "Low"),
        ("medium", "Medium"),
        ("high", "High"),
        ("xhigh", "Extra High"),
        ("max", "Max"),
        ("ultra", "Ultra"),
    ];
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

pub fn codex_permission_modes() -> Vec<PermissionModeOption> {
    vec![
        PermissionModeOption {
            value: "read-only".into(),
            label: "Read only".into(),
            description: "Allow reads, block writes and commands.".into(),
            is_default: false,
        },
        PermissionModeOption {
            value: "workspace-write".into(),
            label: "Workspace write".into(),
            description: "Allow edits within the workspace, block commands.".into(),
            is_default: false,
        },
        PermissionModeOption {
            value: "danger-full-access".into(),
            label: "Full access".into(),
            description: "Allow commands and edits without prompts.".into(),
            is_default: true,
        },
    ]
}

#[cfg(all(test,unix))]
#[path="catalog_tests.rs"]
mod catalog_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_provider::types::EffortGranularity;
    use serde_json::json;

    fn entry(id: &str, hidden: bool, input_modalities: Vec<&str>) -> ModelEntry {
        serde_json::from_value(json!({
            "id": id,
            "model": id,
            "displayName": id,
            "description": "",
            "hidden": hidden,
            "isDefault": false,
            "defaultReasoningEffort": "medium",
            "supportedReasoningEfforts": [
                {"reasoningEffort": "minimal", "description": ""},
                {"reasoningEffort": "low", "description": ""},
                {"reasoningEffort": "medium", "description": ""},
                {"reasoningEffort": "high", "description": ""},
            ],
            "inputModalities": input_modalities,
            "additionalSpeedTiers": ["fast"],
        }))
        .unwrap()
    }

    #[test]
    fn build_capabilities_filters_hidden_models_and_reads_image_modality() {
        let caps = build_capabilities(vec![
            entry("multimodal", false, vec!["text", "image"]),
            entry("gpt-secret-internal", true, vec!["text"]),
            entry("text-only", false, vec!["text"]),
        ]);
        let ids: Vec<_> = caps.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["multimodal", "text-only"]);
        assert!(caps.models[0].supports_images);
        assert!(!caps.models[1].supports_images);
    }

    #[test]
    fn build_capabilities_skips_none_effort_in_levels() {
        let mut e = entry("m", false, vec!["text"]);
        e.supported_reasoning_efforts = vec![
            super::super::protocol::ReasoningEffortOption {
                reasoning_effort: "none".into(),
                description: "".into(),
            },
            super::super::protocol::ReasoningEffortOption {
                reasoning_effort: "high".into(),
                description: "".into(),
            },
        ];
        e.default_reasoning_effort = "high".into();
        let caps = build_capabilities(vec![e]);
        let m = &caps.models[0];
        assert!(!m.effort_levels.contains(&"none".to_string()));
        assert_eq!(m.default_effort.as_deref(), Some("high"));
    }

    #[test]
    fn build_capabilities_falls_back_to_first_effort_when_default_unsupported() {
        let mut e = entry("m", false, vec!["text"]);
        e.default_reasoning_effort = "made-up-effort".into();
        let caps = build_capabilities(vec![e]);
        let m = &caps.models[0];
        assert!(m.default_effort.is_some());
        assert!(m.effort_levels.contains(m.default_effort.as_ref().unwrap()));
    }

    #[test]
    fn capabilities_advertise_three_permission_modes_with_full_access_default() {
        let caps = build_capabilities(vec![entry("m", false, vec!["text"])]);
        assert!(caps.models[0].supports_fast_mode);
        assert_eq!(caps.effort_granularity, EffortGranularity::PerTurn);
        assert_eq!(caps.permission_modes.len(), 3);
        let default = caps
            .permission_modes
            .iter()
            .find(|m| m.is_default)
            .unwrap();
        assert_eq!(default.value, "danger-full-access");
    }

    #[test]
    fn harvest_error_to_command_string_has_stable_prefix() {
        assert!(HarvestError::NotInstalled {
            hint: "x".into()
        }
        .to_command_string()
        .starts_with("codex_not_installed:"));
        assert!(HarvestError::NotAuthenticated {
            hint: "y".into()
        }
        .to_command_string()
        .starts_with("codex_not_authenticated:"));
        assert!(HarvestError::HarvestFailed {
            message: "z".into()
        }
        .to_command_string()
        .starts_with("codex_harvest_failed:"));
    }

    #[tokio::test]
    async fn capability_cache_serves_cached_value_until_invalidated() {
        let cache = CodexCapabilityCache::new();
        *cache.inner.lock().await = Some(build_capabilities(vec![entry("test", false, vec!["text"])]));
        let bogus = std::path::Path::new("/no/such/codex");
        let result = cache.get_or_harvest(bogus, None).await.expect("cached value returned");
        assert_eq!(result.models.len(), 1);
        cache.invalidate().await;
        assert!(cache.inner.lock().await.is_none());
    }

    #[tokio::test]
    async fn extra_accounts_keep_their_own_catalog() {
        let cache = CodexCapabilityCache::new();
        *cache.inner.lock().await = Some(build_capabilities(vec![entry("cli", false, vec!["text"])]));
        let bogus = std::path::Path::new("/no/such/codex");
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        assert!(cache.get_or_harvest_account(bogus, "work", home, false).await.is_err());
        std::fs::write(home.join("auth.json"), "{}").unwrap();
        cache.accounts.lock().await.insert(
            "work".into(),
            (login_revision(home), build_capabilities(vec![entry("work-model", false, vec!["text"])])),
        );
        let work = cache.get_or_harvest_account(bogus, "work", home, false).await.unwrap();
        assert_eq!(work.models[0].id, "work-model");
        assert!(cache.get_or_harvest_account(bogus, "side", home, false).await.is_err());
        cache.accounts.lock().await.insert(
            "keyring".into(),
            (None, build_capabilities(vec![entry("old-login", false, vec!["text"])])),
        );
        let keyring_home = home.join("keyring");
        std::fs::create_dir_all(&keyring_home).unwrap();
        assert!(cache.get_or_harvest_account(bogus, "keyring", &keyring_home, false).await.is_err());
        assert!(cache.get_or_harvest_account(bogus, "work", home, true).await.is_err());
        std::fs::write(home.join("auth.json"), "{\"another\":\"login\"}").unwrap();
        assert!(cache.get_or_harvest_account(bogus, "work", home, false).await.is_err());
    }

    #[test]
    fn effort_label_map_titlecases_every_catalog_level() {
        let map = codex_effort_label_map();
        for (level, expected) in [
            ("minimal", "Minimal"),
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("xhigh", "Extra High"),
            ("max", "Max"),
            ("ultra", "Ultra"),
        ] {
            assert_eq!(
                map.get(level).map(String::as_str),
                Some(expected),
                "missing label for {level}"
            );
        }
    }

    #[test]
    fn catalog_effort_descriptions_land_on_the_model() {
        let mut e = entry("m", false, vec!["text"]);
        e.supported_reasoning_efforts = vec![
            super::super::protocol::ReasoningEffortOption {
                reasoning_effort: "high".into(),
                description: "High reasoning depth".into(),
            },
            super::super::protocol::ReasoningEffortOption {
                reasoning_effort: "ultra".into(),
                description: "Maximum reasoning with automatic task delegation".into(),
            },
        ];
        e.default_reasoning_effort = "high".into();
        let info = model_entry_to_chat_info(e);
        assert_eq!(
            info.effort_descriptions.get("high").map(String::as_str),
            Some("High reasoning depth")
        );
        assert_eq!(
            info.effort_descriptions.get("ultra").map(String::as_str),
            Some("Maximum reasoning with automatic task delegation")
        );
    }

    #[test]
    fn efforts_without_a_description_produce_no_entry() {
        let info = model_entry_to_chat_info(entry("m", false, vec!["text"]));
        assert!(!info.effort_levels.is_empty());
        assert!(info.effort_descriptions.is_empty());
    }

    #[test]
    fn model_entries_state_no_context_window() {
        let info = model_entry_to_chat_info(entry("gpt-5", false, vec!["text"]));
        assert!(info.max_context_tokens.is_none());
        assert!(info.context_window_options.is_empty());
    }

    #[test]
    fn service_tiers_prefer_current_catalog_and_keep_legacy_compatibility() {
        let current: ModelEntry = serde_json::from_value(json!({
            "id": "model-current", "additionalSpeedTiers": ["fast"],
            "serviceTiers": [
                {"id": "priority", "name": "Fast", "description": "Premium speed"},
                {"id": "ultrafast", "name": "Ultrafast", "description": "Higher usage"},
                {"id": "malformed-no-name"},
                {"name": "Missing id"},
                {"id": "", "name": "Empty id"},
                42
            ]
        }))
        .unwrap();
        let caps = build_capabilities(vec![current]);
        let tiers = &caps.models[0].service_tiers;
        assert!(caps.models[0].supports_fast_mode);
        assert_eq!(
            tiers
                .iter()
                .map(|tier| tier.value.as_str())
                .collect::<Vec<_>>(),
            vec!["priority", "ultrafast"]
        );
        assert_eq!(tiers[1].description, "Higher usage");

        for malformed in [json!({"unexpected": true}), json!("invalid"), json!(null), json!(42)] {
            let model: ModelEntry = serde_json::from_value(json!({
                "id": "model-malformed", "serviceTiers": malformed
            })).unwrap();
            let info = &build_capabilities(vec![model]).models[0];
            assert_eq!(info.id, "model-malformed");
            assert!(info.service_tiers.is_empty());
        }

        let mut legacy = entry("model-legacy", false, vec![]);
        legacy.additional_speed_tiers = vec!["fast".into()];
        assert_eq!(
            build_capabilities(vec![legacy]).models[0].service_tiers[0].value,
            "fast"
        );
    }
}
