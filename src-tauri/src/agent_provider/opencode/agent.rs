use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::{broadcast, Mutex, RwLock};

use crate::agent_provider::events::ProviderRuntimeEvent;
use crate::agent_provider::provider::{AgentProvider, ProviderEventStream};
use crate::agent_provider::types::{
    ApprovalDecision, ProviderCapabilities, ProviderKind, ProviderSession, RequestId,
    SendTurnInput, SessionStatus, StartSessionInput, ThreadId, TurnId, TurnStartResult,
};
use crate::agent_provider::ProviderError;

use super::manager::OpenCodeServerManager;
use super::session::OpenCodeSession;
use super::translate::OpenCodeUsageState;

#[derive(Debug, Clone)]
pub struct OpenCodeProviderConfig {
    pub event_channel_capacity: usize,
    pub mcp_registry: Option<crate::mcp::registry::McpRegistry>,
}

impl Default for OpenCodeProviderConfig {
    fn default() -> Self {
        Self {
            event_channel_capacity: 1024,
            mcp_registry: None,
        }
    }
}

pub fn resume_cursor_for(
    session_id: &crate::agent_provider::ProviderSessionId,
) -> serde_json::Value {
    serde_json::json!({ "resume": session_id.0 })
}

pub struct OpenCodeAgentProvider {
    manager: Arc<OpenCodeServerManager>,
    sessions: Arc<RwLock<HashMap<ThreadId, Arc<OpenCodeSession>>>>,
    managed_sessions: Arc<
        RwLock<HashMap<ThreadId, Arc<crate::agent_provider::managed_bridge::ManagedBridgeSession>>>,
    >,
    event_tx: broadcast::Sender<ProviderRuntimeEvent>,
    mcp_registry: Option<crate::mcp::registry::McpRegistry>,
    /// Token accounting keyed by **OpenCode session id**, outliving the
    /// `OpenCodeSession` objects that use it.
    ///
    /// `OpenCodeUsageState` holds the per-message high-water marks that
    /// stop OpenCode's incremental re-broadcasts of one assistant message
    /// from being counted twice. Those marks used to die with the session
    /// object — but a session rebuild (the SSE listener exhausting its
    /// reconnect attempts against a still-live server, then the next send
    /// resuming) **readopts the same OpenCode session id** with a virgin
    /// usage state. Any `message.updated` for a still-growing assistant
    /// message then re-billed its whole cumulative block.
    ///
    /// Keying by session id instead of by session object closes that: a
    /// readopted id gets its own marks back. An app restart cannot reach
    /// the bug at all — the OpenCode server is `kill_on_drop` and dies
    /// with the process, so no in-flight message survives to be
    /// re-broadcast — which is why this in-memory map is sufficient and
    /// no durable per-message baseline is needed.
    usage_states: Arc<RwLock<HashMap<String, Arc<Mutex<OpenCodeUsageState>>>>>,
    agents: RwLock<HashMap<ThreadId, &'static str>>,
}

impl OpenCodeAgentProvider {
    pub fn new(manager: Arc<OpenCodeServerManager>, config: OpenCodeProviderConfig) -> Self {
        let capacity = config.event_channel_capacity.max(16);
        let (event_tx, _) = broadcast::channel(capacity);
        Self {
            manager,
            sessions: Arc::new(RwLock::new(HashMap::new())),
            managed_sessions: Arc::new(RwLock::new(HashMap::new())),
            event_tx,
            mcp_registry: config.mcp_registry,
            usage_states: Arc::new(RwLock::new(HashMap::new())),
            agents: RwLock::new(HashMap::new()),
        }
    }

    async fn lookup(&self, thread_id: &ThreadId) -> Result<Arc<OpenCodeSession>, ProviderError> {
        let sessions = self.sessions.read().await;
        sessions
            .get(thread_id)
            .cloned()
            .ok_or_else(|| ProviderError::SessionNotFound {
                thread_id: thread_id.clone(),
            })
    }
}

impl Drop for OpenCodeAgentProvider {
    fn drop(&mut self) {
        let sessions = Arc::clone(&self.sessions);
        let managed_sessions = Arc::clone(&self.managed_sessions);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let map = {
                    let mut guard = sessions.write().await;
                    std::mem::take(&mut *guard)
                };
                for (_, session) in map {
                    let _ = session.shutdown().await;
                }
                for (_, session) in std::mem::take(&mut *managed_sessions.write().await) {
                    let _ = session.shutdown_managed().await;
                }
            });
        }
    }
}

