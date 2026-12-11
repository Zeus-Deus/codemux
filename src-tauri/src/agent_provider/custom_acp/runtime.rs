use super::catalog::{
    catalog_from, namespaced_session, permission_outcome, semantic_option, text, validate_value,
    Negotiation,
};
use super::{AcpBinding, AcpCatalog, AcpLaunchConfig};
use crate::agent_provider::acp::protocol::{plan_entry_status, tool_call_outcome};
use crate::agent_provider::*;
use crate::json_rpc_child::{
    IncomingRequest, JsonRpcChild, SequencedNotification, RpcChildError, RpcError, SpawnConfig,
};
use async_trait::async_trait;
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::sync::{broadcast, mpsc, oneshot, Mutex, Notify};
use uuid::Uuid;

const RPC_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(test)]
#[path = "ordering_tests.rs"]
mod ordering_tests;
#[cfg(test)]
#[path = "transport_tests.rs"]
mod transport_tests;
#[cfg(test)]
#[path = "start_command_tests.rs"]
mod start_command_tests;
const CANCEL_TIMEOUT: Duration = Duration::from_secs(5);
const QUEUE_LIMIT: usize = 32;
const PENDING_LIMIT: usize = 64;
const PROMPT_LIMIT: usize = 16 * 1024 * 1024;

pub trait AcpStore: Send + Sync {
    fn launch_config(&self, id: &str) -> Result<AcpLaunchConfig, String>;
    fn binding(&self, thread: &str) -> Result<Option<AcpBinding>, String>;
    fn save_binding(&self, binding: &AcpBinding) -> Result<(), String>;
    fn update_binding(&self, binding: &AcpBinding) -> Result<(), String> {
        let old = self.binding(&binding.thread_id)?.ok_or("ACP live binding is missing")?;
        if old.thread_id != binding.thread_id || old.agent_id != binding.agent_id
            || old.revision != binding.revision || old.cwd != binding.cwd
            || old.session_id != binding.session_id || binding.session_id.is_none() {
            return Err("ACP live binding identity changed".into());
        }
        self.save_binding(binding)
    }
}
#[derive(Clone, Serialize)]
pub struct AcpCatalogChanged {
    pub thread_id: String,
    pub catalog: AcpCatalog,
}

fn invalid(message: impl Into<String>) -> ProviderError {
    ProviderError::ValidationError {
        message: message.into(),
    }
}
fn protocol(message: impl Into<String>) -> ProviderError {
    ProviderError::RpcError {
        message: message.into(),
    }
}
fn rpc_error(method: &str, error: &RpcChildError) -> ProviderError {
    // Never forward stderr, raw protocol lines, auth errors or arbitrary agent messages.
    match error {
        RpcChildError::RpcError(e) if e.code == -32000 => ProviderError::NotAuthenticated { provider:ProviderKind::Acp, hint:"setup_required: authenticate this agent in its own CLI, or configure an explicitly advertised agent auth method.".into() },
        RpcChildError::Timeout { .. } => ProviderError::Timeout { operation:format!("ACP {method}"),elapsed_ms:RPC_TIMEOUT.as_millis() as u64 },
        RpcChildError::SpawnFailed(_) => ProviderError::NotInstalled { provider:ProviderKind::Acp,hint:"Check the saved executable and literal arguments; the ACP agent could not be launched.".into() },
        RpcChildError::RpcError(e) => protocol(format!("ACP {method} rejected (code {})",e.code)),
        _ => protocol(format!("ACP {method} transport failed")),
    }
}
fn launch_environment(
    definition: &HashMap<String, String>,
    host: Option<&HashMap<String, String>>,
) -> HashMap<String, String> {
    // The command layer clears caller env before resolving this pane-owned
    // overlay. Saved literal values win over defaults, except these routing
    // identities, which must come from the backend's actual pane binding.
    let mut environment = host.cloned().unwrap_or_default();
    environment.extend(definition.clone());
    // The agent-process marker is the backend's too: a saved definition
    // cannot replace it (the spawn sets it when the host overlay has none).
    environment.remove(crate::control_identity::AGENT_PROCESS_ENV);
    for key in ["CODEMUX_WORKSPACE_ID", "CODEMUX_PANE_ID", crate::control_identity::AGENT_PROCESS_ENV] {
        if let Some(value) = host.and_then(|env| env.get(key)) {
            environment.insert(key.into(), value.clone());
        }
    }
    environment
}
fn host_policy(mode: Option<&str>) -> Result<(), ProviderError> {
    if mode.is_some_and(|m| m != "supervised") {
        return Err(invalid("Custom ACP uses supervised host approvals only; agent session modes do not bypass permission callbacks."));
    }
    Ok(())
}
fn cursor(binding: &AcpBinding) -> Value {
    let scoped = binding
        .session_id
        .as_deref()
        .map(|native| namespaced_session(&binding.agent_id, &binding.revision, native).0);
    json!({"schemaVersion":1,"agentId":binding.agent_id,"revision":binding.revision,"sessionId":scoped})
}
fn validate_cursor(binding: &AcpBinding, value: &Value) -> Result<(), ProviderError> {
    let expected = cursor(binding);
    if value == &expected {
        return Ok(());
    }
    if let Some(encoded) = value
        .as_str()
        .or_else(|| value.get("resume").and_then(Value::as_str))
    {
        if let Some(native) = &binding.session_id {
            if encoded == namespaced_session(&binding.agent_id, &binding.revision, native).0 {
                return Ok(());
            }
        }
    }
    Err(invalid("unavailable: ACP resume cursor does not match the durable instance, revision and native session binding"))
}

