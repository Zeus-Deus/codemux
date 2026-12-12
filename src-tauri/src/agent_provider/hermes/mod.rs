//! Official Hermes ACP integration. Profile ownership and native history stay in Hermes.
//! No Cursor/Grok authentication, fallback, full-access policy, or idle process reaping.
pub mod binding;
pub(crate) mod managed;
pub mod profile;

use super::*;
use crate::json_rpc_child::{IncomingRequest, JsonRpcChild, Notification, RpcError, SpawnConfig};
use async_trait::async_trait;
use binding::{Binding, BindingStore};
use profile::Profile;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
    time::Duration,
};
use tokio::sync::{broadcast, mpsc, oneshot, Mutex, Notify};
use uuid::Uuid;

/// Serializes committing a cleanup hold with every Codemux worktree deletion surface.
/// Released before launching/waiting on a runtime; foreground queues remain independent.
pub(crate) static WORKTREE_LIFECYCLE: Mutex<()> = Mutex::const_new(());

/// Apply a gateway mode change, or defer it until an Ask turn ends.
async fn set_gateway_mode(
    state: &Mutex<ChatState>,
    session: &crate::mcp::thread_gateway::GatewaySession,
    mode: Option<String>,
) {
    let mut state = state.lock().await;
    if let Some(restore) = state.ask_restore_mode.as_mut() {
        *restore = mode;
    } else {
        drop(state);
        session.set_mode(mode);
    }
}

fn invalid(message: impl Into<String>) -> ProviderError {
    ProviderError::ValidationError {
        message: message.into(),
    }
}
fn rpc(error: impl std::fmt::Display) -> ProviderError {
    ProviderError::RpcError {
        message: format!("Hermes ACP: {error}"),
    }
}
fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}
const LIMITS: &str = "Reasoning control unavailable in this Hermes adapter. Background learning has no completion acknowledgment; worktree cleanup remains pending. Desktop can read history, but execution handoff is unsupported.";
pub(crate) const USAGE_LIMIT_RECOVERY_WARNING: &str = "hermes-usage-limit-recovery: Automatic resume after usage limits is unavailable with this Hermes version. Continue manually once your provider limit resets.";

/// Deliberately conservative: the catalog has no unambiguous provider metadata in 0.21.3.
/// A custom ID containing further colons may be named-provider routing OR an opaque model;
/// both stay unavailable until a regression test can distinguish them safely.
pub fn durable_model(id: &str) -> Result<(), ProviderError> {
    if id.strip_prefix("custom:").is_some_and(|s| s.contains(':')) {
        return Err(invalid("unsupported: this custom model route cannot be certified for native restart/resume. Configure a supported route in Hermes; no credentials or history will be rewritten."));
    }
    if id.is_empty() {
        return Err(invalid(
            "setup_required: Hermes did not report a configured model",
        ));
    }
    Ok(())
}

/// Hermes 0.21.3 ACP keeps api_mode when switching within a provider. Its
/// currentModelId still changes, so ID confirmation cannot detect a wrong wire
/// protocol (observed DeepSeek -> Muse sending Muse to chat/completions).
/// Keep native history untouched and reject this known incompatible transition.
fn durable_model_change(current: Option<&str>, next: &str) -> Result<(), ProviderError> {
    fn free_api(id: &str) -> Option<&'static str> {
        let model = id.strip_prefix("opencode-free:")?;
        Some(if ["muse-spark", "gpt-", "grok-"].iter().any(|p| model.starts_with(p)) {
            "responses"
        } else if ["claude-", "qwen"].iter().any(|p| model.starts_with(p)) {
            "messages"
        } else {
            "chat/completions"
        })
    }
    if current.and_then(free_api).zip(free_api(next)).is_some_and(|(a, b)| a != b) {
        return Err(invalid("unsupported: official Hermes ACP retains the previous API protocol when switching within OpenCode Free. Switching between these model families cannot be certified; no replacement conversation or history rewrite was attempted."));
    }
    Ok(())
}

/// Routing-only compatibility inspection, separate from layout discovery. Never
/// expose/configure credentials or inspect native history, memories or skills.
/// ACP 0.21.3 flattens a named provider into `custom:MODEL` and may advertise
/// aliases. Until it supplies durable routing metadata, profiles declaring named
/// endpoint inventories are disabled as a whole (including apparently bare IDs).
fn durable_profile(profile: &Profile) -> Result<(), ProviderError> {
    #[derive(serde::Deserialize, Default)]
    struct Routing {
        #[serde(default)]
        providers: HashMap<String, serde::de::IgnoredAny>,
        #[serde(default)]
        custom_providers: Vec<serde::de::IgnoredAny>,
        #[serde(default)]
        model: ModelRouting,
    }
    #[derive(serde::Deserialize, Default)]
    struct ModelRouting {
        #[serde(default)]
        provider: String,
    }
    let config = std::fs::File::open(profile.home.join("config.yaml"))
        .map_err(|_| invalid("setup_required: cannot verify Hermes routing configuration"))?;
    let route: Routing = serde_yaml::from_reader(config)
        .map_err(|_| invalid("unsupported: cannot classify this Hermes routing configuration"))?;
    if !route.providers.is_empty()
        || !route.custom_providers.is_empty()
        || route.model.provider.starts_with("custom:")
    {
        return Err(invalid("unsupported: profiles with named provider routing or endpoint inventories cannot be certified for native restart, even when Hermes reports a bare model ID or alias. Configure a supported profile in Hermes; no credentials or history will be rewritten."));
    }
    Ok(())
}

