//! Tauri commands for `/btw` side chats.
//!
//! Each side chat owns a read-only provider process. Native adapters fork
//! the parent session, and managed adapters use a copied-history handoff.
//! The process can answer while the main turn keeps streaming. SQLite
//! retains the transcript when that process is closed.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::agent_provider::side_chat::{
    claude_side_chat_params, claude_side_update, codex_enabled_mcp_servers, codex_fork_error,
    codex_fork_params, codex_fork_settings, codex_side_chat_args, codex_side_request_reply,
    codex_side_update, codex_turn_params, codex_validate_fork, ensure_side_chat_supported,
    is_valid_side_id, non_blank, side_chat_question, supports_native_fork, SideChatEventPayload,
    SideChatStarted, SideChatUpdate, SIDE_CHAT_EVENT, SIDE_CHAT_INSTRUCTIONS,
};
use crate::agent_provider::{
    managed::{ManagedSession, ManagedTool, ManagedToolHandler},
    managed_bridge::{self, ManagedBridgeSession},
    ContentDelta, ProviderEventStream, ProviderKind, ProviderRuntimeEvent, SendTurnInput, SessionStatus,
    StartSessionInput, ThreadId, TurnStatus,
};
use crate::database::{side_chat::SavedSideChat, DatabaseStore};
use crate::json_rpc_child::{JsonRpcChild, RpcError, SpawnConfig};
use crate::observability::ObservabilityStore;

use super::agent_chat::{feature_flag_on, lookup_provider, ProviderRegistry};

const SIDE_RPC_TIMEOUT: Duration = Duration::from_secs(60);
const ANSWER_CHECKPOINT_INTERVAL: Duration = Duration::from_millis(500);
const LOST_OUTPUT_NOTE: &str = "\n\n*(Some output was lost while streaming.)*\n\n";

#[derive(Clone)]
enum SideBackend {
    /// `start-side-chat` session in a dedicated Claude sidecar.
    Claude,
    /// Forked thread id inside a dedicated `codex app-server`, plus the
    /// main thread's model and effort, re-sent on every follow-up turn.
    Codex {
        fork_thread_id: String,
        model: Option<String>,
        effort: Option<String>,
    },
}

#[derive(Clone)]
enum SideRuntime {
    Native {
        child: Arc<JsonRpcChild>,
        backend: SideBackend,
    },
    Managed(Arc<ManagedBridgeSession>),
}

struct SideChat {
    runtime: SideRuntime,
    pump: JoinHandle<()>,
}

impl SideRuntime {
    async fn send(&self, question: &str) -> Result<(), String> {
        let (child, request) = match self {
            Self::Managed(session) => return send_managed(session, question.to_string()).await,
            Self::Native { child, backend } => (
                child,
                match backend {
                    SideBackend::Claude => ("side-chat-send", json!({ "text": question })),
                    SideBackend::Codex {
                        fork_thread_id,
                        model,
                        effort,
                    } => (
                        "turn/start",
                        codex_turn_params(
                            fork_thread_id,
                            question,
                            model.as_deref(),
                            effort.as_deref(),
                        ),
                    ),
                },
            ),
        };
        child
            .request_with_timeout(request.0, request.1, SIDE_RPC_TIMEOUT)
            .await
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}

/// One side chat id's lifecycle: claimed while its provider starts, then
/// running. Close removes either; a starter whose claim is gone (or was
/// re-claimed) must reap what it started instead of publishing it.
enum Slot<T> {
    Starting(u64),
    Running(T),
}

/// Side chat slots keyed by renderer-minted id. Generic so the start/close
/// race can be tested without spawning provider processes.
struct SideChatSlots<T> {
    slots: HashMap<String, Slot<T>>,
    next_token: u64,
}

impl<T> Default for SideChatSlots<T> {
    fn default() -> Self {
        Self {
            slots: HashMap::new(),
            next_token: 0,
        }
    }
}

impl<T> SideChatSlots<T> {
    /// Claim `id` before starting its provider. Returns the claim token the
    /// starter hands back to [`Self::finish`] or [`Self::abandon`].
    fn begin(&mut self, id: &str) -> Result<u64, String> {
        if self.slots.contains_key(id) {
            return Err("This side chat is already running.".into());
        }
        self.next_token += 1;
        let token = self.next_token;
        self.slots.insert(id.to_string(), Slot::Starting(token));
        Ok(token)
    }

