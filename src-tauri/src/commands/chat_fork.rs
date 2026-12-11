//! Tauri commands for forking a chat into a new, independent thread.
//!
//! The fork continues the provider's own session (see
//! [`crate::agent_provider::chat_fork`]) in a short-lived provider process,
//! the same dedicated Claude sidecar or `codex app-server` a `/btw` side chat
//! uses. Then one transaction writes the new thread: its session row with
//! the forked native id as resume cursor, its copy of the transcript up to
//! the cut, and its lineage. The fork resumes on its first send like any
//! reopened chat. Other providers start fresh with a bounded history handoff.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use tauri::{AppHandle, Manager, Runtime, State};
use tokio::sync::OwnedMutexGuard;

use crate::agent_provider::chat_fork::{
    claude_fork_session_id, claude_fork_session_params, codex_persistent_fork_id,
    codex_rollback_turns, fork_error, fork_title, ChatForkCreated, ClaudeForkCut,
};
use crate::agent_provider::codex::protocol::ThreadRollbackParams;
use crate::agent_provider::side_chat::{codex_fork_base_params, supports_native_fork};
use crate::agent_provider::{AgentProvider, ProviderKind, ThreadId};
use crate::database::chat_fork::{ChatForkOrigin, FallbackFork, ForkedImage, NewChatFork};
use crate::database::{AgentChatSessionRecord, DatabaseStore};
use crate::json_rpc_child::JsonRpcChild;
use crate::observability::ObservabilityStore;
use crate::state::AppStateStore;

use super::agent_chat::{
    chat_images_dir_pub, feature_flag_on, fork_dispatch_guard, fork_timeline_guard,
    lookup_provider, ProviderRegistry, SubagentTracker,
};
use super::side_chat::{codex_initialize, codex_mcp_servers, spawn_claude_sidecar, spawn_codex};

const CLEANUP_TIMEOUT: Duration = Duration::from_secs(3);

/// Where the fork goes and from which point, validated against the source.
/// Holds the source still (see [`fork_dispatch_guard`]) until it drops, so
/// the provider's copy and the transcript copy see the same conversation.
struct ForkPlan {
    _source_guards: (OwnedMutexGuard<()>, OwnedMutexGuard<()>),
    live: Arc<dyn AgentProvider>,
    /// Whether the provider held a session for the source when planned.
    /// With dispatch held none can start, so this never goes stale towards
    /// "no session" (see [`source_busy`]).
    session_live: bool,
    /// The source's newest user message when the fork was planned.
    user_head: Option<i64>,
    source: AgentChatSessionRecord,
    provider: ProviderKind,
    destination: ForkDestination,
    native_id: String,
    source_cwd: PathBuf,
    workspace_id: String,
    target_cwd: PathBuf,
    cut: Cut,
    /// Points the fork's CLI at the source chat's provider account, which
    /// holds its native session (empty for the CLI's own login).
    env: HashMap<String, String>,
}

enum Cut {
    Latest,
    Copied { before: Option<i64> },
    Codex { before: i64, rollback: u32 },
    Claude { before: i64, cut: ClaudeForkCut },
}

impl Cut {
    fn before(&self) -> Option<i64> {
        match self {
            Cut::Latest => None,
            Cut::Copied { before } => *before,
            Cut::Codex { before, .. } | Cut::Claude { before, .. } => Some(*before),
        }
    }
}

#[derive(Clone, Deserialize)]
pub struct ForkDestination {
    provider: ProviderKind,
    model: Option<String>,
}