pub fn durable_catalog(response: &Value) -> Result<(), ProviderError> {
    let current = response
        .pointer("/models/currentModelId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("unsupported: Hermes did not report its effective model"))?;
    durable_model(current)?;
    // Fail closed on catalog aliases as well; IDs are not proof of effective routing.
    for model in response
        .pointer("/models/availableModels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if text(model, "modelId")
            .is_some_and(|id| id.starts_with("custom:") && id[7..].contains(':'))
        {
            return Err(invalid(
                "unsupported: ambiguous named custom routes in Hermes catalog",
            ));
        }
    }
    Ok(())
}

struct Pending {
    rpc_id: Value,
    options: Vec<Value>,
    turn: TurnId,
}
struct Chat {
    binding: Mutex<Binding>,
    runtime: Arc<Runtime>,
    /// ACP `mcpServers` sent on every `session/new` and `session/load`.
    mcp_servers: Value,
    mcp: Option<crate::agent_provider::acp::mcp::ChatMcp>,
    state: Mutex<ChatState>,
    finished: Notify,
}
#[derive(Default)]
struct ChatState {
    active: Option<TurnId>,
    ask_turn: bool,
    /// Gateway mode to restore once an Ask turn ends. While set, the gateway
    /// runs Codemux tools under `plan` and mode changes land here instead.
    ask_restore_mode: Option<Option<String>>,
    active_checkpoint: Option<Arc<dyn crate::agent_provider::TurnDispatchCheckpoint>>,
    cancelled: bool,
    cancel_epoch: u64,
    replaying: bool,
    closed: bool,
    error: Option<String>,
    pending: HashMap<RequestId, Pending>,
    seen_tools: HashSet<String>,
    models: HashSet<String>,
    modes: HashSet<String>,
    prose: String,
    thoughts: String,
}
struct Job {
    id: String,
    cancel_epoch: u64,
    chat: Arc<Chat>,
    input: SendTurnInput,
}
impl crate::agent_provider::queue_edit::QueueEntry for Job {
    fn queued_id(&self) -> &str {
        &self.id
    }
    fn input(&self) -> &SendTurnInput {
        &self.input
    }
    fn input_mut(&mut self) -> &mut SendTurnInput {
        &mut self.input
    }
}
#[derive(Default)]
struct Queue {
    jobs: VecDeque<Job>,
    running: bool,
    holds: HashMap<ThreadId, crate::agent_provider::queue_hold::QueueHold>,
}
struct Runtime {
    #[cfg(test)]
    fixture_start_wait: Notify,
    child: JsonRpcChild,
    ownership: std::sync::Mutex<Option<std::fs::File>>,
    installation_stamp: String,
    profile: Profile,
    /// Shared foreground gate also protects new/load and model changes.
    operation: Mutex<()>,
    routes: Mutex<HashMap<String, std::sync::Weak<Chat>>>,
    commands: Mutex<HashMap<String, Vec<super::claude::slash_commands::ProviderSlashCommand>>>,
    queue: Mutex<Queue>,
    barrier: mpsc::UnboundedSender<oneshot::Sender<()>>,
    /// Gateway credentials this process holds, revoked when it goes away.
    credentials: Credentials,
}
/// Hermes keeps each ACP MCP connection for its process lifetime, keyed by
/// server name. Each chat keeps one name and token per process; a reopened
/// chat's token follows its new session instead of adding another toolset.
struct Credentials {
    registry: Option<crate::mcp::registry::McpRegistry>,
    prefix: String,
}
impl Credentials {
    fn key(&self, thread: &str) -> String {
        format!("{}{thread}", self.prefix)
    }
}
impl Drop for Credentials {
    fn drop(&mut self) {
        if let Some(gateway) = self.registry.as_ref().and_then(|r| r.started_gateway()) {
            gateway.revoke(&self.prefix);
        }
    }
}
struct Inner {
    runtimes: Mutex<HashMap<String, Arc<Runtime>>>,
    chats: Mutex<HashMap<ThreadId, Arc<Chat>>>,
    managed_chats: Mutex<HashMap<ThreadId, Arc<super::managed_bridge::ManagedBridgeSession>>>,
    starts: Mutex<HashMap<ThreadId, Arc<Mutex<()>>>>,
    runtime_starts: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    store: Arc<dyn BindingStore>,
    events: broadcast::Sender<ProviderRuntimeEvent>,
    mcp_registry: Option<crate::mcp::registry::McpRegistry>,
    /// Profile catalogs by runtime key, each with the [`catalog_freshness`]
    /// it was read under.
    catalogs: Mutex<HashMap<String, (String, Value)>>,
}
/// A chat's new/load response as a profile catalog: the chat's own mode is not
/// the profile's default. The effective model stays: launch validation needs
/// it to prove the profile's routing is durable.
fn profile_catalog(response: &Value) -> Value {
    let mut catalog = response.clone();
    if let Some(modes) = catalog.get_mut("modes").and_then(Value::as_object_mut) {
        modes.remove("currentModeId");
    }
    catalog
}
/// Gateway server name for one chat. A Hermes process serves every chat on
/// its profile and keeps ACP MCP servers by name, reusing a connected one, so a
/// shared name would send every chat's calls with the first chat's token.
fn mcp_server_name(thread_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(thread_id.as_bytes());
    let suffix: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("{}_{suffix}", crate::agent_provider::acp::mcp::SERVER_NAME)
}
pub struct HermesProvider {
    inner: Arc<Inner>,
}
impl HermesProvider {
    pub fn new(store: Arc<dyn BindingStore>) -> Self {
        Self::new_with_mcp_registry(store, None)
    }
    pub fn new_with_mcp_registry(
        store: Arc<dyn BindingStore>,
        mcp_registry: Option<crate::mcp::registry::McpRegistry>,
    ) -> Self {
        let (events, _) = broadcast::channel(2048);
        Self {
            inner: Arc::new(Inner {
                runtimes: Mutex::new(HashMap::new()),
                chats: Mutex::new(HashMap::new()),
                managed_chats: Mutex::new(HashMap::new()),
                starts: Mutex::new(HashMap::new()),
                runtime_starts: Mutex::new(HashMap::new()),
                store,
                events,
                mcp_registry,
                catalogs: Mutex::new(HashMap::new()),
            }),
        }
    }
    pub fn validate_intent(
        &self,
        thread: &str,
        model: Option<&str>,
        mode: Option<&str>,
    ) -> Result<(), ProviderError> {
        let binding = self
            .inner
            .store
            .load(thread)
            .map_err(invalid)?
            .ok_or_else(|| invalid("repair_required: Hermes binding is missing"))?;
        binding.profile.validate().map_err(invalid)?;
        durable_profile(&binding.profile)?;
        if let Some(model) = model {
            durable_model(model)?;
            durable_model_change(binding.resolved_model.as_deref(), model)?;
            if model == "profile_default" && binding.model_override.is_some() {
                return Err(invalid(
                    "unsupported: cannot reset an existing Hermes conversation to profile default",
                ));
            }
        }
        if mode.is_some_and(|mode| !matches!(mode, "default" | "accept_edits" | "dont_ask")) {
            return Err(invalid("unsupported: unknown Hermes edit policy"));
        }
        Ok(())
    }
    async fn chat(&self, id: &ThreadId) -> Result<Arc<Chat>, ProviderError> {
        self.inner
            .chats
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| ProviderError::SessionNotFound {
                thread_id: id.clone(),
            })
    }
    async fn managed_chat(&self, id: &ThreadId) -> Option<Arc<super::managed_bridge::ManagedBridgeSession>> {
        self.inner.managed_chats.lock().await.get(id).cloned()
    }
    /// Discovery creates an unprompted native session through the same owned runtime.
    /// Hermes has no standalone model-catalog RPC. It is not imported as a Codemux chat.
    pub async fn catalog(&self, profile: Profile) -> Result<Value, ProviderError> {
        self.read_catalog(profile, true).await
    }
    /// [`Self::catalog`]; without `wait`, a profile busy with a turn is refused
    /// instead of waited for: the caller may be a tool inside that very turn.
    async fn read_catalog(&self, profile: Profile, wait: bool) -> Result<Value, ProviderError> {
        profile.validate().map_err(invalid)?;
        durable_profile(&profile)?;
        let runtime = self.inner.runtime(profile).await?;
        let _guard = if wait {
            runtime.operation.lock().await
        } else {
            runtime.operation.try_lock().map_err(|_| {
                invalid("busy: this Hermes profile's configuration changed while it is running a turn; retry once the turn ends")
            })?
        };
        let catalog = runtime
            .child
            .request(
                "session/new",
                json!({"cwd":runtime.profile.home,"mcpServers":[]}),
            )
            .await
            .map_err(rpc)?;
        self.inner.remember_catalog(&runtime.profile, catalog.clone()).await;
        Ok(catalog)
    }
    /// The profile catalog for orchestration. A native tool runs while its
    /// chat owns runtime.operation, so reuse the acknowledged catalog while
    /// the profile, installation and configuration are unchanged. Without a
    /// fresh one, `probe` reads it again, never waiting on a busy profile;
    /// listing passes `false` and never starts a runtime or creates a Hermes
    /// session.
    #[cfg(test)]
    pub(crate) async fn remember_catalog_for_test(&self, profile: &Profile, catalog: Value) {
        self.inner.remember_catalog(profile, catalog).await;
    }
    pub(crate) async fn orchestration_catalog(
        &self,
        profile: Profile,
        probe: bool,
    ) -> Result<Option<Value>, ProviderError> {
        profile.validate().map_err(invalid)?;
        durable_profile(&profile)?;
        let freshness = catalog_freshness(&profile)?;
        let cached = {
            let mut catalogs = self.inner.catalogs.lock().await;
            let key = runtime_key(&profile);
            match catalogs.get(&key) {
                Some((read_under, catalog)) if *read_under == freshness => Some(catalog.clone()),
                Some(_) => {
                    catalogs.remove(&key);
                    None
                }
                None => None,
            }
        };
        match cached {
            Some(catalog) => Ok(Some(catalog)),
            None if probe => self.read_catalog(profile, false).await.map(Some),
            None => Ok(None),
        }
    }
    pub async fn disconnect(&self, profile: Profile) -> Result<(), ProviderError> {
        let key = runtime_key(&profile);
        let creation = self
            .inner
            .runtime_starts
            .lock()
            .await
            .entry(key.clone())
            .or_default()
            .clone();
        let _creation = creation.lock().await;
        let runtime = self.inner.runtimes.lock().await.get(&key).cloned();
        if let Some(runtime) = runtime {
            if runtime.queue.lock().await.running {
                return Err(invalid(
                    "Hermes has active or queued foreground work. Cancel it before disconnecting.",
                ));
            }
            let _operation = runtime.operation.lock().await;
            // Explicit disconnect releases ownership; it does not assert a background flush.
            runtime.child.shutdown().await.map_err(rpc)?;
            runtime.ownership.lock().unwrap().take();
            self.inner.runtimes.lock().await.remove(&key);
            self.inner.catalogs.lock().await.remove(&key);
        }
        Ok(())
    }
}
/// What a profile catalog depends on: the profile directory's identity, the
/// installation's size and mtime, and the size and mtime of the profile's
/// configuration files. Contents (which hold secrets) are never read, and
/// auth.json is left out: token refreshes rewrite it constantly.
fn catalog_freshness(profile: &Profile) -> Result<String, ProviderError> {
    let config: Vec<String> = ["config.yaml", ".env"]
        .iter()
        .map(|name| match std::fs::metadata(profile.home.join(name)) {
            Ok(m) => format!("{}:{:?}", m.len(), m.modified().ok()),
            Err(_) => "-".into(),
        })
        .collect();
    Ok(format!(
        "{}\0{}\0{}",
        profile.identity,
        installation_stamp(profile)?,
        config.join(",")
    ))
}
fn runtime_key(p: &Profile) -> String {
    format!(
        "{}\0{}\0{}",
        p.host,
        p.installation.display(),
        p.home.display()
    )
}
impl Inner {
    fn emit(&self, event: ProviderRuntimeEvent) {
        let _ = self.events.send(event);
    }
    async fn remember_catalog(&self, profile: &Profile, catalog: Value) {
        let Ok(freshness) = catalog_freshness(profile) else {
            return;
        };
        self.catalogs
            .lock()
            .await
            .insert(runtime_key(profile), (freshness, catalog));
    }
    async fn runtime(self: &Arc<Self>, profile: Profile) -> Result<Arc<Runtime>, ProviderError> {
        let key = runtime_key(&profile);
        let creation = self
            .runtime_starts
            .lock()
            .await
            .entry(key.clone())
            .or_default()
            .clone();
        let _creation = creation.lock().await;
        if let Some(runtime) = self.runtimes.lock().await.get(&key).cloned() {
            if runtime.child.is_alive() {
                if runtime.profile != profile {
                    return Err(invalid("repair_required: profile identity changed while its runtime is active; disconnect the original profile before repairing it"));
                }
                if runtime.installation_stamp != installation_stamp(&profile)? {
                    return Err(invalid("repair_required: Hermes installation changed; disconnect this profile and refresh to probe the new runtime"));
                }
                return Ok(runtime.clone());
            }
            runtime.ownership.lock().unwrap().take();
        }
        let ownership = claim_profile(&profile)?;
        let installation_stamp = installation_stamp(&profile)?;
        // Do not overlay caller credentials, disable configured MCP, or mutate active_profile.
        let child = JsonRpcChild::spawn(SpawnConfig {
            program: profile.installation.clone(), args: vec!["--profile".into(), profile.id.clone(), "acp".into()],
            env: crate::agent_provider::acp::mcp::with_loopback_no_proxy(HashMap::from([("HERMES_HOME".into(), profile.root.to_string_lossy().into_owned())])),
            cwd: Some(profile.home.clone()), default_timeout: Duration::from_secs(60),
        }).await.map_err(|e| invalid(format!("setup_required: launch official Hermes with ACP dependencies (`hermes acp --check`): {e}")))?;
        let mut notifications = child.notifications();
        let mut requests = child
            .incoming_requests()
            .ok_or_else(|| invalid("Hermes request routing unavailable"))?;
        let initialized = child.request("initialize", json!({"protocolVersion":1,"clientInfo":{"name":"codemux","version":env!("CARGO_PKG_VERSION")},"clientCapabilities":{}})).await;
        match initialized {
            Ok(v)
                if v.get("protocolVersion").and_then(Value::as_u64) == Some(1)
                    && v.pointer("/agentInfo/name").and_then(Value::as_str)
                        == Some("hermes-agent")
                    && v.pointer("/agentCapabilities/loadSession")
                        .and_then(Value::as_bool)
                        == Some(true) => {}
            Err(error) => {
                let _ = child.shutdown().await;
                return Err(invalid(format!("setup_required: official Hermes ACP could not initialize. Run `hermes acp --check` and install its official ACP dependencies. {error}")));
            }
            other => {
                let _ = child.shutdown().await;
                return Err(invalid(format!("unsupported: official Hermes ACP v1 with native load is required; initialize: {other:?}")));
            }
        }
        let (barrier, mut barriers) = mpsc::unbounded_channel::<oneshot::Sender<()>>();
        let runtime = Arc::new(Runtime {
            #[cfg(test)]
            fixture_start_wait: Notify::new(),
            child,
            ownership: std::sync::Mutex::new(Some(ownership)),
            installation_stamp,
            profile,
            operation: Mutex::new(()),
            routes: Mutex::new(HashMap::new()),
            commands: Mutex::new(HashMap::new()),
            queue: Mutex::new(Queue::default()),
            barrier,
            credentials: Credentials {
                registry: self.mcp_registry.clone(),
                prefix: format!("hermes:{}:", Uuid::new_v4()),
            },
        });
        let weak = Arc::downgrade(&runtime);
        let inner = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    request = requests.recv() => {
                        let (Some(r), Some(i), Some(request)) = (weak.upgrade(), inner.upgrade(), request) else { break; };
                        i.permission(&r, request).await;
                    }
                    message = notifications.recv() => {
                        let (Some(r), Some(i)) = (weak.upgrade(), inner.upgrade()) else { break; };
                        match message {
                            Ok(n) => i.notification(&r, n).await,
                            Err(broadcast::error::RecvError::Lagged(_)) => { i.fail_runtime(&r,"Hermes event stream overflowed; reconnect to restore native history").await; },
                            Err(_) => break,
                        }
                    }
                    Some(done) = barriers.recv() => { let _ = done.send(()); }
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {
                        let (Some(r), Some(i)) = (weak.upgrade(), inner.upgrade()) else { break; };
                        if !r.child.is_alive() { i.fail_runtime(&r,"Hermes runtime disconnected. Pending approvals were cancelled; retry resumes the original conversation.").await; break; }
                    }
                }
            }
        });
        self.runtimes.lock().await.insert(key, runtime.clone());
        Ok(runtime)
    }
    async fn fail_runtime(&self, runtime: &Runtime, message: &str) {
        self.catalogs
            .lock()
            .await
            .remove(&runtime_key(&runtime.profile));
        if !runtime.child.is_alive() {
            runtime.ownership.lock().unwrap().take();
        }
        let chats: Vec<_> = runtime
            .routes
            .lock()
            .await
            .values()
            .filter_map(std::sync::Weak::upgrade)
            .collect();
        for chat in chats {
            let mut s = chat.state.lock().await;
            s.error = Some(message.into());
            let thread = ThreadId(chat.binding.lock().await.thread_id.clone());
            for (request_id, _) in s.pending.drain() {
                self.emit(ProviderRuntimeEvent::RequestResolved {
                    thread_id: thread.clone(),
                    request_id,
                    decision: ApprovalDecision::Cancel,
                });
            }
            self.emit(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: thread,
                status: SessionStatus::Error {
                    message: message.into(),
                },
            });
        }
    }
    async fn notification(&self, runtime: &Runtime, n: Notification) {
        if n.method != "session/update" {
            return;
        }
        let Some(sid) = text(&n.params, "sessionId") else {
            return;
        };
        // Command catalogues are session metadata, including while idle and
        // during session/new before the chat route has been registered.
        if let Some(commands) = super::acp::slash_commands::available_commands_from_value(&n.params)
        {
            runtime
                .commands
                .lock()
                .await
                .insert(sid.to_string(), commands);
            return;
        }
        let chat = runtime
            .routes
            .lock()
            .await
            .get(sid)
            .and_then(std::sync::Weak::upgrade);
        let Some(chat) = chat else {
            return;
        }; // Native load replay is intentionally not imported.
        let Some(update) = n.params.get("update") else {
            return;
        };
        let thread = {
            let mut binding = chat.binding.lock().await;
            if update.pointer("/_meta/hermes/sessionProvenance").is_some() {
                if let Err(e) = binding
                    .provenance(update)
                    .and_then(|_| self.store.save(&binding))
                {
                    drop(binding);
                    chat.state.lock().await.error = Some(e);
                    return;
                }
            }
            ThreadId(binding.thread_id.clone())
        };
        if text(update, "sessionUpdate") == Some("current_mode_update") {
            if let Some(mcp) = &chat.mcp {
                let mode = text(update, "currentModeId").map(str::to_string);
                set_gateway_mode(&chat.state, &mcp.session, mode).await;
            }
            return;
        }
        let mut s = chat.state.lock().await;
        if s.replaying {
            return;
        }
        let Some(turn) = s.active.clone() else {
            return;
        };
        let kind = text(update, "sessionUpdate").unwrap_or("");
        match kind {
            "agent_message_chunk" | "agent_thought_chunk" => {
                if let Some(t) = update.pointer("/content/text").and_then(Value::as_str) {
                    let delta = if kind == "agent_thought_chunk" {
                        s.thoughts.push_str(t);
                        ContentDelta::Thinking { text: t.into() }
                    } else {
                        s.prose.push_str(t);
                        ContentDelta::Text { text: t.into() }
                    };
                    self.emit(ProviderRuntimeEvent::ContentDelta {
                        thread_id: thread,
                        turn_id: turn,
                        delta,
                        subagent_id: None,
                    });
                }
            }
            "tool_call" | "tool_call_update" => {
                let Some(id) = text(update, "toolCallId") else {
                    return;
                };
                let completed = matches!(text(update, "status"), Some("completed" | "failed"));
                let key = format!(
                    "{}:{id}:{}",
                    turn.0,
                    if completed { "result" } else { "start" }
                );
                if !completed && kind != "tool_call" {
                    return;
                }
                if !s.seen_tools.insert(key) {
                    return;
                }
                let item = if completed {
                    CompletedItem::ToolResult {
                        tool_use_id: id.into(),
                        content: update
                            .get("rawOutput")
                            .filter(|v| !v.is_null())
                            .or_else(|| update.get("content"))
                            .cloned()
                            .unwrap_or(Value::Null),
                        is_error: text(update, "status") == Some("failed"),
                    }
                } else {
                    CompletedItem::ToolUse {
                        tool_use_id: id.into(),
                        tool_name: text(update, "title")
                            .unwrap_or("Hermes tool")
                            .split(": ")
                            .next()
                            .unwrap_or("Hermes tool")
                            .into(),
                        input: json!({"hermesAcp":true,"title":update.get("title"),"rawInput":update.get("rawInput"),"content":update.get("content")}),
                    }
                };
                self.emit(ProviderRuntimeEvent::ItemCompleted {
                    thread_id: thread,
                    turn_id: turn,
                    item,
                    subagent_id: None,
                });
            }
            "usage_update" => {
                if let Some(used) = update.get("used").and_then(Value::as_u64) {
                    self.emit(ProviderRuntimeEvent::ContextUsageUpdated {
                        thread_id: thread,
                        usage: ContextUsageSnapshot {
                            provider: None,
                            used_tokens: used,
                            max_tokens: update.get("size").and_then(Value::as_u64),
                            total_processed_tokens: None,
                            last_used_tokens: None,
                            compacts_automatically: None,
                        },
                    });
                }
            }
            "session_info_update"
            | "available_commands_update"
            | "current_mode_update"
            | "config_option_update"
            | "plan" => {}
            _ => self.emit(ProviderRuntimeEvent::RuntimeWarning {
                thread_id: Some(thread),
                message: format!("Unrecognized Hermes ACP update: {kind}"),
                original_payload: None,
            }),
        }
    }
    async fn permission(&self, runtime: &Runtime, mut request: IncomingRequest) {
        if request.method != "session/request_permission" {
            let _ = runtime
                .child
                .respond(
                    request.id,
                    Err(RpcError {
                        code: -32601,
                        message: "Unsupported client method".into(),
                        data: None,
                    }),
                )
                .await;
            return;
        }
        let chat = match text(&request.params, "sessionId") {
            Some(id) => runtime
                .routes
                .lock()
                .await
                .get(id)
                .and_then(std::sync::Weak::upgrade),
            None => None,
        };
        if let Some(chat) = chat {
            let mut s = chat.state.lock().await;
            if let Some(turn) = s
                .active
                .clone()
                .filter(|_| !s.cancelled && !s.closed && s.error.is_none())
            {
                if s.ask_turn {
                    if let Some(denial) = crate::agent_provider::acp::protocol::ask_permission_denial(&request.params) {
                        drop(s);
                        let _ = runtime.child.respond(request.id, Ok(denial)).await;
                        return;
                    }
                }
                let options = request
                    .params
                    .get("options")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                request.params["_codemuxProvider"] = json!("hermes");
                let id = RequestId(Uuid::new_v4().to_string());
                s.pending.insert(
                    id.clone(),
                    Pending {
                        rpc_id: request.id,
                        options,
                        turn: turn.clone(),
                    },
                );
                let thread = ThreadId(chat.binding.lock().await.thread_id.clone());
                self.emit(ProviderRuntimeEvent::RequestOpened {
                    thread_id: thread.clone(),
                    turn_id: turn,
                    request_id: id.clone(),
                    request_kind: "tool_approval".into(),
                    tool_use_id: request
                        .params
                        .pointer("/toolCall/toolCallId")
                        .and_then(Value::as_str)
                        .map(String::from),
                    payload: request.params,
                    subagent_id: None,
                });
                self.emit(ProviderRuntimeEvent::SessionStateChanged {
                    thread_id: thread,
                    status: SessionStatus::WaitingApproval { request_id: id },
                });
                return;
            }
        }
        let _ = runtime
            .child
            .respond(request.id, Ok(json!({"outcome":{"outcome":"cancelled"}})))
            .await;
    }
    async fn pump(self: Arc<Self>, runtime: Arc<Runtime>) {
        loop {
            let _guard = runtime.operation.lock().await;
            let job = {
                let mut queue = runtime.queue.lock().await;
                let queue = &mut *queue;
                let next = queue.jobs.iter().position(|job| queue.holds.entry(job.input.thread_id.clone()).or_default().can_select(&job.id, job.input.queued_delivery_state()));
                match next.and_then(|i|queue.jobs.remove(i)) {
                    Some(j) => j,
                    None => {
                        queue.running = false;
                        return;
                    }
                }
            };
            let chat = job.chat.clone();
            let thread = job.input.thread_id.clone();
            let turn = TurnId(Uuid::new_v4().to_string());
            let mut dispatched = false;
            let mut rejected = false;
            {
                let mut state = chat.state.lock().await;
                if state.cancel_epoch != job.cancel_epoch {
                    if job.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Held {
                        let epoch = state.cancel_epoch;
                        drop(state);
                        let mut queue = runtime.queue.lock().await;
                        queue.holds.entry(thread.clone()).or_default().hold();
                        queue.jobs.push_front(Job { cancel_epoch: epoch, ..job });
                        continue;
                    }
                    self.emit(ProviderRuntimeEvent::QueuedTurnCancelled {
                        thread_id: thread.clone(),
                        queued_id: job.id.clone(),
                    });
                    continue;
                }
                state.active = Some(turn.clone());
                state.ask_turn = job.input.is_ask();
                state.active_checkpoint = job.input.turn_checkpoint.clone();
                state.cancelled = false;
            }
            let mut prompt_responded = false;
            let mut checkpoint_aborted = false;
            let result = async {
                if job.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Disposed {
                    rejected = true;
                    return Err(invalid("Disposed queued delivery"));
                }
                let binding = chat.binding.lock().await.clone();
                binding.profile.validate().map_err(invalid)?;
                binding.validate_cwd().map_err(invalid)?;
                {
                    let mut state = chat.state.lock().await;
                    if state.closed || state.error.is_some() { return Err(invalid(state.error.clone().unwrap_or("Hermes chat closed".into()))); }
                    state.prose.clear();state.thoughts.clear();state.seen_tools.clear();state.replaying=false;
                }
                if let Some(checkpoint) = job.input.turn_checkpoint.as_ref() { checkpoint.prepare().await; }
                if chat.state.lock().await.cancelled {
                    if let Some(checkpoint) = job.input.turn_checkpoint.as_ref() { checkpoint.abort().await; checkpoint_aborted = true; }
                    rejected = job.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Held;
                    return Err(invalid("Hermes turn cancelled before dispatch"));
                }
                if let Some(checkpoint) = job.input.turn_checkpoint.as_ref() {
                    if let Err(error) = checkpoint.verify_dispatch() {
                        checkpoint.abort().await; checkpoint_aborted = true;
                        rejected = true;
                        return Err(error);
                    }
                }
                if let Some(checkpoint) = job.input.turn_checkpoint.as_ref() { checkpoint.commit().await; }
                // Commit may await: authority must still hold at transport dispatch.
                if let Some(checkpoint) = job.input.turn_checkpoint.as_ref() {
                    if let Err(error) = checkpoint.authorize_dispatch() {
                        checkpoint.abort().await; checkpoint_aborted = true;
                        rejected = true;
                        return Err(error);
                    }
                }
                if let Some(mcp) = &chat.mcp {
                    if job.input.is_ask() {
                        let mut state = chat.state.lock().await;
                        if state.ask_restore_mode.is_none() {
                            state.ask_restore_mode = Some(mcp.session.mode());
                        }
                        drop(state);
                        mcp.session.set_mode(Some("plan".into()));
                    }
                    mcp.session.begin(&turn.0, job.input.turn_checkpoint.as_ref())?;
                }
                dispatched = true;
                runtime.queue.lock().await.holds.entry(thread.clone()).or_default().settle(&job.id,true);
                self.emit(ProviderRuntimeEvent::QueuedTurnDispatched {thread_id:thread.clone(),queued_id:job.id.clone(),turn_id:turn.clone(),text:job.input.display_text.clone().unwrap_or_else(||job.input.text.clone()),steered:false});
                self.emit(ProviderRuntimeEvent::SessionStateChanged {thread_id:thread.clone(),status:SessionStatus::Running {active_turn:turn.clone()}});
                let response = runtime.child.request_with_timeout("session/prompt",json!({"sessionId":binding.acp_session_id,"prompt":[{"type":"text","text":match &chat.mcp {Some(mcp)=>mcp.prompt(&job.input.text),None=>job.input.text.clone()}}]}),Duration::from_secs(24*60*60)).await;
                prompt_responded = matches!(&response, Ok(_) | Err(crate::json_rpc_child::RpcChildError::RpcError(_)));
                if prompt_responded {
                    if let Some(checkpoint) = &job.input.turn_checkpoint { checkpoint.accepted(&turn).await; }
                }
                let response = response.map_err(rpc)?;
                let (tx,rx) = oneshot::channel(); let _=runtime.barrier.send(tx); let _=rx.await;
                if text(&response,"stopReason") == Some("cancelled") { chat.state.lock().await.cancelled=true; }
                // Empty new sessions are ephemeral upstream. Ask the official load endpoint
                // for provenance once history exists, suppressing its native replay.
                if chat.binding.lock().await.current_native_id.is_none() && text(&response,"stopReason") != Some("cancelled") {
                    chat.state.lock().await.replaying=true;
                    let metadata=runtime.child.request("session/load",json!({"sessionId":binding.acp_session_id,"cwd":binding.cwd,"mcpServers":chat.mcp_servers})).await.map_err(rpc)?;
                    let (tx,rx)=oneshot::channel();let _=runtime.barrier.send(tx);let _=rx.await;
                    chat.state.lock().await.replaying=false;
                    let mut b=chat.binding.lock().await;
                    b.provenance(&metadata).map_err(invalid)?;
                    if b.current_native_id.is_none() { return Err(invalid("unsupported: Hermes has not confirmed native history persistence")); }
                    self.store.save(&b).map_err(invalid)?;
                }
                if response.get("stopReason").and_then(Value::as_str).is_none() { return Err(invalid("unsupported: Hermes prompt returned no stop reason")); }
                Ok::<(),ProviderError>(())
            }.await;
            if result.is_err() && !prompt_responded && !checkpoint_aborted {
                if let Some(checkpoint) = &job.input.turn_checkpoint { checkpoint.abort().await; }
            }
            if !dispatched {
                runtime.queue.lock().await.holds.entry(thread.clone()).or_default().settle(&job.id,false);
            }
            if let Some(mcp) = &chat.mcp {
                mcp.session.authority.finish(&turn.0);
                let restore = chat.state.lock().await.ask_restore_mode.take();
                if let Some(previous) = restore {
                    mcp.session.set_mode(previous);
                }
            }
            let mut state = chat.state.lock().await;
            state.active_checkpoint = None;
            if rejected {
                // No prompt was written. Reject only this input, leaving real
                // runtime errors intact and the profile pump free to continue.
                state.active = None;
                if job.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Held {
                    let epoch = state.cancel_epoch;
                    drop(state);
                    let mut queue = runtime.queue.lock().await;
                    queue.holds.entry(thread.clone()).or_default().hold();
                    queue.jobs.push_front(Job { cancel_epoch: epoch, ..job });
                    chat.finished.notify_waiters();
                    continue;
                }
                if job.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Blocked {
                    drop(state);
                    runtime.queue.lock().await.jobs.push_front(job);
                    chat.finished.notify_waiters();
                    continue;
                }
                self.emit(ProviderRuntimeEvent::QueuedTurnCancelled {
                    thread_id: thread.clone(), queued_id: job.id.clone(),
                });
                if !state.closed && state.error.is_none() {
                    self.emit(ProviderRuntimeEvent::SessionStateChanged {
                        thread_id: thread, status: SessionStatus::Ready,
                    });
                }
                drop(state);
                chat.finished.notify_waiters();
                continue;
            }
            for (id, pending) in state.pending.drain() {
                let _ = runtime
                    .child
                    .respond(
                        pending.rpc_id,
                        Ok(json!({"outcome":{"outcome":"cancelled"}})),
                    )
                    .await;
                self.emit(ProviderRuntimeEvent::RequestResolved {
                    thread_id: thread.clone(),
                    request_id: id,
                    decision: ApprovalDecision::Cancel,
                });
            }
            for (thought, body) in [
                (false, std::mem::take(&mut state.prose)),
                (true, std::mem::take(&mut state.thoughts)),
            ] {
                if !body.is_empty() {
                    self.emit(ProviderRuntimeEvent::ItemCompleted {
                        thread_id: thread.clone(),
                        turn_id: turn.clone(),
                        item: if thought {
                            CompletedItem::AssistantThinking { text: body }
                        } else {
                            CompletedItem::AssistantText { text: body }
                        },
                        subagent_id: None,
                    });
                }
            }
            let error = result
                .err()
                .map(|e| e.to_string())
                .or_else(|| state.error.clone());
            let status = if state.cancelled {
                TurnStatus::Error {
                    subtype: "cancelled".into(),
                    message: "Hermes turn cancelled".into(),
                }
            } else if let Some(message) = error.as_ref() {
                TurnStatus::Error {
                    subtype: "hermes".into(),
                    message: message.clone(),
                }
            } else {
                TurnStatus::Success
            };
            if error.is_some() {
                state.error = error.clone();
            }
            state.active = None;
            state.replaying = false;
            if !dispatched {
                self.emit(ProviderRuntimeEvent::QueuedTurnCancelled {
                    thread_id: thread.clone(),
                    queued_id: job.id.clone(),
                });
            }
            self.emit(ProviderRuntimeEvent::TurnCompleted {
                thread_id: thread.clone(),
                turn_id: turn,
                status,
                usage: None,
            });
            self.emit(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: thread,
                status: if let Some(message) = error {
                    SessionStatus::Error { message }
                } else {
                    SessionStatus::Ready
                },
            });
            drop(state);
            chat.finished.notify_waiters();
        }
    }
}