    /// Publish a started chat. If the claim was cancelled meanwhile, hands
    /// the chat back so the caller reaps it.
    fn finish(&mut self, id: &str, token: u64, chat: T) -> Result<(), T> {
        match self.slots.get(id) {
            Some(Slot::Starting(claim)) if *claim == token => {
                self.slots.insert(id.to_string(), Slot::Running(chat));
                Ok(())
            }
            _ => Err(chat),
        }
    }

    /// Drop a claim whose start failed, unless something else owns `id` now.
    fn abandon(&mut self, id: &str, token: u64) {
        if matches!(self.slots.get(id), Some(Slot::Starting(claim)) if *claim == token) {
            self.slots.remove(id);
        }
    }

    /// Close `id`: cancels a pending start, or returns the running chat.
    fn close(&mut self, id: &str) -> Option<T> {
        match self.slots.remove(id)? {
            Slot::Starting(_) => None,
            Slot::Running(chat) => Some(chat),
        }
    }

    fn running(&self, id: &str) -> Option<&T> {
        match self.slots.get(id)? {
            Slot::Running(chat) => Some(chat),
            Slot::Starting(_) => None,
        }
    }

    /// Remove `id` only if it is running and matches `is_same`.
    fn remove_running_if(&mut self, id: &str, is_same: impl FnOnce(&T) -> bool) {
        if self.running(id).is_some_and(is_same) {
            self.slots.remove(id);
        }
    }

    /// Cancel every pending start and return every running chat.
    fn drain(&mut self) -> Vec<T> {
        self.slots
            .drain()
            .filter_map(|(_, slot)| match slot {
                Slot::Running(chat) => Some(chat),
                Slot::Starting(_) => None,
            })
            .collect()
    }
}

/// Live side chats keyed by renderer-minted id. Managed Tauri state.
#[derive(Default)]
pub struct SideChatStore {
    chats: Mutex<SideChatSlots<SideChat>>,
    answers: SyncMutex<HashMap<String, BufferedAnswer>>,
}

struct BufferedAnswer {
    text: String,
    checkpoint: Instant,
}

impl Default for BufferedAnswer {
    fn default() -> Self {
        Self { text: String::new(), checkpoint: Instant::now() }
    }
}

impl BufferedAnswer {
    fn persist(&mut self, db: &DatabaseStore, id: &str, update: &SideChatUpdate) -> Result<(), String> {
        if let SideChatUpdate::Delta { text } = update {
            self.text.push_str(text);
            if self.checkpoint.elapsed() < ANSWER_CHECKPOINT_INTERVAL {
                return Ok(());
            }
        }
        let text = std::mem::take(&mut self.text);
        if !text.is_empty() {
            let delta = SideChatUpdate::Delta { text };
            if let Err(error) = db.update_side_chat(id, &delta) {
                if let SideChatUpdate::Delta { text } = delta {
                    self.text = text;
                }
                return Err(error);
            }
        }
        self.checkpoint = Instant::now();
        if !matches!(update, SideChatUpdate::Delta { .. }) {
            db.update_side_chat(id, update)?;
        }
        Ok(())
    }
}

impl SideChatStore {
    /// Reap every side chat (app exit). Starts still in flight are
    /// cancelled and reap themselves when they finish.
    pub async fn shutdown_all(&self, db: &DatabaseStore) {
        let chats = self.chats.lock().await.drain();
        for chat in chats {
            dispose(chat).await;
        }
        for (id, mut answer) in self.answers.lock().unwrap().drain() {
            if let Err(error) = answer.persist(db, &id, &SideChatUpdate::Closed) {
                log::warn!("Failed to save the side chat during shutdown: {error}");
            }
        }
    }

