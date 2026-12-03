//! Google Antigravity provider using the `agy acp` Agent Client Protocol server.

pub mod capabilities;
pub(crate) mod tool_calls;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::{broadcast, RwLock};

use crate::agent_provider::acp::session::{AcpDialect, AcpSession, AcpSpawnConfig};
use crate::agent_provider::acp::slash_commands::AcpSlashCommandCache;
use crate::agent_provider::{
    AgentProvider, ApprovalDecision, ProviderCapabilities, ProviderError, ProviderEventStream,
    ProviderKind, ProviderRuntimeEvent, ProviderSession, RequestId, SendOutcome, SendTurnInput,
    SessionStatus, StartSessionInput, ThreadId, TurnId, TurnStartResult,
};

#[derive(Debug, Clone)]
pub struct AntigravityProviderConfig {
    pub binary: PathBuf,
    pub event_channel_capacity: usize,
    /// Registry whose tools local chats receive through the MCP gateway.
    pub mcp_registry: Option<crate::mcp::registry::McpRegistry>,
}

impl Default for AntigravityProviderConfig {
    fn default() -> Self {
        Self {
            binary: PathBuf::from("agy"),
            event_channel_capacity: 1024,
            mcp_registry: None,
        }
    }
}

pub struct AntigravityAgentProvider {
    config: AntigravityProviderConfig,
    slash_command_cache: Arc<AcpSlashCommandCache>,
    sessions: Arc<RwLock<HashMap<ThreadId, Arc<AcpSession>>>>,
    event_tx: broadcast::Sender<ProviderRuntimeEvent>,
}

impl AntigravityAgentProvider {
    pub fn new(config: AntigravityProviderConfig) -> Self {
        Self::new_with_slash_command_cache(config, Arc::new(AcpSlashCommandCache::new()))
    }

    pub fn new_with_slash_command_cache(
        config: AntigravityProviderConfig,
        slash_command_cache: Arc<AcpSlashCommandCache>,
    ) -> Self {
        let (event_tx, _) = broadcast::channel(config.event_channel_capacity.max(16));
        Self {
            config,
            slash_command_cache,
            sessions: Arc::new(RwLock::new(HashMap::new())),
            event_tx,
        }
    }

    async fn session(&self, thread_id: &ThreadId) -> Result<Arc<AcpSession>, ProviderError> {
        self.sessions
            .read()
            .await
            .get(thread_id)
            .cloned()
            .ok_or_else(|| ProviderError::SessionNotFound {
                thread_id: thread_id.clone(),
            })
    }
}

impl Drop for AntigravityAgentProvider {
    fn drop(&mut self) {
        let sessions = Arc::clone(&self.sessions);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let sessions = std::mem::take(&mut *sessions.write().await);
                for (_, session) in sessions {
                    session.shutdown().await;
                }
            });
        }
    }
}