#[async_trait]
impl AgentProvider for HermesProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Hermes
    }
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            supports_mid_session_model_change: true,
            supports_mid_session_permission_change: true,
            supports_synchronous_tool_approval: true,
            supports_interrupt: true,
            supports_session_resume: true,
            ..Default::default()
        }
    }
    fn managed_capabilities(&self) -> super::managed::ManagedCapabilities {
        managed::capabilities()
    }
    async fn stop_managed_session(&self, thread_id: ThreadId) -> Result<(), ProviderError> {
        let session = self
            .inner
            .managed_chats
            .lock()
            .await
            .get(&thread_id)
            .cloned();
        let session = session.ok_or_else(|| ProviderError::SessionNotFound {
            thread_id: thread_id.clone(),
        })?;
        session.shutdown_managed().await?;
        self.inner.managed_chats.lock().await.remove(&thread_id);
        Ok(())
    }
    async fn start_session(
        &self,
        input: StartSessionInput,
    ) -> Result<ProviderSession, ProviderError> {
        self.start_session_with_cancellation(input, None).await
    }
    async fn start_session_with_cancellation(
        &self, input: StartSessionInput,
        cancellation: Option<Arc<dyn crate::agent_provider::types::SessionStartCancellation>>,
    ) -> Result<ProviderSession, ProviderError> {
        let start_lock = self
            .inner
            .starts
            .lock()
            .await
            .entry(input.thread_id.clone())
            .or_default()
            .clone();
        let _start = start_lock.lock().await;
        if self.managed_chat(&input.thread_id).await.is_some() {
            return Err(invalid("Hermes chat is already open"));
        }
        if let Some(context) = super::managed::lookup_session(&input.thread_id) {
            if self.inner.chats.lock().await.contains_key(&input.thread_id) {
                return Err(invalid("Hermes chat is already open"));
            }
            let session = managed::start(input, context, self.inner.events.clone()).await?;
            let snapshot = session.provider_session().await;
            self.inner
                .managed_chats
                .lock()
                .await
                .insert(session.thread_id.clone(), session);
            return Ok(snapshot);
        }
        if let Ok(chat) = self.chat(&input.thread_id).await {
            if chat.runtime.child.is_alive() && {
                let s = chat.state.lock().await;
                !s.closed && s.error.is_none()
            } {
                return Err(invalid("Hermes chat is already open"));
            }
        }
        if input.effort.is_some() || input.fast_mode || input.context_window.is_some() {
            return Err(invalid(
                "unsupported: Hermes reasoning, fast mode and context controls are unavailable",
            ));
        }
        let worktree_guard = WORKTREE_LIFECYCLE.lock().await;
        let stored = self.inner.store.load(&input.thread_id.0).map_err(invalid)?;
        let mut binding = if let Some(mut binding) = stored {
            if input.fresh_session {
                return Err(invalid(
                    "repair_required: existing Hermes conversations cannot be silently replaced",
                ));
            }
            if let Some(p) = input.extra.get("hermes_profile") {
                if serde_json::from_value::<Profile>(p.clone()).map_err(rpc)? != binding.profile {
                    return Err(invalid(
                        "repair_required: this conversation is bound to another Hermes profile",
                    ));
                }
            }
            if input.cwd.canonicalize().ok().as_ref() != Some(&binding.cwd) {
                return Err(invalid("repair_required: Hermes conversation cwd changed"));
            }
            // Generic session config is the durable UI intent, including offline edits.
            // Omitted fields preserve bindings from older callers; explicit profile_default
            // cannot reset an existing native conversation to an unrelated model.
            if let Some(model) = input.model.as_ref() {
                if model == "profile_default" {
                    if binding.model_override.is_some() {
                        return Err(invalid("unsupported: cannot reset an existing Hermes conversation to profile default"));
                    }
                } else {
                    binding.model_override = Some(model.clone());
                }
            }
            if let Some(mode) = input.permission_mode.as_ref() {
                binding.permission_mode = Some(mode.clone());
            }
            binding
        } else {
            if input.resume_cursor.is_some() {
                return Err(invalid(
                    "repair_required: native Hermes resume requires its durable profile binding",
                ));
            }
            let profile: Profile =
                serde_json::from_value(
                    input.extra.get("hermes_profile").cloned().ok_or_else(|| {
                        invalid("setup_required: choose an existing Hermes profile")
                    })?,
                )
                .map_err(rpc)?;
            Binding {
                schema_version: 1,
                profile,
                thread_id: input.thread_id.0.clone(),
                workspace_id: input.workspace_id.clone(),
                cwd: input
                    .cwd
                    .canonicalize()
                    .map_err(|_| invalid("repair_required: workspace directory is missing"))?,
                acp_session_id: None,
                current_native_id: None,
                root_native_id: None,
                permission_mode: input.permission_mode,
                model_override: input.model.filter(|m| m != "profile_default"),
                resolved_model: None,
                compatibility: "setup_required".into(),
                cleanup_pending: false,
            }
        };
        if binding.schema_version != 1 {
            return Err(invalid("unsupported: Hermes binding version"));
        }
        binding.profile.validate().map_err(invalid)?;
        durable_profile(&binding.profile)?;
        binding.validate_cwd().map_err(invalid)?;
        self.inner.store.save(&binding).map_err(invalid)?;
        drop(worktree_guard);
        let runtime = self.inner.runtime(binding.profile.clone()).await?;
        #[cfg(test)]
        runtime.fixture_start_wait.notify_one();
        // No new/load RPC or worktree hold exists yet. Abandon only this
        // cancellable profile-gate wait; never drop a dispatched startup RPC.
        let _operation = match cancellation.as_ref() {
            Some(cancellation) => {
                cancellation.check().map_err(invalid)?;
                let operation = tokio::select! {
                    biased;
                    () = cancellation.cancelled() => return Err(invalid("cancelled: Hermes startup stopped before profile dispatch")),
                    operation = runtime.operation.lock() => operation,
                };
                cancellation.check().map_err(invalid)?;
                operation
            }
            None => runtime.operation.lock().await,
        };
        if binding
            .current_native_id
            .as_ref()
            .zip(binding.acp_session_id.as_ref())
            .is_some_and(|(head, handle)| head != handle)
        {
            return Err(invalid("unsupported: compressed Hermes history has a new native head; restart recovery needs a verified official continuation contract. History has been retained."));
        }
        let expected_default =
            if binding.acp_session_id.is_some() && binding.model_override.is_none() {
                binding.resolved_model.clone()
            } else {
                None
            };
        let mcp = self.inner.mcp_registry.clone().map(|registry| {
            crate::agent_provider::acp::mcp::ChatMcp::new(
                registry,
                &input.thread_id.0,
                ProviderKind::Hermes,
                input.workspace_id.clone().or_else(|| binding.workspace_id.clone()),
                Some(
                    binding
                        .permission_mode
                        .clone()
                        .unwrap_or_else(|| "default".into()),
                ),
                mcp_server_name(&input.thread_id.0),
                Some(runtime.credentials.key(&input.thread_id.0)),
                vec![],
                false,
            )
            .for_project(Some(&input.cwd))
        });
        // Hermes 0.21.5 advertises no `mcpCapabilities` but takes HTTP servers.
        let mcp_servers = match &mcp {
            Some(mcp) => mcp.servers(crate::agent_provider::acp::mcp::Transport::Http).await,
            None => json!([]),
        };
        // Initialization has no worktree access. Commit the hold only immediately
        // before new/load can access it. Recheck after waiting on the profile gate:
        // deletion may have completed while initialization/another chat was busy.
        {
            let _lifecycle = WORKTREE_LIFECYCLE.lock().await;
            binding.validate_cwd().map_err(invalid)?;
            binding.cleanup_pending = true;
            self.inner.store.save(&binding).map_err(invalid)?;
        }
        let mut res = if let Some(id) = binding.acp_session_id.as_ref() {
            runtime
                .child
                .request(
                    "session/load",
                    json!({"sessionId":id,"cwd":binding.cwd,"mcpServers":mcp_servers}),
                )
                .await
        } else {
            runtime
                .child
                .request("session/new", json!({"cwd":binding.cwd,"mcpServers":mcp_servers}))
                .await
        }
        .map_err(rpc)?;
        if binding.acp_session_id.is_none() {
            binding.acp_session_id = text(&res, "sessionId").map(String::from);
        }
        // Empty success is the known named-custom restore failure, not a usable session.
        let resolved=res.pointer("/models/currentModelId").and_then(Value::as_str).ok_or_else(||invalid("repair_required: Hermes did not restore a usable native session; no replacement conversation was created"))?.to_string();
        if expected_default
            .as_ref()
            .is_some_and(|expected| expected != &resolved)
        {
            return Err(invalid("repair_required: restored Hermes model differs from the recorded effective model; no fallback was accepted"));
        }
        binding.provenance(&res).map_err(invalid)?;
        binding.resolved_model = Some(resolved.clone());
        binding.compatibility = "unsupported".into();
        self.inner.store.save(&binding).map_err(invalid)?;
        durable_catalog(&res)?;
        durable_model(&resolved)?;
        if let Some(model) = binding.model_override.as_ref() {
            durable_model(model)?;
            durable_model_change(Some(&resolved), model)?;
            if res
                .pointer("/models/availableModels")
                .and_then(Value::as_array)
                .is_none_or(|models| {
                    !models
                        .iter()
                        .any(|m| text(m, "modelId") == Some(model.as_str()))
                })
            {
                return Err(invalid("repair_required: selected Hermes model is no longer advertised; configure it in Hermes"));
            }
            runtime
                .child
                .request(
                    "session/set_model",
                    json!({"sessionId":binding.acp_session_id,"modelId":model}),
                )
                .await
                .map_err(rpc)?;
            res = runtime
                .child
                .request(
                    "session/load",
                    json!({"sessionId":binding.acp_session_id,"cwd":binding.cwd,"mcpServers":mcp_servers}),
                )
                .await
                .map_err(rpc)?;
            if res
                .pointer("/models/currentModelId")
                .and_then(Value::as_str)
                != Some(model.as_str())
            {
                return Err(invalid("repair_required: Hermes did not confirm the selected model; no fallback was applied"));
            }
            binding.resolved_model = Some(model.clone());
        }
        if binding.acp_session_id.is_none() {
            return Err(invalid(
                "unsupported: Hermes did not supply native session provenance",
            ));
        }
        let modes: HashSet<String> = res
            .pointer("/modes/availableModes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|m| text(m, "id").map(String::from))
            .collect();
        if let Some(mode) = binding.permission_mode.as_ref() {
            if !modes.contains(mode) {
                return Err(invalid(
                    "unsupported: Hermes no longer advertises the selected edit policy",
                ));
            }
            runtime
                .child
                .request(
                    "session/set_mode",
                    json!({"sessionId":binding.acp_session_id,"modeId":mode}),
                )
                .await
                .map_err(rpc)?;
            let checked = runtime
                .child
                .request(
                    "session/load",
                    json!({"sessionId":binding.acp_session_id,"cwd":binding.cwd,"mcpServers":mcp_servers}),
                )
                .await
                .map_err(rpc)?;
            if checked
                .pointer("/modes/currentModeId")
                .and_then(Value::as_str)
                != Some(mode.as_str())
            {
                return Err(invalid(
                    "repair_required: Hermes did not confirm the selected edit policy",
                ));
            }
        }
        if let Some(mcp) = &mcp {
            mcp.session
                .set_mode(binding.permission_mode.clone().or_else(|| {
                    res.pointer("/modes/currentModeId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                }));
        }
        self.inner
            .remember_catalog(&binding.profile, profile_catalog(&res))
            .await;
        let models: HashSet<String> = res
            .pointer("/models/availableModels")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|m| text(m, "modelId").map(String::from))
            .collect();
        binding.compatibility = "ready".into();
        self.inner.store.save(&binding).map_err(invalid)?;
        let sid = binding.acp_session_id.clone().unwrap();
        let snapshot = ProviderSession {
            thread_id: input.thread_id.clone(),
            provider: ProviderKind::Hermes,
            session_id: ProviderSessionId(sid.clone()),
            status: SessionStatus::Ready,
            resume_cursor: Some(json!({"sessionId":sid,"binding":binding})),
        };
        if let Some(mcp) = &mcp {
            mcp.session
                .bind_session(binding.acp_session_id.as_deref().unwrap_or_default());
        }
        let chat = Arc::new(Chat {
            binding: Mutex::new(binding),
            runtime: runtime.clone(),
            mcp_servers,
            mcp,
            state: Mutex::new(ChatState {
                models,
                modes,
                ..Default::default()
            }),
            finished: Notify::new(),
        });
        runtime
            .routes
            .lock()
            .await
            .insert(sid.clone(), Arc::downgrade(&chat));
        self.inner
            .chats
            .lock()
            .await
            .insert(input.thread_id.clone(), chat);
        self.inner.emit(ProviderRuntimeEvent::SessionConfigured {
            thread_id: input.thread_id.clone(),
            provider_session_id: ProviderSessionId(sid),
        });
        self.inner.emit(ProviderRuntimeEvent::RuntimeWarning {
            thread_id: Some(input.thread_id.clone()),
            message: USAGE_LIMIT_RECOVERY_WARNING.into(),
            original_payload: None,
        });
        self.inner.emit(ProviderRuntimeEvent::RuntimeWarning {
            thread_id: Some(input.thread_id),
            message: LIMITS.into(),
            original_payload: None,
        });
        Ok(snapshot)
    }
    async fn send_turn(&self, input: SendTurnInput) -> Result<TurnStartResult, ProviderError> {
        if let Some(session) = self.managed_chat(&input.thread_id).await {
            return session.send_turn(input).await;
        }
        input.require_prompt_for_ask()?;
        if input.effort_override.is_some()
            || (input.permission_mode_override.is_some() && !input.is_ask())
            || !input.images.is_empty()
            || !input.skill_invocations.is_empty()
        {
            return Err(invalid("unsupported: Hermes accepts native text/tools; these turn overrides or attachments are unavailable"));
        }
        let chat = self.chat(&input.thread_id).await?;
        if let Some(model) = input
            .model_override
            .as_ref()
            .filter(|m| m.as_str() != "profile_default")
        {
            if chat.binding.lock().await.resolved_model.as_ref() != Some(model) {
                return Err(invalid(
                    "Change the Hermes session model before queuing a turn",
                ));
            }
        }
        chat.binding.lock().await.validate_cwd().map_err(invalid)?;
        let state = chat.state.lock().await;
        if state.closed || state.error.is_some() || !chat.runtime.child.is_alive() {
            return Err(invalid(
                "repair_required: Hermes session needs reconnecting",
            ));
        }
        let cancel_epoch = state.cancel_epoch;
        drop(state);
        let id = Uuid::new_v4().to_string();
        let runtime = chat.runtime.clone();
        let mut queue = runtime.queue.lock().await;
        let hold = queue.holds.entry(input.thread_id.clone()).or_default();
        let release = input.releases_queue_hold() && hold.goes_first();
        if release { hold.release_with(&id); }
        let waiting_on_hold = hold.is_held() && !release;
        let idle = chat.state.lock().await.active.is_none();
        // Hermes always uses this profile-wide scheduler, even for the
        // first idle send. Only an occupied slot gives the message queued intent.
        let provenance = if queue.running || !idle || waiting_on_hold {
            crate::agent_provider::message::MessageProvenance::queued_turn()
        } else {
            Default::default()
        };
        self.inner.emit(ProviderRuntimeEvent::TurnQueued {
            provenance,
            thread_id: input.thread_id.clone(),
            queued_id: id.clone(),
            client_nonce: input.client_nonce.clone(),
            text: input
                .display_text
                .clone()
                .unwrap_or_else(|| input.text.clone()),
        });
        let job = Job { id: id.clone(), cancel_epoch, chat, input };
        if release { queue.jobs.push_front(job); }
        else { queue.jobs.push_back(job); }
        // A profile-wide queue can hold a chat with no active turn of its own.
        // Clear the composer's optimistic streaming state until actual dispatch.
        if idle {
            self.inner.emit(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: if release { queue.jobs.front().unwrap().input.thread_id.clone() } else { queue.jobs.back().unwrap().input.thread_id.clone() },
                status: SessionStatus::Ready,
            });
        }
        if !queue.running {
            queue.running = true;
            tokio::spawn(self.inner.clone().pump(runtime.clone()));
        }
        Ok(TurnStartResult {
            turn_id: TurnId(String::new()),
            queued_id: Some(id),
            steered: false,
        })
    }
    async fn cancel_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<bool, ProviderError> {
        let chat = self.chat(&thread_id).await?;
        let mut q = chat.runtime.queue.lock().await;
        if let Some(index) = q
            .jobs
            .iter()
            .position(|j| j.id == queued_id && j.input.thread_id == thread_id)
        {
            q.jobs.remove(index);
            self.inner.emit(ProviderRuntimeEvent::QueuedTurnCancelled {
                thread_id,
                queued_id,
            });
            Ok(true)
        } else {
            Ok(false)
        }
    }
    async fn send_queued_turn_now(&self, thread_id: ThreadId, queued_id: String) -> Result<(), ProviderError> {
        let chat = self.chat(&thread_id).await?;
        let runtime = chat.runtime.clone();
        let active = chat.state.lock().await.active.clone();
        {
            let mut queue = runtime.queue.lock().await;
            let Some(index) = queue.jobs.iter().position(|job|job.id == queued_id && job.input.thread_id == thread_id) else { return Ok(()) };
            queue.jobs[index].input.authorize_queue_promotion()?;
            let job = queue.jobs.remove(index).unwrap();
            queue.jobs.push_front(job);
            queue.holds.entry(thread_id.clone()).or_default().release_with(&queued_id);
            if !queue.running {
                queue.running = true;
                tokio::spawn(self.inner.clone().pump(runtime.clone()));
            }
        }
        if let Some(active) = active { self.interrupt_turn(thread_id, Some(active)).await?; }
        Ok(())
    }
    /// The queue is profile-wide; edits and moves stay within this chat.
    async fn edit_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
        text: String,
    ) -> Result<bool, ProviderError> {
        let chat = self.chat(&thread_id).await?;
        let mut q = chat.runtime.queue.lock().await;
        let Some(text) = crate::agent_provider::queue_edit::edit(&mut q.jobs, &thread_id, &queued_id, &text)? else {
            return Ok(false);
        };
        self.inner.emit(ProviderRuntimeEvent::QueuedTurnEdited { thread_id, queued_id, text });
        Ok(true)
    }
    async fn move_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
        before: Option<String>,
    ) -> Result<bool, ProviderError> {
        let chat = self.chat(&thread_id).await?;
        let mut q = chat.runtime.queue.lock().await;
        let moved = crate::agent_provider::queue_edit::move_before(&mut q.jobs, &thread_id, &queued_id, before.as_deref(), None)?;
        let Some(queued_ids) = moved else { return Ok(false) };
        self.inner.emit(ProviderRuntimeEvent::QueuedTurnsReordered { thread_id, queued_ids });
        Ok(true)
    }
    async fn interrupt_turn(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
    ) -> Result<(), ProviderError> {
        if let Some(session) = self.managed_chat(&thread_id).await {
            return session.interrupt().await;
        }
        let chat = self.chat(&thread_id).await?;
        let mut queue = chat.runtime.queue.lock().await;
        let mut s = chat.state.lock().await;
        if turn_id.is_none() {
            queue.holds.entry(thread_id.clone()).or_default().hold();
            s.cancel_epoch += 1;
            for job in queue.jobs.iter_mut().filter(|job|job.input.thread_id == thread_id) {
                job.cancel_epoch = s.cancel_epoch;
            }
        }
        drop(queue);
        if s.active.is_none() {
            self.inner.emit(ProviderRuntimeEvent::SessionStateChanged {
                thread_id,
                status: SessionStatus::Ready,
            });
            return Ok(());
        }
        if turn_id.is_some_and(|id| Some(id) != s.active) {
            return Ok(());
        }
        let interrupted_turn = s.active.clone();
        let checkpoint = s.active_checkpoint.clone();
        s.cancelled = true;
        for (id, p) in s.pending.drain() {
            let _ = chat
                .runtime
                .child
                .respond(p.rpc_id, Ok(json!({"outcome":{"outcome":"cancelled"}})))
                .await;
            self.inner.emit(ProviderRuntimeEvent::RequestResolved {
                thread_id: thread_id.clone(),
                request_id: id,
                decision: ApprovalDecision::Cancel,
            });
        }
        let sid = chat.binding.lock().await.acp_session_id.clone();
        drop(s);
        if let Err(error) = chat.runtime.child.notify("session/cancel", json!({"sessionId":sid})).await {
            if let Some(checkpoint) = checkpoint { checkpoint.abort().await; }
            return Err(rpc(error));
        }
        let settled = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let notified = chat.finished.notified();
                if chat.state.lock().await.active != interrupted_turn {
                    break;
                }
                notified.await;
            }
        })
        .await;
        if settled.is_err() {
            if let Some(checkpoint) = checkpoint { checkpoint.abort().await; }
        }
        settled.map_err(|_| {
            invalid("Hermes cancellation has not completed; workspace cleanup remains pending")
        })?;
        Ok(())
    }
    async fn respond_to_request(
        &self,
        thread_id: ThreadId,
        request_id: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        let chat = self.chat(&thread_id).await?;
        let mut s = chat.state.lock().await;
        let p = s
            .pending
            .get(&request_id)
            .ok_or_else(|| ProviderError::RequestNotPending {
                request_id: request_id.clone(),
            })?;
        if Some(&p.turn) != s.active.as_ref()
            || s.cancelled
            || s.closed
            || !chat.runtime.child.is_alive()
        {
            return Err(ProviderError::RequestNotPending { request_id });
        }
        let kind=match &decision {ApprovalDecision::ProviderOption {..}=>None,ApprovalDecision::Allow {updated_input:None,updated_permissions:None}=>Some("allow_once"),ApprovalDecision::Deny {..}=>Some("reject_once"),ApprovalDecision::AllowForSession=>Some("hermes_session"),ApprovalDecision::Cancel=>None,_=>return Err(invalid("unsupported: Hermes permission scope/input cannot be inferred; select an advertised permission option"))};
        let outcome = if let ApprovalDecision::ProviderOption { option_id } = &decision {
            if !p
                .options
                .iter()
                .any(|o| text(o, "optionId") == Some(option_id.as_str()))
            {
                return Err(invalid("Unknown Hermes permission option"));
            }
            json!({"outcome":"selected","optionId":option_id})
        } else if let Some(kind) = kind {
            let option = p
                .options
                .iter()
                .find(|o| {
                    if kind == "hermes_session" {
                        text(o, "optionId") == Some("allow_session")
                            && text(o, "kind") == Some("allow_always")
                    } else {
                        text(o, "kind") == Some(kind)
                    }
                })
                .and_then(|o| text(o, "optionId"))
                .ok_or_else(|| {
                    invalid("unsupported: permission choice is not advertised by Hermes")
                })?;
            json!({"outcome":"selected","optionId":option})
        } else {
            json!({"outcome":"cancelled"})
        };
        chat.runtime
            .child
            .respond(p.rpc_id.clone(), Ok(json!({"outcome":outcome})))
            .await
            .map_err(rpc)?;
        s.pending.remove(&request_id);
        self.inner.emit(ProviderRuntimeEvent::RequestResolved {
            thread_id,
            request_id,
            decision,
        });
        Ok(())
    }
    async fn set_model(&self, thread_id: ThreadId, model: String) -> Result<(), ProviderError> {
        durable_model(&model)?;
        let chat = self.chat(&thread_id).await?;
        durable_profile(&chat.runtime.profile)?;
        if chat.runtime.queue.lock().await.running {
            return Err(invalid(
                "Wait for this Hermes profile's foreground queue before changing model",
            ));
        }
        let _guard = chat.runtime.operation.lock().await;
        let b = chat.binding.lock().await.clone();
        durable_model_change(b.resolved_model.as_deref(), &model)?;
        if model == "profile_default" {
            return if b.model_override.is_none() {
                Ok(())
            } else {
                Err(invalid(
                    "Use profile default cannot reset an existing native model override",
                ))
            };
        }
        if !chat.state.lock().await.models.contains(&model) {
            return Err(invalid(
                "repair_required: selected Hermes model is not in this session's catalog",
            ));
        }
        chat.runtime
            .child
            .request(
                "session/set_model",
                json!({"sessionId":b.acp_session_id,"modelId":model}),
            )
            .await
            .map_err(rpc)?;
        chat.state.lock().await.replaying = true;
        let response = chat
            .runtime
            .child
            .request(
                "session/load",
                json!({"sessionId":b.acp_session_id,"cwd":b.cwd,"mcpServers":chat.mcp_servers}),
            )
            .await;
        // Release binding before the router barrier (provenance updates take that lock).
        let (tx, rx) = oneshot::channel();
        let _ = chat.runtime.barrier.send(tx);
        let _ = rx.await;
        chat.state.lock().await.replaying = false;
        let response = response.map_err(rpc)?;
        durable_catalog(&response)?;
        if response
            .pointer("/models/currentModelId")
            .and_then(Value::as_str)
            != Some(model.as_str())
        {
            chat.state.lock().await.error = Some("Hermes model selection was not confirmed".into());
            return Err(invalid(
                "repair_required: Hermes model selection was not confirmed",
            ));
        }
        self.inner
            .remember_catalog(&chat.runtime.profile, profile_catalog(&response))
            .await;
        let mut b = chat.binding.lock().await;
        b.model_override = Some(model.clone());
        b.resolved_model = Some(model);
        self.inner.store.save(&b).map_err(invalid)
    }
    async fn set_permission_mode(
        &self,
        thread_id: ThreadId,
        mode: String,
    ) -> Result<(), ProviderError> {
        let chat = self.chat(&thread_id).await?;
        if chat.runtime.queue.lock().await.running {
            return Err(invalid(
                "Wait for this Hermes profile's foreground queue before changing edit policy",
            ));
        }
        let _guard = chat.runtime.operation.lock().await;
        if !chat.state.lock().await.modes.contains(&mode) {
            return Err(invalid(
                "unsupported: edit policy is not advertised by Hermes",
            ));
        }
        // Callbacks never span the provider RPC; a failed change keeps the
        // old policy for later calls.
        let _transition = chat
            .mcp
            .as_ref()
            .map(|mcp| mcp.session.authority.policy_transition());
        let mut b = chat.binding.lock().await.clone();
        chat.runtime
            .child
            .request(
                "session/set_mode",
                json!({"sessionId":b.acp_session_id,"modeId":mode}),
            )
            .await
            .map_err(rpc)?;
        chat.state.lock().await.replaying = true;
        let checked = chat
            .runtime
            .child
            .request(
                "session/load",
                json!({"sessionId":b.acp_session_id,"cwd":b.cwd,"mcpServers":chat.mcp_servers}),
            )
            .await;
        let (tx, rx) = oneshot::channel();
        let _ = chat.runtime.barrier.send(tx);
        let _ = rx.await;
        chat.state.lock().await.replaying = false;
        if checked
            .as_ref()
            .ok()
            .and_then(|v| v.pointer("/modes/currentModeId"))
            .and_then(Value::as_str)
            != Some(mode.as_str())
        {
            chat.state.lock().await.error = Some("Hermes edit policy was not confirmed".into());
            return Err(invalid(
                "repair_required: Hermes did not confirm the selected edit policy",
            ));
        }
        if let Some(mcp) = &chat.mcp {
            set_gateway_mode(&chat.state, &mcp.session, Some(mode.clone())).await;
        }
        if let Ok(catalog) = &checked {
            self.inner
                .remember_catalog(&b.profile, profile_catalog(catalog))
                .await;
        }
        b.permission_mode = Some(mode);
        *chat.binding.lock().await = b.clone();
        self.inner.store.save(&b).map_err(invalid)
    }
    async fn stop_session(&self, thread_id: ThreadId) -> Result<(), ProviderError> {
        if self
            .inner
            .managed_chats
            .lock()
            .await
            .contains_key(&thread_id)
        {
            return self.stop_managed_session(thread_id).await;
        }
        let Ok(chat) = self.chat(&thread_id).await else {
            return Ok(());
        };
        chat.state.lock().await.closed = true;
        {
            let mut q = chat.runtime.queue.lock().await;
            q.jobs.retain(|job| {
                if job.input.thread_id == thread_id {
                    self.inner.emit(ProviderRuntimeEvent::QueuedTurnCancelled {
                        thread_id: thread_id.clone(),
                        queued_id: job.id.clone(),
                    });
                    false
                } else {
                    true
                }
            });
        }
        self.interrupt_turn(thread_id.clone(), None).await?;
        let sid = chat.binding.lock().await.acp_session_id.clone().unwrap();
        chat.runtime.routes.lock().await.remove(&sid);
        self.inner.chats.lock().await.remove(&thread_id);
        self.inner.emit(ProviderRuntimeEvent::SessionStateChanged {
            thread_id,
            status: SessionStatus::Closed,
        });
        Ok(())
    }
    async fn session_slash_commands(
        &self,
        thread_id: ThreadId,
        cwd: &std::path::Path,
    ) -> Result<Vec<super::claude::slash_commands::ProviderSlashCommand>, ProviderError> {
        let chat = self.chat(&thread_id).await?;
        let binding = chat.binding.lock().await;
        if cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf()) != binding.cwd {
            return Err(invalid(
                "Command discovery must use this Hermes conversation's working directory.",
            ));
        }
        let Some(id) = binding.acp_session_id.as_ref() else {
            return Ok(Vec::new());
        };
        let commands = chat
            .runtime
            .commands
            .lock()
            .await
            .get(id)
            .cloned()
            .unwrap_or_default();
        Ok(commands)
    }

    async fn list_sessions(&self) -> Result<Vec<ProviderSession>, ProviderError> {
        let chats: Vec<_> = self.inner.chats.lock().await.values().cloned().collect();
        let mut out = vec![];
        let managed: Vec<_> = self.inner.managed_chats.lock().await.values().cloned().collect();
        for session in managed {
            out.push(session.provider_session().await);
        }
        for chat in chats {
            let b = chat.binding.lock().await;
            out.push(ProviderSession {
                thread_id: ThreadId(b.thread_id.clone()),
                provider: ProviderKind::Hermes,
                session_id: ProviderSessionId(b.acp_session_id.clone().unwrap()),
                status: SessionStatus::Ready,
                resume_cursor: Some(serde_json::to_value(&*b).map_err(rpc)?),
            });
        }
        Ok(out)
    }
    async fn has_session(&self, id: &ThreadId) -> bool {
        if let Some(session) = self.managed_chat(id).await {
            return !session.is_dead();
        }
        match self.chat(id).await {
            Ok(c) => {
                c.runtime.child.is_alive() && {
                    let s = c.state.lock().await;
                    !s.closed && s.error.is_none()
                }
            }
            Err(_) => false,
        }
    }
    async fn turn_active(&self, id: &ThreadId) -> bool {
        if let Some(session) = self.managed_chat(id).await {
            return session.turn_active().await;
        }
        match self.chat(id).await {
            Ok(c) => c.state.lock().await.active.is_some(),
            Err(_) => false,
        }
    }
    fn event_stream(&self) -> ProviderEventStream {
        super::provider::broadcast_event_stream(&self.inner.events, self.kind())
    }
    fn managed_event_stream(&self, thread_id: &ThreadId) -> ProviderEventStream {
        super::managed_bridge::event_stream(&self.inner.events, thread_id)
    }
}

#[cfg(test)]
mod tests;

fn installation_stamp(profile: &Profile) -> Result<String, ProviderError> {
    let m = std::fs::metadata(&profile.installation).map_err(rpc)?;
    Ok(format!("{}:{:?}", m.len(), m.modified().map_err(rpc)?))
}
fn claim_profile(profile: &Profile) -> Result<std::fs::File, ProviderError> {
    use sha2::{Digest, Sha256};
    #[cfg(test)]
    let directory = std::env::temp_dir().join(format!(
        "codemux-hermes-test-ownership-{}",
        std::process::id()
    ));
    #[cfg(not(test))]
    let directory = dirs::data_local_dir()
        .ok_or_else(|| invalid("setup_required: Codemux data directory unavailable"))?
        .join("codemux/hermes-ownership");
    std::fs::create_dir_all(&directory).map_err(rpc)?;
    let key = format!(
        "{:x}",
        Sha256::digest(profile.home.to_string_lossy().as_bytes())
    );
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join(key))
        .map_err(rpc)?;
    file.try_lock().map_err(|_|invalid("repair_required: another Codemux runtime owns this Hermes profile. Disconnect it there first. Concurrent Hermes Desktop/gateway use is unsupported."))?;
    Ok(file)
}