    fn persist(&self, db: &DatabaseStore, id: &str, update: &SideChatUpdate) -> Result<(), String> {
        let mut answers = self.answers.lock().unwrap();
        let Some(answer) = answers.get_mut(id) else { return Ok(()) };
        answer.persist(db, id, update)?;
        if matches!(update, SideChatUpdate::Closed) {
            answers.remove(id);
        }
        Ok(())
    }
}

async fn dispose(chat: SideChat) {
    chat.pump.abort();
    match chat.runtime {
        SideRuntime::Managed(session) => {
            let _ = session.shutdown_managed().await;
        }
        SideRuntime::Native { child, backend } => {
            let (method, params) = match backend {
                SideBackend::Codex { fork_thread_id, .. } => {
                    ("thread/unsubscribe", json!({ "threadId": fork_thread_id }))
                }
                SideBackend::Claude => ("stop-side-chat", json!({})),
            };
            let _ = child
                .request_with_timeout(method, params, Duration::from_secs(3))
                .await;
            let _ = child.shutdown().await;
        }
    }
}

fn emit<R: Runtime>(app: &AppHandle<R>, side_id: &str, update: SideChatUpdate) {
    if let Err(error) = app.state::<SideChatStore>().persist(&app.state(), side_id, &update) {
        eprintln!("[codemux::side_chat] Failed to save the side chat: {error}");
    }
    let _ = app.emit(
        SIDE_CHAT_EVENT,
        SideChatEventPayload {
            side_id: side_id.to_string(),
            update,
        },
    );
}

/// What the main chat is, read from its persisted row: the provider, its
/// native session id, where it runs, and the model and reasoning effort the
/// user picked for it (the picker persists both on every change).
struct MainSession {
    provider: ProviderKind,
    native_id: String,
    cwd: PathBuf,
    model: Option<String>,
    effort: Option<String>,
    /// Claude's context-window pick (`1m`), so the fork can hold the whole
    /// transcript it reads: a 1M main chat forked onto the 200k default
    /// would fail once the conversation outgrows it.
    context_window: Option<String>,
    /// Points the CLI at the provider account the chat runs on, so the fork
    /// finds its transcript and bills that account.
    env: HashMap<String, String>,
}

fn main_session<R: Runtime>(app: &AppHandle<R>, thread_id: &str) -> Result<MainSession, String> {
    let db: State<'_, DatabaseStore> = app.state();
    let record = db
        .get_agent_chat_session(thread_id)
        .ok_or("This chat hasn't started a session yet. Send a message first, then ask your side question.")?;
    let provider = serde_json::from_value::<ProviderKind>(json!(record.provider))
        .map_err(|_| format!("Side chat isn't available for {} yet.", record.provider))?;
    ensure_side_chat_supported(provider)?;
    if record.imported_from.is_some() {
        return Err("Side chat needs a live conversation; this one was imported read-only.".into());
    }
    let native_id = record.sdk_session_id.unwrap_or_default();
    if supports_native_fork(provider) && native_id.trim().is_empty() {
        return Err("This chat has no provider session yet. Wait for the first reply, then ask your side question.".into());
    }
    let cwd = record
        .cwd
        .as_deref()
        .filter(|cwd| !cwd.is_empty())
        .map(PathBuf::from)
        .ok_or("This chat has no working directory to fork from.")?;
    Ok(MainSession {
        provider,
        native_id,
        cwd,
        model: non_blank(record.model.as_deref()),
        // The managed SDK accepts a Cursor model ID but no separate effort.
        effort: non_blank(record.effort.as_deref()).filter(|_| provider != ProviderKind::Cursor),
        context_window: non_blank(record.context_window.as_deref()),
        env: crate::provider_accounts::session_env_for_thread(app, provider, thread_id),
    })
}

/// Start a side chat that forks `thread_id`'s provider session and asks
/// `text`. Returns once the fork exists and the first turn is running, with
/// the model and effort the fork runs on; the answer streams on
/// [`SIDE_CHAT_EVENT`].
#[tauri::command]
pub async fn agent_chat_side_chat_start<R: Runtime>(
    app: AppHandle<R>,
    side_id: String,
    thread_id: ThreadId,
    text: String,
) -> Result<SideChatStarted, String> {
    let observability: State<'_, ObservabilityStore> = app.state();
    feature_flag_on(&observability)?;
    if !is_valid_side_id(&side_id) {
        return Err("invalid side chat id".into());
    }
    let question = side_chat_question(&text)?;
    if super::agent_chat::thread_runs_on_device_pub(&app, &thread_id.0) {
        return Err("Side chat isn't available for chats running on another device yet.".into());
    }
    // Resolve the account and register the start as one step against
    // account removal, which closes registered side chats.
    let account_change = crate::provider_accounts::account_change_lock().await;
    let main = main_session(&app, &thread_id.0)?;
    let registry: State<'_, ProviderRegistry> = app.state();
    let adapter = lookup_provider(&registry, main.provider).await?;
    if !supports_native_fork(main.provider) && !adapter.managed_capabilities().enforced_read_only {
        return Err("Set up the provider's managed read-only runtime to start a side chat.".into());
    }
    let store: State<'_, SideChatStore> = app.state();
    let db: State<'_, DatabaseStore> = app.state();
    // Publish the claim and persist the first question before the provider
    // can stream an answer or a close can interrupt it.
    let token = {
        let mut chats = store.chats.lock().await;
        let token = chats.begin(&side_id)?;
        if let Err(error) = db.create_side_chat(
            &side_id,
            &thread_id.0,
            &super::provider_switch::slug(main.provider),
            main.model.as_deref(),
            main.effort.as_deref(),
            &question,
        ) {
            chats.abandon(&side_id, token);
            return Err(error);
        }
        store.answers.lock().unwrap().insert(side_id.clone(), BufferedAnswer::default());
        token
    };
    crate::provider_accounts::note_side_chat(&side_id, &main.env);
    drop(account_change);
    let result = match main.provider {
        ProviderKind::Claude => start_claude(&app, &side_id, &main, &question).await,
        ProviderKind::Codex => start_codex(&app, &side_id, &main, &question).await,
        _ => start_managed(&app, &side_id, &thread_id.0, &main, &question).await,
    };
    let (chat, started) = match result {
        Ok(started) => started,
        Err(error) => {
            store.chats.lock().await.abandon(&side_id, token);
            emit(
                &app,
                &side_id,
                SideChatUpdate::Failed {
                    message: error.clone(),
                },
            );
            store.answers.lock().unwrap().remove(&side_id);
            return Err(error);
        }
    };
    let finished = store.chats.lock().await.finish(&side_id, token, chat);
    if let Err(chat) = finished {
        dispose(chat).await;
        return Err(SIDE_CHAT_CANCELLED.into());
    }
    if let Err(error) = db.set_side_chat_model(&side_id, &started) {
        eprintln!("[codemux::side_chat] Failed to save model details: {error}");
    }
    Ok(started)
}

#[tauri::command]
pub fn agent_chat_side_chat_list(
    db: State<'_, DatabaseStore>,
    thread_id: String,
) -> Result<Vec<SavedSideChat>, String> {
    db.list_side_chats(&thread_id)
}

const SIDE_CHAT_CANCELLED: &str = "The side chat was closed before it started.";

/// Ask a follow-up in an open side chat. It continues the same fork.
#[tauri::command]
pub async fn agent_chat_side_chat_send<R: Runtime>(
    app: AppHandle<R>,
    side_id: String,
    text: String,
) -> Result<(), String> {
    let question = side_chat_question(&text)?;
    let store: State<'_, SideChatStore> = app.state();
    let runtime = {
        let chats = store.chats.lock().await;
        let chat = chats
            .running(&side_id)
            .ok_or("This side chat has ended. Start a new one with /btw.")?;
        app.state::<DatabaseStore>()
            .add_side_chat_turn(&side_id, &question)?;
        chat.runtime.clone()
    };
    if let Err(error) = runtime.send(&question).await {
        let message = format!("Couldn't send to the side chat: {error}");
        emit(
            &app,
            &side_id,
            SideChatUpdate::Failed {
                message: message.clone(),
            },
        );
        return Err(message);
    }
    Ok(())
}

/// Close a side chat and reap its process, or cancel its pending start.
/// Idempotent.
#[tauri::command]
pub async fn agent_chat_side_chat_close<R: Runtime>(
    app: AppHandle<R>,
    side_id: String,
) -> Result<(), String> {
    let store: State<'_, SideChatStore> = app.state();
    let chat = store.chats.lock().await.close(&side_id);
    emit(&app, &side_id, SideChatUpdate::Closed);
    if let Some(chat) = chat {
        dispose(chat).await;
    }
    Ok(())
}

// The same isolated adapters used by managed workflows disable native
// tools and fan-out. The only host tool can return the already-copied text.
struct SideContext(String);

#[async_trait::async_trait]
impl ManagedToolHandler for SideContext {
    fn tools(&self) -> Vec<ManagedTool> {
        vec![ManagedTool {
            name: "side_chat_context".into(),
            description: "Read the copied conversation this side chat started from.".into(),
            input_schema: json!({"type": "object", "properties": {}, "additionalProperties": false}),
        }]
    }