/// Validate a fork before anything is started. Cheap: database and state
/// reads plus the provider's turn flag.
async fn plan_fork<R: Runtime>(
    app: &AppHandle<R>,
    source_thread_id: &str,
    before_message_id: Option<i64>,
    workspace_id: Option<String>,
    destination: Option<ForkDestination>,
) -> Result<ForkPlan, String> {
    let observability: State<'_, ObservabilityStore> = app.state();
    feature_flag_on(&observability)?;
    // Hold the source still before reading it: no send, restart or handoff
    // can change it between these checks and the transcript copy.
    let dispatch = fork_dispatch_guard(app, source_thread_id).await;
    super::provider_switch::refuse_while_switching(source_thread_id)?;
    let db: State<'_, DatabaseStore> = app.state();
    let source = db
        .get_agent_chat_session(source_thread_id)
        .ok_or("This chat no longer exists.")?;
    let provider = serde_json::from_value::<ProviderKind>(json!(source.provider))
        .map_err(|_| format!("Forking isn't available for {} chats.", source.provider))?;
    let explicit_destination = destination.is_some();
    let destination = destination.unwrap_or_else(|| ForkDestination {
        provider,
        model: source.model.clone(),
    });
    if explicit_destination
        && matches!(
            destination.provider,
            ProviderKind::Acp | ProviderKind::Hermes
        )
    {
        return Err("This destination needs a saved agent or profile. Fork it from a chat using that configuration.".into());
    }
    let native_id = source.sdk_session_id.clone().unwrap_or_default();
    let source_cwd = source
        .cwd
        .as_deref()
        .filter(|cwd| !cwd.is_empty())
        .map(PathBuf::from)
        .ok_or("This chat has no working directory to fork from.")?;
    if super::agent_chat::thread_runs_on_device_pub(app, source_thread_id) {
        return Err("Forking isn't available for chats running on another device yet.".into());
    }
    let (workspace_id, target_cwd) = match workspace_id {
        None => (source.workspace_id.clone(), source_cwd.clone()),
        Some(id) if id == source.workspace_id => (id, source_cwd.clone()),
        Some(id) => {
            let state: State<'_, AppStateStore> = app.state();
            let workspace = state
                .find_workspace(&id)
                .ok_or("The workspace for the fork no longer exists.")?;
            if workspace.host_id.is_some() {
                return Err("Forks can't run on another device yet.".into());
            }
            (id, PathBuf::from(workspace.cwd))
        }
    };
    if !target_cwd.is_dir() {
        return Err(format!(
            "The fork's folder doesn't exist: {}",
            target_cwd.display()
        ));
    }
    let env = crate::provider_accounts::session_env_for_thread(app, provider, source_thread_id);
    let registry: State<'_, ProviderRegistry> = app.state();
    let live = lookup_provider(&registry, provider).await?;
    if destination.provider != provider {
        lookup_provider(&registry, destination.provider).await?;
    }
    // Asked before the timeline lock: a Codex session answers once its
    // outbound lock frees, and a queued turn can hold that while it waits
    // for the timeline.
    let session_live = live.has_session(&ThreadId(source_thread_id.to_string())).await;
    let timeline = fork_timeline_guard(source_thread_id).await;
    // Baseline first, then idle: a queued turn the provider starts on its
    // own after this point either still runs or has moved the head when
    // `settled_bound` looks again.
    let (_, user_head) = db.agent_chat_fork_heads(source_thread_id);
    let subagents: State<'_, SubagentTracker> = app.state();
    if let Some(busy) = source_busy(&*live, session_live, &db, &subagents, source_thread_id).await? {
        return Err(busy.refusal(FORK));
    }
    if let Some(before) = before_message_id {
        if !db.chat_fork_cut_starts_turn(source_thread_id, before) {
            return Err(
                "That message doesn't start a turn, so the chat can't be forked there.".into(),
            );
        }
    }
    let crosses_copied_history = before_message_id
        .zip(db.copied_history_boundary(source_thread_id))
        .is_some_and(|(before, boundary)| before <= boundary);
    // App-owned plan connections cannot be opened by the dedicated native fork process.
    let uses_managed_connection = crate::provider_accounts::on_chatgpt_route(
        provider,
        &env,
        crate::agent_provider::codex::chatgpt::owner().managed_selected_now(),
    );
    let cut = if explicit_destination
        || source.imported_from.is_some()
        || !supports_native_fork(provider)
        || native_id.trim().is_empty()
        || crosses_copied_history
        || uses_managed_connection
    {
        Cut::Copied {
            before: before_message_id,
        }
    } else {
        match (before_message_id, provider) {
            (None, _) => Cut::Latest,
            (Some(before), ProviderKind::Codex) => {
                match codex_rollback_turns(
                    &db.list_agent_chat_turn_checkpoints(source_thread_id),
                    before,
                ) {
                    Ok(rollback) => Cut::Codex { before, rollback },
                    Err(_) => Cut::Copied {
                        before: Some(before),
                    },
                }
            }
            (Some(before), _) => {
                let (prompts, cut_index) = db.agent_chat_fork_prompts(source_thread_id, before)?;
                Cut::Claude {
                    before,
                    cut: ClaudeForkCut { prompts, cut_index },
                }
            }
        }
    };
    Ok(ForkPlan {
        _source_guards: (dispatch, timeline),
        live,
        session_live,
        user_head,
        source,
        provider,
        destination,
        native_id,
        source_cwd,
        workspace_id,
        target_cwd,
        cut,
        env,
    })
}

