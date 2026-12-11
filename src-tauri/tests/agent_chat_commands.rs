//! Integration tests for the agent-chat command surface.
//!
//! The `#[tauri::command]` wrapper functions themselves are tied to
//! the default Tauri runtime, which a test binary cannot drive. These
//! tests therefore exercise the same business logic as each command
//! via its public helpers — the feature-flag gate, the pane-tree
//! operations on `AppStateStore`, the [`ProviderRegistry`] routing
//! with a `MockAgentProvider`, and the event-bridge forwarder
//! reached through [`forward_event`].
//!
//! Unix-only: `tauri::test::mock_app()` (used by the event-bridge
//! test) pulls in Tauri runtime imports that need WebView2Loader.dll
//! at process startup on Windows — the GitHub Windows runner doesn't
//! ship that, so the test binary fails with STATUS_ENTRYPOINT_NOT_FOUND
//! before any test runs and skips the whole file's coverage. The
//! orchestration logic under test is platform-agnostic, so Linux
//! coverage is sufficient. Same gate pattern as `claude_adapter.rs`,
//! `codex_adapter.rs`, and `sidecar_sdk.rs` in this directory.

#![cfg(unix)]

#[path = "helpers/mock_agent_provider.rs"]
mod mock_agent_provider;

use std::sync::Arc;
use std::time::Duration;

use tauri::ipc::Channel;
use tauri::{Listener, State};
use tokio::time::timeout;

use codemux_lib::agent_provider::{
    ApprovalDecision, CompletedItem, CostSource, ProviderKind, ProviderRuntimeEvent, RequestId,
    SendTurnInput, StartSessionInput, ThreadId, TurnId, TurnStatus,
};
use codemux_lib::commands::agent_chat::{
    agent_chat_respond_to_request, feature_flag_on, forward_event, thread_id_for_event,
    AgentChatChannelRegistry, AgentChatEventPayload, GrokUsageLedgerBridge, ProviderRegistry,
    RunActivityTracker, SubagentTracker, AGENT_CHAT_EVENT, FEATURE_DISABLED_ERROR,
};
use codemux_lib::database::DatabaseStore;
use codemux_lib::observability::{FeatureFlags, ObservabilityStore};
use codemux_lib::state::AppStateStore;
use tauri::Manager;

use crate::mock_agent_provider::{MockAgentProvider, MockCall};

// ── Helpers ──

fn test_observability(enable_agent_chat: bool) -> ObservabilityStore {
    let store = ObservabilityStore::default();
    let mut flags = store.feature_flags();
    flags.enable_agent_chat = enable_agent_chat;
    store.set_feature_flags(FeatureFlags {
        enable_agent_chat,
        ..flags
    });
    store
}

fn start_input(thread_id: &str) -> StartSessionInput {
    StartSessionInput {
        thread_id: ThreadId(thread_id.into()),
        cwd: std::path::PathBuf::from("/tmp/codemux-test"),
        model: None,
        resume_cursor: None,
        fresh_session: false,
        permission_mode: None,
        effort: None,
        context_window: None,
        fast_mode: false,
        service_tier: None,
        additional_directories: vec![],
        recorded_usage_baseline: None,
        env: None,
        workspace_id: None,
        remote: None,
        extra: serde_json::Value::Null,
    }
}

// ── Feature flag gate ──

#[test]
fn feature_flag_off_rejects_create_pane() {
    let observability = test_observability(false);
    let err = feature_flag_on(&observability).expect_err("flag off should reject");
    assert_eq!(err, FEATURE_DISABLED_ERROR);
}

#[test]
fn feature_flag_on_create_pane_succeeds() {
    let observability = test_observability(true);
    feature_flag_on(&observability).expect("flag on should accept");

    let store = AppStateStore::default();
    let snapshot = store.snapshot();
    let workspace_id = snapshot.active_workspace_id.0;

    let pane_id = store
        .create_agent_chat_pane(&workspace_id, None, None, None, None)
        .expect("create_agent_chat_pane should succeed when flag is on");

    let after = store.snapshot();
    let ws = after
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id)
        .expect("workspace present");
    let surface = &ws.surfaces[0];
    assert_eq!(surface.active_pane_id.0, pane_id.0);
}

// ── Pane lifecycle ──

#[test]
fn create_pane_in_nonexistent_workspace_errors() {
    let store = AppStateStore::default();
    let err = store
        .create_agent_chat_pane("ws-does-not-exist", None, None, None, None)
        .expect_err("unknown workspace should error");
    assert!(
        err.contains("ws-does-not-exist"),
        "error should mention the missing workspace id, got: {err}"
    );
}

#[test]
fn close_pane_is_idempotent() {
    // The Tauri command wrapper swallows close_pane's
    // unknown-pane error so double-close is a no-op. Verify the
    // swallow by invoking AppStateStore::close_pane twice on the
    // same id, mirroring the wrapper's `let _ = ...` pattern.
    let store = AppStateStore::default();
    let snapshot = store.snapshot();
    let workspace_id = snapshot.active_workspace_id.0;
    let pane_id = store
        .create_agent_chat_pane(&workspace_id, None, None, None, None)
        .expect("create pane");

    // First close succeeds.
    let first = store.close_pane(&pane_id.0);
    assert!(first.is_ok(), "first close should succeed, got: {first:?}");

    // Second close fails — the wrapper swallows the error to stay
    // idempotent from the UI's perspective.
    let second = store.close_pane(&pane_id.0);
    assert!(
        second.is_err(),
        "second close on the same pane should error at the store level"
    );
    // Simulate the wrapper's `let _ = state.close_pane(...)`.
    let _ = second;
}

// ── Provider registry routing ──

#[tokio::test]
async fn start_session_routes_to_claude_provider() {
    let registry = ProviderRegistry::new();
    let claude_mock = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    let codex_mock = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
    registry.set_claude(claude_mock.clone() as _).await;
    registry.set_codex(codex_mock.clone() as _).await;

    let provider = registry
        .get(ProviderKind::Claude)
        .await
        .expect("claude provider registered");

    let session = provider
        .start_session(start_input("thread-claude-1"))
        .await
        .expect("start_session ok");

    assert_eq!(session.thread_id.0, "thread-claude-1");
    assert_eq!(
        claude_mock.calls.snapshot(),
        vec![MockCall::StartSession(ThreadId("thread-claude-1".into()))]
    );
    assert!(
        codex_mock.calls.snapshot().is_empty(),
        "codex mock should not have been called"
    );
}

#[tokio::test]
async fn start_session_routes_to_codex_provider() {
    let registry = ProviderRegistry::new();
    let claude_mock = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    let codex_mock = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
    registry.set_claude(claude_mock.clone() as _).await;
    registry.set_codex(codex_mock.clone() as _).await;

    let provider = registry
        .get(ProviderKind::Codex)
        .await
        .expect("codex provider registered");

    let session = provider
        .start_session(start_input("thread-codex-1"))
        .await
        .expect("start_session ok");

    assert_eq!(session.thread_id.0, "thread-codex-1");
    assert_eq!(
        codex_mock.calls.snapshot(),
        vec![MockCall::StartSession(ThreadId("thread-codex-1".into()))]
    );
    assert!(claude_mock.calls.snapshot().is_empty());
}

#[tokio::test]
async fn send_turn_forwards_to_selected_provider() {
    let registry = ProviderRegistry::new();
    let codex_mock = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
    registry.set_codex(codex_mock.clone() as _).await;

    let provider = registry
        .get(ProviderKind::Codex)
        .await
        .expect("codex provider registered");

    provider
        .send_turn(SendTurnInput {
            thread_id: ThreadId("t".into()),
            text: "hello".into(),
            images: vec![],
            model_override: None,
            effort_override: None,
            permission_mode_override: None,
            client_nonce: None,
            display_text: None,
            skill_invocations: vec![],
            turn_checkpoint: None,
            dispatch_guard: None,
        })
        .await
        .unwrap();

    assert_eq!(
        codex_mock.calls.snapshot(),
        vec![MockCall::SendTurn(ThreadId("t".into()), "hello".into())]
    );
}

#[tokio::test]
async fn stop_session_forwards_to_provider() {
    let registry = ProviderRegistry::new();
    let claude_mock = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    registry.set_claude(claude_mock.clone() as _).await;

    let provider = registry
        .get(ProviderKind::Claude)
        .await
        .expect("claude provider registered");
    provider.stop_session(ThreadId("t".into())).await.unwrap();

    assert_eq!(
        claude_mock.calls.snapshot(),
        vec![MockCall::StopSession(ThreadId("t".into()))]
    );
}

#[tokio::test]
async fn respond_to_request_forwards_to_provider() {
    let registry = ProviderRegistry::new();
    let claude_mock = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    registry.set_claude(claude_mock.clone() as _).await;

    let provider = registry
        .get(ProviderKind::Claude)
        .await
        .expect("claude provider registered");
    provider
        .respond_to_request(
            ThreadId("t".into()),
            RequestId("req-1".into()),
            ApprovalDecision::Allow {
                updated_input: None,
                updated_permissions: None,
            },
        )
        .await
        .unwrap();

    assert_eq!(
        claude_mock.calls.snapshot(),
        vec![MockCall::RespondToRequest(
            ThreadId("t".into()),
            RequestId("req-1".into()),
        )]
    );
}

#[tokio::test]
async fn response_on_dead_nonresumable_session_persists_terminal_stale_event() {
    let app = tauri::test::mock_app();
    let handle = app.handle().clone();
    let db = DatabaseStore::new_in_memory();
    db.upsert_agent_chat_session(
        "thread-stale",
        "workspace-stale",
        Some("/tmp/codemux-test"),
        "claude",
    )
    .unwrap();
    app.manage(db);
    app.manage(test_observability(true));
    app.manage(AppStateStore::default());
    app.manage(ProviderRegistry::new());
    app.manage(AgentChatChannelRegistry::default());
    app.manage(SubagentTracker::default());
    app.manage(RunActivityTracker::default());

    let claude_mock = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    {
        let registry: State<'_, ProviderRegistry> = handle.state();
        registry.set_claude(claude_mock.clone() as _).await;
    }

    agent_chat_respond_to_request(
        handle.clone(),
        ProviderKind::Claude,
        ThreadId("thread-stale".into()),
        RequestId("req-stale".into()),
        ApprovalDecision::Allow {
            updated_input: Some(serde_json::json!({ "answers": {} })),
            updated_permissions: None,
        },
    )
    .await
    .expect("stale response is handled as a durable terminal outcome");

    assert!(
        claude_mock.calls.snapshot().is_empty(),
        "a dead callback must not spawn/resume a session or attempt a response"
    );
    let db: State<'_, DatabaseStore> = handle.state();
    let payloads = db.list_agent_chat_messages("thread-stale");
    assert_eq!(payloads.len(), 1);
    let event: ProviderRuntimeEvent = serde_json::from_str(&payloads[0]).unwrap();
    match event {
        ProviderRuntimeEvent::RequestResponseFailed {
            request_id,
            reason,
            message,
            ..
        } => {
            assert_eq!(request_id.0, "req-stale");
            assert_eq!(
                reason,
                codemux_lib::agent_provider::RequestResponseFailureReason::StaleProviderCallback
            );
            assert!(message.contains("expired"));
        }
        other => panic!("expected terminal request failure, got {other:?}"),
    }
}

#[tokio::test]
async fn registry_returns_none_when_provider_missing() {
    let registry = ProviderRegistry::new();
    assert!(registry.get(ProviderKind::Claude).await.is_none());
    assert!(registry.get(ProviderKind::Codex).await.is_none());
}

// ── Event bridge ──

#[test]
fn thread_id_for_event_extracts_bound_threads() {
    let delta = ProviderRuntimeEvent::ContentDelta {
        subagent_id: None,
        thread_id: ThreadId("th-1".into()),
        turn_id: TurnId("tn-1".into()),
        delta: codemux_lib::agent_provider::ContentDelta::Text { text: "hi".into() },
    };
    assert_eq!(thread_id_for_event(&delta), Some(ThreadId("th-1".into())));

    let warn = ProviderRuntimeEvent::RuntimeWarning {
        thread_id: None,
        message: "x".into(),
        original_payload: None,
    };
    assert_eq!(thread_id_for_event(&warn), None);

    let warn_scoped = ProviderRuntimeEvent::RuntimeWarning {
        thread_id: Some(ThreadId("th-2".into())),
        message: "y".into(),
        original_payload: None,
    };
    assert_eq!(
        thread_id_for_event(&warn_scoped),
        Some(ThreadId("th-2".into()))
    );
}

