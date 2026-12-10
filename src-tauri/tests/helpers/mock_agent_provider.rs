//! In-test mock implementation of [`AgentProvider`].
//!
//! Records every trait call on a shared [`MockAgentCalls`] log and
//! lets tests pre-seed the return values for the fallible methods.
//! The broadcaster is exposed via [`MockAgentProvider::event_tx`] so
//! tests can fan canonical events through the provider's stream and
//! observe the event bridge behavior.

use std::collections::HashSet;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures_core::Stream;
use tokio::sync::broadcast;

use codemux_lib::agent_provider::{
    AgentProvider, ApprovalDecision, ProviderCapabilities, ProviderError, ProviderEventStream,
    ProviderKind, ProviderRuntimeEvent, ProviderSession, ProviderSessionId, RequestId,
    SendTurnInput, SessionStatus, StartSessionInput, ThreadId, TurnId, TurnStartResult,
};

/// One recorded trait-method call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MockCall {
    StartSession(ThreadId),
    SendTurn(ThreadId, String),
    InterruptTurn(ThreadId, Option<TurnId>),
    RespondToRequest(ThreadId, RequestId),
    SetModel(ThreadId, String),
    SetFastMode(ThreadId, bool),
    SetServiceTier(ThreadId, String),
    SetPermissionMode(ThreadId, String),
    RollbackConversation(ThreadId, u32),
    StopSession(ThreadId),
    ListSessions,
    AnswerQuestion(ThreadId, String),
}

/// Shared log of calls observed by one [`MockAgentProvider`].
#[derive(Default, Clone)]
pub struct MockAgentCalls(pub Arc<Mutex<Vec<MockCall>>>);

impl MockAgentCalls {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn snapshot(&self) -> Vec<MockCall> {
        self.0.lock().unwrap().clone()
    }

    fn push(&self, call: MockCall) {
        self.0.lock().unwrap().push(call);
    }
}

/// How a faulted mock answers `interrupt_turn`.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub enum InterruptFault {
    /// Reject the interrupt as a transport failure.
    Fail(String),
    /// Never answer the interrupt.
    Hang,
}

/// Mock provider.
///
/// Construct one per test; it is cheap to clone via `Arc`. The
/// `kind` field determines what
/// [`AgentProvider::kind`](codemux_lib::agent_provider::AgentProvider::kind)
/// returns so the ProviderRegistry routes to the right mock.
pub struct MockAgentProvider {
    kind: ProviderKind,
    report_sessions: std::sync::atomic::AtomicBool,
    pub async_questions: bool,
    pub calls: MockAgentCalls,
    pub event_tx: broadcast::Sender<ProviderRuntimeEvent>,
    /// Live-session registry so `has_session` mirrors a real adapter:
    /// `start_session` inserts, `stop_session` removes.
    live: Arc<Mutex<HashSet<ThreadId>>>,
    rollback_error: Arc<Mutex<Option<String>>>,
    fast_mode_error: Mutex<Option<ProviderError>>,
    start_error: Mutex<Option<ProviderError>>,
    send_gate: Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
    accepted_gate: Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
    start_gate: Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
    stop_gate: Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
    stop_error: Mutex<Option<ProviderError>>,
    /// What every `interrupt_turn` does instead of acknowledging.
    interrupt_fault: Mutex<Option<InterruptFault>>,
    /// Threads `turn_active` reports as running a turn. The mock never
    /// runs turns itself, so tests set this to stand in for one.
    active_turns: Mutex<HashSet<ThreadId>>,
    send_error: Mutex<Option<ProviderError>>,
    send_error_after_accept: Mutex<Option<ProviderError>>,
    /// Every `StartSessionInput` received, in order, so tests can assert
    /// on what the command layer actually handed the provider (workspace
    /// id, env overlay, resume cursor) rather than only that it was called.
    start_inputs: Arc<Mutex<Vec<StartSessionInput>>>,
    queue_next_send: std::sync::atomic::AtomicBool,
    queued_input: Mutex<Option<SendTurnInput>>,
    /// Every decision `respond_to_request` received, in order.
    decisions: Mutex<Vec<ApprovalDecision>>,
}