#[async_trait]
impl AgentProvider for OpenCodeAgentProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::OpenCode
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            supports_mid_session_model_change: true,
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
        let thread_id = input.thread_id.clone();
        if let Some(context) = crate::agent_provider::managed::lookup_session(&thread_id) {
            if self.sessions.read().await.contains_key(&thread_id)
                || self.managed_sessions.read().await.contains_key(&thread_id)
            {
                return Err(ProviderError::ValidationError {
                    message: "OpenCode thread already has a session".into(),
                });
            }
            let session = super::managed::spawn(input, context, self.event_tx.clone()).await?;
            let ordinary = self.sessions.read().await;
            let mut managed = self.managed_sessions.write().await;
            if ordinary.contains_key(&thread_id) || managed.contains_key(&thread_id) {
                drop(managed);
                drop(ordinary);
                session.shutdown_managed().await?;
                return Err(ProviderError::ValidationError {
                    message: "OpenCode thread already has a session".into(),
                });
            }
            managed.insert(thread_id, Arc::clone(&session));
            drop(managed);
            drop(ordinary);
            return Ok(session.provider_session().await);
        }
        if self.managed_sessions.read().await.contains_key(&thread_id) {
            return Err(ProviderError::ValidationError {
                message: "OpenCode thread already has a managed session".into(),
            });
        }
        let existing = self.sessions.read().await.get(&thread_id).cloned();
        if let Some(existing) = existing {
            if !existing.is_dead() {
                return Err(ProviderError::ValidationError {
                    message: format!(
                        "opencode session already exists for thread {:?}",
                        thread_id.0
                    ),
                });
            }
            if existing.has_unconfirmed_native_admissions().await {
                existing.shutdown().await?;
            }
            existing.handoff_dead_attachment().await?;
            let mut sessions = self.sessions.write().await;
            if sessions
                .get(&thread_id)
                .is_some_and(|current| Arc::ptr_eq(current, &existing))
            {
                sessions.remove(&thread_id);
            } else if sessions.contains_key(&thread_id) {
                return Err(ProviderError::ValidationError {
                    message: "OpenCode session was replaced during rebuild".into(),
                });
            }
        }
        let resume_session_id = input
            .resume_cursor
            .as_ref()
            .and_then(super::session::resume_session_id_from_cursor);
        let carried_usage = match resume_session_id.as_ref() {
            Some(id) => self.usage_states.read().await.get(id).cloned(),
            None => None,
        };
        let session = OpenCodeSession::start(
            self.manager.clone(),
            self.mcp_registry.clone(),
            thread_id.clone(),
            input.model.clone(),
            input.effort.clone(),
            resume_session_id,
            self.event_tx.clone(),
            carried_usage,
            Some(input.cwd.clone()),
            input.workspace_id.clone(),
        )
        .await?;
        if let Some(agent) = self.agents.read().await.get(&thread_id).copied() {
            *session.agent.lock().await = Some(agent);
        }
        let provider_session_id = session.provider_session_id.clone();
        {
            let mut usage_states = self.usage_states.write().await;
            usage_states.insert(provider_session_id.0.clone(), session.usage_state());
        }
        {
            let mut sessions = self.sessions.write().await;
            sessions.insert(thread_id.clone(), Arc::clone(&session));
        }
        Ok(ProviderSession {
            thread_id,
            provider: ProviderKind::OpenCode,
            session_id: provider_session_id.clone(),
            status: SessionStatus::Ready,
            resume_cursor: Some(resume_cursor_for(&provider_session_id)),
        })
    }

    async fn send_turn(&self, input: SendTurnInput) -> Result<TurnStartResult, ProviderError> {
        if let Some(session) = self
            .managed_sessions
            .read()
            .await
            .get(&input.thread_id)
            .cloned()
        {
            return session.send_turn(input).await;
        }
        let session = self.lookup(&input.thread_id).await?;
        session.enqueue_or_send(input).await
    }

    async fn steer_turn(&self, input: SendTurnInput) -> Result<TurnStartResult, ProviderError> {
        self.lookup(&input.thread_id).await?.steer_turn(input).await
    }

    async fn cancel_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<bool, ProviderError> {
        Ok(self
            .lookup(&thread_id)
            .await?
            .cancel_queued(&queued_id)
            .await)
    }

    async fn send_queued_turn_now(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<(), ProviderError> {
        self.lookup(&thread_id)
            .await?
            .send_queued_now(&queued_id, false)
            .await
    }

    async fn steer_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
    ) -> Result<(), ProviderError> {
        self.lookup(&thread_id)
            .await?
            .send_queued_now(&queued_id, true)
            .await
    }

    async fn edit_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
        text: String,
    ) -> Result<bool, ProviderError> {
        self.lookup(&thread_id).await?.edit_queued(&queued_id, &text).await
    }

    async fn move_queued_turn(
        &self,
        thread_id: ThreadId,
        queued_id: String,
        before: Option<String>,
    ) -> Result<bool, ProviderError> {
        self.lookup(&thread_id)
            .await?
            .move_queued(&queued_id, before.as_deref())
            .await
    }

    async fn interrupt_turn(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
    ) -> Result<(), ProviderError> {
        if let Some(session) = self.managed_sessions.read().await.get(&thread_id).cloned() {
            return session.interrupt().await;
        }
        let session = self.lookup(&thread_id).await?;
        if turn_id.is_none() {
            session.hold_queue();
        }
        session.interrupt_selected(turn_id).await
    }

    async fn respond_to_request(
        &self,
        thread_id: ThreadId,
        request_id: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        let session = self.lookup(&thread_id).await?;
        session.respond_to_request(request_id, decision).await
    }

    fn pending_requests_survive_session_restart(&self) -> bool {
        true
    }

    async fn set_model(&self, thread_id: ThreadId, model: String) -> Result<(), ProviderError> {
        let session = self.lookup(&thread_id).await?;
        session.set_model(model).await
    }

    async fn set_permission_mode(
        &self,
        thread_id: ThreadId,
        mode: String,
    ) -> Result<(), ProviderError> {
        if self.managed_sessions.read().await.contains_key(&thread_id) {
            return Err(ProviderError::ValidationError {
                message: "OpenCode workflow sessions keep their configured agent".into(),
            });
        }
        let agent = if mode == "plan" { "plan" } else { "build" };
        let session = self.lookup(&thread_id).await;
        if let Ok(session) = &session {
            session.select_agent(agent).await?;
        }
        self.agents.write().await.insert(thread_id, agent);
        session.map(|_| ())
    }

    async fn stop_session(&self, thread_id: ThreadId) -> Result<(), ProviderError> {
        if self.managed_sessions.read().await.contains_key(&thread_id) {
            return self.stop_managed_session(thread_id).await;
        }
        self.agents.write().await.remove(&thread_id);
        let session = self
            .sessions
            .read()
            .await
            .get(&thread_id)
            .cloned()
            .ok_or_else(|| ProviderError::SessionNotFound {
                thread_id: thread_id.clone(),
            })?;
        session.shutdown().await?;
        let mut sessions = self.sessions.write().await;
        let removed = if sessions
            .get(&thread_id)
            .is_some_and(|current| Arc::ptr_eq(current, &session))
        {
            sessions.remove(&thread_id);
            true
        } else {
            false
        };
        drop(sessions);
        if removed {
            self.usage_states
                .write()
                .await
                .remove(&session.provider_session_id.0);
        }

        Ok(())
    }

    async fn has_session(&self, thread_id: &ThreadId) -> bool {
        if self
            .managed_sessions
            .read()
            .await
            .get(thread_id)
            .is_some_and(|session| !session.is_dead())
        {
            return true;
        }
        self.sessions
            .read()
            .await
            .get(thread_id)
            .is_some_and(|session| !session.is_dead())
    }

    async fn turn_active(&self, thread_id: &ThreadId) -> bool {
        if let Some(session) = self.managed_sessions.read().await.get(thread_id).cloned() {
            return session.turn_active().await;
        }
        let session = {
            let sessions = self.sessions.read().await;
            sessions.get(thread_id).cloned()
        };
        let Some(session) = session else {
            return false;
        };
        if session.is_dead() {
            return false;
        }
        session.turn_active().await
    }

    async fn list_sessions(&self) -> Result<Vec<ProviderSession>, ProviderError> {
        let sessions = self.sessions.read().await;
        let mut out = Vec::with_capacity(sessions.len());
        for (thread_id, session) in sessions.iter() {
            out.push(ProviderSession {
                thread_id: thread_id.clone(),
                provider: ProviderKind::OpenCode,
                session_id: session.provider_session_id.clone(),
                status: SessionStatus::Ready,
                resume_cursor: Some(resume_cursor_for(&session.provider_session_id)),
            });
        }
        for session in self.managed_sessions.read().await.values() {
            out.push(session.provider_session().await);
        }
        Ok(out)
    }

    fn managed_capabilities(&self) -> crate::agent_provider::managed::ManagedCapabilities {
        crate::agent_provider::managed::ManagedCapabilities {
            scoped_tools: true,
            native_fanout_disabled: true,
            enforced_read_only: true,
            isolated_writes: true,
            verified_stop: cfg!(target_os = "linux"),
        }
    }

    async fn stop_managed_session(&self, thread_id: ThreadId) -> Result<(), ProviderError> {
        let session = self
            .managed_sessions
            .read()
            .await
            .get(&thread_id)
            .cloned()
            .ok_or_else(|| ProviderError::SessionNotFound {
                thread_id: thread_id.clone(),
            })?;
        session.shutdown_managed().await?;
        self.managed_sessions.write().await.remove(&thread_id);
        Ok(())
    }

    fn event_stream(&self) -> ProviderEventStream {
        crate::agent_provider::provider::broadcast_event_stream(&self.event_tx, self.kind())
    }

    fn managed_event_stream(&self, thread_id: &ThreadId) -> ProviderEventStream {
        crate::agent_provider::managed_bridge::event_stream(&self.event_tx, thread_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn review_l4_opencode_selected_old_turn_does_not_abort_newer_turn() {
        let mut server = mockito::Server::new_async().await;
        let prompt = server
            .mock("POST", "/session/sess_1/prompt_async")
            .with_status(204)
            .create_async()
            .await;
        let abort = server
            .mock("POST", "/session/sess_1/abort")
            .with_status(200)
            .with_body("true")
            .expect(2)
            .create_async()
            .await;
        let (session, _, _) =
            super::super::session::tests::mock_session(server.url(), "pw".into(), "sess_1").await;
        let input = serde_json::from_value(
            serde_json::json!({"thread_id":"thread-1","text":"newer turn B","model_override":null}),
        )
        .unwrap();
        let newer = session.enqueue_or_send(input).await.unwrap();
        let provider = OpenCodeAgentProvider::new(
            Arc::new(OpenCodeServerManager::new()),
            OpenCodeProviderConfig::default(),
        );
        provider
            .sessions
            .write()
            .await
            .insert(ThreadId("thread-1".into()), session);
        let result = provider
            .interrupt_turn(
                ThreadId("thread-1".into()),
                Some(TurnId("retired-a".into())),
            )
            .await;
        assert!(
            result.is_err(),
            "selected old turn must be checked before session-scoped HTTP abort: {result:?}"
        );
        provider
            .interrupt_turn(ThreadId("thread-1".into()), Some(newer.turn_id))
            .await
            .unwrap();
        provider
            .interrupt_turn(ThreadId("thread-1".into()), None)
            .await
            .unwrap();
        prompt.assert_async().await;
        abort.assert_async().await;
    }

    #[tokio::test]
    async fn capabilities_match_documented_surface() {
        let provider = OpenCodeAgentProvider::new(
            Arc::new(OpenCodeServerManager::new()),
            OpenCodeProviderConfig::default(),
        );
        assert_eq!(provider.kind(), ProviderKind::OpenCode);
        assert!(provider.list_sessions().await.unwrap().is_empty());
        let caps = provider.capabilities();
        assert!(caps.supports_mid_session_model_change);
        assert!(caps.supports_mid_session_permission_change);
        assert!(caps.supports_synchronous_tool_approval);
        assert!(caps.supports_interrupt);
        assert!(caps.supports_session_resume);
    }

    #[tokio::test]
    async fn unknown_thread_returns_session_not_found() {
        let provider = OpenCodeAgentProvider::new(
            Arc::new(OpenCodeServerManager::new()),
            OpenCodeProviderConfig::default(),
        );
        let err = provider
            .interrupt_turn(ThreadId("nope".into()), None)
            .await
            .expect_err("must fail");
        match err {
            ProviderError::SessionNotFound { thread_id } => {
                assert_eq!(thread_id.0, "nope");
            }
            other => panic!("wrong error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn set_permission_mode_selects_the_agent_for_the_next_session() {
        let provider = OpenCodeAgentProvider::new(
            Arc::new(OpenCodeServerManager::new()),
            OpenCodeProviderConfig::default(),
        );
        let thread = ThreadId("t1".into());
        let err = provider
            .set_permission_mode(thread.clone(), "plan".into())
            .await
            .expect_err("no live session");
        assert!(matches!(err, ProviderError::SessionNotFound { .. }));
        assert_eq!(provider.agents.read().await.get(&thread), Some(&"plan"));
        let _ = provider
            .set_permission_mode(thread.clone(), "bypassPermissions".into())
            .await;
        assert_eq!(provider.agents.read().await.get(&thread), Some(&"build"));
        let _ = provider.stop_session(thread.clone()).await;
        assert_eq!(provider.agents.read().await.get(&thread), None);
    }

    #[test]
    fn resume_cursor_round_trips_through_the_command_layer_extractor() {
        use crate::agent_provider::ProviderSessionId;
        let cursor = resume_cursor_for(&ProviderSessionId("ses_abc".into()));
        assert_eq!(
            crate::commands::agent_chat::extract_sdk_session_id(&cursor),
            Some("ses_abc".to_string())
        );
        assert_eq!(
            super::super::session::resume_session_id_from_cursor(&cursor),
            Some("ses_abc".to_string())
        );
    }
}