#[async_trait]
impl AgentProvider for AntigravityAgentProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Antigravity
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            supports_mid_session_model_change: true,
            // Ask first / Full access is Codemux's own answer policy, and
            // plan is an Antigravity session mode; both switch live.
            supports_mid_session_permission_change: true,
            supports_synchronous_tool_approval: true,
            supports_interrupt: true,
            supports_session_resume: true,
            supports_conversation_rollback: false,
        }
    }

    async fn start_session(
        &self,
        input: StartSessionInput,
    ) -> Result<ProviderSession, ProviderError> {
        let fast_mode = input.boolean_fast_mode()?;
        let thread_id = input.thread_id.clone();
        // Keep the provider boundary safe for callers other than the Tauri
        // command layer. An explicit fresh start must never attempt to load
        // the stale native session even if a cursor was supplied alongside
        // it (the incompatible-model recovery path intentionally does this).
        let resume_cursor = if input.fresh_session {
            None
        } else {
            input.resume_cursor
        };
        let dead_evicted = {
            let mut sessions = self.sessions.write().await;
            match sessions.get(&thread_id) {
                Some(existing) if existing.is_dead() => sessions.remove(&thread_id),
                Some(_) => {
                    return Err(ProviderError::ValidationError {
                        message: format!("Antigravity session already exists for thread {}", thread_id.0),
                    });
                }
                None => None,
            }
        };
        if let Some(dead) = dead_evicted {
            dead.shutdown().await;
        }

        let session = AcpSession::spawn_and_initialize(
            thread_id.clone(),
            input.cwd,
            input.model,
            input.permission_mode,
            input.effort,
            input.context_window,
            fast_mode,
            resume_cursor,
            input.env,
            AcpSpawnConfig {
                binary: self.config.binary.clone(),
                dialect: AcpDialect::Antigravity,
                slash_command_cache: Arc::clone(&self.slash_command_cache),
                remote: input.remote,
                mcp_registry: self.config.mcp_registry.clone(),
                workspace_id: input.workspace_id,
            },
            self.event_tx.clone(),
        )
        .await?;

        {
            let mut sessions = self.sessions.write().await;
            if sessions
                .get(&thread_id)
                .is_some_and(|existing| !existing.is_dead())
            {
                drop(sessions);
                session.shutdown().await;
                return Err(ProviderError::ValidationError {
                    message: format!("Antigravity session already exists for thread {}", thread_id.0),
                });
            }
            sessions.insert(thread_id.clone(), Arc::clone(&session));
        }

        Ok(ProviderSession {
            thread_id,
            provider: ProviderKind::Antigravity,
            session_id: session.provider_session_id.clone(),
            status: SessionStatus::Ready,
            resume_cursor: Some(serde_json::json!({
                "schemaVersion": 1,
                "sessionId": session.provider_session_id.0,
            })),
        })
    }

    async fn send_turn(&self, input: SendTurnInput) -> Result<TurnStartResult, ProviderError> {
        let session = self.session(&input.thread_id).await?;
        Ok(match session.enqueue_or_send(input).await? {
            SendOutcome::Started(turn_id) => TurnStartResult {
                steered: false,
                turn_id,
                queued_id: None,
            },
            SendOutcome::Queued(queued_id) => TurnStartResult {
                steered: false,
                turn_id: TurnId(String::new()),
                queued_id: Some(queued_id),
            },
        })
    }

    async fn interrupt_turn(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
    ) -> Result<(), ProviderError> {
        let session = self.session(&thread_id).await?;
        // A blanket Stop is the user's Stop button: hold the queue rather
        // than dispatch the next message the moment this turn settles.
        if turn_id.is_none() {
            session.hold_queue().await;
        }
        session.interrupt(turn_id).await
    }

    async fn cancel_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<bool, ProviderError> {
        Ok(self
            .session(&thread_id)
            .await?
            .cancel_queued(&queued_id)
            .await)
    }

    async fn send_queued_turn_now(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<(), ProviderError> {
        self.session(&thread_id)
            .await?
            .send_queued_now(&queued_id)
            .await
    }

    async fn edit_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
        text: String,
    ) -> Result<bool, ProviderError> {
        self.session(&thread_id).await?.edit_queued(&queued_id, &text).await
    }

    async fn move_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
        before: Option<String>,
    ) -> Result<bool, ProviderError> {
        self.session(&thread_id)
            .await?
            .move_queued(&queued_id, before.as_deref())
            .await
    }

    async fn respond_to_request(
        &self,
        thread_id: ThreadId,
        request_id: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        self.session(&thread_id)
            .await?
            .respond_to_request(request_id, decision)
            .await
    }

    async fn set_model(&self, thread_id: ThreadId, model: String) -> Result<(), ProviderError> {
        self.session(&thread_id).await?.set_model(model).await
    }

    async fn set_permission_mode(
        &self,
        thread_id: ThreadId,
        mode: String,
    ) -> Result<(), ProviderError> {
        self.session(&thread_id)
            .await?
            .set_permission_mode(mode)
            .await
    }

    async fn stop_session(&self, thread_id: ThreadId) -> Result<(), ProviderError> {
        if let Some(session) = self.sessions.write().await.remove(&thread_id) {
            session.shutdown().await;
        }
        let _ = self
            .event_tx
            .send(ProviderRuntimeEvent::SessionStateChanged {
                thread_id,
                status: SessionStatus::Closed,
            });
        Ok(())
    }

    async fn list_sessions(&self) -> Result<Vec<ProviderSession>, ProviderError> {
        let sessions = self
            .sessions
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut result = Vec::with_capacity(sessions.len());
        for session in sessions {
            result.push(ProviderSession {
                thread_id: session.thread_id.clone(),
                provider: ProviderKind::Antigravity,
                session_id: session.provider_session_id.clone(),
                status: session.state.lock().await.status.clone(),
                resume_cursor: Some(serde_json::json!({
                    "schemaVersion": 1,
                    "sessionId": session.provider_session_id.0,
                })),
            });
        }
        Ok(result)
    }

    async fn has_session(&self, thread_id: &ThreadId) -> bool {
        self.sessions
            .read()
            .await
            .get(thread_id)
            .is_some_and(|session| !session.is_dead())
    }

    async fn turn_active(&self, thread_id: &ThreadId) -> bool {
        let Some(session) = self.sessions.read().await.get(thread_id).cloned() else {
            return false;
        };
        !session.is_dead() && session.state.lock().await.active_turn.is_some()
    }

    async fn session_slash_commands(
        &self,
        thread_id: ThreadId,
        cwd: &std::path::Path,
    ) -> Result<Vec<super::claude::slash_commands::ProviderSlashCommand>, ProviderError> {
        let session = self.sessions.read().await.get(&thread_id).cloned();
        match session {
            Some(session) if !session.is_dead() => session.slash_commands(cwd).await,
            _ => Ok(Vec::new()),
        }
    }

    fn event_stream(&self) -> ProviderEventStream {
        super::provider::broadcast_event_stream(&self.event_tx, self.kind())
    }
}