impl MockAgentProvider {
    pub fn enable_session_listing(&self){self.report_sessions.store(true,std::sync::atomic::Ordering::SeqCst);}
    pub fn new(kind: ProviderKind) -> Self {
        let (event_tx, _rx) = broadcast::channel(64);
        Self {
            kind,
            report_sessions: std::sync::atomic::AtomicBool::new(false),
            async_questions: false,
            calls: MockAgentCalls::new(),
            event_tx,
            live: Arc::new(Mutex::new(HashSet::new())),
            rollback_error: Arc::new(Mutex::new(None)),
            fast_mode_error: Mutex::new(None),
            start_error: Mutex::new(None),
            send_gate: Mutex::new(None),
            start_gate: Mutex::new(None),
            stop_gate: Mutex::new(None),
            stop_error: Mutex::new(None),
            interrupt_fault: Mutex::new(None),
            accepted_gate: Mutex::new(None),
            active_turns: Mutex::new(HashSet::new()),
            send_error: Mutex::new(None),
            send_error_after_accept: Mutex::new(None),
            start_inputs: Arc::new(Mutex::new(Vec::new())),
            queue_next_send: std::sync::atomic::AtomicBool::new(false),
            queued_input: Mutex::new(None),
            decisions: Mutex::new(Vec::new()),
        }
    }

    /// Snapshot of every decision `respond_to_request` received so far.
    #[allow(dead_code)]
    pub fn decisions(&self) -> Vec<ApprovalDecision> {
        self.decisions.lock().unwrap().clone()
    }

    /// Queue without dispatching, as profile-serialized adapters do.
    #[allow(dead_code)]
    pub fn queue_next_send(&self) {
        self.queue_next_send.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    #[allow(dead_code)]
    pub fn take_queued_input(&self) -> SendTurnInput {
        self.queued_input.lock().unwrap().take().expect("queued send")
    }

    /// Snapshot of every `start_session` input received so far.
    #[allow(dead_code)]
    pub fn start_inputs(&self) -> Vec<StartSessionInput> {
        self.start_inputs.lock().unwrap().clone()
    }

    #[allow(dead_code)]
    pub fn fail_next_rollback(&self, message: impl Into<String>) {
        *self.rollback_error.lock().unwrap() = Some(message.into());
    }

    #[allow(dead_code)]
    pub fn fail_next_fast_mode(&self, error: ProviderError) {
        *self.fast_mode_error.lock().unwrap() = Some(error);
    }

    /// Make the next `start_session` fail with `error`.
    #[allow(dead_code)]
    pub fn fail_next_start(&self, error: ProviderError) {
        *self.start_error.lock().unwrap() = Some(error);
    }

    /// Keep the next `start_session` in flight until the returned release
    /// is notified (a slow CLI start). The first notify fires on entry.
    #[allow(dead_code)]
    pub fn hold_next_start(&self) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *self.start_gate.lock().unwrap() = Some((entered.clone(), release.clone()));
        (entered, release)
    }

    /// Keep the next `stop_session` in flight until the returned release is
    /// notified (a slow shutdown). The first notify fires on entry.
    #[allow(dead_code)]
    pub fn hold_next_stop(&self) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *self.stop_gate.lock().unwrap() = Some((entered.clone(), release.clone()));
        (entered, release)
    }

    /// Make the next `stop_session` fail with `error`, leaving the session up.
    #[allow(dead_code)]
    pub fn fail_next_stop(&self, error: ProviderError) {
        *self.stop_error.lock().unwrap() = Some(error);
    }

    /// Make every later `interrupt_turn` misbehave, standing in for a wedged
    /// provider that never stops on its own.
    #[allow(dead_code)]
    pub fn fault_interrupts(&self, fault: InterruptFault) {
        *self.interrupt_fault.lock().unwrap() = Some(fault);
    }

    /// Barrier after the provider has accepted the request, before its ACK.
    #[allow(dead_code)]
    pub fn hold_next_ack(&self) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let accepted = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *self.accepted_gate.lock().unwrap() = Some((accepted.clone(), release.clone()));
        (accepted, release)
    }

    /// Report a turn in flight (or not) on `thread` from `turn_active`.
    #[allow(dead_code)]
    pub fn set_turn_active(&self, thread: &str, active: bool) {
        let mut turns = self.active_turns.lock().unwrap();
        if active {
            turns.insert(ThreadId(thread.into()));
        } else {
            turns.remove(&ThreadId(thread.into()));
        }
    }

    /// Keep one dispatch in flight while a test drives concurrent commands.
    #[allow(dead_code)]
    pub fn hold_next_send(&self) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *self.send_gate.lock().unwrap() = Some((entered.clone(), release.clone()));
        (entered, release)
    }

    /// Reject the next `send_turn` (after any held gate releases).
    #[allow(dead_code)]
    pub fn fail_next_send(&self, error: ProviderError) {
        *self.send_error.lock().unwrap() = Some(error);
    }

    pub fn fail_next_send_after_accept(&self, error: ProviderError) {
        *self.send_error_after_accept.lock().unwrap() = Some(error);
    }

    /// Convenience: emit a runtime event via the broadcaster, the
    /// same path a real provider would use.
    #[allow(dead_code)]
    pub fn emit(&self, event: ProviderRuntimeEvent) {
        let _ = self.event_tx.send(event);
    }
}