/// Build a MockRuntime app with the managed state `forward_event`
/// touches: an in-memory DatabaseStore (transcript persistence), the
/// per-thread channel registry (issue #75 routing), and the
/// AppStateStore (chat sessions publish their lifecycle into
/// `pane_statuses` so the sidebar shows working/needs-input/review).
fn mock_app_with_chat_state() -> tauri::App<tauri::test::MockRuntime> {
    let app = tauri::test::mock_app();
    app.manage(DatabaseStore::new_in_memory());
    app.manage(AgentChatChannelRegistry::default());
    app.manage(GrokUsageLedgerBridge::default());
    app.manage(SubagentTracker::default());
    app.manage(RunActivityTracker::default());
    app.manage(AppStateStore::default());
    app
}

#[tokio::test]
async fn usage_resume_manual_dispatch_rejects_overlap_and_preserves_a_new_limit() {
    use codemux_lib::agent_provider::AgentProvider;
    use codemux_lib::commands::usage_resume::agent_chat_resume_after_usage_limit;

    let app = mock_app_with_chat_state();
    app.manage(test_observability(true));
    let registry = ProviderRegistry::new();
    let provider = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    registry.set_claude(provider.clone() as _).await;
    app.manage(registry);
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    let thread = "usage-resume-overlap";
    let state = handle.state::<AppStateStore>();
    let workspace = state.snapshot().active_workspace_id.0;
    bind_chat_pane(&state, &workspace, thread);
    db.upsert_agent_chat_session(thread, &workspace, None, "claude")
        .unwrap();
    db.upsert_agent_chat_usage_resume(thread, "claude", Some(1_000))
        .unwrap();
    provider.start_session(start_input(thread)).await.unwrap();
    let (entered, release) = provider.hold_next_send();
    let resume = agent_chat_resume_after_usage_limit(
        handle.clone(),
        ProviderKind::Claude,
        ThreadId(thread.into()),
    );
    let concurrent = async {
        timeout(Duration::from_secs(2), entered.notified())
            .await
            .unwrap();
        let error = agent_chat_resume_after_usage_limit(
            handle.clone(),
            ProviderKind::Claude,
            ThreadId(thread.into()),
        )
        .await
        .unwrap_err();
        assert!(error.contains("already in progress"));
        let reset = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            + 60_000;
        forward_event(
            &handle,
            ProviderRuntimeEvent::UsageLimitReached {
                thread_id: ThreadId(thread.into()),
                provider: ProviderKind::Claude,
                resets_at_ms: Some(reset),
                auto_resume_at_ms: None,
                auto_resume_blocked_reason: None,
                window: None,
            },
        );
        release.notify_one();
        reset
    };
    let (result, reset) = tokio::join!(resume, concurrent);
    result.unwrap();
    let row = db
        .get_agent_chat_usage_resume(thread)
        .expect("new provider limit remains armed");
    assert_eq!(row.resume_at_ms, Some(reset + 45_000));
    assert_eq!(row.attempts, 0);
    assert_eq!(
        provider
            .calls
            .snapshot()
            .iter()
            .filter(|call| matches!(call, MockCall::SendTurn(..)))
            .count(),
        1
    );
}