struct Queued {
    id: String,
    input: SendTurnInput,
}
impl crate::agent_provider::queue_edit::QueueEntry for Queued {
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
struct Pending {
    rpc_id: Value,
    options: Vec<Value>,
}
struct State {
    status: SessionStatus,
    active: Option<TurnId>,
    ask_turn: bool,
    interrupted: bool,
    pending: HashMap<RequestId, Pending>,
    queued: VecDeque<Queued>,
    /// Holds the queue after a user Stop until an explicit send.
    queue_hold: crate::agent_provider::queue_hold::QueueHold,
    prose: String,
    thoughts: String,
    output_bytes: [usize; 2],
    tools: HashSet<String>,
}
impl State {
    /// The next queued turn to dispatch, unless a user Stop holds the queue.
    /// A released item settles in the worker, once its prompt is admitted.
    fn next_queued(&mut self) -> Option<Queued> {
        let next = self.queued.iter().position(|q| self.queue_hold.can_select(&q.id, q.input.queued_delivery_state()));
        next.and_then(|i|self.queued.remove(i))
    }
}
/// What a turn owes a Stop-held queue, settled when its prompt is admitted
/// or abandoned before it.
enum HoldClaim {
    /// A queued item sent through the held queue.
    Release(String),
    /// A message sent by hand that lifted the hold.
    Taken,
}
impl HoldClaim {
    fn settle(self, hold: &mut crate::agent_provider::queue_hold::QueueHold, started: bool) {
        match self {
            Self::Release(id) => hold.settle(&id, started),
            Self::Taken => {
                hold.settle_take(true, started);
            }
        }
    }
}
struct Session {
    thread: ThreadId,
    launch: AcpLaunchConfig,
    child: Arc<JsonRpcChild>,
    caps: Mutex<Negotiation>,
    mcp: Option<crate::agent_provider::acp::mcp::ChatMcp>,
    binding: Mutex<AcpBinding>,
    // Accessed under the binding owner. Only catalog updates are deferred;
    // callbacks stay live and inactive-turn load history remains suppressed.
    startup_catalog_updates: Mutex<Option<Vec<SequencedNotification>>>,
    // A mutation ACK and notifications share wire authority, not task order.
    // Access under binding; control admits just one mutation RPC at a time.
    mutation_catalog_updates: Mutex<Option<Vec<SequencedNotification>>>,
    catalog_sequence: AtomicU64,
    state: Mutex<State>,
    control: Mutex<()>,
    callbacks: Mutex<()>,
    barrier: mpsc::Sender<oneshot::Sender<()>>,
    #[cfg(test)]
    prompt_settled_gate: Mutex<()>,
    #[cfg(test)]
    startup_mode_gate: Option<Arc<start_command_tests::StartupModeGate>>,
    cancel: Notify,
    ended: AtomicBool,
    durable: AtomicBool,
    visible: bool,
    store: Arc<dyn AcpStore>,
    events: broadcast::Sender<ProviderRuntimeEvent>,
    catalogs: broadcast::Sender<AcpCatalogChanged>,
}
struct Inner {
    sessions: Mutex<HashMap<ThreadId, Arc<Session>>>,
    lifecycle: Mutex<()>,
    store: Arc<dyn AcpStore>,
    events: broadcast::Sender<ProviderRuntimeEvent>,
    catalogs: broadcast::Sender<AcpCatalogChanged>,
    mcp_registry: Option<crate::mcp::registry::McpRegistry>,
    /// Probe results by agent ID and definition revision.
    probed: std::sync::Mutex<HashMap<(String, String), AcpCatalog>>,
}
pub struct GenericAcpProvider {
    inner: Arc<Inner>,
}
#[cfg(test)]
mod parsing_tests {
    use super::*;
    #[test]
    fn saved_literal_environment_wins_except_backend_owned_workspace_routes() {
        let definition = HashMap::from([
            ("FAKE_LITERAL".into(), " literal $(value) ".into()),
            ("CODEMUX_WORKSPACE_ID".into(), "wrong-workspace".into()),
        ]);
        let host = HashMap::from([
            ("CODEMUX_WORKSPACE_ID".into(), "owned-workspace".into()),
            ("CODEMUX_PANE_ID".into(), "owned-pane".into()),
            ("FAKE_LITERAL".into(), "wrong-default".into()),
            ("HOST_CONTEXT".into(), "backend".into()),
        ]);
        let env = launch_environment(&definition, Some(&host));
        assert_eq!(env["CODEMUX_WORKSPACE_ID"], "owned-workspace");
        assert_eq!(env["CODEMUX_PANE_ID"], "owned-pane");
        assert_eq!(env["FAKE_LITERAL"], " literal $(value) ");
        assert_eq!(env["HOST_CONTEXT"], "backend");
        assert_eq!(launch_environment(&definition, None), definition);
        let marker = crate::control_identity::AGENT_PROCESS_ENV;
        let saved = HashMap::from([(marker.to_string(), String::new())]);
        assert!(!launch_environment(&saved, None).contains_key(marker), "the spawn's own marker stands");
        let host = HashMap::from([(marker.to_string(), "acp".to_string())]);
        assert_eq!(launch_environment(&saved, Some(&host))[marker], "acp", "the host's marker wins");
    }
    #[test]
    fn command_resume_cursor_uses_durable_namespaced_id() {
        let binding = AcpBinding {
            thread_id: "thread".into(),
            agent_id: "agent".into(),
            revision: "revision".into(),
            cwd: "/unused".into(),
            session_id: Some("same native ID".into()),
            catalog: catalog_from("agent", "Agent", &Negotiation::default(), &json!({})).unwrap(),
            config_values: HashMap::new(),
        };
        let encoded = namespaced_session("agent", "revision", "same native ID").0;
        assert_eq!(cursor(&binding)["sessionId"], json!(encoded), "the canonical SDK-id extractor must never receive a raw, colliding native ACP session ID");
        assert!(
            validate_cursor(&binding, &json!({"resume":encoded,"requireOriginal":true})).is_ok()
        );
        assert!(validate_cursor(&binding, &json!({"resume":"same native ID"})).is_err());
        assert!(validate_cursor(
            &binding,
            &json!({"resume":namespaced_session("other-agent","revision","same native ID").0})
        )
        .is_err());
    }
    #[test]
    fn standard_auth_code_does_not_require_english_messages_or_expose_secrets() {
        let error = RpcChildError::RpcError(RpcError {
            code: -32000,
            message: "private token NON_ENGLISH_DETAIL".into(),
            data: Some(json!({"secret":"hidden"})),
        });
        let mapped = rpc_error("session/new", &error);
        assert!(matches!(mapped, ProviderError::NotAuthenticated { .. }));
        assert!(!mapped.to_string().contains("private token"));
        let exited = rpc_error(
            "session/prompt",
            &RpcChildError::ChildExited {
                code: Some(1),
                stderr_tail: "PRIVATE_STDERR".into(),
            },
        );
        assert!(!exited.to_string().contains("PRIVATE_STDERR"));
    }
}
impl GenericAcpProvider {
    pub fn new(store: Arc<dyn AcpStore>) -> Self {
        Self::new_with_mcp_registry(store, None)
    }
    pub fn new_with_mcp_registry(
        store: Arc<dyn AcpStore>,
        mcp_registry: Option<crate::mcp::registry::McpRegistry>,
    ) -> Self {
        let (events, _) = broadcast::channel(2048);
        let (catalogs, _) = broadcast::channel(128);
        Self {
            inner: Arc::new(Inner {
                sessions: Mutex::new(HashMap::new()),
                lifecycle: Mutex::new(()),
                store,
                events,
                catalogs,
                mcp_registry,
                probed: Default::default(),
            }),
        }
    }
    pub fn catalog_updates(&self) -> broadcast::Receiver<AcpCatalogChanged> {
        self.inner.catalogs.subscribe()
    }
    fn launch(&self, id: &str) -> Result<AcpLaunchConfig, ProviderError> {
        let launch = self.inner.store.launch_config(id).map_err(|_| {
            invalid("unavailable: saved ACP definition or its environment could not be loaded")
        })?;
        if launch.agent.id != id || !launch.agent.enabled {
            return Err(invalid(
                "unavailable: this ACP definition is missing or disabled",
            ));
        }
        Ok(launch)
    }
    async fn session(&self, thread: &ThreadId) -> Result<Arc<Session>, ProviderError> {
        let session = self
            .inner
            .sessions
            .lock()
            .await
            .get(thread)
            .cloned()
            .ok_or_else(|| ProviderError::SessionNotFound {
                thread_id: thread.clone(),
            })?;
        if !session.alive() {
            return Err(ProviderError::SessionClosed {
                thread_id: thread.clone(),
            });
        }
        Ok(session)
    }
    /// Discover a definition's catalog in a throwaway session. Runs outside
    /// the lifecycle lock so real chats can start and close meanwhile; a
    /// definition edited during discovery is reported, never cached.
    pub async fn probe(&self, agent_id: &str, cwd: PathBuf) -> Result<AcpCatalog, ProviderError> {
        let launch = self.launch(agent_id)?;
        let revision = launch.agent.revision.clone();
        let session = Session::open(
            &self.inner,
            ThreadId(format!("acp-probe-{}", Uuid::new_v4())),
            launch,
            cwd,
            None,
            None,
            None,
            false,
            None,
        )
        .await?;
        let catalog = session.binding.lock().await.catalog.clone();
        session.close().await?;
        if self.launch(agent_id)?.agent.revision != revision {
            return Err(invalid(
                "stale_provider_selection: ACP definition changed during discovery",
            ));
        }
        self.inner
            .probed
            .lock()
            .unwrap()
            .insert((agent_id.into(), revision), catalog.clone());
        Ok(catalog)
    }
    /// The last probe of this exact definition revision, without starting it.
    pub fn probed_catalog(&self, agent_id: &str, revision: &str) -> Option<AcpCatalog> {
        self.inner
            .probed
            .lock()
            .unwrap()
            .get(&(agent_id.to_string(), revision.to_string()))
            .cloned()
    }
    pub async fn live_catalog(&self, thread: &ThreadId) -> Option<AcpCatalog> {
        let session = self.inner.sessions.lock().await.get(thread).cloned()?;
        let binding = session.binding.lock().await;
        let stored = self.inner.store.binding(&thread.0).ok().flatten()?;
        if stored.thread_id != binding.thread_id || stored.agent_id != binding.agent_id
            || stored.revision != binding.revision || stored.cwd != binding.cwd
            || stored.session_id != binding.session_id || binding.session_id.is_none() {
            return None;
        }
        session.alive().then(|| binding.catalog.clone())
    }
    pub async fn catalog(&self, thread: &ThreadId) -> Result<AcpCatalog, ProviderError> {
        if let Some(session) = self.inner.sessions.lock().await.get(thread).cloned() {
            if session.alive() {
                return Ok(session.binding.lock().await.catalog.clone());
            }
        }
        self.inner
            .store
            .binding(&thread.0)
            .map_err(|_| invalid("ACP binding could not be read"))?
            .map(|binding| binding.catalog)
            .ok_or_else(|| ProviderError::SessionNotFound {
                thread_id: thread.clone(),
            })
    }
    pub async fn set_config(
        &self,
        thread: ThreadId,
        id: String,
        value: Value,
    ) -> Result<AcpCatalog, ProviderError> {
        self.session(&thread).await?.set_config(&id, value).await
    }
    pub async fn disconnect_agent(&self, id: &str) -> Result<(), ProviderError> {
        let _lifecycle = self.inner.lifecycle.lock().await;
        let sessions = {
            let mut sessions = self.inner.sessions.lock().await;
            let threads: Vec<_> = sessions
                .iter()
                .filter(|(_, session)| session.launch.agent.id == id)
                .map(|(thread, _)| thread.clone())
                .collect();
            threads
                .into_iter()
                .filter_map(|thread| sessions.remove(&thread))
                .collect::<Vec<_>>()
        };
        let mut first_error = None;
        for session in sessions {
            if let Err(error) = session.close().await {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

impl Session {
    fn alive(&self) -> bool {
        !self.ended.load(Ordering::SeqCst) && self.child.is_alive()
    }
    fn emit(&self, event: ProviderRuntimeEvent) {
        if let ProviderRuntimeEvent::TurnCompleted { turn_id, .. } = &event {
            if let Some(mcp) = &self.mcp {
                mcp.session.authority.finish(&turn_id.0);
            }
        }
        if self.visible {
            let _ = self.events.send(event);
        }
    }
    fn warning(&self, message: &str) {
        self.emit(ProviderRuntimeEvent::RuntimeWarning {
            thread_id: Some(self.thread.clone()),
            message: message.into(),
            original_payload: None,
        });
    }
    async fn status(&self, status: SessionStatus) {
        let mut state = self.state.lock().await;
        if self.ended.load(Ordering::SeqCst)
            && !matches!(status, SessionStatus::Closed | SessionStatus::Error { .. })
        {
            return;
        }
        state.status = status.clone();
        self.emit(ProviderRuntimeEvent::SessionStateChanged {
            thread_id: self.thread.clone(),
            status,
        });
    }
    async fn publish_catalog(&self) -> Result<(), ProviderError> {
        let binding = self.binding.lock().await;
        // Every accepted catalog mutation, solicited or not, keeps the
        // gateway's ceiling on the fingerprint orchestration validates.
        if let Some(mcp) = &self.mcp {
            mcp.session.authority.transition_ceiling(
                crate::agent_control::permissions::Ceiling::opaque_policy(&binding),
            );
        }
        if self.durable.load(Ordering::SeqCst) {
            self.store
                .update_binding(&binding)
                .map_err(|_| protocol("ACP durable binding could not be saved"))?;
            let _ = self.catalogs.send(AcpCatalogChanged {
                thread_id: self.thread.0.clone(),
                catalog: binding.catalog.clone(),
            });
        }
        Ok(())
    }
    async fn snapshot(&self) -> ProviderSession {
        let binding = self.binding.lock().await;
        ProviderSession {
            thread_id: self.thread.clone(),
            provider: ProviderKind::Acp,
            session_id: namespaced_session(
                &binding.agent_id,
                &binding.revision,
                binding.session_id.as_deref().unwrap_or(""),
            ),
            status: self.state.lock().await.status.clone(),
            resume_cursor: Some(cursor(&binding)),
        }
    }
    #[allow(clippy::too_many_arguments)]
    async fn open(
        inner: &Arc<Inner>,
        thread: ThreadId,
        launch: AcpLaunchConfig,
        cwd: PathBuf,
        saved: Option<AcpBinding>,
        model: Option<String>,
        effort: Option<String>,
        durable: bool,
        // Workspace of a chat that gets Codemux's MCP tools; `None` for a
        // probe, which only reads the catalog.
        tool_workspace: Option<Option<String>>,
    ) -> Result<Arc<Self>, ProviderError> {
        if !cwd.is_absolute() || !cwd.is_dir() || cwd.to_str().is_none() {
            return Err(invalid(
                "ACP requires an existing absolute working directory",
            ));
        }
        let mcp = tool_workspace.and_then(|workspace| {
            inner.mcp_registry.clone().map(|registry| {
                crate::agent_provider::acp::mcp::ChatMcp::new(
                    registry,
                    &thread.0,
                    ProviderKind::Acp,
                    workspace,
                    Some("supervised".into()),
                    crate::agent_provider::acp::mcp::SERVER_NAME.into(),
                    None,
                    vec![],
                    false,
                )
                .for_project(Some(&cwd))
            })
        });
        let mut environment = launch.environment.clone();
        if let Some(mcp) = &mcp {
            environment.extend(mcp.env().await);
        }
        let child = Arc::new(
            JsonRpcChild::spawn_strict(SpawnConfig {
                program: PathBuf::from(&launch.agent.executable),
                args: launch.agent.args.clone(),
                env: crate::agent_provider::acp::mcp::with_loopback_no_proxy(environment),
                cwd: Some(cwd.clone()),
                default_timeout: RPC_TIMEOUT,
            })
            .await
            .map_err(|e| rpc_error("launch", &e))?,
        );
        let notifications = child.sequenced_notifications();
        let requests = match child.incoming_requests() {
            Some(rx) => rx,
            None => {
                let _ = child.shutdown().await;
                return Err(protocol("ACP callback receiver unavailable"));
            }
        };
        let (barrier, barriers) = mpsc::channel(8);
        let initial = catalog_from(
            &launch.agent.id,
            &launch.agent.name,
            &Negotiation::default(),
            &json!({}),
        )
        .map_err(protocol)?;
        let binding = saved.unwrap_or_else(|| AcpBinding {
            thread_id: thread.0.clone(),
            agent_id: launch.agent.id.clone(),
            revision: launch.agent.revision.clone(),
            cwd: cwd.to_string_lossy().into_owned(),
            session_id: None,
            catalog: initial,
            config_values: HashMap::new(),
        });
        let session = Arc::new(Self {
            thread,
            launch,
            child,
            caps: Mutex::new(Negotiation::default()),
            mcp,
            binding: Mutex::new(binding),
            startup_catalog_updates: Mutex::new(Some(Vec::new())),
            mutation_catalog_updates: Mutex::new(None),
            catalog_sequence: AtomicU64::new(0),
            state: Mutex::new(State {
                status: SessionStatus::Starting,
                active: None,
                ask_turn: false,
                interrupted: false,
                pending: HashMap::new(),
                queued: VecDeque::new(),
                queue_hold: Default::default(),
                prose: String::new(),
                thoughts: String::new(),
                output_bytes: [0; 2],
                tools: HashSet::new(),
            }),
            control: Mutex::new(()),
            callbacks: Mutex::new(()),
            barrier,
            #[cfg(test)]
            prompt_settled_gate: Mutex::new(()),
            #[cfg(test)]
            startup_mode_gate: start_command_tests::STARTUP_MODE_GATE.with(|gate| gate.borrow().clone()),
            cancel: Notify::new(),
            ended: AtomicBool::new(false),
            durable: AtomicBool::new(false),
            visible: durable,
            store: inner.store.clone(),
            events: inner.events.clone(),
            catalogs: inner.catalogs.clone(),
        });
        Self::pump(&session, notifications, requests, barriers);
        let setup = async {
            let initialized=session.request("initialize",json!({"protocolVersion":1,"clientInfo":{"name":"codemux","version":env!("CARGO_PKG_VERSION")},"clientCapabilities":{"session":{"configOptions":{"boolean":{}}}}})).await?;
            let caps=Negotiation::parse(&initialized).map_err(protocol)?;
            if let Some(method) = session.launch.agent.auth_method.as_deref() {
                let advertised=caps.auth_methods.iter().find(|auth|auth.id == method).ok_or_else(||invalid("setup_required: configured authentication method is not advertised"))?;
                if advertised.kind != "agent" { return Err(invalid("setup_required: only explicitly advertised agent-managed authentication is supported; terminal authentication must be completed in the agent CLI")); }
                let authenticated=session.request("authenticate",json!({"methodId":method})).await?;
                if !authenticated.is_object() {return Err(protocol("ACP authenticate response is malformed"));}
            }
            *session.caps.lock().await=caps.clone();
            let (native,intent,legacy_model)={let b=session.binding.lock().await;
                let legacy=if b.session_id.is_some() && semantic_option(&b.catalog.config_options,"model").is_none() && !b.catalog.capabilities.models.is_empty() {b.catalog.current_model.clone()} else {None};
                (b.session_id.clone(),b.config_values.clone(),legacy)};
            let mcp_servers = match &session.mcp {
                Some(mcp) => mcp.servers(crate::agent_provider::acp::mcp::Transport::negotiated(&initialized)).await,
                None => json!([]),
            };
            let mut params=json!({"cwd":cwd,"mcpServers":mcp_servers});
            let method=if let Some(native)=&native {params["sessionId"]=json!(native);caps.resume_method().map_err(invalid)?} else {"session/new"};
            let (response,sequence)=session.request_ordered(method,params).await?;
            // Pumps are running before new/load/resume. Active=None suppresses replay.
            session.drain().await?;
            if !response.is_object() { return Err(protocol("ACP session response must be an object")); }
            let native=match native {Some(native)=>{
                if text(&response,"sessionId").is_some_and(|reported|reported != native) {return Err(protocol("ACP resumed session identity changed"));}
                native
            },None=>text(&response,"sessionId").ok_or_else(||protocol("ACP new session did not return a native session ID"))?.to_owned()};
            let catalog={
                let mut binding=session.binding.lock().await;
                let catalog=catalog_from(&binding.agent_id,&session.launch.agent.name,&caps,&response).map_err(protocol)?;
                if let Some(mcp) = &session.mcp {
                    mcp.session.bind_session(&namespaced_session(&binding.agent_id, &binding.revision, &native).0);
                    mcp.session.authority.set_ceiling(crate::agent_control::permissions::Ceiling::opaque_policy(&binding));
                }
                binding.session_id=Some(native);
                catalog
            };
            // Retain startup deferral until all reader-ordered updates and C
            // have settled. Earlier modes use their wire-effective catalog;
            // later arrivals cannot overtake replay or spend a fresh budget.
            let mut response_catalog=Some(catalog);
            let mut processed=0;
            loop {
                let updates={
                    let _binding=session.binding.lock().await;
                    let mut pending=session.startup_catalog_updates.lock().await;
                    let updates=pending.as_ref().expect("startup owns deferral")[processed..].to_vec();
                    processed+=updates.len();
                    if updates.is_empty() && response_catalog.is_none() {
                        *pending=None;
                        break;
                    }
                    updates
                };
                for update in updates {
                    if response_catalog.is_some() && sequence < update.sequence {
                        session.install_startup_catalog(response_catalog.take().unwrap(),sequence).await;
                    }
                    session.notification_owned(update,true).await;
                }
                if let Some(catalog)=response_catalog.take() {session.install_startup_catalog(catalog,sequence).await;}
            }
            session.drain().await?;
            if let Some(model)=legacy_model {session.set_model(model).await?;}
            // Restore exact persisted intent, model first because its change can replace controls.
            let model_id={let b=session.binding.lock().await;semantic_option(&b.catalog.config_options,"model").map(|o|o.id.clone())};
            let mut intent:Vec<_>=intent.into_iter().collect();
            intent.sort_by(|(a,_),(b,_)|(Some(a) != model_id.as_ref()).cmp(&(Some(b) != model_id.as_ref())).then(a.cmp(b)));
            for (id,value) in intent {
                let advertised = {let b=session.binding.lock().await;
                    b.catalog.config_options.iter().find(|o|o.id==id)
                        .is_some_and(|o|validate_value(o,&value).is_ok())};
                if advertised {session.set_config(&id,value).await?;}
            }
            {session.binding.lock().await.reconcile_config_values();}
            if let Some(model)=model {session.set_model(model).await?;}
            if let Some(effort)=effort {session.set_effort(effort).await?;}
            if !session.alive() {return Err(protocol("ACP transport ended during setup"));}
            if durable {
                {let binding=session.binding.lock().await;session.store.save_binding(&binding).map_err(|_|protocol("ACP durable binding could not be saved"))?;}
                session.durable.store(true,Ordering::SeqCst);
                session.publish_catalog().await?;
                let snapshot=session.snapshot().await;
                session.emit(ProviderRuntimeEvent::SessionConfigured {thread_id:session.thread.clone(),provider_session_id:snapshot.session_id});
                session.emit(ProviderRuntimeEvent::ResumeCursorUpdated {thread_id:session.thread.clone(),resume_cursor:snapshot.resume_cursor.unwrap()});
                session.warning("Custom ACP uses the agent's own cwd tools. Codemux-specific MCP injection is unavailable; saved definition edits affect future launches, not this running process.");
            }
            session.status(SessionStatus::Ready).await;
            Ok::<(),ProviderError>(())
        }.await;
        if let Err(error) = setup {
            session.fail("ACP session setup failed").await;
            return Err(error);
        }
        Ok(session)
    }
    async fn install_startup_catalog(&self, catalog: AcpCatalog, sequence: u64) {
        let mut binding = self.binding.lock().await;
        if sequence > self.catalog_sequence.load(Ordering::SeqCst) {
            binding.catalog = catalog;
            self.catalog_sequence.store(sequence, Ordering::SeqCst);
            binding.reconcile_config_values();
        }
    }
    async fn request(&self, method: &str, params: Value) -> Result<Value, ProviderError> {
        self.request_ordered(method, params).await.map(|(value, _)| value)
    }
    async fn request_ordered(&self, method: &str, params: Value) -> Result<(Value, u64), ProviderError> {
        self.request_ordered_for_turn(method, params, None).await
    }
    async fn request_ordered_for_turn(&self, method: &str, params: Value, turn: Option<&TurnId>) -> Result<(Value, u64), ProviderError> {
        if !self.alive() {
            return Err(ProviderError::SessionClosed {
                thread_id: self.thread.clone(),
            });
        }
        let response = tokio::time::timeout(RPC_TIMEOUT, self.child.request_with_sequence_guarded(method, params, RPC_TIMEOUT, || async {
            match turn { Some(turn) => self.turn_admitted(turn).await, None => true }
        })).await;
        let response = response.unwrap_or_else(|_| {
            Err(RpcChildError::Timeout {
                method: method.into(),
                elapsed: RPC_TIMEOUT,
            })
        });
        match response {
            Ok(value) => Ok(value),
            Err(RpcChildError::CancelledBeforeWrite) => Err(invalid("ACP turn cancelled before configuration")),
            Err(error) => {
                let exposed = if self.child.is_alive() {
                    rpc_error(method, &error)
                } else {
                    protocol(format!("ACP {method} transport failed"))
                };
                if !matches!(error, RpcChildError::RpcError(_)) || !self.child.is_alive() {
                    self.fail(&format!("ACP {method} transport failed")).await;
                }
                Err(exposed)
            }
        }
    }
    fn pump(
        this: &Arc<Self>,
        mut notifications: broadcast::Receiver<SequencedNotification>,
        mut requests: mpsc::Receiver<IncomingRequest>,
        mut barriers: mpsc::Receiver<oneshot::Sender<()>>,
    ) {
        let weak = Arc::downgrade(this);
        let child = this.child.clone();
        let mut failures = child.transport_failures();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(50));
            let mut health_open = true;
            let mut requests_open = true;
            let mut exit_cleanup_started = false;
            if failures.borrow_and_update().is_some() {
                if let Some(session) = weak.upgrade() { session.fail("ACP transport protocol failed").await; }
                return;
            }
            loop {
                tokio::select! {
                    biased;
                    changed=failures.changed(), if health_open=>{
                        if changed.is_err() { health_open=false; }
                        else if failures.borrow_and_update().is_some() {
                            if let Some(session)=weak.upgrade() { session.fail("ACP transport protocol failed").await; }
                            break;
                        }
                    },
                    event=notifications.recv()=>{
                        let Some(session)=weak.upgrade() else {break;};
                        match event {Ok(event)=>session.notification(event).await,Err(broadcast::error::RecvError::Lagged(_))=>{session.fail("ACP notification stream overflowed").await;break;},Err(_)=>break}
                    },
                    request=requests.recv(), if requests_open=>{
                        let Some(session)=weak.upgrade() else {break;};
                        // Closure follows transport routing, not consumption by
                        // the awakened prompt worker. Keep its barrier alive.
                        match request {Some(request)=>session.callback(request).await,None=>requests_open=false}
                    },
                    barrier=barriers.recv()=>{match barrier {Some(ack)=>{let _=ack.send(());},None=>break}},
                    _=tick.tick()=>{
                        let Some(session)=weak.upgrade() else {break;};
                        if session.ended.load(Ordering::SeqCst) {break;}
                        if !child.is_alive() {
                            if session.state.lock().await.active.is_none() {
                                session.fail("ACP process exited").await;
                                break;
                            }
                            // EOF may precede actual process exit. Start bounded
                            // owned cleanup so unanswered prompts also settle,
                            // but let the active worker consume its result and
                            // queued updates before classifying that turn.
                            if !exit_cleanup_started {
                                exit_cleanup_started=true;
                                let child=child.clone();
                                tokio::spawn(async move {let _=child.shutdown().await;});
                            }
                        }
                    }
                }
            }
            // Do not race the owning close operation and its negotiated close RPC.
            if weak.upgrade().is_none() {
                let _ = child.shutdown().await;
            }
        });
    }
    async fn drain(&self) -> Result<(), ProviderError> {
        let (tx, rx) = oneshot::channel();
        let result = tokio::time::timeout(CANCEL_TIMEOUT, async {
            self.barrier.send(tx).await.map_err(|_| ())?;
            rx.await.map_err(|_| ())
        })
        .await;
        if matches!(result, Ok(Ok(()))) {
            Ok(())
        } else {
            self.fail("ACP message drain failed").await;
            Err(protocol("ACP message drain failed"))
        }
    }
    fn parse_catalog_update(base: &AcpCatalog, caps: &Negotiation, response: &Value, legacy_model: Option<&str>) -> Result<AcpCatalog, ProviderError> {
        let mut source = json!({"configOptions":base.config_options.iter().map(|o|json!({"id":o.id,"name":o.name,"description":o.description,"category":o.category,"type":o.kind,"currentValue":o.current_value,"options":o.options})).collect::<Vec<_>>(),"models":{"currentModelId":base.current_model,"availableModels":base.capabilities.models.iter().map(|m|json!({"modelId":m.id,"name":m.label,"description":m.description})).collect::<Vec<_>>()}});
        if let Some(model) = legacy_model { source["models"]["currentModelId"] = json!(model); }
        if let Some(options) = response.get("configOptions") { source["configOptions"] = options.clone(); }
        if let Some(models) = response.get("models") { source["models"] = models.clone(); }
        catalog_from(&base.agent_id, &base.agent_name, caps, &source).map_err(protocol)
    }
    async fn apply_catalog(&self, response: &Value, sequence: u64, legacy_model: Option<&str>, response_base: Option<&AcpCatalog>) -> Result<AcpCatalog, ProviderError> {
        let caps = self.caps.lock().await.clone();
        {
            let mut binding = self.binding.lock().await;
            // Intrinsic ACK validation uses request-era membership even when
            // a later notification has retired the acknowledged model.
            let catalog = Self::parse_catalog_update(response_base.unwrap_or(&binding.catalog), &caps, response, legacy_model)?;
            if response_base.is_some() && !self.alive() {
                return Err(protocol("ACP transport ended during configuration"));
            }
            // A later notification may already have been consumed while this
            // RPC caller awaited its drain barrier. Position comes from the
            // actual reader, not from task scheduling or peer-supplied data.
            if sequence <= self.catalog_sequence.load(Ordering::SeqCst) {
                return Ok(binding.catalog.clone());
            }
            // A fresh ACK owns only its present groups and the acknowledged
            // legacy model. Omitted fields inherit the latest owner state, not
            // the request snapshot. Re-parse this merge so a newer ACK cannot
            // publish B if an earlier D retired B from the current membership.
            binding.catalog = if response_base.is_some() {
                Self::parse_catalog_update(&binding.catalog, &caps, response, legacy_model)?
            } else { catalog };
            self.catalog_sequence.store(sequence, Ordering::SeqCst);
            binding.reconcile_config_values();
        }
        self.publish_catalog().await?;
        Ok(self.binding.lock().await.catalog.clone())
    }
    async fn apply_mode(&self, mode: &str, sequence: u64) -> Result<(), ProviderError> {
        {
            let mut binding = self.binding.lock().await;
            let options: Vec<_> = binding.catalog.config_options.iter()
                .filter(|o| o.category.as_deref() == Some("mode")).collect();
            // Agents may send legacy modes without advertising a host control.
            // Those remain non-actionable; never infer permission policy.
            if options.is_empty() { return Ok(()); }
            for option in options { validate_value(option, &json!(mode)).map_err(protocol)?; }
            if sequence <= self.catalog_sequence.load(Ordering::SeqCst) { return Ok(()); }
            for option in &mut binding.catalog.config_options {
                if option.category.as_deref() == Some("mode") { option.current_value = json!(mode); }
            }
            self.catalog_sequence.store(sequence, Ordering::SeqCst);
            binding.reconcile_config_values();
        }
        self.publish_catalog().await
    }
    // Caller owns control. Retain notification routing/callback responsiveness,
    // but replay catalog mutations around C at their actual reader positions.
    async fn catalog_request(&self, method: &str, params: Value, base: &AcpCatalog, legacy_model: Option<&str>, turn: Option<&TurnId>) -> Result<AcpCatalog, ProviderError> {
        let mut response = self.request_ordered_for_turn(method, params, turn).await;
        let mut invalid_ack = false;
        if response.is_ok() { self.drain().await?; }
        if let Ok((value, _)) = &response {
            let valid_shape = if legacy_model.is_some() { value.is_object() }
                else { value.get("configOptions").is_some_and(Value::is_array) };
            let caps = self.caps.lock().await.clone();
            // Intrinsic sparse ACK checks still use request-era membership,
            // independent of later retirement or notification validation.
            if !valid_shape {
                invalid_ack = true;
                response = Err(protocol("ACP configuration response was invalid"));
            } else if let Err(error) = Self::parse_catalog_update(base, &caps, value, legacy_model) {
                invalid_ack = true;
                response = Err(error);
            }
        }
        let (mut acknowledgement, mut result) = match response {
            Ok(value) => (Some(value), Ok(())),
            Err(error) => (None, Err(error)),
        };
        let mut processed = 0;
        loop {
            let updates = {
                let _binding = self.binding.lock().await;
                let mut pending = self.mutation_catalog_updates.lock().await;
                // Retain processed entries until settlement so the 64-update
                // budget covers the whole RPC, including replay-time arrivals.
                let updates = pending.as_ref().expect("catalog RPC owns deferral")[processed..].to_vec();
                processed += updates.len();
                if updates.is_empty() && acknowledgement.is_none() {
                    *pending = None;
                    break;
                }
                updates
            };
            for update in updates {
                if acknowledgement.as_ref().is_some_and(|(_, sequence)| *sequence < update.sequence) {
                    let (value, sequence) = acknowledgement.take().unwrap();
                    result = self.apply_catalog(&value, sequence, legacy_model, Some(base)).await.map(|_| ());
                    invalid_ack |= result.is_err();
                }
                self.notification_owned(update, true).await;
            }
            if let Some((value, sequence)) = acknowledgement.take() {
                result = self.apply_catalog(&value, sequence, legacy_model, Some(base)).await.map(|_| ());
                invalid_ack |= result.is_err();
            }
        }
        if invalid_ack { self.fail("ACP configuration response was invalid").await; }
        result?;
        if !self.alive() { return Err(protocol("ACP transport ended during configuration")); }
        // A request/validation failure has no ACK, but valid unsolicited
        // catalog traffic remains authoritative even when the mutation fails.
        Ok(self.binding.lock().await.catalog.clone())
    }
    async fn set_config(&self, id: &str, value: Value) -> Result<AcpCatalog, ProviderError> {
        let _control = self.control.lock().await;
        // Any option may change the agent's reach, so the change is a policy
        // transition and the ceiling follows the catalog the agent reports.
        let Some(mcp) = &self.mcp else {
            return self.set_config_locked(id, value, None).await;
        };
        let _transition = mcp.session.authority.policy_transition();
        let result = self.set_config_locked(id, value, None).await;
        let policy =
            crate::agent_control::permissions::Ceiling::opaque_policy(&*self.binding.lock().await);
        mcp.session.authority.set_ceiling(policy);
        result
    }
    // Caller owns control; internal turn overrides must not re-enter the gate.
    async fn set_config_locked(&self, id: &str, value: Value, turn: Option<&TurnId>) -> Result<AcpCatalog, ProviderError> {
        if !self.alive() {
            return Err(ProviderError::SessionClosed {
                thread_id: self.thread.clone(),
            });
        }
        let (native, kind, response_base) = {
            let b = self.binding.lock().await;
            let o = b
                .catalog
                .config_options
                .iter()
                .find(|o| o.id == id)
                .ok_or_else(|| invalid("ACP configuration option is not advertised"))?;
            validate_value(o, &value).map_err(invalid)?;
            self.check_override_owner(turn).await?;
            (
                b.session_id
                    .clone()
                    .ok_or_else(|| protocol("ACP session identity is unavailable"))?,
                o.kind.clone(),
                {
                    *self.mutation_catalog_updates.lock().await = Some(Vec::new());
                    b.catalog.clone()
                },
            )
        };
        let mut params = json!({"sessionId":native,"configId":id,"value":value});
        if kind == "boolean" {
            params["type"] = json!("boolean");
        }
        let catalog = self.catalog_request("session/set_config_option", params, &response_base, None, turn).await?;
        // Save the acknowledged intent, not merely a requested value.
        {
            let mut b = self.binding.lock().await;
            if let Some(option) = b.catalog.config_options.iter().find(|o| o.id == id) {
                if validate_value(option, &option.current_value).is_ok() {
                    let acknowledged = option.current_value.clone();
                    b.config_values.insert(id.into(), acknowledged);
                }
            }
        }
        self.publish_catalog().await?;
        Ok(catalog)
    }
    async fn set_model(&self, model: String) -> Result<(), ProviderError> {
        let _control = self.control.lock().await;
        self.set_model_locked(model, None).await
    }
    async fn set_model_locked(&self, model: String, turn: Option<&TurnId>) -> Result<(), ProviderError> {
        let selector = {
            let b = self.binding.lock().await;
            if !b.catalog.capabilities.models.iter().any(|m| m.id == model) {
                return Err(invalid(
                    "ACP model is not advertised; leave model unset to use the agent's default",
                ));
            }
            semantic_option(&b.catalog.config_options, "model").map(|o| o.id.clone())
        };
        if let Some(id) = selector {
            self.set_config_locked(&id, json!(model), turn).await?;
            return Ok(());
        }
        let (native, response_base) = {
            let binding = self.binding.lock().await;
            if !binding.catalog.capabilities.models.iter().any(|m| m.id == model) {
                return Err(invalid("ACP model is not advertised"));
            }
            let native = binding.session_id.clone().ok_or_else(|| protocol("ACP session identity unavailable"))?;
            self.check_override_owner(turn).await?;
            *self.mutation_catalog_updates.lock().await = Some(Vec::new());
            (native, binding.catalog.clone())
        };
        self.catalog_request(
                "session/set_model",
                json!({"sessionId":native,"modelId":model}),
                &response_base,
                Some(&model),
                turn,
            )
            .await?;
        // Legacy model intent cannot masquerade as a config ID. Native resume
        // restores it; subsequent startup model changes remain explicitly validated.
        self.publish_catalog().await?;
        Ok(())
    }
    async fn set_effort(&self, value: String) -> Result<(), ProviderError> {
        let _control = self.control.lock().await;
        self.set_effort_locked(value, None).await
    }
    async fn set_effort_locked(&self, value: String, turn: Option<&TurnId>) -> Result<(), ProviderError> {
        let id = {
            let b = self.binding.lock().await;
            semantic_option(&b.catalog.config_options, "thought_level")
                .map(|o| o.id.clone())
                .ok_or_else(|| invalid("ACP agent did not advertise a reasoning control"))?
        };
        self.set_config_locked(&id, json!(value), turn).await?;
        Ok(())
    }
    async fn answer(&self, id: Value, value: Result<Value, RpcError>) -> bool {
        matches!(
            tokio::time::timeout(CANCEL_TIMEOUT, self.child.respond(id, value)).await,
            Ok(Ok(()))
        )
    }
    async fn callback(&self, request: IncomingRequest) {
        let _callbacks = self.callbacks.lock().await;
        if request.method != "session/request_permission" {
            if !self
                .answer(
                    request.id,
                    Err(RpcError {
                        code: -32601,
                        message: "Client method is not supported by Codemux".into(),
                        data: None,
                    }),
                )
                .await
            {
                self.fail_without_callbacks("ACP callback response transport failed")
                    .await;
            }
            return;
        }
        let native = self.binding.lock().await.session_id.clone();
        let cancelled = json!({"outcome":{"outcome":"cancelled"}});
        if self.ended.load(Ordering::SeqCst)
            || native
                .as_deref()
                .is_none_or(|id| Some(id) != text(&request.params, "sessionId"))
        {
            if !self.answer(request.id, Ok(cancelled)).await {
                self.fail_without_callbacks("ACP callback response transport failed")
                    .await;
            }
            return;
        }
        let options = match request.params.get("options").and_then(Value::as_array) {
            Some(options) if !options.is_empty() => options.clone(),
            _ => {
                let delivered = self
                    .answer(
                        request.id,
                        Err(RpcError {
                            code: -32602,
                            message: "Invalid permission options".into(),
                            data: None,
                        }),
                    )
                    .await;
                if !delivered {
                    self.fail_without_callbacks("ACP callback response transport failed")
                        .await;
                }
                return;
            }
        };
        if options.iter().enumerate().any(|(index, o)| {
            text(o, "optionId").is_none()
                || text(o, "kind").is_none()
                || options[..index]
                    .iter()
                    .any(|other| text(other, "optionId") == text(o, "optionId"))
        }) {
            if !self
                .answer(
                    request.id,
                    Err(RpcError {
                        code: -32602,
                        message: "Invalid permission option identifiers".into(),
                        data: None,
                    }),
                )
                .await
            {
                self.fail_without_callbacks("ACP callback response transport failed")
                    .await;
            }
            return;
        }
        let mut state = self.state.lock().await;
        let Some(turn) = state.active.clone().filter(|_| !state.interrupted) else {
            drop(state);
            if !self.answer(request.id, Ok(cancelled)).await {
                self.fail_without_callbacks("ACP callback response transport failed")
                    .await;
            }
            return;
        };
        if state.ask_turn {
            if let Some(denial) = crate::agent_provider::acp::protocol::ask_permission_denial(&request.params) {
                drop(state);
                if !self.answer(request.id, Ok(denial)).await {
                    self.fail_without_callbacks("ACP callback response transport failed").await;
                }
                return;
            }
        }
        if state.pending.len() >= PENDING_LIMIT {
            drop(state);
            let _ = self.answer(request.id, Ok(cancelled)).await;
            self.fail_without_callbacks("ACP permission callback limit exceeded")
                .await;
            return;
        }
        let request_id = RequestId(format!("acp-request-{}", Uuid::new_v4()));
        state.pending.insert(
            request_id.clone(),
            Pending {
                rpc_id: request.id,
                options,
            },
        );
        state.status = SessionStatus::WaitingApproval {
            request_id: request_id.clone(),
        };
        self.emit(ProviderRuntimeEvent::RequestOpened {
            thread_id: self.thread.clone(),
            turn_id: turn,
            request_id: request_id.clone(),
            request_kind: "tool_approval".into(),
            tool_use_id: request
                .params
                .pointer("/toolCall/toolCallId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            payload: request.params,
            subagent_id: None,
        });
        self.emit(ProviderRuntimeEvent::SessionStateChanged {
            thread_id: self.thread.clone(),
            status: state.status.clone(),
        });
    }
    async fn cancel_callbacks_locked(&self) -> bool {
        let pending = { self.state.lock().await.pending.drain().collect::<Vec<_>>() };
        let deadline = tokio::time::Instant::now() + CANCEL_TIMEOUT;
        let mut all_delivered = true;
        for (id, pending) in pending {
            let delivered = matches!(
                tokio::time::timeout_at(
                    deadline,
                    self.child.respond(
                        pending.rpc_id,
                        Ok(json!({"outcome":{"outcome":"cancelled"}}))
                    )
                )
                .await,
                Ok(Ok(()))
            );
            all_delivered &= delivered;
            if delivered {
                self.emit(ProviderRuntimeEvent::RequestResolved {
                    thread_id: self.thread.clone(),
                    request_id: id,
                    decision: ApprovalDecision::Cancel,
                });
            } else {
                self.emit(ProviderRuntimeEvent::RequestResponseFailed {
                    thread_id: self.thread.clone(),
                    request_id: id,
                    reason: RequestResponseFailureReason::StaleProviderCallback,
                    message: "ACP process-local callback is no longer reachable".into(),
                });
            }
        }
        all_delivered
    }
    async fn respond(
        &self,
        id: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        let _callbacks = self.callbacks.lock().await;
        let (pending, outcome) = {
            let mut s = self.state.lock().await;
            // Interrupt/close publish cancellation before waiting on callbacks.
            // Recheck after acquiring the gate; leave the pending callback for
            // their cancellation drain instead of delivering a queued approval.
            if self.ended.load(Ordering::SeqCst) || s.interrupted {
                return Err(ProviderError::RequestNotPending { request_id: id });
            }
            let pending = s
                .pending
                .get(&id)
                .ok_or_else(|| ProviderError::RequestNotPending {
                    request_id: id.clone(),
                })?;
            let outcome = permission_outcome(&pending.options, &decision).map_err(invalid)?;
            (s.pending.remove(&id).unwrap(), outcome)
        };
        if !self.answer(pending.rpc_id, Ok(outcome)).await {
            self.emit(ProviderRuntimeEvent::RequestResponseFailed {
                thread_id: self.thread.clone(),
                request_id: id,
                reason: RequestResponseFailureReason::StaleProviderCallback,
                message: "ACP approval response could not be delivered".into(),
            });
            self.fail_without_callbacks("ACP approval response transport failed")
                .await;
            return Err(protocol("ACP approval response transport failed"));
        }
        if matches!(decision, ApprovalDecision::Cancel) {
            self.state.lock().await.interrupted = true;
            self.cancel.notify_one();
            if !self.cancel_callbacks_locked().await {
                self.fail_without_callbacks("ACP cancellation callback transport failed")
                    .await;
                return Err(protocol("ACP cancellation callback transport failed"));
            }
        }
        self.emit(ProviderRuntimeEvent::RequestResolved {
            thread_id: self.thread.clone(),
            request_id: id,
            decision,
        });
        let status = {
            let mut s = self.state.lock().await;
            let status = if let Some(id) = s.pending.keys().next() {
                SessionStatus::WaitingApproval {
                    request_id: id.clone(),
                }
            } else if let Some(turn) = &s.active {
                SessionStatus::Running {
                    active_turn: turn.clone(),
                }
            } else {
                SessionStatus::Ready
            };
            s.status = status.clone();
            status
        };
        self.emit(ProviderRuntimeEvent::SessionStateChanged {
            thread_id: self.thread.clone(),
            status,
        });
        Ok(())
    }
    async fn notification(&self, incoming: SequencedNotification) {
        self.notification_owned(incoming, false).await;
    }
    async fn notification_owned(&self, incoming: SequencedNotification, replay: bool) {
        if self.ended.load(Ordering::SeqCst) {
            return;
        }

        if incoming.notification.method != "session/update" {
            self.warning("Unknown ACP notification was not translated");
            return;
        }
        let native = {
            let binding = self.binding.lock().await;
            // Cold resume/load already owns N. Foreign or missing identities
            // cannot consume N's startup budget, even before its RPC settles.
            // New-session identity is unknown, so its queue remains bounded.
            if binding.session_id.as_deref().is_some_and(|id| Some(id) != text(&incoming.notification.params, "sessionId")) {
                return;
            }
            if matches!(incoming.notification.params.pointer("/update/sessionUpdate").and_then(Value::as_str), Some("config_option_update" | "current_mode_update")) {
                let mut startup = self.startup_catalog_updates.lock().await;
                if !replay && startup.is_some() {
                    let updates = startup.as_mut().unwrap();
                    if updates.len() >= PENDING_LIMIT {
                        drop(startup);
                        drop(binding);
                        self.fail("ACP startup catalog stream overflowed").await;
                    } else {
                        updates.push(incoming);
                    }
                    return;
                }
                drop(startup);
                let mut mutation = self.mutation_catalog_updates.lock().await;
                if !replay {
                    if let Some(updates) = mutation.as_mut() {
                        if updates.len() >= PENDING_LIMIT {
                            drop(mutation);
                            drop(binding);
                            self.fail("ACP mutation catalog stream overflowed").await;
                        } else {
                            updates.push(incoming);
                        }
                        return;
                    }
                }
            }
            binding.session_id.clone()
        };
        let SequencedNotification { sequence, notification } = incoming;
        if native
            .as_deref()
            .is_none_or(|id| Some(id) != text(&notification.params, "sessionId"))
        {
            return;
        }
        let update = match notification.params.get("update").filter(|u| u.is_object()) {
            Some(update) => update,
            None => {
                self.fail("ACP session update is malformed").await;
                return;
            }
        };
        let Some(kind) = text(update, "sessionUpdate") else {
            self.fail("ACP session update has no type").await;
            return;
        };
        if kind == "config_option_update" {
            if !update.get("configOptions").is_some_and(Value::is_array)
                || self.apply_catalog(update, sequence, None, None).await.is_err()
            {
                self.fail("ACP configuration update is malformed").await;
            }
            return;
        }
        if kind == "current_mode_update" {
            #[cfg(test)]
            if replay {
                if let Some(gate) = &self.startup_mode_gate {
                    gate.entered.notify_one();
                    gate.release.notified().await;
                }
            }
            let Some(mode) = text(update, "currentModeId") else {
                self.fail("ACP mode update is malformed").await;
                return;
            };
            if self.apply_mode(mode, sequence).await.is_err() {
                self.fail("ACP mode update is malformed").await;
            }
            return;
        }
        let mut s = self.state.lock().await;
        let Some(turn) = s.active.clone() else {
            return;
        }; // Do not replay native load history into Codemux history.
        match kind {
            "agent_message_chunk" | "agent_thought_chunk" => {
                if update.pointer("/content/type").and_then(Value::as_str) != Some("text") {
                    drop(s);
                    self.warning("ACP non-text assistant content is not rendered");
                    return;
                }
                let Some(chunk) = update.pointer("/content/text").and_then(Value::as_str) else {
                    drop(s);
                    self.fail("ACP text update is malformed").await;
                    return;
                };
                let thinking = kind == "agent_thought_chunk";
                if (thinking && !s.prose.is_empty()) || (!thinking && !s.thoughts.is_empty()) {
                    self.flush_segments(&mut s, &turn);
                }
                // Segment completion must not reset the original per-kind
                // whole-turn output budget.
                let index = usize::from(thinking);
                let bytes = s.output_bytes[index].saturating_add(chunk.len());
                if bytes > PROMPT_LIMIT {
                    drop(s);
                    self.fail("ACP assistant output limit exceeded").await;
                    return;
                }
                s.output_bytes[index] = bytes;
                let buffer = if thinking {
                    &mut s.thoughts
                } else {
                    &mut s.prose
                };
                buffer.push_str(chunk);
                self.emit(ProviderRuntimeEvent::ContentDelta {
                    thread_id: self.thread.clone(),
                    turn_id: turn,
                    delta: if thinking {
                        ContentDelta::Thinking { text: chunk.into() }
                    } else {
                        ContentDelta::Text { text: chunk.into() }
                    },
                    subagent_id: None,
                });
            }
            "tool_call" | "tool_call_update" => {
                let Some(id) = text(update, "toolCallId") else {
                    drop(s);
                    self.fail("ACP tool update is malformed").await;
                    return;
                };
                if kind == "tool_call" && s.tools.insert(id.into()) {
                    self.flush_segments(&mut s, &turn);
                    self.emit(ProviderRuntimeEvent::ItemCompleted {
                        thread_id: self.thread.clone(),
                        turn_id: turn.clone(),
                        item: CompletedItem::ToolUse {
                            tool_name: text(update, "title").unwrap_or("ACP tool").into(),
                            input: update.get("rawInput").cloned().unwrap_or(Value::Null),
                            tool_use_id: id.into(),
                        },
                        subagent_id: None,
                    });
                }
                if let Some(is_error) = tool_call_outcome(text(update, "status")) {
                    self.flush_segments(&mut s, &turn);
                    self.emit(ProviderRuntimeEvent::ItemCompleted {
                        thread_id: self.thread.clone(),
                        turn_id: turn,
                        item: CompletedItem::ToolResult {
                            tool_use_id: id.into(),
                            content: update
                                .get("rawOutput")
                                .or_else(|| update.get("content"))
                                .cloned()
                                .unwrap_or(Value::Null),
                            is_error,
                        },
                        subagent_id: None,
                    });
                }
            }
            "plan" => {
                let tasks = update
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|entries| {
                        entries
                            .iter()
                            .enumerate()
                            .filter_map(|(index, entry)| {
                                Some(TaskSnapshotItem {
                                    task_id: format!("acp-plan-{index}"),
                                    title: text(entry, "content")?.into(),
                                    status: plan_entry_status(text(entry, "status")),
                                    detail: None,
                                    blocked_by: vec![],
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                self.emit(ProviderRuntimeEvent::TasksUpdated {
                    thread_id: self.thread.clone(),
                    tasks: TasksSnapshot {
                        explanation: None,
                        tasks,
                    },
                });
            }
            "user_message_chunk" => {}
            _ => {
                drop(s);
                self.warning("Unsupported ACP session update was not translated");
            }
        }
    }
    fn flush(&self, state: &mut State, turn: &TurnId) {
        self.flush_segments(state, turn);
        state.tools.clear();
        state.output_bytes = [0; 2];
    }
    fn flush_segments(&self, state: &mut State, turn: &TurnId) {
        for (thinking, value) in [
            (true, std::mem::take(&mut state.thoughts)),
            (false, std::mem::take(&mut state.prose)),
        ] {
            if !value.is_empty() {
                self.emit(ProviderRuntimeEvent::ItemCompleted {
                    thread_id: self.thread.clone(),
                    turn_id: turn.clone(),
                    item: if thinking {
                        CompletedItem::AssistantThinking { text: value }
                    } else {
                        CompletedItem::AssistantText { text: value }
                    },
                    subagent_id: None,
                });
            }
        }
    }
    async fn fail(&self, message: &str) {
        let _callbacks = self.callbacks.lock().await;
        self.fail_without_callbacks(message).await;
    }
    async fn fail_without_callbacks(&self, message: &str) {
        if self.ended.swap(true, Ordering::SeqCst) {
            return;
        }
        self.cancel.notify_one();
        self.cancel_callbacks_locked().await;
        let mut s = self.state.lock().await;
        if let Some(turn) = s.active.take() {
            self.flush(&mut s, &turn);
            self.emit(ProviderRuntimeEvent::TurnCompleted {
                thread_id: self.thread.clone(),
                turn_id: turn,
                status: TurnStatus::Error {
                    subtype: CHILD_EXITED_SUBTYPE.into(),
                    message: message.into(),
                },
                usage: None,
            });
        }
        for queued in s.queued.drain(..) {
            self.emit(ProviderRuntimeEvent::QueuedTurnCancelled {
                thread_id: self.thread.clone(),
                queued_id: queued.id,
            });
        }
        s.status = SessionStatus::Error {
            message: message.into(),
        };
        self.emit(ProviderRuntimeEvent::SessionStateChanged {
            thread_id: self.thread.clone(),
            status: s.status.clone(),
        });
        drop(s);
        let _ = self.child.shutdown().await;
    }
    async fn close(&self) -> Result<(), ProviderError> {
        if let Some(mcp) = &self.mcp {
            mcp.session.authority.revoke();
        }
        if self.ended.swap(true, Ordering::SeqCst) {
            let _ = self.child.shutdown().await;
            return Ok(());
        }
        self.cancel.notify_one();
        {
            let _callbacks = self.callbacks.lock().await;
            self.cancel_callbacks_locked().await;
        }
        {
            let mut s = self.state.lock().await;
            if let Some(turn) = s.active.take() {
                self.flush(&mut s, &turn);
                self.emit(ProviderRuntimeEvent::TurnCompleted {
                    thread_id: self.thread.clone(),
                    turn_id: turn,
                    status: TurnStatus::Error {
                        subtype: "cancelled".into(),
                        message: "ACP session stopped".into(),
                    },
                    usage: None,
                });
            }
            for queued in s.queued.drain(..) {
                self.emit(ProviderRuntimeEvent::QueuedTurnCancelled {
                    thread_id: self.thread.clone(),
                    queued_id: queued.id,
                });
            }
        }
        let native = self.binding.lock().await.session_id.clone();
        let supports_close = self.caps.lock().await.close;
        let mut result = Ok(());
        if supports_close && self.child.is_alive() {
            if let Some(native) = native {
                match tokio::time::timeout(
                    CANCEL_TIMEOUT,
                    self.child.request_with_timeout(
                        "session/close",
                        json!({"sessionId":native}),
                        CANCEL_TIMEOUT,
                    ),
                )
                .await
                {
                    Ok(Ok(value)) if value.is_object() => {}
                    Ok(Ok(_)) => result = Err(protocol("ACP close response was invalid")),
                    Ok(Err(e)) => result = Err(rpc_error("session/close", &e)),
                    Err(_) => result = Err(protocol("ACP close timed out")),
                }
            }
        }
        let _ = self.child.shutdown().await;
        self.status(SessionStatus::Closed).await;
        result
    }
    async fn interrupt(&self, turn: Option<TurnId>) -> Result<(), ProviderError> {
        {
            let mut s = self.state.lock().await;
            if s.active.is_none()
                || turn
                    .as_ref()
                    .is_some_and(|turn| Some(turn) != s.active.as_ref())
            {
                return Ok(());
            }
            s.interrupted = true;
        }
        self.cancel.notify_one();
        // Resolve callbacks immediately, before waiting for prompt settlement.
        // A batch shares one deadline, not 64 independent five-second waits.
        {
            let _callbacks = self.callbacks.lock().await;
            if !self.cancel_callbacks_locked().await {
                self.fail_without_callbacks("ACP cancellation callback transport failed")
                    .await;
                return Err(protocol("ACP cancellation callback transport failed"));
            }
        }
        Ok(())
    }
    async fn validate_turn(&self, input: &SendTurnInput) -> Result<(), ProviderError> {
        input.require_prompt_for_ask()?;
        if !input.is_ask() {
            host_policy(input.permission_mode_override.as_deref())?;
        }
        if !input.skill_invocations.is_empty() {
            return Err(invalid("Custom ACP does not support Codemux skill injection; use the agent's own cwd skills"));
        }
        let b = self.binding.lock().await;
        if !input.images.is_empty() && !b.catalog.supports_images {
            return Err(invalid("ACP agent did not advertise image prompt support"));
        }
        let size = input.images.iter().fold(input.text.len(), |sum, image| {
            sum.saturating_add(image.data.len())
        });
        if size > PROMPT_LIMIT {
            return Err(invalid("ACP prompt exceeds the attachment/text size limit"));
        }
        if input
            .images
            .iter()
            .any(|i| !i.media_type.starts_with("image/") || i.data.is_empty())
        {
            return Err(invalid(
                "ACP image attachment has no image MIME type or content",
            ));
        }
        if input
            .model_override
            .as_ref()
            .is_some_and(|model| !b.catalog.capabilities.models.iter().any(|m| &m.id == model))
        {
            return Err(invalid("ACP per-turn model is not advertised"));
        }
        // Reasoning membership is model-dependent. set_effort validates against
        // the acknowledged model's replacement catalog in the dispatch worker.
        Ok(())
    }
    async fn send(
        self: &Arc<Self>,
        input: SendTurnInput,
    ) -> Result<TurnStartResult, ProviderError> {
        self.validate_turn(&input).await?;
        let mut s = self.state.lock().await;
        if !self.alive() {
            return Err(ProviderError::SessionClosed {
                thread_id: self.thread.clone(),
            });
        }
        if s.active.is_some() {
            if s.queued.len() >= QUEUE_LIMIT {
                return Err(invalid(
                    "ACP follow-up queue is full (32 turns); cancel a queued turn first",
                ));
            }
            let id = format!("acp-queued-{}", Uuid::new_v4());
            self.emit(ProviderRuntimeEvent::TurnQueued {
                provenance: crate::agent_provider::message::MessageProvenance::queued_turn(),
                thread_id: self.thread.clone(),
                queued_id: id.clone(),
                client_nonce: input.client_nonce.clone(),
                text: input
                    .display_text
                    .clone()
                    .unwrap_or_else(|| input.text.clone()),
            });
            let releases_hold = input.releases_queue_hold();
            let queued = Queued {
                id: id.clone(),
                input,
            };
            // Sent by hand while a Stop settles: it goes first and releases
            // the held queue behind it once it starts.
            if releases_hold && s.queue_hold.goes_first() {
                s.queued.push_front(queued);
                s.queue_hold.release_with(&id);
                self.emit(crate::agent_provider::queue_edit::reordered(&s.queued, &self.thread));
            } else {
                s.queued.push_back(queued);
            }
            return Ok(TurnStartResult {
                steered: false,
                turn_id: TurnId(String::new()),
                queued_id: Some(id),
            });
        }
        let turn = TurnId(format!("acp-turn-{}", Uuid::new_v4()));
        s.active = Some(turn.clone());
        s.interrupted = false;
        // A message sent by hand goes first; the held queue follows it once
        // its prompt is admitted.
        let claim = (input.releases_queue_hold() && s.queue_hold.take()).then_some(HoldClaim::Taken);
        drop(s);
        let session = self.clone();
        let worker_turn = turn.clone();
        tokio::spawn(async move {
            session.worker(worker_turn, input, claim).await;
        });
        Ok(TurnStartResult {
            steered: false,
            turn_id: turn,
            queued_id: None,
        })
    }
    async fn turn_admitted(&self, turn: &TurnId) -> bool {
        let state = self.state.lock().await;
        self.alive() && state.active.as_ref() == Some(turn) && !state.interrupted
    }
    async fn check_override_owner(&self, turn: Option<&TurnId>) -> Result<(), ProviderError> {
        if let Some(turn) = turn {
            if !self.turn_admitted(turn).await { return Err(invalid("ACP turn cancelled before configuration")); }
        }
        Ok(())
    }
    async fn admission_cancelled(&self, turn: &TurnId) {
        loop {
            let cancelled = self.cancel.notified();
            tokio::pin!(cancelled);
            // Register before checking state: interrupt publishes its flag
            // before notifying. Old notify_one permits are not turn authority.
            cancelled.as_mut().enable();
            if !self.turn_admitted(turn).await { return; }
            cancelled.await;
        }
    }
    /// `claim` is what this turn owes a Stop-held queue; it settles on
    /// whether the prompt was admitted.
    async fn worker(
        self: Arc<Self>,
        mut turn: TurnId,
        mut input: SendTurnInput,
        mut claim: Option<HoldClaim>,
    ) {
        loop {
            self.state.lock().await.ask_turn = input.is_ask();
            let queued_id = match &claim { Some(HoldClaim::Release(id)) => Some(id.clone()), _ => None };
            let disposed = input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Disposed;
            if !disposed && self.turn_admitted(&turn).await {
                if let Some(checkpoint) = &input.turn_checkpoint {
                    checkpoint.prepare().await;
                }
            }
            // Own configuration and dispatch together. External mutations may
            // not overlap an admitted prompt, and internal overrides use the
            // same gate without recursive locking. Stop/interrupt never wait
            // for this mutex, so a slow setter cannot disable cancellation.
            let control = tokio::select! {
                biased;
                _ = self.admission_cancelled(&turn) => None,
                control = self.control.lock() => Some(control),
            };
            let configured = async {
                if disposed { return Err(invalid("Disposed queued delivery")); }
                self.check_override_owner(Some(&turn)).await?;
                self.validate_turn(&input).await?;
                if let Some(model) = input.model_override.clone() {
                    self.check_override_owner(Some(&turn)).await?;
                    self.set_model_locked(model, Some(&turn)).await?;
                }
                if let Some(effort) = input.effort_override.clone() {
                    self.check_override_owner(Some(&turn)).await?;
                    self.set_effort_locked(effort, Some(&turn)).await?;
                }
                Ok::<(), ProviderError>(())
            }
            .await;
            let mut transport_failed = false;
            let mut dispatch_refused = false;
            let mut prompt_responded = false;
            let mut context_exhausted = false;
            let result = if control.is_none() || !self.turn_admitted(&turn).await {
                if let Some(checkpoint) = &input.turn_checkpoint {
                    checkpoint.abort().await;
                }
                Ok(json!({"stopReason":"cancelled"}))
            } else if configured.is_err() {
                if let Some(checkpoint) = &input.turn_checkpoint {
                    checkpoint.abort().await;
                }
                Err(protocol("ACP turn configuration could not be applied"))
            } else {
                if self.turn_admitted(&turn).await {
                    if let Some(checkpoint) = &input.turn_checkpoint {
                        checkpoint.commit().await;
                    }
                }
                let native = self.binding.lock().await.session_id.clone().unwrap();
                // Status, checkpoint commit and binding reads can all yield.
                // Recheck before issuing the first prompt byte, just as for
                // every still-unsent override. Already-wired RPCs settle owned.
                if !self.turn_admitted(&turn).await {
                    if let Some(checkpoint) = &input.turn_checkpoint { checkpoint.abort().await; }
                    Ok(json!({"stopReason":"cancelled"}))
                } else {
                let text = match &self.mcp {
                        Some(mcp) => mcp.prompt(&input.text),
                        None => input.text.clone(),
                    };
                    let mut prompt = vec![json!({"type":"text","text":text})];
                for image in &input.images {
                    prompt.push(json!({"type":"image","mimeType":image.media_type,"data":base64::engine::general_purpose::STANDARD.encode(&image.data)}));
                }
                let admitted = AtomicBool::new(false);
                let request = self.child.request_with_sequence_guarded(
                    "session/prompt",
                    json!({"sessionId":native,"prompt":prompt}),
                    Duration::from_secs(24 * 60 * 60),
                    || async {
                        let allowed = self.turn_admitted(&turn).await
                            && input.turn_checkpoint.as_ref().is_none_or(|checkpoint| match checkpoint.authorize_dispatch() {
                                Ok(()) => true,
                                Err(_) => { dispatch_refused = true; false }
                            });
                        // Set only under the acquired writer, on successful
                        // exact-turn admission. A revoked unsent prompt needs
                        // neither a frame nor a session/cancel notification.
                        if allowed {
                                let policy =
                                    crate::agent_control::permissions::Ceiling::opaque_policy(
                                        &*self.binding.lock().await,
                                    );
                                if let Some(mcp) = &self.mcp {
                                    mcp.session.authority.set_ceiling(policy);
                                    if mcp
                                        .session
                                        .begin(&turn.0, input.turn_checkpoint.as_ref())
                                        .is_err()
                                    {
                                        dispatch_refused = true;
                                        return false;
                                    }
                                }
                                self.status(SessionStatus::Running { active_turn: turn.clone() }).await;
                            if !self.turn_admitted(&turn).await { return false; }
                            admitted.store(true, Ordering::SeqCst);
                            if let Some(id) = &queued_id {
                                self.emit(ProviderRuntimeEvent::QueuedTurnDispatched {
                                    steered:false,thread_id:self.thread.clone(),queued_id:id.clone(),turn_id:turn.clone(),
                                    text:input.display_text.clone().unwrap_or_else(||input.text.clone()),
                                });
                            }
                            if let Some(claim) = claim.take() {
                                claim.settle(&mut self.state.lock().await.queue_hold, true);
                            }
                        }
                        allowed
                    },
                );
                tokio::pin!(request);
                // Keep an admitted request polled through cancellation, even
                // while its partial frame owns the FIFO stdin writer.
                let cancel_at = tokio::time::sleep(Duration::from_secs(24 * 60 * 60));
                tokio::pin!(cancel_at);
                let mut cancellation_seen = false;
                loop {
                    tokio::select! {
                        biased;
                        response=&mut request=>break match response {
                            Ok((value, _))=>{ prompt_responded = true; Ok(value) },
                            Err(RpcChildError::CancelledBeforeWrite)=>{
                                if let Some(checkpoint) = &input.turn_checkpoint { checkpoint.abort().await; }
                                Ok(json!({"stopReason":"cancelled"}))
                            },
                            Err(e)=>{
                                prompt_responded = matches!(&e,RpcChildError::RpcError(_));
                                context_exhausted = matches!(&e, RpcChildError::RpcError(error)
                                    if error.data.as_ref().is_some_and(crate::agent_provider::context_exhaustion::acp));
                                transport_failed = !matches!(e,RpcChildError::RpcError(_)) || !self.child.is_alive();
                                Err(if self.child.is_alive() { rpc_error("session/prompt",&e) } else { protocol("ACP prompt transport failed") })
                            }
                        },
                        _=self.cancel.notified()=>{
                            if self.state.lock().await.interrupted || self.ended.load(Ordering::SeqCst) {
                                if !cancellation_seen {
                                    cancellation_seen=true;
                                    cancel_at.as_mut().reset(tokio::time::Instant::now()+CANCEL_TIMEOUT);
                                    if admitted.load(Ordering::SeqCst) {
                                        let child=self.child.clone();let native=native.clone();tokio::spawn(async move {let _=tokio::time::timeout(CANCEL_TIMEOUT,child.notify("session/cancel",json!({"sessionId":native}))).await;});
                                    }
                                }
                            }
                        },
                        _=&mut cancel_at=>{transport_failed=true;break Err(protocol("ACP prompt did not settle after cancellation"));}
                    }
                }
                }
            };
            if let Some(checkpoint) = &input.turn_checkpoint {
                if prompt_responded {
                    checkpoint.accepted(&turn).await;
                } else if result.is_err() {
                    // A terminal transport failure has no native acceptance
                    // evidence, including cancellation whose reply never arrived.
                    checkpoint.abort().await;
                }
            }
            drop(control);
            // Cancelled or misconfigured before its prompt: the rest of a held
            // queue stays held.
            if let Some(claim) = claim.take() {
                let mut state = self.state.lock().await;
                claim.settle(&mut state.queue_hold, false);
                if let Some(id) = &queued_id {
                    match input.queued_delivery_state() {
                        crate::agent_provider::types::QueuedDeliveryState::Held => {
                            state.queue_hold.hold();
                            state.queued.push_front(Queued {id:id.clone(),input:input.clone()});
                        }
                        crate::agent_provider::types::QueuedDeliveryState::Blocked => {
                            state.queued.push_front(Queued {id:id.clone(),input:input.clone()});
                        }
                        _ => self.emit(ProviderRuntimeEvent::QueuedTurnCancelled {thread_id:self.thread.clone(),queued_id:id.clone()}),
                    }
                }
            }
            // The pinned request is now dropped; teardown cannot deadlock on
            // the stdin writer mutex held by an unpolled request future.
            #[cfg(test)]
            let _schedule = self.prompt_settled_gate.lock().await;
            if transport_failed {
                self.fail("ACP prompt transport or cancellation failed")
                    .await;
                return;
            }
            if self.ended.load(Ordering::SeqCst) {
                return;
            }
            if self.drain().await.is_err() {
                return;
            }
            {
                let _callbacks = self.callbacks.lock().await;
                if !self.cancel_callbacks_locked().await {
                    self.fail_without_callbacks("ACP terminal callback transport failed")
                        .await;
                    return;
                }
            }
            let mut state = self.state.lock().await;
            if state.active.as_ref() != Some(&turn) || self.ended.load(Ordering::SeqCst) {
                return;
            }
            self.flush(&mut state, &turn);
            let status = match result {
                Ok(value) => match text(&value, "stopReason") {
                    Some("error") if crate::agent_provider::context_exhaustion::acp(&value) => TurnStatus::Error {
                        subtype: events::CONTEXT_EXHAUSTED_SUBTYPE.into(),
                        message: "ACP prompt exceeded the context window".into(),
                    },
                    Some("end_turn" | "max_tokens" | "max_turn_requests" | "refusal") => {
                        TurnStatus::Success
                    }
                    Some("cancelled") => TurnStatus::Error {
                        subtype: "cancelled".into(),
                        message: "ACP turn cancelled".into(),
                    },
                    _ => {
                        drop(state);
                        self.fail("ACP prompt response is malformed").await;
                        return;
                    }
                },
                Err(error) if context_exhausted => TurnStatus::Error {
                    subtype: events::CONTEXT_EXHAUSTED_SUBTYPE.into(),
                    message: error.to_string(),
                },
                Err(_) => TurnStatus::Error {
                    subtype: "acp_error".into(),
                    message: "ACP prompt or turn configuration failed".into(),
                },
            };
            if !disposed && !dispatch_refused {
                self.emit(ProviderRuntimeEvent::TurnCompleted {
                    thread_id: self.thread.clone(),
                    turn_id: turn.clone(),
                    status,
                    usage: None,
                });
            }
            state.active = None;
            state.ask_turn = false;
            state.interrupted = false;
            if !self.child.is_alive() {
                drop(state);
                self.fail("ACP process exited").await;
                return;
            }
            state.status = SessionStatus::Ready;
            self.emit(ProviderRuntimeEvent::SessionStateChanged {
                thread_id: self.thread.clone(),
                status: SessionStatus::Ready,
            });
            let next = loop {
                let next = state.next_queued();
                match next {
                    Some(q) if q.input.queued_delivery_state() == crate::agent_provider::types::QueuedDeliveryState::Disposed => {
                        self.emit(ProviderRuntimeEvent::QueuedTurnCancelled {thread_id:self.thread.clone(),queued_id:q.id});
                    }
                    next => break next,
                }
            };
            if let Some(queued) = next {
                turn = TurnId(format!("acp-turn-{}", Uuid::new_v4()));
                state.active = Some(turn.clone());
                input = queued.input;
                claim = Some(HoldClaim::Release(queued.id));
                drop(state);
            } else {
                return;
            }
        }
    }
}

#[async_trait]
impl AgentProvider for GenericAcpProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Acp
    }
    fn capabilities(&self) -> ProviderCapabilities {
        // Dynamic model/resume support belongs to the instance catalog, not a
        // guessed static promise for every configured binary. These two are ACP baseline.
        ProviderCapabilities {
            supports_synchronous_tool_approval: true,
            supports_interrupt: true,
            ..ProviderCapabilities::default()
        }
    }
    async fn start_session(
        &self,
        input: StartSessionInput,
    ) -> Result<ProviderSession, ProviderError> {
        let _lifecycle = self.inner.lifecycle.lock().await;
        host_policy(input.permission_mode.as_deref())?;
        if input.fast_mode
            || input.context_window.is_some()
            || !input.additional_directories.is_empty()
        {
            return Err(invalid("Custom ACP does not support fast mode, context-window overrides or additional directories"));
        }
        let saved = self
            .inner
            .store
            .binding(&input.thread_id.0)
            .map_err(|_| invalid("ACP binding could not be read"))?;
        let explicit = match input.extra.get("acp_agent_id") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) => Some(id.as_str()),
            _ => return Err(invalid("acp_agent_id must be an exact saved definition ID")),
        };
        if let Some(saved) = &saved {
            if saved.thread_id != input.thread_id.0
                || explicit.is_some_and(|id| id != saved.agent_id)
            {
                return Err(invalid("unavailable: this thread is bound to a different ACP agent; create a new conversation to change agents"));
            }
            if let Some(value) = &input.resume_cursor {
                validate_cursor(saved, value)?;
            }
        } else if input.resume_cursor.is_some() {
            return Err(invalid(
                "unavailable: ACP resume requires its durable instance binding",
            ));
        }
        if let Some(session) = self
            .inner
            .sessions
            .lock()
            .await
            .get(&input.thread_id)
            .cloned()
        {
            if session.alive() {
                if input.fresh_session {
                    return Err(invalid("Stop the live ACP session before explicitly starting a fresh native session"));
                }
                return Ok(session.snapshot().await);
            }
            session.close().await?;
        }
        let id = saved
            .as_ref()
            .map(|s| s.agent_id.as_str())
            .or(explicit)
            .ok_or_else(|| invalid("Select a saved ACP agent before starting a conversation"))?;
        let mut launch = self.launch(id)?;
        if input
            .extra
            .get("acp_revision")
            .and_then(Value::as_str)
            .is_some_and(|revision| revision != launch.agent.revision)
        {
            return Err(invalid(
                "stale_provider_selection: ACP launch revision changed",
            ));
        }
        launch.environment = launch_environment(&launch.environment, input.env.as_ref());
        if saved.as_ref().is_some_and(|saved| {
            saved.revision != launch.agent.revision || saved.cwd != input.cwd.to_string_lossy()
        }) {
            return Err(invalid("unavailable: the ACP launch revision or working directory changed; this thread cannot be silently rebound"));
        }
        let mut saved = saved;
        let mut model = input.model;
        if input.fresh_session {
            if let Some(saved) = &mut saved {
                if model.is_none()
                    && semantic_option(&saved.catalog.config_options, "model").is_none()
                    && !saved.catalog.capabilities.models.is_empty()
                {
                    model = saved.catalog.current_model.clone();
                }
                saved.session_id = None;
            }
        }
        let session = Session::open(
            &self.inner,
            input.thread_id.clone(),
            launch,
            input.cwd,
            saved,
            model,
            input.effort,
            true,
            Some(input.workspace_id),
        )
        .await?;
        if let Some(options) = input.extra.get("acp_options").and_then(Value::as_object) {
            for (id, value) in options {
                if matches!(id.as_str(), "effort" | "context_window" | "fast_mode") {
                    continue;
                }
                if let Err(error) = session.set_config(id, value.clone()).await {
                    let _ = session.close().await;
                    return Err(error);
                }
            }
        }
        let snapshot = session.snapshot().await;
        self.inner
            .sessions
            .lock()
            .await
            .insert(input.thread_id, session);
        Ok(snapshot)
    }
    async fn send_turn(&self, input: SendTurnInput) -> Result<TurnStartResult, ProviderError> {
        self.session(&input.thread_id).await?.send(input).await
    }
    async fn interrupt_turn(
        &self,
        thread: ThreadId,
        turn: Option<TurnId>,
    ) -> Result<(), ProviderError> {
        let session = self.session(&thread).await?;
        // A blanket Stop is the user's Stop button: hold the queue rather
        // than dispatch the next message the moment this turn settles.
        if turn.is_none() {
            session.state.lock().await.queue_hold.hold();
        }
        session.interrupt(turn).await
    }
    async fn respond_to_request(
        &self,
        thread: ThreadId,
        request: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        self.session(&thread)
            .await?
            .respond(request, decision)
            .await
    }
    async fn set_model(&self, thread: ThreadId, model: String) -> Result<(), ProviderError> {
        self.session(&thread).await?.set_model(model).await
    }
    async fn set_permission_mode(&self, _: ThreadId, mode: String) -> Result<(), ProviderError> {
        host_policy(Some(&mode))
    }
    async fn stop_session(&self, thread: ThreadId) -> Result<(), ProviderError> {
        let _lifecycle = self.inner.lifecycle.lock().await;
        let session = self.inner.sessions.lock().await.remove(&thread);
        if let Some(session) = session {
            session.close().await?;
        }
        Ok(())
    }
    async fn list_sessions(&self) -> Result<Vec<ProviderSession>, ProviderError> {
        let sessions = self
            .inner
            .sessions
            .lock()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut snapshots = Vec::new();
        for session in sessions {
            if session.alive() {
                snapshots.push(session.snapshot().await);
            }
        }
        Ok(snapshots)
    }
    async fn has_session(&self, thread: &ThreadId) -> bool {
        self.inner
            .sessions
            .lock()
            .await
            .get(thread)
            .is_some_and(|s| s.alive())
    }
    async fn turn_active(&self, thread: &ThreadId) -> bool {
        match self.session(thread).await {
            Ok(s) => s.state.lock().await.active.is_some(),
            Err(_) => false,
        }
    }
    async fn cancel_queued_turn(
        &self,
        thread: ThreadId,
        id: String,
    ) -> Result<bool, ProviderError> {
        let session = self.session(&thread).await?;
        let mut s = session.state.lock().await;
        if let Some(index) = s.queued.iter().position(|q| q.id == id) {
            s.queued.remove(index);
            session.emit(ProviderRuntimeEvent::QueuedTurnCancelled {
                thread_id: thread,
                queued_id: id,
            });
            Ok(true)
        } else {
            Ok(false)
        }
    }
    async fn edit_queued_turn(
        &self,
        thread: ThreadId,
        id: String,
        text: String,
    ) -> Result<bool, ProviderError> {
        let session = self.session(&thread).await?;
        let mut s = session.state.lock().await;
        let Some(text) = crate::agent_provider::queue_edit::edit(&mut s.queued, &thread, &id, &text)? else {
            return Ok(false);
        };
        session.emit(ProviderRuntimeEvent::QueuedTurnEdited { thread_id: thread, queued_id: id, text });
        Ok(true)
    }
    async fn move_queued_turn(
        &self,
        thread: ThreadId,
        id: String,
        before: Option<String>,
    ) -> Result<bool, ProviderError> {
        let session = self.session(&thread).await?;
        let mut s = session.state.lock().await;
        let s = &mut *s;
        let pinned = s.queue_hold.pinned();
        let moved = crate::agent_provider::queue_edit::move_before(&mut s.queued, &thread, &id, before.as_deref(), pinned)?;
        let Some(queued_ids) = moved else { return Ok(false) };
        session.emit(ProviderRuntimeEvent::QueuedTurnsReordered { thread_id: thread, queued_ids });
        Ok(true)
    }
    async fn send_queued_turn_now(
        &self,
        thread: ThreadId,
        id: String,
    ) -> Result<(), ProviderError> {
        let session = self.session(&thread).await?;
        let mut s = session.state.lock().await;
        let Some(index) = s.queued.iter().position(|q| q.id == id) else {
            return Ok(());
        };
        s.queued[index].input.authorize_queue_promotion()?;
        let queued = s.queued.remove(index).unwrap();
        if s.active.is_some() {
            // The promoted item goes through a held queue; the hold lifts
            // once it dispatches.
            s.queue_hold.release_with(&id);
            s.queued.push_front(queued);
            session.emit(crate::agent_provider::queue_edit::reordered(&s.queued, &thread));
            let turn = s.active.clone();
            drop(s);
            // A failed interrupt leaves the item first in line, released, so
            // it still goes first once the running turn ends.
            return session.interrupt(turn).await;
        }
        // Idle with a queue only happens while a Stop holds it, so nothing
        // will drain this item: dispatch it as the worker would. The hold
        // lifts once its prompt is admitted.
        s.queue_hold.release_with(&id);
        let turn = TurnId(format!("acp-turn-{}", Uuid::new_v4()));
        s.active = Some(turn.clone());
        s.interrupted = false;
        drop(s);
        tokio::spawn(session.clone().worker(turn, queued.input, Some(HoldClaim::Release(id))));
        Ok(())
    }
    fn event_stream(&self) -> ProviderEventStream {
        crate::agent_provider::provider::broadcast_event_stream(&self.inner.events, self.kind())
    }
}