    async fn call(&self, _: &str, _: Value) -> Result<Value, String> {
        Ok(json!({ "history": self.0 }))
    }

    // The bridge owns process containment. This tool keeps no external state.
    fn record_runtime(&self, _: Value) -> Result<(), String> {
        Ok(())
    }
    async fn quiesce(&self) -> Result<(), String> {
        Ok(())
    }
}

async fn start_managed<R: Runtime>(
    app: &AppHandle<R>,
    side_id: &str,
    parent: &str,
    main: &MainSession,
    question: &str,
) -> Result<(SideChat, SideChatStarted), String> {
    let db: State<'_, DatabaseStore> = app.state();
    let (seed, _) = super::provider_switch::copied_history_seed(&db, parent, None, None)?;
    let history = Arc::new(SideContext(seed));
    let context = Arc::new(ManagedSession {
        handler: history.clone(),
        read_only: true,
    });
    let thread_id = ThreadId(format!("side-chat-{side_id}"));
    let (events, _) = tokio::sync::broadcast::channel(256);
    let stream = managed_bridge::event_stream(&events, &thread_id);
    let input = StartSessionInput {
        thread_id,
        cwd: main.cwd.clone(),
        model: main.model.clone(),
        resume_cursor: None,
        fresh_session: true,
        permission_mode: None,
        effort: main.effort.clone(),
        context_window: None,
        fast_mode: false,
        service_tier: None,
        additional_directories: Vec::new(),
        env: Some(main.env.clone()),
        workspace_id: None,
        remote: None,
        extra: Value::Null,
        recorded_usage_baseline: None,
    };
    use crate::agent_provider::{cursor, hermes, opencode};
    let session = match main.provider {
        ProviderKind::Cursor => cursor::managed::spawn(input, context, events).await,
        ProviderKind::OpenCode => opencode::managed::spawn(input, context, events).await,
        ProviderKind::Hermes => {
            let binding = db
                .hermes_binding(parent)?
                .ok_or("The parent chat has no saved Hermes profile.")?;
            hermes::managed::start_with_profile(input, context, events, Some(&binding.profile))
                .await
        }
        _ => return Err("This provider has no managed read-only side chat.".into()),
    }
    .map_err(|error| format!("Couldn't start the side chat: {error}"))?;
    let pump = tokio::spawn({
        let app = app.clone();
        let side_id = side_id.to_string();
        let session = Arc::downgrade(&session);
        async move {
            pump_managed_events(&app, &side_id, stream).await;
            if let Some(session) = session.upgrade() {
                let _ = session.shutdown_managed().await;
                app.state::<SideChatStore>().chats.lock().await.remove_running_if(
                    &side_id,
                    |chat| matches!(&chat.runtime, SideRuntime::Managed(current) if Arc::ptr_eq(current, &session)),
                );
            }
        }
    });
    let chat = SideChat {
        runtime: SideRuntime::Managed(session.clone()),
        pump,
    };
    let prompt = format!("{SIDE_CHAT_INSTRUCTIONS}\n\n{}\n\n{question}", history.0);
    if let Err(error) = send_managed(&session, prompt).await {
        dispose(chat).await;
        return Err(error);
    }
    Ok((
        chat,
        SideChatStarted {
            model: main.model.clone(),
            effort: main.effort.clone(),
        },
    ))
}

async fn pump_managed_events<R: Runtime>(
    app: &AppHandle<R>, side_id: &str, mut stream: ProviderEventStream,
) {
    while let Some(event) = stream.next().await {
        let update = match event {
            ProviderRuntimeEvent::ContentDelta {
                delta: ContentDelta::Text { text },
                ..
            } => SideChatUpdate::Delta { text },
            ProviderRuntimeEvent::TurnCompleted {
                status: TurnStatus::Success,
                ..
            } => SideChatUpdate::TurnCompleted { text: None },
            ProviderRuntimeEvent::TurnCompleted {
                status: TurnStatus::Error { message, .. },
                ..
            } => SideChatUpdate::Failed { message },
            ProviderRuntimeEvent::TurnCompleted { .. } => SideChatUpdate::Failed {
                message: "The side chat reached its limit.".into(),
            },
            ProviderRuntimeEvent::RuntimeWarning { message, .. } => {
                if message.starts_with(managed_bridge::LAG_WARNING_PREFIX) {
                    // Keep going, but mark the gap so a truncated answer
                    // never reads as complete.
                    log::warn!("Side chat {side_id}: {message}");
                    SideChatUpdate::Delta { text: LOST_OUTPUT_NOTE.into() }
                } else {
                    emit(app, side_id, SideChatUpdate::Failed { message });
                    break;
                }
            }
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Error { .. },
                ..
            } => break,
            _ => continue,
        };
        emit(app, side_id, update);
    }
    emit(app, side_id, SideChatUpdate::Closed);
}