fn usage_resume_cancel_reasons(
    captured: &std::sync::Mutex<Vec<AgentChatEventPayload>>,
) -> Vec<Option<codemux_lib::agent_provider::events::UsageResumeBlockedReason>> {
    captured
        .lock()
        .unwrap()
        .iter()
        .filter_map(|payload| match &payload.event {
            ProviderRuntimeEvent::UsageResumeCancelled { reason, .. } => Some(*reason),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn usage_resume_manual_dispatch_failure_reports_why_after_disarm() {
    use codemux_lib::agent_provider::events::UsageResumeBlockedReason;
    use codemux_lib::agent_provider::{AgentProvider, ProviderError};
    use codemux_lib::commands::usage_resume::agent_chat_resume_after_usage_limit;

    let app = mock_app_with_chat_state();
    app.manage(test_observability(true));
    let registry = ProviderRegistry::new();
    let provider = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    registry.set_claude(provider.clone() as _).await;
    app.manage(registry);
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    let thread = "usage-resume-manual-failure";
    db.upsert_agent_chat_session(thread, "ws", None, "claude")
        .unwrap();
    let channels: State<'_, AgentChatChannelRegistry> = handle.state();
    let (channel, captured) = capture_channel();
    channels.attach(thread, channel);
    db.upsert_agent_chat_usage_resume(thread, "claude", Some(1_000))
        .unwrap();
    provider.start_session(start_input(thread)).await.unwrap();
    provider.fail_next_send(ProviderError::RpcError {
        message: "provider unavailable".into(),
    });

    agent_chat_resume_after_usage_limit(
        handle.clone(),
        ProviderKind::Claude,
        ThreadId(thread.into()),
    )
    .await
    .unwrap_err();

    // The schedule was cleared before the dispatch, and clients learn why
    // nothing will happen next instead of being left on "cancelled".
    assert!(db.get_agent_chat_usage_resume(thread).is_none());
    assert_eq!(
        usage_resume_cancel_reasons(&captured),
        vec![
            Some(UsageResumeBlockedReason::Cancelled),
            Some(UsageResumeBlockedReason::DispatchFailed),
        ]
    );
}

#[tokio::test]
async fn usage_resume_manual_dispatch_failure_keeps_a_newer_limit() {
    use codemux_lib::agent_provider::events::UsageResumeBlockedReason;
    use codemux_lib::agent_provider::{AgentProvider, ProviderError};
    use codemux_lib::commands::usage_resume::agent_chat_resume_after_usage_limit;

    let app = mock_app_with_chat_state();
    app.manage(test_observability(true));
    let registry = ProviderRegistry::new();
    let provider = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    registry.set_claude(provider.clone() as _).await;
    app.manage(registry);
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    let thread = "usage-resume-failure-new-limit";
    let state = handle.state::<AppStateStore>();
    let workspace = state.snapshot().active_workspace_id.0;
    bind_chat_pane(&state, &workspace, thread);
    db.upsert_agent_chat_session(thread, &workspace, None, "claude")
        .unwrap();
    let channels: State<'_, AgentChatChannelRegistry> = handle.state();
    let (channel, captured) = capture_channel();
    channels.attach(thread, channel);
    db.upsert_agent_chat_usage_resume(thread, "claude", Some(1_000))
        .unwrap();
    provider.start_session(start_input(thread)).await.unwrap();
    let (entered, release) = provider.hold_next_send();
    provider.fail_next_send(ProviderError::RpcError {
        message: "provider unavailable".into(),
    });

    let resume = agent_chat_resume_after_usage_limit(
        handle.clone(),
        ProviderKind::Claude,
        ThreadId(thread.into()),
    );
    let newer_limit = async {
        timeout(Duration::from_secs(2), entered.notified())
            .await
            .unwrap();
        let reset = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            + 60_000;
        forward_event(
            &handle,
            ProviderRuntimeEvent::UsageLimitReached {
                thread_id: ThreadId(thread.into()),
                provider: ProviderKind::Claude,
                resets_at_ms: Some(reset),
                auto_resume_at_ms: None,
                auto_resume_blocked_reason: None,
                window: None,
            },
        );
        release.notify_one();
        reset
    };
    let (result, reset) = tokio::join!(resume, newer_limit);
    result.unwrap_err();

    // The limit reported mid-dispatch stays armed, and no failure report
    // follows it to overwrite that schedule on any client.
    let row = db
        .get_agent_chat_usage_resume(thread)
        .expect("newer limit remains armed");
    assert_eq!(row.resume_at_ms, Some(reset + 45_000));
    assert_eq!(
        usage_resume_cancel_reasons(&captured),
        vec![Some(UsageResumeBlockedReason::Cancelled)]
    );
    assert!(captured.lock().unwrap().iter().any(|payload| matches!(
        payload.event,
        ProviderRuntimeEvent::UsageLimitReached {
            auto_resume_at_ms: Some(at),
            ..
        } if at == reset + 45_000
    )));
}

#[tokio::test]
async fn usage_resume_stop_commands_disarm_schedule_and_notify_clients() {
    use codemux_lib::commands::agent_chat::{agent_chat_interrupt_turn, agent_chat_stop_session};

    let app = mock_app_with_chat_state();
    app.manage(test_observability(true));
    let registry = ProviderRegistry::new();
    let provider = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    registry.set_claude(provider.clone() as _).await;
    app.manage(registry);
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    let thread = "usage-resume-stop";
    db.upsert_agent_chat_session(thread, "ws", None, "claude")
        .unwrap();
    let channels: State<'_, AgentChatChannelRegistry> = handle.state();
    let (channel, captured) = capture_channel();
    channels.attach(thread, channel);

    db.upsert_agent_chat_usage_resume(thread, "claude", Some(1_000))
        .unwrap();
    agent_chat_interrupt_turn(
        handle.clone(),
        ProviderKind::Claude,
        ThreadId(thread.into()),
        None,
    )
    .await
    .unwrap();
    assert!(db.get_agent_chat_usage_resume(thread).is_none());
    db.upsert_agent_chat_usage_resume(thread, "claude", Some(2_000))
        .unwrap();
    agent_chat_stop_session(
        handle.clone(),
        ProviderKind::Claude,
        ThreadId(thread.into()),
    )
    .await
    .unwrap();
    assert!(db.get_agent_chat_usage_resume(thread).is_none());
    assert_eq!(
        captured
            .lock()
            .unwrap()
            .iter()
            .filter(|payload| matches!(
                payload.event,
                ProviderRuntimeEvent::UsageResumeCancelled { .. }
            ))
            .count(),
        2
    );
    assert!(provider
        .calls
        .snapshot()
        .iter()
        .all(|call| !matches!(call, MockCall::SendTurn(..))));
}

#[test]
fn event_bridge_persists_exact_grok_usage_once_per_turn() {
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    db.upsert_agent_chat_session("thread-grok-usage", "workspace-grok", Some("/repo"), "grok")
        .unwrap();

    let usage = || ProviderRuntimeEvent::UsageRecorded {
        thread_id: ThreadId("thread-grok-usage".into()),
        provider: ProviderKind::Grok,
        model: Some("grok-future".into()),
        subagent: false,
        input_tokens: 100,
        output_tokens: 10,
        cache_read_tokens: 20,
        cache_write_tokens: 5,
        reasoning_tokens: 3,
        cost_usd: Some(0.25),
        cost_source: Some(CostSource::Provider),
        cache_write_ttl: None,
    };
    let completed = || ProviderRuntimeEvent::TurnCompleted {
        thread_id: ThreadId("thread-grok-usage".into()),
        turn_id: TurnId("turn-usage-1".into()),
        status: TurnStatus::Success,
        usage: None,
    };

    forward_event(&handle, usage());
    assert!(db.usage_rows_since(0).unwrap().is_empty());
    forward_event(&handle, completed());
    // Replaying the same terminal pair upserts `thread + turn`; it does not
    // charge the same provider turn twice.
    forward_event(&handle, usage());
    forward_event(&handle, completed());

    let rows = db.usage_rows_since(0).unwrap();
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!(row.provider, "grok");
    assert_eq!(row.source, "live");
    assert_eq!(row.workspace_id.as_deref(), Some("workspace-grok"));
    assert_eq!(row.total_tokens(), 135);
    assert_eq!(row.reasoning_tokens, 3);
    assert_eq!(row.cost_usd, Some(0.25));
    assert_eq!(row.cost_source.as_deref(), Some("provider"));
}

/// Real `tauri::ipc::Channel` whose handler decodes and captures every
/// payload, mirroring what the frontend's `useAgentChatEvents` channel
/// receives.
fn capture_channel() -> (
    Channel<AgentChatEventPayload>,
    Arc<std::sync::Mutex<Vec<AgentChatEventPayload>>>,
) {
    let captured: Arc<std::sync::Mutex<Vec<AgentChatEventPayload>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured_handler = captured.clone();
    let channel = Channel::new(move |body| {
        let payload = body
            .deserialize::<AgentChatEventPayload>()
            .expect("decode AgentChatEventPayload");
        captured_handler.lock().unwrap().push(payload);
        Ok(())
    });
    (channel, captured)
}

fn text_delta(thread: &str, text: &str) -> ProviderRuntimeEvent {
    ProviderRuntimeEvent::ContentDelta {
        subagent_id: None,
        thread_id: ThreadId(thread.into()),
        turn_id: TurnId("turn-1".into()),
        delta: codemux_lib::agent_provider::ContentDelta::Text { text: text.into() },
    }
}

#[tokio::test]
async fn event_bridge_routes_thread_events_to_attached_channel() {
    // Thread-scoped events must arrive over the per-thread Channel —
    // and must NOT be broadcast on the global agent_chat_event bus.
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();

    // Bus spy: any thread-scoped event landing here is a regression.
    let bus_hits = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let bus_hits_clone = bus_hits.clone();
    handle.listen(AGENT_CHAT_EVENT, move |event| {
        bus_hits_clone
            .lock()
            .unwrap()
            .push(event.payload().to_string());
    });

    let registry: State<'_, AgentChatChannelRegistry> = handle.state();
    let (channel, captured) = capture_channel();
    registry.attach("thread-bridge", channel);

    let event = ProviderRuntimeEvent::ItemCompleted {
        subagent_id: None,
        thread_id: ThreadId("thread-bridge".into()),
        turn_id: TurnId("turn-1".into()),
        item: CompletedItem::AssistantText {
            text: "hello".into(),
        },
    };
    forward_event(&handle, event);

    // Channel delivery is synchronous in the mock runtime (the closure
    // runs inline inside send), so the capture is observable now.
    let received = captured.lock().unwrap();
    assert_eq!(received.len(), 1, "exactly one event over the channel");
    assert_eq!(received[0].thread_id.0, "thread-bridge");
    match &received[0].event {
        ProviderRuntimeEvent::ItemCompleted { thread_id, .. } => {
            assert_eq!(thread_id.0, "thread-bridge");
        }
        other => panic!("unexpected event variant: {other:?}"),
    }
    drop(received);

    // Give the (async) event bus a moment, then assert silence.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        bus_hits.lock().unwrap().is_empty(),
        "thread-scoped events must not ride the global event bus"
    );
}

#[tokio::test]
async fn event_bridge_isolates_threads_and_preserves_order() {
    // Two panes attached to two threads: each receives only its own
    // thread's token stream, in emission order.
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();

    let registry: State<'_, AgentChatChannelRegistry> = handle.state();
    let (channel_a, captured_a) = capture_channel();
    let (channel_b, captured_b) = capture_channel();
    registry.attach("thread-a", channel_a);
    registry.attach("thread-b", channel_b);

    for i in 0..50 {
        forward_event(&handle, text_delta("thread-a", &format!("a{i}")));
        forward_event(&handle, text_delta("thread-b", &format!("b{i}")));
    }

    let a = captured_a.lock().unwrap();
    let b = captured_b.lock().unwrap();
    assert_eq!(a.len(), 50, "pane A sees exactly its own 50 deltas");
    assert_eq!(b.len(), 50, "pane B sees exactly its own 50 deltas");
    for (i, payload) in a.iter().enumerate() {
        assert_eq!(payload.thread_id.0, "thread-a", "no cross-thread leakage");
        match &payload.event {
            ProviderRuntimeEvent::ContentDelta { delta, .. } => match delta {
                codemux_lib::agent_provider::ContentDelta::Text { text } => {
                    assert_eq!(text, &format!("a{i}"), "ordering preserved");
                }
                other => panic!("unexpected delta: {other:?}"),
            },
            other => panic!("unexpected event: {other:?}"),
        }
    }
    for payload in b.iter() {
        assert_eq!(payload.thread_id.0, "thread-b", "no cross-thread leakage");
    }
}

#[tokio::test]
async fn event_bridge_persists_transcript_even_without_channel() {
    // The replay-semantics split: transcript events are persisted to
    // the DB regardless of whether a pane is attached, so a
    // late-attaching pane can hydrate the full transcript and the
    // channel only ever needs to carry live events.
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();

    // append_agent_chat_message silently drops rows whose parent
    // session is missing (FK), so seed the session row the way
    // agent_chat_start_session does.
    {
        let db: State<'_, DatabaseStore> = handle.state();
        db.upsert_agent_chat_session("thread-unattached", "ws-1", None, "claude")
            .expect("seed session row");
    }

    let event = ProviderRuntimeEvent::ItemCompleted {
        subagent_id: None,
        thread_id: ThreadId("thread-unattached".into()),
        turn_id: TurnId("turn-1".into()),
        item: CompletedItem::AssistantText {
            text: "persisted while nobody watched".into(),
        },
    };
    // No channel attached — must not panic, must still persist.
    forward_event(&handle, event);

    let db: State<'_, DatabaseStore> = handle.state();
    let messages = db.list_agent_chat_messages("thread-unattached");
    assert_eq!(messages.len(), 1, "transcript persisted without subscriber");
    assert!(messages[0].contains("persisted while nobody watched"));
}

#[tokio::test]
async fn event_bridge_emits_threadless_warnings_on_event_bus() {
    // Global RuntimeWarnings have no thread to route by; they keep the
    // low-frequency global event bus.
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();

    let (tx, rx) = tokio::sync::oneshot::channel::<AgentChatEventPayload>();
    let tx = Arc::new(std::sync::Mutex::new(Some(tx)));
    handle.listen(AGENT_CHAT_EVENT, move |event| {
        let payload: AgentChatEventPayload =
            serde_json::from_str(event.payload()).expect("valid payload JSON");
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(payload);
        }
    });

    forward_event(
        &handle,
        ProviderRuntimeEvent::RuntimeWarning {
            thread_id: None,
            message: "global warning".into(),
            original_payload: None,
        },
    );

    let payload = timeout(Duration::from_secs(2), rx)
        .await
        .expect("bus listener should fire within 2s")
        .expect("one-shot sender should send before dropping");
    assert_eq!(payload.thread_id.0, "", "thread-less payload has empty id");
    match payload.event {
        ProviderRuntimeEvent::RuntimeWarning { message, .. } => {
            assert_eq!(message, "global warning");
        }
        other => panic!("unexpected event variant: {other:?}"),
    }
}

/// Bind a chat pane to `thread` inside `state` and return its pane id.
/// The pane must carry a thread id for the status walker to resolve it.
fn bind_chat_pane(state: &AppStateStore, workspace_id: &str, thread: &str) -> String {
    let pane = state
        .create_agent_chat_pane(workspace_id, None, None, None, None)
        .expect("create_agent_chat_pane");
    state.set_agent_chat_thread_id(&pane.0, Some(thread.into()));
    pane.0
}

#[tokio::test]
async fn forward_event_publishes_status_into_pane_statuses() {
    // A chat session's lifecycle must land in the shared pane_statuses
    // store so the sidebar renders working/needs-input/review for chat
    // workspaces, exactly like terminal agents.
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();
    let state: State<'_, AppStateStore> = handle.state();

    // Put the chat pane in a NON-active workspace so a completed turn
    // resolves to Review (the active-workspace path downgrades to Idle,
    // covered separately below).
    let bg_ws = state
        .create_workspace_with_layout(
            std::path::PathBuf::from("/tmp/codemux-chat-status-bg"),
            codemux_lib::state::WorkspacePresetLayout::Single,
        )
        .0;
    let pane = bind_chat_pane(&state, &bg_ws, "thread-status");
    // Foreground a different workspace so `bg_ws` is not active.
    let fg_ws = state
        .create_workspace_with_layout(
            std::path::PathBuf::from("/tmp/codemux-chat-status-fg"),
            codemux_lib::state::WorkspacePresetLayout::Single,
        )
        .0;
    state.activate_workspace(&fg_ws);

    let status_of = |pane: &str| state.snapshot().pane_statuses.get(pane).cloned();

    // Streaming deltas → Working.
    forward_event(&handle, text_delta("thread-status", "hello"));
    assert_eq!(
        status_of(&pane),
        Some(codemux_lib::state::PaneStatus::Working)
    );

    // A pending approval → Permission.
    forward_event(
        &handle,
        ProviderRuntimeEvent::RequestOpened {
            thread_id: ThreadId("thread-status".into()),
            turn_id: TurnId("turn-1".into()),
            request_id: RequestId("req-1".into()),
            request_kind: "tool".into(),
            payload: serde_json::json!({}),
            tool_use_id: None,
            subagent_id: None,
        },
    );
    assert_eq!(
        status_of(&pane),
        Some(codemux_lib::state::PaneStatus::Permission)
    );

    // Turn finishes while the workspace is NOT active → Review.
    forward_event(
        &handle,
        ProviderRuntimeEvent::TurnCompleted {
            thread_id: ThreadId("thread-status".into()),
            turn_id: TurnId("turn-1".into()),
            status: codemux_lib::agent_provider::TurnStatus::Success,
            usage: None,
        },
    );
    assert_eq!(
        status_of(&pane),
        Some(codemux_lib::state::PaneStatus::Review)
    );

    // Session closes → entry cleared.
    forward_event(
        &handle,
        ProviderRuntimeEvent::SessionStateChanged {
            thread_id: ThreadId("thread-status".into()),
            status: codemux_lib::agent_provider::SessionStatus::Closed,
        },
    );
    assert_eq!(
        status_of(&pane),
        None,
        "closed session clears the indicator"
    );
}

#[tokio::test]
async fn forward_event_downgrades_review_to_idle_in_active_workspace() {
    // Parity with the terminal path: a turn that finishes in the
    // workspace the user is already looking at clears to Idle instead of
    // nagging with a review dot.
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();
    let state: State<'_, AppStateStore> = handle.state();

    let active_ws = state.snapshot().active_workspace_id.0;
    let pane = bind_chat_pane(&state, &active_ws, "thread-focused");
    // create_agent_chat_pane keeps its workspace active; assert that.
    assert!(state.is_thread_pane_in_active_workspace("thread-focused"));

    forward_event(&handle, text_delta("thread-focused", "hi"));
    assert_eq!(
        state.snapshot().pane_statuses.get(&pane).cloned(),
        Some(codemux_lib::state::PaneStatus::Working)
    );

    forward_event(
        &handle,
        ProviderRuntimeEvent::TurnCompleted {
            thread_id: ThreadId("thread-focused".into()),
            turn_id: TurnId("turn-1".into()),
            status: codemux_lib::agent_provider::TurnStatus::Success,
            usage: None,
        },
    );
    assert_eq!(
        state.snapshot().pane_statuses.get(&pane).cloned(),
        None,
        "completed turn in the active workspace clears instead of Review"
    );
}

#[tokio::test]
async fn forward_event_ignores_status_for_unbound_threads() {
    // An event for a thread with no resolvable chat pane must not create
    // a spurious pane_statuses entry (and must not panic).
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();
    let state: State<'_, AppStateStore> = handle.state();

    forward_event(&handle, text_delta("no-such-thread", "hi"));
    assert!(
        state.snapshot().pane_statuses.is_empty(),
        "unbound thread must not seed a status entry"
    );
}

#[tokio::test]
async fn full_bridge_pipeline_streams_provider_events_per_thread() {
    // End-to-end through the real pipeline: provider broadcast →
    // spawn_event_bridge task → forward_event → per-thread Channel.
    // This is the same path a live Claude/Codex session takes, with
    // only the provider mocked.
    let app = mock_app_with_chat_state();
    app.manage(ProviderRegistry::new());
    let handle = app.handle().clone();

    let registry: State<'_, ProviderRegistry> = handle.state();
    let provider = Arc::new(MockAgentProvider::new(ProviderKind::Claude));
    registry.set_claude(provider.clone() as _).await;

    codemux_lib::commands::agent_chat::spawn_event_bridge(handle.clone()).await;

    let channels: State<'_, AgentChatChannelRegistry> = handle.state();
    let (channel_a, captured_a) = capture_channel();
    let (channel_b, captured_b) = capture_channel();
    channels.attach("pipe-a", channel_a);
    channels.attach("pipe-b", channel_b);

    // Interleave token streams for two threads plus a completion.
    for i in 0..20 {
        provider.emit(text_delta("pipe-a", &format!("tok-a{i}")));
        provider.emit(text_delta("pipe-b", &format!("tok-b{i}")));
    }
    provider.emit(ProviderRuntimeEvent::ItemCompleted {
        subagent_id: None,
        thread_id: ThreadId("pipe-a".into()),
        turn_id: TurnId("turn-1".into()),
        item: CompletedItem::AssistantText {
            text: "done".into(),
        },
    });

    // The bridge task consumes the broadcast asynchronously — poll
    // until everything has flowed through (bounded by a timeout).
    timeout(Duration::from_secs(5), async {
        loop {
            if captured_a.lock().unwrap().len() == 21 && captured_b.lock().unwrap().len() == 20 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("bridge should deliver all events within 5s");

    let a = captured_a.lock().unwrap();
    assert!(a.iter().all(|p| p.thread_id.0 == "pipe-a"));
    // Token ordering survives the async hop.
    for (i, payload) in a.iter().take(20).enumerate() {
        match &payload.event {
            ProviderRuntimeEvent::ContentDelta { delta, .. } => match delta {
                codemux_lib::agent_provider::ContentDelta::Text { text } => {
                    assert_eq!(text, &format!("tok-a{i}"));
                }
                other => panic!("unexpected delta: {other:?}"),
            },
            other => panic!("unexpected event: {other:?}"),
        }
    }
    match &a[20].event {
        ProviderRuntimeEvent::ItemCompleted { .. } => {}
        other => panic!("expected trailing ItemCompleted, got {other:?}"),
    }
    let b = captured_b.lock().unwrap();
    assert!(b.iter().all(|p| p.thread_id.0 == "pipe-b"));
}

// Fast tier changes must persist only after acceptance, except that a missing
// live session defers application to the next auto-resume.
#[tokio::test]
async fn fast_mode_persists_accepted_changes_and_missing_sessions_only() {
    use codemux_lib::agent_provider::ProviderError;
    use codemux_lib::commands::agent_chat::agent_chat_set_fast_mode;
    use codemux_lib::database::AgentChatSessionConfig;

    for kind in [ProviderKind::Codex, ProviderKind::Cursor] {
        for initial_fast in [false, true] {
            for outcome in ["accepted", "rejected", "missing"] {
                let app = mock_app_with_chat_state();
                app.manage(test_observability(true));
                let provider = Arc::new(MockAgentProvider::new(kind));
                let registry = ProviderRegistry::new();
                match kind {
                    ProviderKind::Codex => registry.set_codex(provider.clone()).await,
                    ProviderKind::Cursor => registry.set_cursor(provider.clone()).await,
                    _ => unreachable!(),
                }
                app.manage(registry);
                let handle = app.handle().clone();
                let thread = ThreadId("fast-tier-test".into());
                let db: State<'_, DatabaseStore> = handle.state();
                db.upsert_agent_chat_session(&thread.0, "ws", None, "codex")
                    .unwrap();
                db.update_agent_chat_session_config(
                    &thread.0,
                    &AgentChatSessionConfig {
                        fast_mode: Some(initial_fast),
                        ..AgentChatSessionConfig::default()
                    },
                )
                .unwrap();
                match outcome {
                    "rejected" => provider.fail_next_fast_mode(ProviderError::RpcError {
                        message: "tier unavailable".into(),
                    }),
                    "missing" => provider.fail_next_fast_mode(ProviderError::SessionNotFound {
                        thread_id: thread.clone(),
                    }),
                    _ => {}
                }

                let result =
                    agent_chat_set_fast_mode(handle.clone(), kind, thread.clone(), !initial_fast)
                        .await;
                assert_eq!(
                    result.is_err(),
                    outcome == "rejected",
                    "{kind:?}: {outcome}"
                );
                assert_eq!(
                    db.get_agent_chat_session(&thread.0).unwrap().fast_mode,
                    if outcome == "rejected" {
                        initial_fast
                    } else {
                        !initial_fast
                    },
                    "{kind:?}: {outcome}",
                );
                assert_eq!(
                    provider.calls.snapshot(),
                    vec![MockCall::SetFastMode(thread, !initial_fast),]
                );
            }
        }
    }
}

#[tokio::test]
async fn fast_mode_can_clear_stale_choices_for_an_unsupported_provider() {
    use codemux_lib::agent_provider::opencode::{
        OpenCodeAgentProvider, OpenCodeProviderConfig, OpenCodeServerManager,
    };
    use codemux_lib::commands::agent_chat::agent_chat_set_fast_mode;
    use codemux_lib::database::AgentChatSessionConfig;

    let app = mock_app_with_chat_state();
    app.manage(test_observability(true));
    let registry = ProviderRegistry::new();
    registry
        .set_opencode(Arc::new(OpenCodeAgentProvider::new(
            Arc::new(OpenCodeServerManager::new()),
            OpenCodeProviderConfig::default(),
        )))
        .await;
    app.manage(registry);
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    let thread = ThreadId("stale-fast-tier".into());
    db.upsert_agent_chat_session(&thread.0, "ws", None, "opencode")
        .unwrap();
    db.update_agent_chat_session_config(
        &thread.0,
        &AgentChatSessionConfig {
            fast_mode: Some(true),
            ..AgentChatSessionConfig::default()
        },
    )
    .unwrap();

    agent_chat_set_fast_mode(
        handle.clone(),
        ProviderKind::OpenCode,
        thread.clone(),
        false,
    )
    .await
    .unwrap();
    assert!(!db.get_agent_chat_session(&thread.0).unwrap().fast_mode);
    assert!(
        agent_chat_set_fast_mode(handle.clone(), ProviderKind::OpenCode, thread.clone(), true)
            .await
            .is_err()
    );
    assert!(!db.get_agent_chat_session(&thread.0).unwrap().fast_mode);
}

// ── Backend auto-resume after a restart ──
//
// The bug: after the app is closed and reopened, the provider's live
// session map is empty (no startup rehydration) but the persisted
// `agent_chat_sessions` row survives. Every turn on the reopened pane
// used to hit `session_not_found`. `ensure_live_session` must transparently
// rebuild the session from that row — reusing the SAME thread_id, resuming
// from the persisted `sdk_session_id`, with the persisted model — so the
// turn goes through.
//
// Drives the REAL `ClaudeAgentProvider` against the `fake_claude_sidecar`
// (script-driven, no SDK / Anthropic account) so we can assert on exactly
// what `start-session` the auto-resume sent.

mod auto_resume {
    use std::path::PathBuf;
    use std::sync::Arc;

    use codemux_lib::agent_provider::claude::{ClaudeAgentProvider, ClaudeProviderConfig};
    use codemux_lib::agent_provider::{AgentProvider, ProviderKind, SendTurnInput, ThreadId};
    use codemux_lib::commands::agent_chat::{ensure_live_session, ProviderRegistry};
    use codemux_lib::database::{AgentChatSessionConfig, DatabaseStore};
    use codemux_lib::state::AppStateStore;
    use serde_json::Value;
    use tauri::Manager;

    fn fake_sidecar() -> PathBuf {
        PathBuf::from(env!("CARGO_BIN_EXE_fake_claude_sidecar"))
    }

    /// Minimal POSIX shell escaper, mirroring the local module in
    /// `claude_adapter.rs` (which is a test-local module, not a crate).
    mod shell_escape {
        pub fn escape<S: AsRef<str>>(s: S) -> String {
            let s = s.as_ref();
            if s.is_empty() {
                return "''".into();
            }
            if s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-/=".contains(c))
            {
                return s.to_string();
            }
            let mut out = String::from("'");
            for c in s.chars() {
                if c == '\'' {
                    out.push_str("'\\''");
                } else {
                    out.push(c);
                }
            }
            out.push('\'');
            out
        }
    }

    /// Bash wrapper that exports `FAKE_CLAUDE_SIDECAR_CAPTURE=<path>` then
    /// `exec`s the fake sidecar, so the sidecar records every received
    /// `start-session`'s params to `capture` for later assertion. Mirrors
    /// `claude_adapter.rs::wrapper_with_env`. Written into `dir` (a
    /// caller-owned tempdir that must outlive the spawned session).
    fn capture_wrapper(dir: &std::path::Path, capture: &std::path::Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("wrap.sh");
        let body = format!(
            "#!/usr/bin/env bash\nset -e\nexport FAKE_CLAUDE_SIDECAR_CAPTURE={}\nexec {} \"$@\"\n",
            shell_escape::escape(capture.to_string_lossy()),
            shell_escape::escape(fake_sidecar().to_string_lossy()),
        );
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    async fn claude_provider_with_capture(wrapper: PathBuf) -> Arc<ClaudeAgentProvider> {
        Arc::new(
            ClaudeAgentProvider::new(ClaudeProviderConfig {
                sidecar_binary: Some(wrapper),
                claude_binary: Some(PathBuf::from("/usr/bin/claude")),
                event_channel_capacity: 1024,
                mcp_registry: None,
                host_mcp_server: None,
            })
            .await
            .expect("provider"),
        )
    }

    fn read_capture(path: &std::path::Path) -> Vec<Value> {
        let raw = std::fs::read_to_string(path).unwrap_or_default();
        raw.lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str::<Value>(l).expect("valid capture json"))
            .collect()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn send_after_dead_session_auto_resumes_with_persisted_config() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let capture = tmp.path().join("start-session-capture.jsonl");
        let cwd = tmp.path().join("workdir");
        std::fs::create_dir_all(&cwd).unwrap();
        let wrapper = capture_wrapper(tmp.path(), &capture);

        // The Claude resume preflight probes `$CLAUDE_CONFIG_DIR/projects`
        // for the session's on-disk JSONL and drops the cursor only when it
        // is DEFINITIVELY gone. Point the config at a temp dir whose file
        // EXISTS so the cursor is treated as resumable (the on-disk-present
        // case this test models); without this the preflight would see the
        // real machine's `~/.claude` and drop a fake session id.
        let config_dir = tmp.path().join("claude-config");
        let proj = config_dir.join("projects").join("-workdir");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(proj.join("sdk-uuid-123.jsonl"), b"{}").unwrap();
        std::env::set_var("CLAUDE_CONFIG_DIR", &config_dir);

        // Managed state the command path touches. A fresh provider whose
        // session map is EMPTY models the post-restart process.
        let app = tauri::test::mock_app();
        app.manage(DatabaseStore::new_in_memory());
        app.manage(AppStateStore::default());
        app.manage(ProviderRegistry::new());
        let handle = app.handle().clone();

        let provider = claude_provider_with_capture(wrapper).await;
        {
            let registry: tauri::State<'_, ProviderRegistry> = handle.state();
            registry
                .set_claude(provider.clone() as Arc<dyn AgentProvider>)
                .await;
        }

        // Seed the persisted row exactly as it would survive a restart:
        // a live sdk_session_id + a chosen model, but NO live session.
        let thread = ThreadId("chat-pane-448-1783369893274".into());
        {
            let db: tauri::State<'_, DatabaseStore> = handle.state();
            db.upsert_agent_chat_session(&thread.0, "ws-1", Some(&cwd.to_string_lossy()), "claude")
                .unwrap();
            db.set_agent_chat_sdk_session_id(&thread.0, "sdk-uuid-123")
                .unwrap();
            db.update_agent_chat_session_config(
                &thread.0,
                &AgentChatSessionConfig {
                    model: AgentChatSessionConfig::set("claude-opus-4-8"),
                    fast_mode: Some(true),
                    ..AgentChatSessionConfig::default()
                },
            )
            .unwrap();
        }

        // Precondition: the map is empty (the restart bug's starting point).
        assert!(
            !provider.has_session(&thread).await,
            "no live session should exist before auto-resume"
        );

        // The choke point: rebuild the dead session from the DB row.
        ensure_live_session(&handle, ProviderKind::Claude, &thread)
            .await
            .expect("auto-resume should succeed");

        // The session is live again under the SAME thread_id.
        assert!(
            provider.has_session(&thread).await,
            "auto-resume must rebind a live session to the same thread_id"
        );

        // The fake sidecar received a start-session carrying the persisted
        // resume cursor and model.
        let captured = read_capture(&capture);
        assert_eq!(captured.len(), 1, "exactly one start-session was sent");
        let params = &captured[0]["params"];
        assert_eq!(
            params["fastMode"], false,
            "disabled Claude Fast must not be restored"
        );
        assert_eq!(
            params["threadId"].as_str(),
            Some(thread.0.as_str()),
            "resumed session reuses the same thread_id"
        );
        assert_eq!(
            params["resume"].as_str(),
            Some("sdk-uuid-123"),
            "resume cursor threaded through from the persisted sdk_session_id"
        );
        assert_eq!(
            params["model"].as_str(),
            Some("claude-opus-4-8"),
            "persisted model threaded through to the SDK start-session"
        );

        // And a turn now goes through instead of session_not_found.
        provider
            .send_turn(SendTurnInput {
                thread_id: thread.clone(),
                text: "still here after restart?".into(),
                images: vec![],
                model_override: None,
                effort_override: None,
                permission_mode_override: None,
                client_nonce: None,
                display_text: None,
                skill_invocations: vec![],
                turn_checkpoint: None,
                dispatch_guard: None,
            })
            .await
            .expect("send_turn succeeds on the resumed session");
    }

    // Regression: a row whose `permission_mode` is NULL (created before the
    // column existed) must NOT rebuild the live session in `default` mode.
    // The frontend shows "Full access" (bypassPermissions) for such rows, so
    // `ensure_live_session` substitutes the Claude provider default —
    // otherwise the SDK prompts for every Edit/Bash while the UI says Full
    // access. It also heals the row so the value persists.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn null_permission_mode_rebuilds_with_provider_default_and_heals_row() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let capture = tmp.path().join("start-session-capture.jsonl");
        let cwd = tmp.path().join("workdir");
        std::fs::create_dir_all(&cwd).unwrap();
        let wrapper = capture_wrapper(tmp.path(), &capture);

        let app = tauri::test::mock_app();
        app.manage(DatabaseStore::new_in_memory());
        app.manage(AppStateStore::default());
        app.manage(ProviderRegistry::new());
        let handle = app.handle().clone();

        let provider = claude_provider_with_capture(wrapper).await;
        {
            let registry: tauri::State<'_, ProviderRegistry> = handle.state();
            registry
                .set_claude(provider.clone() as Arc<dyn AgentProvider>)
                .await;
        }

        // Seed a legacy row: upsert never writes permission_mode, so it is
        // NULL — the pre-column shape.
        let thread = ThreadId("chat-pane-legacy-null-pm".into());
        {
            let db: tauri::State<'_, DatabaseStore> = handle.state();
            db.upsert_agent_chat_session(&thread.0, "ws-1", Some(&cwd.to_string_lossy()), "claude")
                .unwrap();
            assert_eq!(
                db.get_agent_chat_session(&thread.0)
                    .unwrap()
                    .permission_mode,
                None,
                "precondition: the row starts with a NULL permission_mode"
            );
        }

        ensure_live_session(&handle, ProviderKind::Claude, &thread)
            .await
            .expect("auto-resume should succeed");

        // The start-session carried the Claude provider default rather than
        // launching in `default` mode.
        let captured = read_capture(&capture);
        assert_eq!(captured.len(), 1, "exactly one start-session was sent");
        let params = &captured[0]["params"];
        assert_eq!(
            params["permissionMode"].as_str(),
            Some("bypassPermissions"),
            "NULL permission_mode must resolve to the Claude provider default"
        );

        // And the row was healed so future rebuilds + the frontend seed agree.
        let db: tauri::State<'_, DatabaseStore> = handle.state();
        assert_eq!(
            db.get_agent_chat_session(&thread.0)
                .unwrap()
                .permission_mode
                .as_deref(),
            Some("bypassPermissions"),
            "the NULL row must be healed to the resolved default"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ensure_live_session_is_a_noop_when_session_already_live() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let capture = tmp.path().join("capture.jsonl");
        let cwd = tmp.path().join("workdir");
        std::fs::create_dir_all(&cwd).unwrap();
        let wrapper = capture_wrapper(tmp.path(), &capture);

        let app = tauri::test::mock_app();
        app.manage(DatabaseStore::new_in_memory());
        app.manage(AppStateStore::default());
        app.manage(ProviderRegistry::new());
        let handle = app.handle().clone();

        let provider = claude_provider_with_capture(wrapper).await;
        {
            let registry: tauri::State<'_, ProviderRegistry> = handle.state();
            registry
                .set_claude(provider.clone() as Arc<dyn AgentProvider>)
                .await;
        }

        let thread = ThreadId("thread-live".into());
        {
            let db: tauri::State<'_, DatabaseStore> = handle.state();
            db.upsert_agent_chat_session(&thread.0, "ws-1", Some(&cwd.to_string_lossy()), "claude")
                .unwrap();
        }

        // Start a real session so the map has an entry.
        provider
            .start_session(codemux_lib::agent_provider::StartSessionInput {
                thread_id: thread.clone(),
                cwd: cwd.clone(),
                model: None,
                resume_cursor: None,
                fresh_session: false,
                permission_mode: None,
                effort: None,
                context_window: None,
                fast_mode: false,
                service_tier: None,
                additional_directories: vec![],
                recorded_usage_baseline: None,
                env: None,
                workspace_id: None,
                remote: None,
                extra: Value::Null,
            })
            .await
            .expect("start ok");
        let captures_after_start = read_capture(&capture).len();

        // ensure_live_session must NOT start a second session.
        ensure_live_session(&handle, ProviderKind::Claude, &thread)
            .await
            .expect("no-op ok");
        assert_eq!(
            read_capture(&capture).len(),
            captures_after_start,
            "a live session must not be restarted by ensure_live_session"
        );
    }
}

// ── Run checkpoints (issue #80) ──
//
// End-to-end backend round trip through the same blocking helpers the
// Tauri commands and the start-session background task call: a REAL
// temp git repo + an in-memory DatabaseStore. Create a checkpoint,
// simulate an agent trashing the workspace (edits, deletions, new
// files, a commit), restore, and verify the pre-run state is back.

mod run_checkpoints {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use codemux_lib::commands::agent_chat::{
        create_run_checkpoint_blocking, restore_run_checkpoint_blocking,
    };
    use codemux_lib::database::DatabaseStore;

    fn git(repo: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("git runs");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim_end().to_string()
    }

    fn setup_repo() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::TempDir::new().expect("temp dir");
        let path = dir.path().to_path_buf();
        git(&path, &["init", "-b", "main"]);
        git(&path, &["config", "user.name", "Test"]);
        git(&path, &["config", "user.email", "t@t.t"]);
        std::fs::write(path.join("code.txt"), "original").unwrap();
        git(&path, &["add", "."]);
        git(&path, &["commit", "-m", "base"]);
        (dir, path)
    }

    fn session_db(thread_id: &str, repo: &Path) -> DatabaseStore {
        let db = DatabaseStore::new_in_memory();
        // The checkpoint row FKs onto the session row, mirroring the
        // production ordering (session persisted before the
        // checkpoint task runs).
        db.upsert_agent_chat_session(thread_id, "ws-1", Some(&repo.to_string_lossy()), "claude")
            .expect("session row");
        db
    }

    #[test]
    fn checkpoint_round_trip_restores_pre_run_state() {
        let (_dir, repo) = setup_repo();
        let db = session_db("thread-cp", &repo);

        // Pre-run dirty state: unstaged edit + untracked file.
        std::fs::write(repo.join("code.txt"), "user-edit").unwrap();
        std::fs::write(repo.join("scratch.txt"), "user-notes").unwrap();

        let record = create_run_checkpoint_blocking(&db, &repo, "thread-cp", "ws-1")
            .expect("create ok")
            .expect("repo is snapshottable");
        assert_eq!(record.thread_id, "thread-cp");
        assert_eq!(record.workspace_id, "ws-1");
        assert!(!record.created_at.is_empty(), "created_at re-read from DB");
        assert_eq!(record.branch.as_deref(), Some("main"));
        // Recorded in the DB and anchored in the repo.
        let stored = db
            .get_agent_chat_checkpoint("thread-cp")
            .expect("row persisted");
        assert_eq!(stored.snapshot_commit, record.snapshot_commit);
        assert_eq!(
            git(&repo, &["rev-parse", &stored.ref_name]),
            stored.snapshot_commit
        );

        // The checkpoint did not disturb the user's state.
        let status = git(&repo, &["status", "--porcelain"]);
        assert!(status.contains(" M code.txt"), "got: {status}");
        assert!(status.contains("?? scratch.txt"), "got: {status}");

        // Simulated agent run.
        std::fs::write(repo.join("code.txt"), "agent-rewrite").unwrap();
        std::fs::remove_file(repo.join("scratch.txt")).unwrap();
        std::fs::write(repo.join("agent.txt"), "artifact").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "agent went wild"]);

        restore_run_checkpoint_blocking(&db, "thread-cp").expect("restore ok");

        assert_eq!(
            std::fs::read_to_string(repo.join("code.txt")).unwrap(),
            "user-edit"
        );
        assert_eq!(
            std::fs::read_to_string(repo.join("scratch.txt")).unwrap(),
            "user-notes"
        );
        assert!(!repo.join("agent.txt").exists(), "agent artifact removed");
        assert_eq!(
            git(&repo, &["rev-parse", "HEAD"]),
            record.head_commit,
            "agent commit undone"
        );
    }

    #[test]
    fn checkpoint_skips_non_repo_dir() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = DatabaseStore::new_in_memory();
        let result = create_run_checkpoint_blocking(&db, dir.path(), "t", "ws")
            .expect("non-repo must not error");
        assert!(result.is_none(), "non-repo is a silent skip");
        assert!(db.get_agent_chat_checkpoint("t").is_none());
    }

    #[test]
    fn restore_without_checkpoint_errors_cleanly() {
        let db = DatabaseStore::new_in_memory();
        let err = restore_run_checkpoint_blocking(&db, "unknown-thread")
            .expect_err("no checkpoint recorded");
        assert!(err.contains("No checkpoint"), "got: {err}");
    }

    #[test]
    fn second_run_checkpoint_replaces_the_first() {
        let (_dir, repo) = setup_repo();
        let db = session_db("thread-a", &repo);

        let first = create_run_checkpoint_blocking(&db, &repo, "thread-a", "ws-1")
            .unwrap()
            .unwrap();
        std::fs::write(repo.join("code.txt"), "later").unwrap();
        let second = create_run_checkpoint_blocking(&db, &repo, "thread-a", "ws-1")
            .unwrap()
            .unwrap();
        assert_ne!(first.snapshot_commit, second.snapshot_commit);
        let stored = db.get_agent_chat_checkpoint("thread-a").unwrap();
        assert_eq!(stored.snapshot_commit, second.snapshot_commit);
    }
}