#[cfg(test)]
mod tests {
    //! Session-level checks against `fake_antigravity_acp`, which lists the
    //! Model option before Mode and offers thinking levels per model family.
    use super::*;
    use crate::agent_provider::{
        ApprovalDecision, CompletedItem, ProviderRuntimeEvent, SendTurnInput, TurnStatus,
    };
    use futures_util::StreamExt;
    use serde_json::json;
    use std::time::Duration;

    fn fixture() -> PathBuf {
        let binary = crate::test_isolation::fixture_bin(format!(
            "fake_antigravity_acp{}",
            std::env::consts::EXE_SUFFIX
        ));
        assert!(binary.is_file(), "build the fake_antigravity_acp test fixture first");
        binary
    }

    async fn started(mode: &str) -> (AntigravityAgentProvider, ProviderEventStream, ThreadId, tempfile::TempDir) {
        started_with(mode, None).await
    }

    async fn started_with(
        mode: &str,
        mode_log: Option<&std::path::Path>,
    ) -> (AntigravityAgentProvider, ProviderEventStream, ThreadId, tempfile::TempDir) {
        let provider = AntigravityAgentProvider::new(AntigravityProviderConfig {
            binary: fixture(),
            event_channel_capacity: 256,
            mcp_registry: None,
        });
        let events = provider.event_stream();
        let root = tempfile::tempdir().unwrap();
        let thread = ThreadId(format!("antigravity-{}", uuid::Uuid::new_v4()));
        provider
            .start_session(serde_json::from_value(json!({
                "thread_id": thread, "cwd": root.path(), "model": "gemini-flash",
                "effort": "minimal", "permission_mode": mode, "additional_directories": [],
                "env": mode_log.map(|path| json!({ "FAKE_AGY_MODE_LOG": path })),
            })).unwrap())
            .await
            .expect("start session");
        (provider, events, thread, root)
    }