async fn send_managed(session: &ManagedBridgeSession, text: String) -> Result<(), String> {
    session
        .send_turn(SendTurnInput {
            thread_id: session.thread_id.clone(),
            text,
            display_text: None,
            images: Vec::new(),
            skill_invocations: Vec::new(),
            model_override: None,
            effort_override: None,
            permission_mode_override: None,
            client_nonce: None,
            turn_checkpoint: None,
            dispatch_guard: None,
        })
        .await
        .map(|_| ())
        .map_err(|error| error.to_string())
}

// ── Claude ──────────────────────────────────────────────────────────────

async fn start_claude<R: Runtime>(
    app: &AppHandle<R>,
    side_id: &str,
    main: &MainSession,
    question: &str,
) -> Result<(SideChat, SideChatStarted), String> {
    // Never touch Claude's on-disk session here: the SDK reads the main
    // transcript to fork it and, with `persistSession: false`, writes none.
    let child = spawn_claude_sidecar(&main.cwd, main.env.clone())
        .await
        .map_err(|error| format!("Couldn't start the side chat: {error}"))?;
    let child = Arc::new(child);
    let pump = spawn_pump(app.clone(), side_id.to_string(), Arc::clone(&child), None);
    let model = main.model.as_deref().map(|model| {
        crate::agent_provider::claude::capabilities::resolve_claude_api_model_id(model, main.context_window.as_deref())
    });
    let params = claude_side_chat_params(
        side_id,
        &main.cwd.to_string_lossy(),
        &main.native_id,
        "claude",
        model.as_deref(),
        main.effort.as_deref(),
        question,
    );
    if let Err(error) = child.request("start-side-chat", params).await {
        pump.abort();
        let _ = child.shutdown().await;
        return Err(format!("Couldn't start the side chat: {error}"));
    }
    Ok((
        SideChat {
            runtime: SideRuntime::Native {
                child,
                backend: SideBackend::Claude,
            },
            pump,
        },
        SideChatStarted {
            model: main.model.clone(),
            effort: main.effort.clone(),
        },
    ))
}