#[async_trait]
impl AgentProvider for MockAgentProvider {
    fn kind(&self) -> ProviderKind {
        self.kind
    }

    fn supports_async_questions(&self) -> bool {
        self.async_questions
    }

    async fn answer_question(
        &self,
        input: codemux_lib::agent_provider::AnswerQuestionInput,
    ) -> Result<
        codemux_lib::agent_provider::QuestionDelivery,
        codemux_lib::agent_provider::QuestionDeliveryError,
    > {
        self.calls.push(MockCall::AnswerQuestion(
            input.thread_id,
            input.submission_id,
        ));
        tokio::task::yield_now().await;
        Ok(codemux_lib::agent_provider::QuestionDelivery::Inflight {
            turn_id: TurnId("native-turn".into()),
        })
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            supports_mid_session_model_change: true,
            supports_mid_session_permission_change: true,
            supports_synchronous_tool_approval: true,
            supports_interrupt: true,
            supports_session_resume: true,
            supports_conversation_rollback: true,
        }
    }

    async fn start_session(
        &self,
        input: StartSessionInput,
    ) -> Result<ProviderSession, ProviderError> {
        let gate = self.start_gate.lock().unwrap().take();
        if let Some((entered, release)) = gate {
            entered.notify_one();
            release.notified().await;
        }
        self.calls
            .push(MockCall::StartSession(input.thread_id.clone()));
        self.start_inputs.lock().unwrap().push(input.clone());
        if let Some(error) = self.start_error.lock().unwrap().take() {
            return Err(error);
        }
        self.live.lock().unwrap().insert(input.thread_id.clone());
        Ok(ProviderSession {
            thread_id: input.thread_id.clone(),
            provider: self.kind,
            session_id: ProviderSessionId(format!("mock-{}", input.thread_id.0)),
            status: SessionStatus::Ready,
            resume_cursor: None,
        })
    }

    async fn send_turn(&self, input: SendTurnInput) -> Result<TurnStartResult, ProviderError> {
        if self.queue_next_send.swap(false, std::sync::atomic::Ordering::SeqCst) {
            *self.queued_input.lock().unwrap() = Some(input);
            // Unique per send: the event bridge keys queued messages by this ID
            // process-wide, and tests run in parallel.
            let queued_id = format!("deferred-native-queue-{}", uuid::Uuid::new_v4());
            return Ok(TurnStartResult { steered: false, turn_id: TurnId(String::new()), queued_id: Some(queued_id) });
        }
        let gate = self.send_gate.lock().unwrap().take();
        if let Some((entered, release)) = gate {
            entered.notify_one();
            release.notified().await;
        }
        if let Some(error) = self.send_error.lock().unwrap().take() {
            return Err(error);
        }
        let checkpoint = input.turn_checkpoint.clone();
        if let Some(checkpoint) = checkpoint.as_ref() {
            checkpoint.prepare().await;
            if let Err(error) = checkpoint.authorize_dispatch() {
                checkpoint.abort().await;
                return Err(error);
            }
        }
        if let Some(guard) = &input.dispatch_guard {
            let mut wire = Vec::new();
            let poll=guard.poll_first(&mut || std::task::Poll::Ready(std::io::Write::write(&mut wire,b"prompt")))
                .map_err(|message|ProviderError::ValidationError {message})?;
            assert!(matches!(poll,std::task::Poll::Ready(Ok(_))));
            guard.accepted().map_err(|message|ProviderError::ValidationError {message})?;
        }
        self.calls
            .push(MockCall::SendTurn(input.thread_id.clone(), input.text));
        let accepted_gate = self.accepted_gate.lock().unwrap().take();
        if let Some((accepted, release)) = accepted_gate {
            accepted.notify_one();
            release.notified().await;
        }
        let after_accept = self.send_error_after_accept.lock().unwrap().take();
        if let Some(error) = after_accept {
            if let Some(checkpoint) = checkpoint.as_ref() {
                checkpoint.abort().await;
            }
            return Err(error);
        }
        if let Some(checkpoint) = checkpoint.as_ref() {
            checkpoint.commit().await;
            if matches!(self.kind,ProviderKind::Cursor|ProviderKind::Grok|ProviderKind::Hermes|ProviderKind::Acp) {
                checkpoint.accepted(&TurnId("mock-turn".into())).await;
            }
        }
        Ok(TurnStartResult {
            steered: false,
            turn_id: TurnId("mock-turn".into()),
            queued_id: None,
        })
    }

    async fn interrupt_turn(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
    ) -> Result<(), ProviderError> {
        self.calls.push(MockCall::InterruptTurn(thread_id, turn_id));
        let fault = self.interrupt_fault.lock().unwrap().clone();
        match fault {
            None => Ok(()),
            Some(InterruptFault::Fail(message)) => Err(ProviderError::RpcError { message }),
            Some(InterruptFault::Hang) => std::future::pending().await,
        }
    }

    async fn respond_to_request(
        &self,
        thread_id: ThreadId,
        request_id: RequestId,
        decision: ApprovalDecision,
    ) -> Result<(), ProviderError> {
        self.decisions.lock().unwrap().push(decision);
        self.calls
            .push(MockCall::RespondToRequest(thread_id, request_id));
        Ok(())
    }

    async fn set_model(&self, thread_id: ThreadId, model: String) -> Result<(), ProviderError> {
        self.calls.push(MockCall::SetModel(thread_id, model));
        Ok(())
    }

    async fn set_fast_mode(
        &self,
        thread_id: ThreadId,
        fast_mode: bool,
    ) -> Result<(), ProviderError> {
        self.calls.push(MockCall::SetFastMode(thread_id, fast_mode));
        match self.fast_mode_error.lock().unwrap().take() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    async fn set_service_tier(
        &self,
        thread_id: ThreadId,
        tier: String,
    ) -> Result<(), ProviderError> {
        if self.kind != ProviderKind::Codex {
            return match tier.as_str() {
                "default" => self.set_fast_mode(thread_id, false).await,
                "fast" => self.set_fast_mode(thread_id, true).await,
                _ => Err(ProviderError::ValidationError {
                    message: "unsupported tier".into(),
                }),
            };
        }
        self.calls.push(MockCall::SetServiceTier(thread_id, tier));
        match self.fast_mode_error.lock().unwrap().take() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    async fn set_permission_mode(
        &self,
        thread_id: ThreadId,
        mode: String,
    ) -> Result<(), ProviderError> {
        self.calls
            .push(MockCall::SetPermissionMode(thread_id, mode));
        Ok(())
    }

    async fn stop_session(&self, thread_id: ThreadId) -> Result<(), ProviderError> {
        let gate = self.stop_gate.lock().unwrap().take();
        if let Some((entered, release)) = gate {
            entered.notify_one();
            release.notified().await;
        }
        if let Some(error) = self.stop_error.lock().unwrap().take() {
            return Err(error);
        }
        self.live.lock().unwrap().remove(&thread_id);
        self.calls.push(MockCall::StopSession(thread_id));
        Ok(())
    }

    async fn has_session(&self, thread_id: &ThreadId) -> bool {
        self.live.lock().unwrap().contains(thread_id)
    }

    async fn turn_active(&self, thread_id: &ThreadId) -> bool {
        self.active_turns.lock().unwrap().contains(thread_id)
    }

    async fn rollback_conversation(
        &self,
        thread_id: ThreadId,
        num_turns: u32,
    ) -> Result<(), ProviderError> {
        self.calls
            .push(MockCall::RollbackConversation(thread_id, num_turns));
        if let Some(message) = self.rollback_error.lock().unwrap().take() {
            return Err(ProviderError::RpcError { message });
        }
        Ok(())
    }

    async fn list_sessions(&self) -> Result<Vec<ProviderSession>, ProviderError> {
        self.calls.push(MockCall::ListSessions);
        if self.report_sessions.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(self.live.lock().unwrap().iter().map(|thread|ProviderSession {thread_id:thread.clone(),provider:self.kind,session_id:ProviderSessionId(format!("mock-{}",thread.0)),status:SessionStatus::Ready,resume_cursor:None}).collect());
        }
        Ok(vec![])
    }

    fn event_stream(&self) -> ProviderEventStream {
        let rx = self.event_tx.subscribe();
        let stream = futures_util::stream::unfold(rx, |mut rx| async move {
            loop {
                match rx.recv().await {
                    Ok(item) => return Some((item, rx)),
                    Err(broadcast::error::RecvError::Closed) => return None,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                }
            }
        });
        Box::pin(stream) as Pin<Box<dyn Stream<Item = ProviderRuntimeEvent> + Send + 'static>>
    }
}