/// What a fork or provider switch has to wait for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Busy {
    /// A turn running, a compaction, or queued messages still to send.
    Turn,
    /// The parent turn yielded, but subagents it started still work on
    /// the conversation.
    Subagents,
}

impl Busy {
    /// The refusal, ending in what to do once it's over (`then`).
    pub(crate) fn refusal(self, then: &str) -> String {
        match self {
            Busy::Turn => {
                format!("Wait for the current turn and any queued messages to finish, then {then}.")
            }
            // A subagent cancelled without reporting it would hold forever;
            // closing the chat clears the hold (see `agent_chat_close_pane`).
            Busy::Subagents => format!(
                "Wait for the chat's subagents to finish, then {then}. \
                 If none are running, close and reopen the chat."
            ),
        }
    }
}

/// What the source is busy with, if anything.
/// A queued turn can finish before its dispatch is acknowledged (and its
/// user message written), so the queue journal counts too, but only while
/// the provider holds a session (`session_live`): entries a crash left
/// behind can't dispatch and must not block forks forever. `turn_active`
/// and `runtime_status` read session state only, never the outbound lock,
/// so they are safe under the timeline guard. A provider can end its turn
/// while work it delegated still runs (Claude yields to wait on a `Task`),
/// so the subagent tracker counts as well.
pub(crate) async fn source_busy(
    live: &dyn AgentProvider,
    session_live: bool,
    db: &DatabaseStore,
    subagents: &SubagentTracker,
    thread: &str,
) -> Result<Option<Busy>, String> {
    let id = ThreadId(thread.to_string());
    if live.turn_active(&id).await
        // A provider can be dispatching a queued turn or rewriting its
        // native history before turn_active reports an active turn.
        || live.runtime_status(&id).await.is_some_and(|status| status.busy || status.compacting)
        || (session_live && !db.control_unresolved_queued_ids(thread)?.is_empty())
    {
        return Ok(Some(Busy::Turn));
    }
    Ok(subagents.delegated_work_live(thread).then_some(Busy::Subagents))
}

const FORK: &str = "fork the chat";

/// After the provider forked, confirm the source is still where the plan
/// saw it and return the transcript bound to copy before. The guards stop
/// sends and reverts, but a provider starts a queued turn on its own once
/// the previous one ends; a fork that raced one is refused rather than
/// pairing the provider's copy with a different transcript.
async fn settled_bound(
    plan: &ForkPlan,
    db: &DatabaseStore,
    subagents: &SubagentTracker,
) -> Result<Option<i64>, String> {
    let thread = &plan.source.thread_id;
    let (head, user_head) = db.agent_chat_fork_heads(thread);
    let busy = source_busy(&*plan.live, plan.session_live, db, subagents, thread).await?;
    if user_head != plan.user_head || busy.is_some() {
        let busy = busy.unwrap_or(Busy::Turn).refusal(FORK);
        return Err(format!("The chat started another turn while it was being forked. {busy}"));
    }
    Ok(match plan.cut.before() {
        Some(before) => Some(before),
        // Freeze the latest copy here, so nothing the source writes after
        // this check can slip into the fork.
        None => head.map(|head| head + 1),
    })
}

/// Check that a fork would be accepted, without starting it. The renderer
/// calls this before it creates a worktree for the fork.
#[tauri::command]
pub async fn agent_chat_fork_check<R: Runtime>(
    app: AppHandle<R>,
    source_thread_id: String,
    before_message_id: Option<i64>,
    destination: Option<ForkDestination>,
) -> Result<(), String> {
    let plan = plan_fork(
        &app,
        &source_thread_id,
        before_message_id,
        None,
        destination,
    )
    .await?;
    if matches!(plan.cut, Cut::Copied { .. }) {
        super::provider_switch::copied_history_seed(
            &app.state(),
            &source_thread_id,
            plan.cut.before(),
            None,
        )?;
    }
    Ok(())
}