    fn send(thread: &ThreadId, text: &str) -> SendTurnInput {
        serde_json::from_value(json!({ "thread_id": thread, "text": text })).unwrap()
    }

    /// Run one turn, answering the first request it opens with `answer`.
    async fn turn(
        provider: &AntigravityAgentProvider,
        events: &mut ProviderEventStream,
        thread: &ThreadId,
        text: &str,
        answer: Option<ApprovalDecision>,
    ) -> (Option<String>, String) {
        provider.send_turn(send(thread, text)).await.expect("send turn");
        let mut answer = answer;
        let mut opened = None;
        let mut reply = String::new();
        tokio::time::timeout(Duration::from_secs(20), async {
            while let Some(event) = events.next().await {
                match event {
                    ProviderRuntimeEvent::RequestOpened { request_id, request_kind, .. } => {
                        opened = Some(request_kind);
                        let decision = answer.take().expect("an unexpected request opened");
                        provider.respond_to_request(thread.clone(), request_id, decision).await.unwrap();
                    }
                    ProviderRuntimeEvent::ItemCompleted {
                        item: CompletedItem::AssistantText { text }, ..
                    } => reply = text,
                    ProviderRuntimeEvent::TurnCompleted { .. } => return,
                    _ => {}
                }
            }
        })
        .await
        .expect("turn timed out");
        (opened, reply)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn starts_with_model_first_options_and_per_family_thinking() {
        let (provider, mut events, thread, _root) = started("ask").await;
        let (_, reply) = turn(&provider, &mut events, &thread, "report", None).await;
        assert_eq!(reply, "mode:default model:gemini-flash thinking:minimal");
        provider.stop_session(thread).await.unwrap();
    }

    #[tokio::test]
    async fn shell_approval_corrections_and_updates_follow_wire_order() {
        for mode in ["ask", "agent"] {
            let (provider, mut events, thread, _root) = started(mode).await;
            provider.send_turn(send(&thread, "correct-shell-approval")).await.unwrap();

            let (inputs, asked, completed) = tokio::time::timeout(Duration::from_secs(20), async {
                let mut inputs = Vec::new();
                let mut asked = false;
                let mut completed = false;
                let mut pending = None;
                while let Some(event) = events.next().await {
                    match event {
                        ProviderRuntimeEvent::ItemCompleted {
                            item: CompletedItem::ToolUse { tool_name, tool_use_id, input }, ..
                        } if tool_use_id == "approval-shell" => {
                            assert_eq!(tool_name, "Bash");
                            if input["cwd"] == "/workspace/frontend" && mode == "ask" {
                                let request_id = pending.take().expect("permission request comes first");
                                provider.respond_to_request(
                                    thread.clone(),
                                    request_id,
                                    ApprovalDecision::Allow { updated_input: None, updated_permissions: None },
                                ).await.unwrap();
                            }
                            inputs.push(input);
                        }
                        ProviderRuntimeEvent::RequestOpened { request_id, tool_use_id, .. } => {
                            assert_eq!(tool_use_id.as_deref(), Some("approval-shell"));
                            assert_eq!(inputs.last().unwrap(), &json!({
                                "command": "npm run lint", "cwd": "/workspace/staged"
                            }));
                            asked = true;
                            pending = Some(request_id);
                        }
                        ProviderRuntimeEvent::ItemCompleted {
                            item: CompletedItem::ToolResult { tool_use_id, is_error, .. }, ..
                        } if tool_use_id == "approval-shell" => {
                            assert!(!is_error);
                            completed = true;
                        }
                        ProviderRuntimeEvent::TurnCompleted { .. } => return (inputs, asked, completed),
                        _ => {}
                    }
                }
                panic!("event stream closed before the turn completed");
            })
            .await
            .expect("turn timed out");

            assert_eq!(asked, mode == "ask");
            assert!(completed);
            assert_eq!(inputs, [
                json!({ "command": "npm test", "cwd": "/workspace" }),
                json!({ "command": "npm run lint", "cwd": "/workspace/staged" }),
                json!({ "command": "npm run lint", "cwd": "/workspace/frontend" }),
            ]);
            provider.stop_session(thread).await.unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shell_calls_show_command_and_bounded_output_with_exit_status() {
        let (provider, mut events, thread, _root) = started("ask").await;
        provider.send_turn(send(&thread, "run-shell")).await.unwrap();

        let items = tokio::time::timeout(Duration::from_secs(20), async {
            let mut items = Vec::new();
            while let Some(event) = events.next().await {
                match event {
                    ProviderRuntimeEvent::ItemCompleted { item, .. } => items.push(item),
                    ProviderRuntimeEvent::TurnCompleted { .. } => return items,
                    _ => {}
                }
            }
            panic!("event stream closed before the turn completed");
        })
        .await
        .expect("turn timed out");

        let mut tools = items.iter().filter(|item| {
            matches!(item, CompletedItem::ToolUse { .. } | CompletedItem::ToolResult { .. })
        });
        for (id, name, input, result, failed) in [
            (
                "shell",
                "Bash",
                json!({ "command": format!("npm test -- {}", "x".repeat(9_000)), "cwd": "/workspace" }),
                json!({
                    "text": format!("[Earlier output truncated]\n\n{}last line\n", "a".repeat(7_988)),
                    "exitCode": 7
                }),
                true,
            ),
            (
                "supplemented",
                "Bash",
                json!({ "command": "npm run build" }),
                json!({
                    "text": "Build output\n",
                    "content": [
                        { "type": "terminal", "terminalId": "build-terminal" }
                    ],
                    "exitCode": 4
                }),
                true,
            ),
            (
                "mixed",
                "Bash",
                json!({ "command": "npm run report" }),
                json!({
                    "text": format!("[Earlier output truncated]\n\n{}\nlast line", "a".repeat(7_988)),
                    "content": [
                        { "type": "terminal", "terminalId": "report-terminal" }
                    ],
                    "exitCode": 0
                }),
                false,
            ),
            (
                "late",
                "Bash",
                json!({ "command": "npm run check" }),
                json!({ "text": "Type check failed\n", "exitCode": 2 }),
                true,
            ),
            (
                "commandless",
                "Bash",
                json!({}),
                json!({ "text": "Build failed\n", "exitCode": 6 }),
                true,
            ),
            (
                "string-input",
                "Bash",
                json!({ "rawInput": "npm test", "title": "Run the workspace tests" }),
                json!({ "text": "Tests passed\n", "exitCode": 0 }),
                false,
            ),
            (
                "cleared-acp-text",
                "Bash",
                json!({ "command": "npm run preview" }),
                json!({ "text": "", "exitCode": 0 }),
                false,
            ),
            (
                "attachment-only",
                "Bash",
                json!({ "command": "npm run preview" }),
                json!({
                    "text": "",
                    "content": [{ "type": "terminal", "terminalId": "preview-terminal" }],
                    "exitCode": 0
                }),
                false,
            ),
            (
                "replaced-image",
                "Bash",
                json!({ "command": "npm run preview" }),
                json!({ "text": "Final preview", "exitCode": 0 }),
                false,
            ),
            (
                "cleared-image",
                "Bash",
                json!({ "command": "npm run preview" }),
                json!({ "text": "Preview ready", "exitCode": 0 }),
                false,
            ),
            (
                "cleared-image-null",
                "Bash",
                json!({ "command": "npm run preview" }),
                json!({ "text": "Preview ready", "exitCode": 0 }),
                false,
            ),
            (
                "kept-image",
                "Bash",
                json!({ "command": "npm run preview" }),
                json!({
                    "text": "Preview ready",
                    "content": [{ "type": "image", "mimeType": "image/png", "data": "aGVsbG8=" }],
                    "exitCode": 0
                }),
                false,
            ),
            (
                "corrected",
                "Bash",
                json!({ "command": "npm run lint", "cwd": "/workspace/frontend" }),
                json!({ "text": "Lint failed\nCheck the rules.", "exitCode": 3 }),
                true,
            ),
            (
                "instant",
                "Bash",
                json!({ "command": "pwd" }),
                json!({ "text": "/workspace\n", "exitCode": 0 }),
                false,
            ),
            (
                "inspect",
                "other",
                json!({ "command": "inspect" }),
                json!({ "output": "metadata", "exitCode": 7 }),
                false,
            ),
        ] {
            if id == "late" {
                assert!(matches!(
                    tools.next(),
                    Some(CompletedItem::ToolUse { tool_name, tool_use_id, input })
                        if tool_name == "Bash" && tool_use_id == id && *input == json!({})
                ));
            }
            if id == "corrected" {
                for expected in [
                    json!({ "command": "npm test" }),
                    json!({ "command": "npm test", "cwd": "/workspace/frontend" }),
                ] {
                    assert!(matches!(
                        tools.next(),
                        Some(CompletedItem::ToolUse { tool_name, tool_use_id, input })
                            if tool_name == "Bash" && tool_use_id == id && *input == expected
                    ));
                }
            }
            assert!(matches!(
                tools.next(),
                Some(CompletedItem::ToolUse { tool_name, input: actual, tool_use_id })
                    if tool_name == name && tool_use_id == id && *actual == input
            ));
            assert!(matches!(
                tools.next(),
                Some(CompletedItem::ToolResult { tool_use_id, content, is_error })
                    if tool_use_id == id && *content == result && *is_error == failed
            ));
        }
        assert!(tools.next().is_none());
        provider.stop_session(thread).await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn context_usage_updates_report_occupancy_without_billing() {
        let (provider, events, thread, _root) = started("ask").await;
        let mut events: ProviderEventStream = Box::pin(events.inspect(|event| match event {
            ProviderRuntimeEvent::UsageRecorded { .. } => {
                panic!("context snapshots must not record billable usage: {event:?}")
            }
            ProviderRuntimeEvent::TurnCompleted { status, usage, .. } => {
                assert!(matches!(status, TurnStatus::Success), "{status:?}");
                assert!(usage.is_none(), "context snapshots must not set turn usage");
            }
            _ => {}
        }));

        assert_context_usage(&mut events, &thread, 0, 1_048_576).await;
        for (prompt, used) in [("grow-context", 40_000), ("/compact", 3_000)] {
            provider.send_turn(send(&thread, prompt)).await.unwrap();
            assert_context_usage(&mut events, &thread, used, 1_048_576).await;
            wait_for_turn(&mut events).await;
        }

        let ready = tokio::time::timeout(
            Duration::from_secs(20),
            events.by_ref().any(|event| async move {
                matches!(
                    event,
                    ProviderRuntimeEvent::SessionStateChanged {
                        status: SessionStatus::Ready,
                        ..
                    }
                )
            }),
        )
        .await
        .expect("session did not become idle");
        assert!(ready, "provider event stream closed before the session became idle");
        provider
            .set_model(thread.clone(), "gemini-pro".into())
            .await
            .unwrap();
        assert_context_usage(&mut events, &thread, 3_000, 262_144).await;
        // Drain through one more turn to check events after the idle snapshot.
        turn(&provider, &mut events, &thread, "report", None).await;
        provider.stop_session(thread).await.unwrap();
    }

    async fn assert_context_usage(
        events: &mut ProviderEventStream,
        thread: &ThreadId,
        used: u64,
        size: u64,
    ) {
        tokio::time::timeout(Duration::from_secs(20), async {
            while let Some(event) = events.next().await {
                match event {
                    ProviderRuntimeEvent::ContextUsageUpdated { thread_id, usage } => {
                        assert_eq!(&thread_id, thread);
                        assert_eq!(usage.used_tokens, used);
                        assert_eq!(usage.max_tokens, Some(size));
                        assert_eq!(usage.total_processed_tokens, None);
                        return;
                    }
                    ProviderRuntimeEvent::TurnCompleted { .. } => {
                        panic!("turn finished before its context usage was reported");
                    }
                    _ => {}
                }
            }
            panic!("provider event stream closed before reporting context usage");
        })
        .await
        .expect("context usage timed out");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn full_access_answers_once_and_leaves_questions_to_the_user() {
        let (provider, mut events, thread, _root) = started("agent").await;
        let (opened, reply) = turn(&provider, &mut events, &thread, "need-approval", None).await;
        assert_eq!((opened, reply.as_str()), (None, "approval:once"));

        // Without an allow-once choice the request goes to the user flagged
        // for its exact options. A plain Allow never selects the lasting
        // option and is recorded as the cancel it sent; the exact option
        // is sent as chosen.
        let allow = ApprovalDecision::Allow { updated_input: None, updated_permissions: None };
        let (flagged, recorded, reply) = lasting_turn(&provider, &mut events, &thread, allow).await;
        assert!(flagged);
        assert_eq!(reply, "approval:cancelled");
        assert!(matches!(recorded, Some(ApprovalDecision::Cancel)), "{recorded:?}");
        let exact = ApprovalDecision::ProviderOption { option_id: "always".into() };
        let (_, recorded, reply) = lasting_turn(&provider, &mut events, &thread, exact).await;
        assert_eq!(reply, "approval:always");
        assert!(matches!(recorded, Some(ApprovalDecision::AllowForSession)), "{recorded:?}");

        let answer = ApprovalDecision::Allow {
            updated_input: Some(json!({ "answers": { "interaction_1": "SQLite" } })),
            updated_permissions: None,
        };
        let (opened, reply) = turn(&provider, &mut events, &thread, "ask-question", Some(answer)).await;
        assert_eq!((opened.as_deref(), reply.as_str()), (Some("user-input"), "answer:opt-b"));
        provider.stop_session(thread).await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ask_first_never_grants_allow_always_and_holds_default_mode() {
        let (provider, mut events, thread, _root) = started("ask").await;
        let (opened, reply) = turn(
            &provider, &mut events, &thread, "need-approval", Some(ApprovalDecision::AllowForSession),
        ).await;
        assert_eq!((opened.as_deref(), reply.as_str()), (Some("tool_approval"), "approval:once"));

        // Antigravity widening itself to accept-edits is switched back.
        turn(&provider, &mut events, &thread, "self-mode:accept-edits", None).await;
        let mut mode = String::new();
        for _ in 0..20 {
            mode = turn(&provider, &mut events, &thread, "report", None).await.1;
            if mode.starts_with("mode:default") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(mode.starts_with("mode:default"), "{mode}");
        provider.stop_session(thread).await.unwrap();
    }

    /// Plan holds until the user leaves it, and a correction that races the
    /// user's own switch to Plan never undoes it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn plan_survives_native_exits_and_racing_corrections() {
        let (provider, mut events, thread, _root) = started("ask").await;
        for _ in 0..5 {
            provider.set_permission_mode(thread.clone(), "ask".into()).await.unwrap();
            // The widening spawns a correction to `default` while the user
            // switches to Plan; whichever runs first, Plan must win.
            provider.send_turn(send(&thread, "self-mode:auto")).await.unwrap();
            provider.set_permission_mode(thread.clone(), "plan".into()).await.unwrap();
            wait_for_turn(&mut events).await;
            assert_eq!(report_mode(&provider, &mut events, &thread).await, "plan");
        }
        // Antigravity leaving plan on its own is put back.
        turn(&provider, &mut events, &thread, "self-mode:default", None).await;
        assert_eq!(report_mode(&provider, &mut events, &thread).await, "plan");
        provider.stop_session(thread).await.unwrap();
    }

    /// Antigravity acknowledges Plan and then switches itself to `auto`; the
    /// acknowledgement is committed only after that newer report has been
    /// applied, the exact interleaving that must not hide the drift.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_newer_native_report_outlives_the_acknowledged_mode() {
        let (provider, mut events, thread, _root) = started("ask").await;
        turn(&provider, &mut events, &thread, "arm-drift", None).await;
        crate::agent_provider::acp::session::antigravity_test_gate::hold_mode_commits_for(&thread.0);
        provider.set_permission_mode(thread.clone(), "plan".into()).await.unwrap();
        assert_eq!(report_mode(&provider, &mut events, &thread).await, "plan");
        provider.stop_session(thread).await.unwrap();
    }

    /// Full access → Plan while Antigravity drifts to `auto` mid-switch: the
    /// drift is judged against the old (Full access) policy, so the switch
    /// itself must correct it before returning, with no prompt involved.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn switching_policy_corrects_a_drift_judged_by_the_old_policy() {
        let log = tempfile::NamedTempFile::new().unwrap();
        let (provider, mut events, thread, _root) = started_with("agent", Some(log.path())).await;
        turn(&provider, &mut events, &thread, "arm-drift", None).await;
        crate::agent_provider::acp::session::antigravity_test_gate::hold_mode_commits_for(&thread.0);
        provider.set_permission_mode(thread.clone(), "plan".into()).await.unwrap();
        let modes = std::fs::read_to_string(log.path()).unwrap();
        assert_eq!(modes.lines().last(), Some("plan"), "{modes}");
        provider.stop_session(thread).await.unwrap();
    }

    /// A `need-lasting-approval` turn answered with `decision`: whether the
    /// request was flagged for exact options, the recorded decision, and
    /// the fixture's reply.
    async fn lasting_turn(
        provider: &AntigravityAgentProvider,
        events: &mut ProviderEventStream,
        thread: &ThreadId,
        decision: ApprovalDecision,
    ) -> (bool, Option<ApprovalDecision>, String) {
        provider.send_turn(send(thread, "need-lasting-approval")).await.unwrap();
        let (mut flagged, mut recorded, mut reply) = (false, None, String::new());
        let mut completed = false;
        let mut decision = Some(decision);
        tokio::time::timeout(Duration::from_secs(20), async {
            while let Some(event) = events.next().await {
                match event {
                    ProviderRuntimeEvent::RequestOpened { request_id, payload, .. } => {
                        flagged = payload["_codemuxExactOptions"] == json!(true);
                        let decision = decision.take().expect("one request");
                        provider.respond_to_request(thread.clone(), request_id, decision).await.unwrap();
                    }
                    ProviderRuntimeEvent::RequestResolved { decision, .. } => {
                        recorded = Some(decision);
                        if completed {
                            return;
                        }
                    }
                    ProviderRuntimeEvent::ItemCompleted { item: CompletedItem::AssistantText { text }, .. } => reply = text,
                    // The answer is recorded after it is written to the agent,
                    // so the turn it releases can complete first.
                    ProviderRuntimeEvent::TurnCompleted { .. } if recorded.is_some() => return,
                    ProviderRuntimeEvent::TurnCompleted { .. } => completed = true,
                    _ => {}
                }
            }
        })
        .await
        .expect("turn timed out");
        (flagged, recorded, reply)
    }

    async fn wait_for_turn(events: &mut ProviderEventStream) {
        tokio::time::timeout(Duration::from_secs(20), async {
            while let Some(event) = events.next().await {
                if matches!(event, ProviderRuntimeEvent::TurnCompleted { .. }) {
                    return;
                }
            }
        })
        .await
        .expect("turn timed out");
    }

    /// The fixture's native mode once any correction has landed.
    async fn report_mode(
        provider: &AntigravityAgentProvider,
        events: &mut ProviderEventStream,
        thread: &ThreadId,
    ) -> String {
        // `report` itself enforces the chat's mode before it is sent.
        let reply = turn(provider, events, thread, "report", None).await.1;
        reply
            .strip_prefix("mode:")
            .and_then(|rest| rest.split_whitespace().next())
            .unwrap_or_default()
            .to_string()
    }
}