/// A dedicated Claude sidecar in `cwd`, separate from the main session's.
/// Also used by chat forks for their one-shot `fork-session` call. `env`
/// points it at the chat's provider account, when it runs on one.
pub(crate) async fn spawn_claude_sidecar(
    cwd: &std::path::Path,
    env: HashMap<String, String>,
) -> Result<JsonRpcChild, String> {
    let sidecar = crate::agent_provider::claude::sidecar_path::resolve_sidecar_path()
        .map_err(|error| format!("Claude sidecar: {error}"))?;
    JsonRpcChild::spawn(SpawnConfig {
        program: sidecar,
        args: vec![],
        env,
        cwd: Some(cwd.to_path_buf()),
        default_timeout: SIDE_RPC_TIMEOUT,
    })
    .await
    .map_err(|error| format!("Claude sidecar: {error}"))
}

// ── Codex ───────────────────────────────────────────────────────────────

/// A dedicated `codex app-server` in `cwd` with user automation switched off
/// (see [`codex_side_chat_args`]). Also used by chat forks, which only fork
/// and roll back a thread in it. `env` points it at the chat's provider
/// account, when it runs on one.
pub(crate) async fn spawn_codex(
    cwd: &std::path::Path,
    extra: Vec<String>,
    env: HashMap<String, String>,
) -> Result<JsonRpcChild, String> {
    let mut args = extra;
    args.extend(codex_side_chat_args());
    JsonRpcChild::spawn(SpawnConfig {
        program: PathBuf::from("codex"),
        args,
        env,
        cwd: Some(cwd.to_path_buf()),
        default_timeout: SIDE_RPC_TIMEOUT,
    })
    .await
    .map_err(|error| format!("codex app-server: {error}"))
}