/// Fork `source_thread_id` into a new thread. `before_message_id` is the
/// source row of the user message that starts the first turn left out
/// (`None` keeps every turn); `workspace_id` is where the fork runs (`None`
/// is the source's own workspace and folder).
#[tauri::command]
pub async fn agent_chat_fork_thread<R: Runtime>(
    app: AppHandle<R>,
    source_thread_id: String,
    before_message_id: Option<i64>,
    workspace_id: Option<String>,
    destination: Option<ForkDestination>,
) -> Result<ChatForkCreated, String> {
    let plan = plan_fork(
        &app,
        &source_thread_id,
        before_message_id,
        workspace_id,
        destination,
    )
    .await?;
    let provider = super::provider_switch::slug(plan.destination.provider);
    let workspace_id = plan.workspace_id.clone();
    let native_fork = match (&plan.cut, plan.provider) {
        (Cut::Copied { .. }, _) => None,
        (_, ProviderKind::Claude) => Some(fork_claude(&plan).await?),
        _ => Some(fork_codex(&plan).await?),
    };
    let db: State<'_, DatabaseStore> = app.state();
    let cut_before = settled_bound(&plan, &db, &app.state()).await?;
    let thread_id = uuid::Uuid::new_v4().to_string();
    let title = fork_title(plan.source.title.as_deref());
    let cwd = plan.target_cwd.to_string_lossy().into_owned();
    // Let the source's linked-image copies land first, so the fork copies
    // them like any other image instead of racing their temp files.
    super::reply_images::settle_thread(&app, &plan.source.thread_id).await;
    let fork_images = chat_images_dir_pub(&thread_id);
    let image_roots = fork_images
        .as_deref()
        .and_then(std::path::Path::parent)
        .map(|root| {
            let mut roots = vec![root.to_path_buf()];
            roots.extend(root.canonicalize().ok().filter(|canonical| canonical != root));
            roots
        });
    let fork = NewChatFork {
        thread_id: &thread_id,
        source: &plan.source,
        sdk_session_id: native_fork.as_deref().unwrap_or_default(),
        workspace_id: &plan.workspace_id,
        cwd: &cwd,
        title: &title,
        cut_before,
        image_dirs: image_roots.as_deref().zip(fork_images.as_deref()),
    };
    let images = if native_fork.is_some() {
        let images = db.create_agent_chat_fork(&fork)?;
        super::provider_switch::carry_into_fork(&db, &plan.source.thread_id, &thread_id);
        images
    } else {
        let (seed, truncated) = super::provider_switch::copied_history_seed(
            &db,
            &plan.source.thread_id,
            cut_before,
            Some(&thread_id),
        )?;
        db.create_fallback_chat_fork(
            &fork,
            FallbackFork {
                provider: &provider,
                model: plan.destination.model.as_deref(),
                seed: &seed,
                truncated,
            },
        )?
    };
    // Still holding the source: a revert or delete waiting on it would
    // remove the images this copies.
    copy_inherited_images(images).await;
    // Inherited replies still copying their linked images finish in the fork.
    super::reply_images::resume_pending(&app);
    drop(plan);
    // The fork may have inherited open questions.
    super::async_questions::publish_attention(&app);
    Ok(ChatForkCreated {
        thread_id,
        provider,
        title,
        workspace_id,
        cwd,
    })
}

/// Copy the fork's inherited images into its own folder. Best effort: the
/// fork is already written, and a missing image only shows as broken.
async fn copy_inherited_images(images: Vec<ForkedImage>) {
    if images.is_empty() {
        return;
    }
    let copied = tokio::task::spawn_blocking(move || {
        for (from, to) in images {
            let result = to
                .parent()
                .map_or(Ok(()), std::fs::create_dir_all)
                .and_then(|_| std::fs::copy(&from, &to).map(|_| ()));
            if let Err(error) = result {
                eprintln!(
                    "[codemux::chat_fork] couldn't copy {} into the fork: {error}",
                    from.display()
                );
            }
        }
    })
    .await;
    if let Err(error) = copied {
        eprintln!("[codemux::chat_fork] image copy task failed: {error}");
    }
}