/// Full production glue for the background run checkpoint (issue #80):
/// `spawn_run_checkpoint_with_gate` on a mock app — async spawn →
/// blocking pool → REAL git snapshot → DB row through managed state →
/// `agent_chat_checkpoint` event emission. Only the settings-cache
/// read is injected (gate fn), so the test never touches the user's
/// real settings cache.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn background_checkpoint_spawn_persists_and_emits_event() {
    use codemux_lib::commands::agent_chat::{
        spawn_run_checkpoint_with_gate, AgentChatCheckpointEventPayload,
        AGENT_CHAT_CHECKPOINT_EVENT,
    };

    // Real repo with a dirty worktree.
    let dir = tempfile::TempDir::new().expect("temp dir");
    let repo = dir.path().to_path_buf();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .expect("git runs");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    git(&["init", "-b", "main"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "t@t.t"]);
    std::fs::write(repo.join("f.txt"), "v1").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "base"]);
    std::fs::write(repo.join("f.txt"), "dirty").unwrap();

    let app = tauri::test::mock_app();
    let db = DatabaseStore::new_in_memory();
    db.upsert_agent_chat_session("thread-bg", "ws-1", Some(&repo.to_string_lossy()), "claude")
        .expect("session row");
    app.manage(db);
    let handle = app.handle().clone();

    let (tx, rx) = tokio::sync::oneshot::channel::<AgentChatCheckpointEventPayload>();
    let tx = Arc::new(std::sync::Mutex::new(Some(tx)));
    handle.listen(AGENT_CHAT_CHECKPOINT_EVENT, move |event| {
        let payload: AgentChatCheckpointEventPayload =
            serde_json::from_str(event.payload()).expect("valid payload JSON");
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(payload);
        }
    });

    spawn_run_checkpoint_with_gate(
        &handle,
        "thread-bg".to_string(),
        "ws-1".to_string(),
        repo.to_string_lossy().to_string(),
        || true,
    );

    let payload = timeout(Duration::from_secs(10), rx)
        .await
        .expect("checkpoint event should fire within 10s")
        .expect("sender not dropped");
    assert_eq!(payload.thread_id.0, "thread-bg");
    assert_eq!(payload.checkpoint.workspace_id, "ws-1");
    assert!(!payload.checkpoint.snapshot_commit.is_empty());

    // The row is queryable through the same managed state the restore
    // command uses.
    let db = handle.state::<DatabaseStore>();
    let stored = db
        .get_agent_chat_checkpoint("thread-bg")
        .expect("row persisted by the background task");
    assert_eq!(stored.snapshot_commit, payload.checkpoint.snapshot_commit);
    // And the snapshot is a real commit anchored in the repo.
    let out = std::process::Command::new("git")
        .args(["cat-file", "-t", &stored.snapshot_commit])
        .current_dir(&repo)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "commit");
}