pub(crate) async fn codex_initialize(child: &JsonRpcChild) -> Result<(), String> {
    child
        .request(
            "initialize",
            json!({
                "clientInfo": { "name": "codemux", "title": "Codemux", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": { "experimentalApi": true },
            }),
        )
        .await
        .map_err(|error| error.to_string())?;
    child
        .notify("initialized", json!({}))
        .await
        .map_err(|error| error.to_string())
}

/// The names of the MCP servers `child`'s Codex config would start in `cwd`.
pub(crate) async fn codex_mcp_servers(
    child: &JsonRpcChild,
    cwd: &std::path::Path,
) -> Result<Vec<String>, String> {
    let config = child
        .request("config/read", json!({ "includeLayers": false, "cwd": cwd }))
        .await
        .map_err(|error| format!("Couldn't read Codex configuration: {error}"))?;
    Ok(codex_enabled_mcp_servers(
        config.get("config").unwrap_or(&Value::Null),
    ))
}

async fn start_codex<R: Runtime>(
    app: &AppHandle<R>,
    side_id: &str,
    main: &MainSession,
    question: &str,
) -> Result<(SideChat, SideChatStarted), String> {
    // An extra provider account runs its own CLI login, never the route.
    if crate::provider_accounts::on_chatgpt_route(
        ProviderKind::Codex,
        &main.env,
        crate::agent_provider::codex::chatgpt::owner().managed_selected_now(),
    ) {
        // App-owned ChatGPT-plan routing needs the token-bound launch the
        // main adapter performs; a plain app-server would bill another
        // account or fail. Refuse honestly rather than guess.
        return Err(
            "Side chat isn't available while Codex uses your ChatGPT plan connection yet.".into(),
        );
    }
    let child = Arc::new(
        spawn_codex(&main.cwd, Vec::new(), main.env.clone())
            .await
            .map_err(|error| format!("Couldn't start the side chat: {error}"))?,
    );
    let result = async {
        codex_initialize(&child)
            .await
            .map_err(|error| format!("Couldn't start the side chat: {error}"))?;
        let mcp_servers = codex_mcp_servers(&child, &main.cwd).await?;
        let fork = child
            .request(
                "thread/fork",
                codex_fork_params(&main.native_id, &main.cwd.to_string_lossy(), &mcp_servers),
            )
            .await
            .map_err(|error| codex_fork_error(&error.to_string()))?;
        let id = codex_validate_fork(&fork)?;
        Ok::<_, String>((
            id,
            codex_fork_settings(&fork, main.model.as_deref(), main.effort.as_deref()),
        ))
    }
    .await;
    let (fork_thread_id, started) = match result {
        Ok(fork) => fork,
        Err(error) => {
            let _ = child.shutdown().await;
            return Err(error);
        }
    };
    let pump = spawn_pump(
        app.clone(),
        side_id.to_string(),
        Arc::clone(&child),
        Some(fork_thread_id.clone()),
    );
    if let Err(error) = child
        .request(
            "turn/start",
            codex_turn_params(
                &fork_thread_id,
                question,
                main.model.as_deref(),
                main.effort.as_deref(),
            ),
        )
        .await
    {
        pump.abort();
        let _ = child.shutdown().await;
        return Err(format!("Couldn't ask the side question: {error}"));
    }
    Ok((
        SideChat {
            runtime: SideRuntime::Native {
                child,
                backend: SideBackend::Codex {
                    fork_thread_id,
                    model: main.model.clone(),
                    effort: main.effort.clone(),
                },
            },
            pump,
        },
        started,
    ))
}

// ── Event pump ──────────────────────────────────────────────────────────

/// Forward the side process's notifications to the renderer, decline every
/// server request that would act, and report the process's exit.
fn spawn_pump<R: Runtime>(
    app: AppHandle<R>,
    side_id: String,
    child: Arc<JsonRpcChild>,
    codex_fork: Option<String>,
) -> JoinHandle<()> {
    let mut notifications = child.notifications();
    let mut requests = child.incoming_requests();
    tokio::spawn(async move {
        let mut alive = tokio::time::interval(Duration::from_millis(250));
        loop {
            tokio::select! {
                note = notifications.recv() => match note {
                    Ok(note) => {
                        let update = match &codex_fork {
                            Some(fork) => codex_side_update(fork, &note.method, &note.params),
                            None => claude_side_update(&side_id, &note.method, &note.params),
                        };
                        if let Some(update) = update {
                            emit(&app, &side_id, update);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                },
                request = async {
                    match requests.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let Some(request) = request else { requests = None; continue; };
                    let reply = codex_side_request_reply(&request.method)
                        .map_err(|(code, message)| RpcError { code, message, data: None });
                    let _ = child.respond(request.id, reply).await;
                }
                _ = alive.tick() => {
                    if !child.is_alive() { break; }
                }
            }
        }
        emit(&app, &side_id, SideChatUpdate::Closed);
        // Drop the dead entry so a later send reports the ended chat.
        if let Some(store) = app.try_state::<SideChatStore>() {
            store
                .chats
                .lock()
                .await
                .remove_running_if(&side_id, |chat| matches!(
                    &chat.runtime, SideRuntime::Native { child: current, .. } if Arc::ptr_eq(current, &child)
                ));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn side_chat_keeps_streaming_after_managed_lag_and_flushes_on_completion() {
        let app = tauri::test::mock_app();
        let db = DatabaseStore::new_in_memory();
        db.upsert_agent_chat_session("parent", "workspace", None, "opencode").unwrap();
        db.create_side_chat("side", "parent", "opencode", None, None, "Why?").unwrap();
        let store = SideChatStore::default();
        store.answers.lock().unwrap().insert("side".into(), BufferedAnswer::default());
        let delta = SideChatUpdate::Delta { text: "One ".into() };
        store.persist(&db, "side", &delta).unwrap();
        let saved = || serde_json::to_value(db.list_side_chats("parent").unwrap()).unwrap();
        assert_eq!(saved()[0]["turns"][0]["answer"], "");
        app.manage(db);
        app.manage(store);

        let thread_id = ThreadId("side-thread".into());
        let (sender, _) = tokio::sync::broadcast::channel(2);
        let stream = managed_bridge::event_stream(&sender, &thread_id);
        for text in ["dropped", "answer."] {
            sender.send(ProviderRuntimeEvent::ContentDelta {
                thread_id: thread_id.clone(),
                turn_id: crate::agent_provider::TurnId("turn".into()),
                subagent_id: None,
                delta: ContentDelta::Text { text: text.into() },
            }).unwrap();
        }
        sender.send(ProviderRuntimeEvent::TurnCompleted {
            thread_id,
            turn_id: crate::agent_provider::TurnId("turn".into()),
            status: TurnStatus::Success,
            usage: None,
        }).unwrap();
        drop(sender);

        pump_managed_events(app.handle(), "side", stream).await;
        let db = app.state::<DatabaseStore>();
        let chats = serde_json::to_value(db.list_side_chats("parent").unwrap()).unwrap();
        assert_eq!(
            chats[0]["turns"][0]["answer"],
            format!("One {LOST_OUTPUT_NOTE}answer."),
        );
        assert_eq!(chats[0]["turns"][0]["status"], "done");
    }

    #[test]
    fn start_then_finish_publishes_the_chat() {
        let mut slots = SideChatSlots::default();
        let token = slots.begin("a").unwrap();
        assert!(slots.running("a").is_none(), "a pending start is not sendable");
        assert!(slots.finish("a", token, 1).is_ok());
        assert_eq!(slots.running("a"), Some(&1));
        assert_eq!(slots.close("a"), Some(1));
        assert!(slots.running("a").is_none());
    }

    #[test]
    fn close_during_start_hands_the_chat_back_for_reaping() {
        let mut slots = SideChatSlots::default();
        let token = slots.begin("a").unwrap();
        assert_eq!(slots.close("a"), None, "nothing running to reap yet");
        assert_eq!(slots.finish("a", token, 7), Err(7));
        assert!(slots.running("a").is_none(), "a cancelled start is never published");
    }

    #[test]
    fn a_stale_starter_cannot_take_over_a_reclaimed_id() {
        let mut slots = SideChatSlots::default();
        let stale = slots.begin("a").unwrap();
        slots.close("a");
        let fresh = slots.begin("a").unwrap();
        assert_eq!(slots.finish("a", stale, 1), Err(1));
        slots.abandon("a", stale);
        assert!(slots.finish("a", fresh, 2).is_ok());
        assert_eq!(slots.running("a"), Some(&2));
    }

    #[test]
    fn duplicate_starts_are_refused_and_failed_starts_release_the_id() {
        let mut slots: SideChatSlots<u8> = SideChatSlots::default();
        let token = slots.begin("a").unwrap();
        assert!(slots.begin("a").is_err());
        slots.abandon("a", token);
        assert!(slots.begin("a").is_ok());
    }

    #[test]
    fn shutdown_cancels_pending_starts_and_returns_running_chats() {
        let mut slots = SideChatSlots::default();
        let running = slots.begin("a").unwrap();
        slots.finish("a", running, 1).unwrap();
        let pending = slots.begin("b").unwrap();
        assert_eq!(slots.drain(), vec![1]);
        assert_eq!(slots.finish("b", pending, 2), Err(2));
    }

    #[test]
    fn pump_exit_only_removes_its_own_running_chat() {
        let mut slots = SideChatSlots::default();
        let token = slots.begin("a").unwrap();
        slots.remove_running_if("a", |_: &u8| true);
        assert!(slots.finish("a", token, 1).is_ok(), "a pending claim survives");
        slots.remove_running_if("a", |chat| *chat == 2);
        assert_eq!(slots.running("a"), Some(&1));
        slots.remove_running_if("a", |chat| *chat == 1);
        assert!(slots.running("a").is_none());
    }
}