/// Where a chat was forked from, or `None` for a chat that isn't a fork.
#[tauri::command]
pub async fn agent_chat_fork_origin(
    db: State<'_, DatabaseStore>,
    thread_id: String,
) -> Result<Option<ChatForkOrigin>, String> {
    Ok(db.agent_chat_fork_origin(&thread_id))
}

// ── Claude ──────────────────────────────────────────────────────────────

async fn fork_claude(plan: &ForkPlan) -> Result<String, String> {
    let cut = match &plan.cut {
        Cut::Claude { cut, .. } => Some(cut),
        _ => None,
    };
    let child = spawn_claude_sidecar(&plan.source_cwd, plan.env.clone())
        .await
        .map_err(|error| format!("Couldn't fork this chat: {error}"))?;
    let reply = child
        .request(
            "fork-session",
            claude_fork_session_params(
                &plan.native_id,
                &plan.source_cwd.to_string_lossy(),
                &plan.target_cwd.to_string_lossy(),
                cut,
            ),
        )
        .await;
    let _ = child.shutdown().await;
    claude_fork_session_id(&reply.map_err(|error| fork_error(&error.to_string()))?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClaudeRewind {
    pub session_id: Option<uuid::Uuid>,
    pub prompt_ids: HashMap<uuid::Uuid, uuid::Uuid>,
}

/// Stage a truncated, resumable transcript using the account that owns it.
/// The caller can still resume the original history until it commits the cut.
pub(super) async fn rewind_claude<R: Runtime>(
    app: &AppHandle<R>,
    session: &AgentChatSessionRecord,
    session_id: &str,
    prompt_id: uuid::Uuid,
) -> Result<ClaudeRewind, String> {
    let cwd = session
        .cwd
        .as_deref()
        .filter(|cwd| !cwd.is_empty())
        .ok_or("This chat has no working directory.")?;
    let env = crate::provider_accounts::session_env_for_thread(
        app,
        ProviderKind::Claude,
        &session.thread_id,
    );
    let child = spawn_claude_sidecar(Path::new(cwd), env).await?;
    let result = child
        .request(
            "rewind-session",
            json!({
                "sessionId": session_id,
                "promptId": prompt_id,
                "dir": cwd,
            }),
        )
        .await;
    let _ = child.shutdown().await;
    let reply = result.map_err(|error| format!("Could not rewind Claude history: {error}"))?;
    if reply.get("sessionId").is_none() {
        return Err("Claude returned a rewind without a resume cursor.".into());
    }
    serde_json::from_value(reply).map_err(|error| format!("Invalid Claude rewind result: {error}"))
}

// ── Codex ───────────────────────────────────────────────────────────────

async fn fork_codex(plan: &ForkPlan) -> Result<String, String> {
    let rollback = match plan.cut {
        Cut::Codex { rollback, .. } => Some(rollback),
        _ => None,
    };
    let child = spawn_codex(&plan.target_cwd, Vec::new(), plan.env.clone())
        .await
        .map_err(|error| format!("Couldn't fork this chat: {error}"))?;
    let result = codex_fork_in(&child, &plan.native_id, &plan.target_cwd, rollback).await;
    let _ = child.shutdown().await;
    result
}

async fn codex_fork_in(
    child: &JsonRpcChild,
    thread_id: &str,
    cwd: &Path,
    rollback: Option<u32>,
) -> Result<String, String> {
    codex_initialize(child)
        .await
        .map_err(|error| format!("Couldn't fork this chat: {error}"))?;
    // The fork is only written here; its MCP servers start when the new
    // chat resumes it.
    let mcp_servers = codex_mcp_servers(child, cwd).await?;
    let fork = child
        .request(
            "thread/fork",
            codex_fork_base_params(thread_id, &cwd.to_string_lossy(), &mcp_servers),
        )
        .await
        .map_err(|error| fork_error(&error.to_string()))?;
    let fork_id = codex_persistent_fork_id(&fork)?;
    if let Some(num_turns) = rollback {
        let params = serde_json::to_value(ThreadRollbackParams {
            thread_id: fork_id.clone(),
            num_turns,
        })
        .map_err(|error| error.to_string())?;
        if let Err(error) = child.request("thread/rollback", params).await {
            // Don't leave a full-length fork behind in Codex's thread list.
            let _ = child
                .request_with_timeout("thread/archive", json!({ "threadId": fork_id }), CLEANUP_TIMEOUT)
                .await;
            return Err(format!("Couldn't cut the fork at that turn: {error}"));
        }
    }
    let _ = child
        .request_with_timeout("thread/unsubscribe", json!({ "threadId": fork_id }), CLEANUP_TIMEOUT)
        .await;
    Ok(fork_id)
}

#[cfg(test)]
#[allow(dead_code)]
#[path = "../../tests/helpers/mock_agent_provider.rs"]
mod fork_mock;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_provider::{
        ProviderRuntimeEvent, StartSessionInput, SubagentSnapshot, SubagentStatus, TurnId, TurnStatus,
    };
    use crate::commands::agent_chat::forward_event;
    use fork_mock::{MockAgentProvider, MockCall};

    const FORK_REFUSED: &str =
        "Wait for the chat's subagents to finish, then fork the chat. If none are running, close and reopen the chat.";

    fn start_input(thread: &str, cwd: &Path) -> StartSessionInput {
        StartSessionInput {
            thread_id: ThreadId(thread.into()),
            cwd: cwd.into(),
            model: None,
            resume_cursor: None,
            fresh_session: false,
            permission_mode: Some("default".into()),
            effort: None,
            context_window: None,
            fast_mode: false,
            service_tier: None,
            additional_directories: vec![],
            env: None,
            workspace_id: None,
            remote: None,
            extra: serde_json::Value::Null,
            recorded_usage_baseline: None,
        }
    }

    /// A live Claude chat whose parent turn yielded while a subagent it
    /// spawned keeps running.
    async fn parent_waiting_on_subagent(thread: &str) -> (
        tauri::App<tauri::test::MockRuntime>,
        Arc<MockAgentProvider>,
        tempfile::TempDir,
    ) {
        let (app, provider, root) = parent_running_subagent(thread).await;
        // Claude yields to wait on the Task it spawned.
        forward_event(app.handle(), ProviderRuntimeEvent::TurnCompleted {
            thread_id: ThreadId(thread.into()),
            turn_id: TurnId("parent-turn".into()),
            status: TurnStatus::Success,
            usage: None,
        });
        (app, provider, root)
    }

    /// A live Claude chat with a running subagent and no turn of its own:
    /// the provider has cleared it, but its end hasn't been forwarded yet.
    async fn parent_running_subagent(thread: &str) -> (
        tauri::App<tauri::test::MockRuntime>,
        Arc<MockAgentProvider>,
        tempfile::TempDir,
    ) {
        let app = tauri::test::mock_app();
        let root = tempfile::tempdir().unwrap();
        let state = AppStateStore::default();
        let workspace = state.create_empty_workspace_at_path(root.path().to_path_buf()).0;
        app.manage(state);
        let db = DatabaseStore::new_in_memory();
        let cwd = root.path().to_string_lossy().into_owned();
        db.upsert_agent_chat_session(thread, &workspace, Some(&cwd), "claude").unwrap();
        db.set_agent_chat_sdk_session_id(thread, "native-parent").unwrap();
        app.manage(db);
        let observability = ObservabilityStore::default();
        let mut flags = observability.feature_flags();
        flags.enable_agent_chat = true;
        observability.set_feature_flags(flags);
        app.manage(observability);
        app.manage(ProviderRegistry::new());
        app.manage(crate::commands::agent_chat::AgentChatChannelRegistry::default());
        app.manage(SubagentTracker::default());
        app.manage(crate::commands::agent_chat::RunActivityTracker::default());
        app.manage(crate::agent_control::NativeControlState::default());
        let provider = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
        app.state::<ProviderRegistry>().set_claude(provider.clone()).await;
        provider.start_session(start_input(thread, root.path())).await.unwrap();
        forward_event(app.handle(), ProviderRuntimeEvent::SubagentUpdated {
            thread_id: ThreadId(thread.into()),
            subagent: SubagentSnapshot {
                subagent_id: "child".into(),
                status: SubagentStatus::Running,
                ..Default::default()
            },
        });
        (app, provider, root)
    }

    fn finish_subagent(app: &tauri::App<tauri::test::MockRuntime>, thread: &str) {
        forward_event(app.handle(), ProviderRuntimeEvent::SubagentUpdated {
            thread_id: ThreadId(thread.into()),
            subagent: SubagentSnapshot {
                subagent_id: "child".into(),
                status: SubagentStatus::Completed,
                ..Default::default()
            },
        });
    }

    fn stops(provider: &MockAgentProvider) -> usize {
        let calls = provider.calls.snapshot();
        calls.iter().filter(|call| matches!(call, MockCall::StopSession(_))).count()
    }

    #[tokio::test]
    async fn an_imported_chat_forks_its_visible_history_into_an_independent_chat() {
        let app = tauri::test::mock_app();
        let root = tempfile::tempdir().unwrap();
        let source = crate::local_session_import::ParsedSession {
            source_id: "source".into(),
            native_id: uuid::Uuid::new_v4(),
            provider: "claude".into(),
            cwd: root.path().to_string_lossy().into_owned(),
            last_active_at: "2026-01-01T00:00:00Z".into(),
            messages: vec![
                ("user".into(), "Review the parser".into()),
                ("assistant".into(), "The parser handles blank lines.".into()),
            ],
        };
        let thread = source.thread_id();
        let db = DatabaseStore::new_in_memory();
        db.write_local_imports(&[source], |_| Ok("workspace".into())).unwrap();
        let original = db.list_agent_chat_messages(&thread);
        let observability = ObservabilityStore::default();
        let mut flags = observability.feature_flags();
        flags.enable_agent_chat = true;
        observability.set_feature_flags(flags);
        app.manage(db);
        app.manage(observability);
        app.manage(AppStateStore::default());
        app.manage(SubagentTracker::default());
        app.manage(ProviderRegistry::new());
        app.state::<ProviderRegistry>()
            .set_claude(Arc::new(MockAgentProvider::new(ProviderKind::Claude))).await;

        let handle = app.handle().clone();
        agent_chat_fork_check(handle.clone(), thread.clone(), None, None).await.unwrap();
        let fork = agent_chat_fork_thread(handle, thread.clone(), None, None, None).await.unwrap();
        let db = app.state::<DatabaseStore>();
        let fork_record = db.get_agent_chat_session(&fork.thread_id).unwrap();
        assert!(fork_record.imported_from.is_none());
        assert!(fork_record.sdk_session_id.is_none());
        assert_eq!(db.list_agent_chat_messages(&thread), original);
        let copied = db.list_agent_chat_messages(&fork.thread_id);
        assert!(copied.iter().any(|message| message.contains("The parser handles blank lines.")));
        assert_eq!(db.agent_chat_fork_origin(&fork.thread_id).unwrap().source_thread_id, thread);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_fork_waits_for_subagents_still_running_after_the_parent_yields() {
        const THREAD: &str = "fork-parent";
        let (app, _provider, _root) = parent_waiting_on_subagent(THREAD).await;
        let turn_active = super::super::agent_chat::agent_chat_turn_active(
            app.handle().clone(),
            ProviderKind::Claude,
            ThreadId(THREAD.into()),
        );
        assert!(turn_active.await.unwrap(), "the run is still live");
        let refused = agent_chat_fork_check(app.handle().clone(), THREAD.into(), None, None).await;
        assert_eq!(refused.unwrap_err(), FORK_REFUSED);
        finish_subagent(&app, THREAD);
        agent_chat_fork_check(app.handle().clone(), THREAD.into(), None, None)
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_switch_waits_for_subagents_and_leaves_the_source_running() {
        const THREAD: &str = "switch-parent";
        let (app, provider, root) = parent_waiting_on_subagent(THREAD).await;
        let switch = || {
            super::super::provider_switch::agent_chat_switch_provider(
                app.handle().clone(),
                "pane".into(),
                ProviderKind::Claude,
                ProviderKind::Codex,
                start_input(THREAD, root.path()),
                None,
            )
        };
        assert_eq!(
            switch().await.unwrap_err(),
            "provider_switch_refused: Wait for the chat's subagents to finish, then switch providers. \
             If none are running, close and reopen the chat."
        );
        assert_eq!(stops(&provider), 0, "the source session keeps running");
        finish_subagent(&app, THREAD);
        // Past the busy check the switch stops the source; no Codex is
        // registered here, so it fails after that.
        let error = switch().await.unwrap_err();
        assert!(!error.starts_with("provider_switch_refused: "), "{error}");
        assert_eq!(stops(&provider), 1);
    }

    /// Claude clears its turn before its end reaches the app: in between,
    /// the provider is idle but the subagent already runs.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_subagent_blocks_fork_and_switch_before_the_parent_turn_end_arrives() {
        const THREAD: &str = "handoff-parent";
        let (app, provider, root) = parent_running_subagent(THREAD).await;
        let refused = agent_chat_fork_check(app.handle().clone(), THREAD.into(), None, None).await;
        assert_eq!(refused.unwrap_err(), FORK_REFUSED);
        let switched = super::super::provider_switch::agent_chat_switch_provider(
            app.handle().clone(),
            "pane".into(),
            ProviderKind::Claude,
            ProviderKind::Codex,
            start_input(THREAD, root.path()),
            None,
        );
        assert!(switched.await.unwrap_err().starts_with("provider_switch_refused: Wait for the chat's subagents"));
        assert_eq!(stops(&provider), 0);
    }

    /// A child outlives its parent's turn: the user's follow-up runs and
    /// ends while it keeps working, so forks and switches still wait for
    /// it. A Stop releases them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_subagent_still_blocks_fork_and_switch_after_a_follow_up_turn() {
        const THREAD: &str = "follow-up-parent";
        let (app, provider, root) = parent_waiting_on_subagent(THREAD).await;
        let thread_id = ThreadId(THREAD.into());
        let follow_up = TurnId("follow-up".into());
        forward_event(app.handle(), ProviderRuntimeEvent::SessionStateChanged {
            thread_id: thread_id.clone(),
            status: crate::agent_provider::SessionStatus::Running { active_turn: follow_up.clone() },
        });
        forward_event(app.handle(), ProviderRuntimeEvent::TurnCompleted {
            thread_id,
            turn_id: follow_up,
            status: TurnStatus::Success,
            usage: None,
        });
        let refused = agent_chat_fork_check(app.handle().clone(), THREAD.into(), None, None).await;
        assert_eq!(refused.unwrap_err(), FORK_REFUSED);
        let switched = super::super::provider_switch::agent_chat_switch_provider(
            app.handle().clone(),
            "pane".into(),
            ProviderKind::Claude,
            ProviderKind::Codex,
            start_input(THREAD, root.path()),
            None,
        );
        assert!(switched.await.unwrap_err().starts_with("provider_switch_refused: Wait for the chat's subagents"));
        assert_eq!(stops(&provider), 0);
        app.state::<SubagentTracker>()
            .settle_interrupted_turn(THREAD);
        agent_chat_fork_check(app.handle().clone(), THREAD.into(), None, None)
            .await
            .unwrap();
    }

    /// The stall watchdog settles the pane of a subagent silent for ten
    /// minutes, but can't tell it's dead: forks and switches keep waiting.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_quiet_subagent_the_watchdog_settled_still_blocks_fork_and_switch() {
        const THREAD: &str = "quiet-parent";
        let (app, provider, root) = parent_waiting_on_subagent(THREAD).await;
        let tracker = app.state::<SubagentTracker>();
        let later = std::time::SystemTime::now() + Duration::from_secs(3_600);
        assert_eq!(tracker.take_overdue_reviews(later, Duration::ZERO), [THREAD]);
        assert!(!tracker.delegated_work_holding_turn(THREAD), "the pane settled");
        let refused = agent_chat_fork_check(app.handle().clone(), THREAD.into(), None, None).await;
        assert_eq!(refused.unwrap_err(), FORK_REFUSED);
        let switched = super::super::provider_switch::agent_chat_switch_provider(
            app.handle().clone(),
            "pane".into(),
            ProviderKind::Claude,
            ProviderKind::Codex,
            start_input(THREAD, root.path()),
            None,
        );
        assert!(switched.await.unwrap_err().starts_with("provider_switch_refused: Wait for the chat's subagents"));
        assert_eq!(stops(&provider), 0);
        // Its late terminal snapshot releases them.
        finish_subagent(&app, THREAD);
        agent_chat_fork_check(app.handle().clone(), THREAD.into(), None, None)
            .await
            .unwrap();
    }
}