/// The gate is evaluated INSIDE the background task: when it reports
/// "feature off", nothing is written and no event fires.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn background_checkpoint_spawn_is_a_noop_when_gate_is_off() {
    use codemux_lib::commands::agent_chat::spawn_run_checkpoint_with_gate;

    let dir = tempfile::TempDir::new().expect("temp dir");
    let app = tauri::test::mock_app();
    app.manage(DatabaseStore::new_in_memory());
    let handle = app.handle().clone();

    spawn_run_checkpoint_with_gate(
        &handle,
        "thread-off".to_string(),
        "ws-1".to_string(),
        dir.path().to_string_lossy().to_string(),
        || false,
    );

    // Give the spawned task time to run, then assert nothing landed.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let db = handle.state::<DatabaseStore>();
    assert!(db.get_agent_chat_checkpoint("thread-off").is_none());
}

/// Command-level E2E for the full true-revert transaction: real git
/// snapshots and restore, provider-native rollback, transcript trim, and
/// checkpoint-ref cleanup.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn turn_revert_restores_workspace_provider_and_transcript_together() {
    use codemux_lib::agent_provider::AgentProvider;
    use codemux_lib::commands::agent_chat::agent_chat_revert_turn_checkpoint;
    use codemux_lib::database::AgentChatTurnCheckpointRecord;

    let dir = tempfile::TempDir::new().expect("temp repo");
    let repo = dir.path().to_path_buf();
    let git = |args: &[&str]| -> String {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .expect("git runs");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    };
    git(&["init", "-b", "main"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.com"]);
    std::fs::write(repo.join("code.txt"), "v1").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "base"]);

    let db = DatabaseStore::new_in_memory();
    db.upsert_agent_chat_session(
        "thread-turn-revert",
        "ws-1",
        Some(&repo.to_string_lossy()),
        "codex",
    )
    .unwrap();

    let capture = |db: &DatabaseStore, index: i64, nonce: &str| {
        let ref_name = codemux_lib::git::turn_checkpoint_ref_name("thread-turn-revert", index);
        let snapshot = codemux_lib::git::git_checkpoint_create(
            &repo,
            &ref_name,
            &format!("before turn {index}"),
        )
        .unwrap()
        .unwrap();
        db.upsert_agent_chat_turn_checkpoint(&AgentChatTurnCheckpointRecord {
            thread_id: "thread-turn-revert".into(),
            workspace_id: "ws-1".into(),
            repo_path: repo.to_string_lossy().to_string(),
            turn_index: index,
            client_nonce: Some(nonce.into()),
            transcript_cutoff_id: db
                .agent_chat_transcript_cutoff("thread-turn-revert")
                .unwrap(),
            ref_name: snapshot.ref_name,
            snapshot_commit: snapshot.snapshot_commit,
            head_commit: snapshot.head_commit,
            branch: snapshot.branch,
            created_at: String::new(),
        })
        .unwrap()
    };

    capture(&db, 1, "nonce-1");
    db.append_agent_chat_message(
        "thread-turn-revert",
        r#"{"type":"user_message","text":"first"}"#,
    )
    .unwrap();
    db.append_agent_chat_message("thread-turn-revert", r#"{"type":"turn_completed"}"#)
        .unwrap();
    std::fs::write(repo.join("code.txt"), "v2").unwrap();
    let second = capture(&db, 2, "nonce-2");
    db.append_agent_chat_message(
        "thread-turn-revert",
        r#"{"type":"user_message","text":"second"}"#,
    )
    .unwrap();
    db.append_agent_chat_message("thread-turn-revert", r#"{"type":"turn_completed"}"#)
        .unwrap();
    std::fs::write(repo.join("code.txt"), "v3").unwrap();
    let third = capture(&db, 3, "nonce-3");
    db.append_agent_chat_message(
        "thread-turn-revert",
        r#"{"type":"user_message","text":"third"}"#,
    )
    .unwrap();
    db.append_agent_chat_message("thread-turn-revert", r#"{"type":"turn_completed"}"#)
        .unwrap();
    std::fs::write(repo.join("code.txt"), "v4").unwrap();
    std::fs::write(repo.join("agent-artifact.txt"), "remove me").unwrap();

    let mock = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
    mock.start_session(start_input("thread-turn-revert"))
        .await
        .unwrap();
    let registry = ProviderRegistry::new();
    registry.set_codex(mock.clone()).await;
    let app = tauri::test::mock_app();
    app.manage(db);
    app.manage(test_observability(true));
    app.manage(AppStateStore::default());
    app.manage(registry);
    app.manage(SubagentTracker::default());
    let handle = app.handle().clone();

    let remaining =
        agent_chat_revert_turn_checkpoint(handle.clone(), "thread-turn-revert".into(), 2, Some(true))
            .await
            .expect("true revert succeeds");

    assert_eq!(
        std::fs::read_to_string(repo.join("code.txt")).unwrap(),
        "v2"
    );
    assert!(!repo.join("agent-artifact.txt").exists());
    let db = handle.state::<DatabaseStore>();
    assert_eq!(db.list_agent_chat_messages("thread-turn-revert").len(), 2);
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].turn_index, 1);
    assert_eq!(
        mock.calls.snapshot().last(),
        Some(&MockCall::RollbackConversation(
            ThreadId("thread-turn-revert".into()),
            2,
        ))
    );
    let removed_ref = std::process::Command::new("git")
        .args(["show-ref", "--verify", "--quiet", &second.ref_name])
        .current_dir(&repo)
        .status()
        .unwrap();
    assert!(!removed_ref.success(), "reverted checkpoint ref is deleted");
    let removed_third_ref = std::process::Command::new("git")
        .args(["show-ref", "--verify", "--quiet", &third.ref_name])
        .current_dir(&repo)
        .status()
        .unwrap();
    assert!(
        !removed_third_ref.success(),
        "all later checkpoint refs are deleted"
    );

    // A second revert on the shortened timeline must count provider turns
    // from the new tail, restore the older snapshot, and leave no stale
    // transcript rows or checkpoint refs behind.
    std::fs::write(repo.join("code.txt"), "v2-after-first-revert").unwrap();
    std::fs::write(repo.join("second-artifact.txt"), "remove me too").unwrap();
    let first_ref = remaining[0].ref_name.clone();
    let remaining =
        agent_chat_revert_turn_checkpoint(handle.clone(), "thread-turn-revert".into(), 1, Some(true))
            .await
            .expect("a consecutive true revert succeeds");

    assert_eq!(
        std::fs::read_to_string(repo.join("code.txt")).unwrap(),
        "v1"
    );
    assert!(!repo.join("second-artifact.txt").exists());
    assert!(remaining.is_empty());
    assert!(db.list_agent_chat_messages("thread-turn-revert").is_empty());
    let rollback_counts = mock
        .calls
        .snapshot()
        .into_iter()
        .filter_map(|call| match call {
            MockCall::RollbackConversation(_, count) => Some(count),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(rollback_counts, vec![2, 1]);
    let first_ref_status = std::process::Command::new("git")
        .args(["show-ref", "--verify", "--quiet", &first_ref])
        .current_dir(&repo)
        .status()
        .unwrap();
    assert!(
        !first_ref_status.success(),
        "oldest checkpoint ref is deleted"
    );
}

/// The undo's whole safety rule: once a newer turn has checkpointed, restoring
/// the pre-revert files would clobber that turn's work, so the undo refuses.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn undo_turn_revert_refuses_after_a_newer_turn() {
    use codemux_lib::agent_provider::AgentProvider;
    use codemux_lib::commands::agent_chat::{
        agent_chat_revert_turn_checkpoint, agent_chat_undo_turn_revert,
    };
    use codemux_lib::database::AgentChatTurnCheckpointRecord;

    const THREAD: &str = "thread-undo-refused";
    let dir = tempfile::TempDir::new().unwrap();
    let repo = dir.path().to_path_buf();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?} failed");
    };
    git(&["init", "-b", "main"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.com"]);
    std::fs::write(repo.join("code.txt"), "v1").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "base"]);

    let db = DatabaseStore::new_in_memory();
    db.upsert_agent_chat_session(THREAD, "ws-1", Some(&repo.to_string_lossy()), "codex")
        .unwrap();
    let capture = |db: &DatabaseStore, index: i64, nonce: &str| {
        let ref_name = codemux_lib::git::turn_checkpoint_ref_name(THREAD, index);
        let snapshot = codemux_lib::git::git_checkpoint_create(
            &repo,
            &ref_name,
            &format!("before turn {index}"),
        )
        .unwrap()
        .unwrap();
        db.upsert_agent_chat_turn_checkpoint(&AgentChatTurnCheckpointRecord {
            thread_id: THREAD.into(),
            workspace_id: "ws-1".into(),
            repo_path: repo.to_string_lossy().to_string(),
            turn_index: index,
            client_nonce: Some(nonce.into()),
            transcript_cutoff_id: db.agent_chat_transcript_cutoff(THREAD).unwrap(),
            ref_name: snapshot.ref_name,
            snapshot_commit: snapshot.snapshot_commit,
            head_commit: snapshot.head_commit,
            branch: snapshot.branch,
            created_at: String::new(),
        })
        .unwrap()
    };

    capture(&db, 1, "nonce-1");
    db.append_agent_chat_message(THREAD, r#"{"type":"user_message","text":"first"}"#)
        .unwrap();
    db.append_agent_chat_message(THREAD, r#"{"type":"turn_completed"}"#)
        .unwrap();
    std::fs::write(repo.join("code.txt"), "v2").unwrap();
    capture(&db, 2, "nonce-2");
    db.append_agent_chat_message(THREAD, r#"{"type":"user_message","text":"second"}"#)
        .unwrap();
    db.append_agent_chat_message(THREAD, r#"{"type":"turn_completed"}"#)
        .unwrap();
    std::fs::write(repo.join("code.txt"), "v3").unwrap();

    let mock = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
    mock.start_session(start_input(THREAD)).await.unwrap();
    let registry = ProviderRegistry::new();
    registry.set_codex(mock.clone()).await;
    let app = tauri::test::mock_app();
    app.manage(db);
    app.manage(test_observability(true));
    app.manage(AppStateStore::default());
    app.manage(registry);
    app.manage(SubagentTracker::default());
    let handle = app.handle().clone();

    agent_chat_revert_turn_checkpoint(handle.clone(), THREAD.into(), 2, Some(true))
        .await
        .expect("revert succeeds");
    assert_eq!(std::fs::read_to_string(repo.join("code.txt")).unwrap(), "v2");

    // A newer turn starts from the reverted state and writes its own work.
    let db = handle.state::<DatabaseStore>();
    capture(&db, 2, "nonce-newer");
    std::fs::write(repo.join("code.txt"), "newer turn's work").unwrap();

    let error = agent_chat_undo_turn_revert(handle.clone(), THREAD.into())
        .await
        .expect_err("undo after a newer turn is refused");
    assert!(error.contains("newer turn"), "unexpected error: {error}");
    assert_eq!(
        std::fs::read_to_string(repo.join("code.txt")).unwrap(),
        "newer turn's work"
    );
    // The refusal is final: the stale undo entry is dropped.
    let error = agent_chat_undo_turn_revert(handle.clone(), THREAD.into())
        .await
        .expect_err("no undo remains");
    assert!(error.contains("no revert to undo"), "unexpected error: {error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_provider_rollback_compensates_workspace_and_keeps_local_history() {
    use codemux_lib::agent_provider::AgentProvider;
    use codemux_lib::commands::agent_chat::agent_chat_revert_turn_checkpoint;
    use codemux_lib::database::AgentChatTurnCheckpointRecord;

    let dir = tempfile::TempDir::new().unwrap();
    let repo = dir.path().to_path_buf();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?} failed");
    };
    git(&["init", "-b", "main"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.com"]);
    std::fs::write(repo.join("code.txt"), "before").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "base"]);

    let db = DatabaseStore::new_in_memory();
    db.upsert_agent_chat_session(
        "thread-compensate",
        "ws-1",
        Some(&repo.to_string_lossy()),
        "codex",
    )
    .unwrap();
    let ref_name = codemux_lib::git::turn_checkpoint_ref_name("thread-compensate", 1);
    let snapshot = codemux_lib::git::git_checkpoint_create(&repo, &ref_name, "before turn")
        .unwrap()
        .unwrap();
    db.upsert_agent_chat_turn_checkpoint(&AgentChatTurnCheckpointRecord {
        thread_id: "thread-compensate".into(),
        workspace_id: "ws-1".into(),
        repo_path: repo.to_string_lossy().to_string(),
        turn_index: 1,
        client_nonce: Some("nonce".into()),
        transcript_cutoff_id: 0,
        ref_name: snapshot.ref_name,
        snapshot_commit: snapshot.snapshot_commit,
        head_commit: snapshot.head_commit,
        branch: snapshot.branch,
        created_at: String::new(),
    })
    .unwrap();
    db.append_agent_chat_message(
        "thread-compensate",
        r#"{"type":"user_message","text":"change"}"#,
    )
    .unwrap();
    db.append_agent_chat_message("thread-compensate", r#"{"type":"turn_completed"}"#)
        .unwrap();
    std::fs::write(repo.join("code.txt"), "after").unwrap();
    std::fs::write(repo.join("artifact.txt"), "keep").unwrap();

    let mock = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
    mock.start_session(start_input("thread-compensate"))
        .await
        .unwrap();
    mock.fail_next_rollback("upstream rejected rollback");
    let registry = ProviderRegistry::new();
    registry.set_codex(mock).await;
    let app = tauri::test::mock_app();
    app.manage(db);
    app.manage(test_observability(true));
    app.manage(AppStateStore::default());
    app.manage(registry);
    app.manage(SubagentTracker::default());
    let handle = app.handle().clone();

    let error = agent_chat_revert_turn_checkpoint(handle.clone(), "thread-compensate".into(), 1, Some(true))
        .await
        .expect_err("provider rollback fails");

    assert!(error.contains("workspace was restored"), "got: {error}");
    assert_eq!(
        std::fs::read_to_string(repo.join("code.txt")).unwrap(),
        "after"
    );
    assert_eq!(
        std::fs::read_to_string(repo.join("artifact.txt")).unwrap(),
        "keep"
    );
    // The compensating restore takes its own safety snapshot; its ref must
    // live in a namespace that cannot D/F-conflict with the pre-restore ref
    // already written for this thread.
    let compensation_safety_ref =
        codemux_lib::git::pre_restore_failed_ref_name("thread-compensate");
    let safety_status = std::process::Command::new("git")
        .args(["show-ref", "--verify", "--quiet", &compensation_safety_ref])
        .current_dir(&repo)
        .status()
        .unwrap();
    assert!(
        safety_status.success(),
        "compensation safety ref {compensation_safety_ref} was not created"
    );
    let db = handle.state::<DatabaseStore>();
    assert_eq!(db.list_agent_chat_messages("thread-compensate").len(), 2);
    assert_eq!(
        db.list_agent_chat_turn_checkpoints("thread-compensate")
            .len(),
        1
    );
}

#[tokio::test]
async fn deleting_a_session_removes_all_hidden_checkpoint_refs() {
    use codemux_lib::commands::agent_chat::agent_chat_delete_session;
    use codemux_lib::database::{AgentChatCheckpointRecord, AgentChatTurnCheckpointRecord};

    let dir = tempfile::TempDir::new().unwrap();
    let repo = dir.path().to_path_buf();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?} failed");
    };
    git(&["init", "-b", "main"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.com"]);
    std::fs::write(repo.join("code.txt"), "base").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "base"]);

    let thread_id = "thread-delete-checkpoints";
    let db = DatabaseStore::new_in_memory();
    db.upsert_agent_chat_session(thread_id, "ws-1", Some(&repo.to_string_lossy()), "codex")
        .unwrap();
    let legacy_ref = codemux_lib::git::checkpoint_ref_name(thread_id);
    let legacy = codemux_lib::git::git_checkpoint_create(&repo, &legacy_ref, "legacy")
        .unwrap()
        .unwrap();
    db.upsert_agent_chat_checkpoint(&AgentChatCheckpointRecord {
        thread_id: thread_id.into(),
        workspace_id: "ws-1".into(),
        repo_path: repo.to_string_lossy().to_string(),
        ref_name: legacy.ref_name,
        snapshot_commit: legacy.snapshot_commit,
        head_commit: legacy.head_commit,
        branch: legacy.branch,
        created_at: String::new(),
    })
    .unwrap();
    let turn_ref = codemux_lib::git::turn_checkpoint_ref_name(thread_id, 1);
    let turn = codemux_lib::git::git_checkpoint_create(&repo, &turn_ref, "turn")
        .unwrap()
        .unwrap();
    db.upsert_agent_chat_turn_checkpoint(&AgentChatTurnCheckpointRecord {
        thread_id: thread_id.into(),
        workspace_id: "ws-1".into(),
        repo_path: repo.to_string_lossy().to_string(),
        turn_index: 1,
        client_nonce: Some("nonce".into()),
        transcript_cutoff_id: 0,
        ref_name: turn.ref_name,
        snapshot_commit: turn.snapshot_commit,
        head_commit: turn.head_commit,
        branch: turn.branch,
        created_at: String::new(),
    })
    .unwrap();
    let safety_ref = codemux_lib::git::pre_restore_ref_name(thread_id);
    codemux_lib::git::git_checkpoint_create(&repo, &safety_ref, "safety")
        .unwrap()
        .unwrap();
    let failed_safety_ref = codemux_lib::git::pre_restore_failed_ref_name(thread_id);
    codemux_lib::git::git_checkpoint_create(&repo, &failed_safety_ref, "failed safety")
        .unwrap()
        .unwrap();

    let app = tauri::test::mock_app();
    app.manage(db);
    let handle = app.handle().clone();
    agent_chat_delete_session(handle.clone(), handle.state(), thread_id.into())
        .await
        .unwrap();

    let db = handle.state::<DatabaseStore>();
    assert!(db.get_agent_chat_session(thread_id).is_none());
    for ref_name in [legacy_ref, turn_ref, safety_ref, failed_safety_ref] {
        let status = std::process::Command::new("git")
            .args(["show-ref", "--verify", "--quiet", &ref_name])
            .current_dir(&repo)
            .status()
            .unwrap();
        assert!(!status.success(), "checkpoint ref leaked: {ref_name}");
    }
}

// ── Workspace identity handed to the provider ─────────────────────────
//
// Both session-minting paths must hand the adapter the workspace that
// OWNS the chat pane — never one an IPC caller supplied — so the
// adapter's MCP dispatches route to the pane's workspace. The fresh-start
// command itself can't be driven here: `agent_chat_start_session` primes
// the MCP registry, which spawns the built-in `<current_exe> mcp` child
// (this test binary) plus the user's real MCP configs. Its derivation is
// the shared `pane_workspace_context` helper, asserted directly; the
// rebuild path is driven end-to-end through `ensure_live_session` with
// the mock provider capturing the `StartSessionInput`.

mod workspace_identity {
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Arc;

    use codemux_lib::agent_provider::{ProviderKind, StartSessionInput, ThreadId};
    use codemux_lib::commands::agent_chat::{
        ensure_live_session, pane_workspace_context, ProviderRegistry,
    };
    use codemux_lib::database::DatabaseStore;
    use codemux_lib::state::AppStateStore;
    use tauri::Manager;

    use crate::mock_agent_provider::MockAgentProvider;

    #[test]
    fn fresh_start_context_derives_workspace_id_from_pane_binding() {
        let state = AppStateStore::default();
        let ws = state.create_workspace_at_path(PathBuf::from("/tmp/codemux-ws-identity"));
        let pane = state
            .create_agent_chat_pane(&ws.0, None, None, None, None)
            .expect("create_agent_chat_pane");

        let caller_env = HashMap::from([("KEEP_ME".to_string(), "1".to_string())]);
        let (env, workspace_id) = pane_workspace_context(&state, &pane.0, Some(caller_env), None);

        assert_eq!(
            workspace_id.as_deref(),
            Some(ws.0.as_str()),
            "the owning workspace comes from the pane binding"
        );
        let env = env.expect("env overlay present for a bound pane");
        assert_eq!(
            env.get("CODEMUX_WORKSPACE_ID"),
            Some(&ws.0),
            "env and first-class id come from the same snapshot"
        );
        assert_eq!(env.get("KEEP_ME").map(String::as_str), Some("1"));

        // An orphaned pane injects nothing and names no workspace.
        assert_eq!(
            pane_workspace_context(&state, "pane-orphan", None, None),
            (None, None)
        );
    }

    #[test]
    fn ipc_input_cannot_carry_a_workspace_id() {
        // The IPC shape never sets `workspace_id`; a caller that tries must
        // be ignored so a pane cannot point its tool calls at a workspace it
        // does not live in.
        let input: StartSessionInput = serde_json::from_value(serde_json::json!({
            "thread_id": "thread-ipc",
            "cwd": "/tmp/codemux-test",
            "fast_mode": false,
            "additional_directories": [],
            "workspace_id": "ws-somebody-elses"
        }))
        .expect("StartSessionInput deserializes");
        assert_eq!(input.workspace_id, None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rebuild_hands_provider_the_pane_workspace_id() {
        let app = tauri::test::mock_app();
        app.manage(DatabaseStore::new_in_memory());
        app.manage(AppStateStore::default());
        app.manage(ProviderRegistry::new());
        let handle = app.handle().clone();

        let mock = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
        {
            let registry: tauri::State<'_, ProviderRegistry> = handle.state();
            registry.set_codex(mock.clone() as _).await;
        }

        // A chat pane bound to the thread inside a workspace, plus the
        // persisted row the rebuild reads.
        let thread = ThreadId("thread-rebuild-identity".into());
        let state: tauri::State<'_, AppStateStore> = handle.state();
        let ws = state.create_workspace_at_path(PathBuf::from("/tmp/codemux-ws-rebuild"));
        super::bind_chat_pane(&state, &ws.0, &thread.0);
        {
            let db: tauri::State<'_, DatabaseStore> = handle.state();
            db.upsert_agent_chat_session(
                &thread.0,
                &ws.0,
                Some("/tmp/codemux-ws-rebuild"),
                "codex",
            )
            .unwrap();
        }

        ensure_live_session(&handle, ProviderKind::Codex, &thread)
            .await
            .expect("rebuild should succeed");

        let inputs = mock.start_inputs();
        assert_eq!(inputs.len(), 1, "exactly one start_session was sent");
        assert_eq!(
            inputs[0].workspace_id.as_deref(),
            Some(ws.0.as_str()),
            "the rebuilt session carries the pane's owning workspace"
        );
        assert_eq!(
            inputs[0]
                .env
                .as_ref()
                .and_then(|env| env.get("CODEMUX_WORKSPACE_ID")),
            Some(&ws.0),
            "env overlay agrees with the first-class id"
        );
    }
}

#[tokio::test]
async fn async_question_command_claims_once_and_keeps_other_providers_disabled() {
    use codemux_lib::agent_provider::{
        AgentProvider, QuestionResolution, UserQuestion, UserQuestionSet,
    };
    use codemux_lib::commands::async_questions::{agent_chat_answer_question, QuestionAction};
    for kind in [ProviderKind::Codex, ProviderKind::Claude] {
        let app = tauri::test::mock_app();
        let handle = app.handle().clone();
        let db = DatabaseStore::new_in_memory();
        let provider_name = if kind == ProviderKind::Codex {
            "codex"
        } else {
            "claude"
        };
        db.upsert_agent_chat_session("thread", "workspace", None, provider_name)
            .unwrap();
        db.record_async_question(
            "thread",
            &UserQuestionSet {
                id: "q".into(),
                target: "native".into(),
                source_item_id: "q".into(),
                source_turn_id: "native-turn".into(),
                text: String::new(),
                questions: vec![UserQuestion {
                    title: "Which storage?".into(),
                    options: vec![],
                }],
                subagent_id: None,
            },
        )
        .unwrap();
        let mut mock = MockAgentProvider::new(kind);
        mock.async_questions = kind == ProviderKind::Codex;
        let mock = Arc::new(mock);
        mock.start_session(start_input("thread")).await.unwrap();
        let registry = ProviderRegistry::new();
        if kind == ProviderKind::Codex {
            registry.set_codex(mock.clone() as _).await;
        } else {
            registry.set_claude(mock.clone() as _).await;
        }
        app.manage(registry);
        app.manage(db);
        app.manage(test_observability(true));
        app.manage(AgentChatChannelRegistry::default());
        let action = QuestionAction::Answer {
            answers: vec!["SQLite".into()],
            submission_id: "b531755f-e50c-47e0-8d75-ed3a7d70b522".into(),
            retry_unknown: false,
            permission_mode_override: None,
        };
        let (first, second) = tokio::join!(
            agent_chat_answer_question(
                handle.clone(),
                ThreadId("thread".into()),
                "q".into(),
                action.clone()
            ),
            agent_chat_answer_question(
                handle.clone(),
                ThreadId("thread".into()),
                "q".into(),
                action
            )
        );
        let db: State<'_, DatabaseStore> = handle.state();
        if kind == ProviderKind::Codex {
            assert!(first.is_ok() && second.is_ok());
            assert!(matches!(
                db.async_question("thread", "q").unwrap().1,
                QuestionResolution::Answered { .. }
            ));
            assert_eq!(
                mock.calls
                    .snapshot()
                    .iter()
                    .filter(|call| matches!(call, MockCall::AnswerQuestion(..)))
                    .count(),
                1
            );
        } else {
            assert!(first.unwrap_err().contains("does not support"));
            assert!(second.is_err());
            assert_eq!(
                db.async_question("thread", "q").unwrap().1,
                QuestionResolution::Pending
            );
            assert!(!mock
                .calls
                .snapshot()
                .iter()
                .any(|call| matches!(call, MockCall::AnswerQuestion(..))));
        }
    }
}

// ── Usage-limit auto-resume ──

fn rate_limited_turn(thread: &str, turn: &str) -> ProviderRuntimeEvent {
    ProviderRuntimeEvent::TurnCompleted {
        thread_id: ThreadId(thread.into()),
        turn_id: TurnId(turn.into()),
        status: TurnStatus::Error {
            subtype: "rate_limit".into(),
            message: "usage limit".into(),
        },
        usage: None,
    }
}

fn persisted_types(db: &DatabaseStore, thread: &str) -> Vec<serde_json::Value> {
    db.list_agent_chat_messages(thread)
        .iter()
        .map(|p| serde_json::from_str::<serde_json::Value>(p).unwrap())
        .collect()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

/// A provider that reports the limit only through a `rate_limit` turn
/// status gets a notice synthesized ahead of the settled turn, with the
/// reset taken from its last quota reading and the resume armed centrally.
#[test]
fn usage_limit_codex_turn_waits_for_weekly_and_hourly_windows() {
    use codemux_lib::agent_provider::{PlanUsageWindow, PlanWindowKind};
    use codemux_lib::commands::usage::PlanQuotaStore;

    let app = mock_app_with_chat_state();
    let quota = PlanQuotaStore::default();
    let hourly_reset = now_ms() + 60 * 60 * 1000;
    let reset = hourly_reset + 60 * 60 * 1000;
    quota.record(
        "codex",
        vec![PlanUsageWindow {
            kind: PlanWindowKind::FiveHour,
            used_pct: 100.0,
            resets_at_ms: Some(hourly_reset),
            label: Some("five_hour".into()),
            window_mins: None,
        }, PlanUsageWindow {
            kind: PlanWindowKind::SevenDay,
            used_pct: 100.0,
            resets_at_ms: Some(reset),
            label: Some("seven_day".into()),
            window_mins: None,
        }],
        None,
        None,
        0,
    );
    app.manage(quota);
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    db.upsert_agent_chat_session("thread-limit", "ws", Some("/repo"), "codex")
        .unwrap();

    forward_event(&handle, rate_limited_turn("thread-limit", "turn-1"));

    let rows = persisted_types(&db, "thread-limit");
    assert_eq!(rows.len(), 2, "notice + settled turn: {rows:?}");
    assert_eq!(rows[0]["type"], "usage_limit_reached");
    assert_eq!(rows[0]["provider"], "codex");
    assert_eq!(rows[0]["resets_at_ms"], reset);
    assert_eq!(rows[0]["window"], "seven_day");
    assert_eq!(rows[0]["auto_resume_at_ms"], reset + 45_000);
    assert_eq!(rows[1]["type"], "turn_completed");

    let armed = db.get_agent_chat_usage_resume("thread-limit").unwrap();
    assert_eq!(armed.resume_at_ms, Some(reset + 45_000));
    assert_eq!(armed.attempts, 0);
}

/// A provider that already emitted its own notice this turn does not get a
/// second one when the turn then settles with `rate_limit`; a repeat of the
/// same notice is dropped; a disabled setting reports without arming.
#[test]
fn usage_limit_notice_is_deduped_per_turn_and_respects_the_setting() {
    let app = mock_app_with_chat_state();
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    db.upsert_agent_chat_session("thread-dedupe", "ws", Some("/repo"), "claude")
        .unwrap();
    db.set_setting("agents.auto_resume_usage_limit", "false")
        .unwrap();

    let reset = now_ms() + 60 * 60 * 1000;
    let notice = || ProviderRuntimeEvent::UsageLimitReached {
        thread_id: ThreadId("thread-dedupe".into()),
        provider: ProviderKind::Claude,
        resets_at_ms: Some(reset),
        auto_resume_at_ms: None,
        auto_resume_blocked_reason: None,
        window: Some("five_hour".into()),
    };
    forward_event(&handle, notice());
    forward_event(&handle, notice());
    forward_event(&handle, rate_limited_turn("thread-dedupe", "turn-1"));

    let rows = persisted_types(&db, "thread-dedupe");
    let notices: Vec<_> = rows
        .iter()
        .filter(|r| r["type"] == "usage_limit_reached")
        .collect();
    assert_eq!(notices.len(), 1, "{rows:?}");
    assert!(notices[0]["auto_resume_at_ms"].is_null(), "setting is off");
    assert_eq!(notices[0]["auto_resume_blocked_reason"], "disabled");
    assert!(db.get_agent_chat_usage_resume("thread-dedupe").is_none());

    // The next turn may raise its own notice again.
    forward_event(&handle, notice());
    let count = persisted_types(&db, "thread-dedupe")
        .iter()
        .filter(|r| r["type"] == "usage_limit_reached")
        .count();
    assert_eq!(count, 2);
}

#[tokio::test]
async fn service_tier_persists_only_accepted_changes_and_survives_cold_resume() {
    use codemux_lib::commands::agent_chat::{agent_chat_set_service_tier, ensure_live_session};
    use codemux_lib::database::AgentChatSessionConfig;

    for outcome in ["accepted", "rejected", "missing"] {
        let app = mock_app_with_chat_state();
        app.manage(test_observability(true));
        let provider = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
        let registry = ProviderRegistry::new();
        registry.set_codex(provider.clone()).await;
        app.manage(registry);
        let handle = app.handle().clone();
        let thread = ThreadId("service-tier-test".into());
        let db: State<'_, DatabaseStore> = handle.state();
        db.upsert_agent_chat_session(&thread.0, "ws", None, "codex")
            .unwrap();
        db.update_agent_chat_session_config(
            &thread.0,
            &AgentChatSessionConfig {
                service_tier: Some("priority".into()),
                ..Default::default()
            },
        )
        .unwrap();
        match outcome {
            "rejected" => {
                provider.fail_next_fast_mode(codemux_lib::agent_provider::ProviderError::RpcError {
                    message: "tier unavailable".into(),
                })
            }
            "missing" => provider.fail_next_fast_mode(
                codemux_lib::agent_provider::ProviderError::SessionNotFound {
                    thread_id: thread.clone(),
                },
            ),
            _ => {}
        }
        let result = agent_chat_set_service_tier(
            handle.clone(),
            ProviderKind::Codex,
            thread.clone(),
            "ultrafast".into(),
        )
        .await;
        assert_eq!(result.is_err(), outcome == "rejected");
        assert_eq!(
            db.get_agent_chat_session(&thread.0).unwrap().service_tier,
            if outcome == "rejected" {
                "priority"
            } else {
                "ultrafast"
            }
        );
        if outcome == "missing" {
            ensure_live_session(&handle, ProviderKind::Codex, &thread)
                .await
                .unwrap();
            assert_eq!(
                provider
                    .start_inputs()
                    .last()
                    .unwrap()
                    .service_tier
                    .as_deref(),
                Some("ultrafast")
            );
        }
    }
}

#[test]
fn usage_limit_claude_assistant_error_uses_the_last_reported_quota_reset() {
    use codemux_lib::agent_provider::{PlanUsageWindow, PlanWindowKind};
    use codemux_lib::commands::usage::PlanQuotaStore;
    let app = mock_app_with_chat_state();
    let quota = PlanQuotaStore::default();
    let reset = now_ms() + 3_600_000;
    quota.record("claude", vec![PlanUsageWindow {
        kind: PlanWindowKind::FiveHour, used_pct:100.0, resets_at_ms:Some(reset), label:Some("five_hour".into()),
        window_mins: None,
    }], None, None, now_ms());
    app.manage(quota);
    let handle = app.handle().clone();
    let db: State<'_, DatabaseStore> = handle.state();
    db.upsert_agent_chat_session("claude-missing-event", "ws", None, "claude").unwrap();
    let events = codemux_lib::agent_provider::claude::translate::translate_sdk_message(
        &ThreadId("claude-missing-event".into()),
        &serde_json::json!({"type":"assistant", "error":"rate_limit", "message":{"content":[]}}),
    );
    for event in events { forward_event(&handle, event); }
    let notice = &persisted_types(&db, "claude-missing-event")[0];
    assert_eq!(notice["resets_at_ms"], reset);
    assert_eq!(notice["auto_resume_at_ms"], reset + 45_000);
}

#[tokio::test]
async fn usage_resume_scheduler_rebuilds_the_conversation_and_dispatches_once() {
    use codemux_lib::commands::usage_resume::fire_usage_resumes_for_test;
    let app = mock_app_with_chat_state();
    app.manage(test_observability(true));
    let registry = ProviderRegistry::new();
    let provider = Arc::new(MockAgentProvider::new(ProviderKind::Codex));
    registry.set_codex(provider.clone() as _).await;
    app.manage(registry);
    let handle = app.handle().clone();
    let state: State<'_, AppStateStore> = handle.state();
    let directory = tempfile::tempdir().unwrap();
    let workspace = state.create_workspace_at_path(directory.path().into());
    bind_chat_pane(&state, &workspace.0, "scheduled-restart");
    let db: State<'_, DatabaseStore> = handle.state();
    db.upsert_agent_chat_session("scheduled-restart", &workspace.0, directory.path().to_str(), "codex").unwrap();
    db.set_agent_chat_sdk_session_id("scheduled-restart", "saved-conversation").unwrap();
    db.append_agent_chat_message("scheduled-restart", &serde_json::json!({
        "type":"user_message", "thread_id":"scheduled-restart", "text":"Finish the importer and its unfinished delegated work"
    }).to_string()).unwrap();
    db.upsert_agent_chat_usage_resume("scheduled-restart", "codex", Some(now_ms() - 1)).unwrap();
    fire_usage_resumes_for_test(&handle).await;
    fire_usage_resumes_for_test(&handle).await;
    let calls = provider.calls.snapshot();
    assert_eq!(calls.iter().filter(|c| matches!(c, MockCall::SendTurn(_, _))).count(), 1);
    assert!(calls.iter().any(|c| matches!(c, MockCall::SendTurn(_, text) if text.contains("unfinished delegated work"))));
    let starts = provider.start_inputs();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].resume_cursor, Some(serde_json::json!({"resume":"saved-conversation"})));
    let resume = db.get_agent_chat_usage_resume("scheduled-restart").unwrap();
    assert_eq!(resume.attempts, 1);
    assert_eq!(resume.resume_at_ms, None);
}
