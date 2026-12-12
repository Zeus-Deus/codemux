//! Commands for conversation-owned questions. Approval callbacks are unchanged.
use std::sync::Arc;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use super::agent_chat::{
    ensure_live_session_guarded, fan_out_to_thread_channels, feature_flag_on, lookup_provider,
    native_thread_gate, run_checkpoints_enabled, AgentChatEventPayload, GitTurnDispatchCheckpoint,
    ProviderRegistry,
};
use crate::agent_control::{GuardedTurnCheckpoint, NativeControlGuard};
use crate::agent_provider::{
    AnswerQuestionInput, ProviderKind, ProviderRuntimeEvent, QuestionDelivery, QuestionDeliveryError,
    QuestionResolution, ThreadId, TurnDispatchCheckpoint,
};
use crate::database::DatabaseStore;
use crate::observability::ObservabilityStore;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum QuestionAction {
    Answer {
        answers: Vec<String>,
        submission_id: String,
        #[serde(default)]
        retry_unknown: bool,
        #[serde(default)]
        permission_mode_override: Option<String>,
    },
    Dismiss,
    Reopen,
    Reconcile,
}

pub(super) fn publish_attention<R: Runtime>(app: &AppHandle<R>) {
    let db: State<'_, DatabaseStore> = app.state();
    if let Ok(snapshot) = db.async_question_attention() {
        let _ = app.emit("agent-chat-question-attention", snapshot);
    }
}

#[tauri::command]
pub fn agent_chat_question_attention(
    db: State<'_, DatabaseStore>,
) -> Result<crate::database::async_questions::QuestionAttention, String> {
    db.async_question_attention()
}

fn change<R: Runtime>(
    app: &AppHandle<R>,
    thread_id: &ThreadId,
    question_id: &str,
    previous: &QuestionResolution,
    next: &QuestionResolution,
) -> Result<Option<i64>, String> {
    let db: State<'_, DatabaseStore> = app.state();
    let gate = native_thread_gate(app, &thread_id.0);
    let delivery = gate.transcript_delivery.lock().unwrap();
    let row_id = db.change_async_question(&thread_id.0, question_id, previous, next)?;
    if let Some(id) = row_id {
        let payload = AgentChatEventPayload {
            thread_id: thread_id.clone(),
            event: ProviderRuntimeEvent::QuestionResolved {
                thread_id: thread_id.clone(),
                question_id: question_id.into(),
                resolution: next.clone(),
            },
            persisted_id: Some(id),
            retained_images: Vec::new(),
        };
        let delegation_effects = super::delegation::observe(app, &payload.event, Some(id));
        publish_attention(app);
        fan_out_to_thread_channels(app, thread_id, &payload);
        drop(delivery);
        for effect in delegation_effects {
            effect.run(app);
        }
        crate::agent_control::wait::signal(Some(&thread_id.0));
    }
    Ok(row_id)
}

/// A question answer can start a turn without a message-delivery row. Its
/// authority must be captured before resume and retained through preparation.
struct AnswerCheckpoint<R: Runtime> {
    app: AppHandle<R>,
    thread: String,
    generation: u64,
    inner: Option<Arc<dyn TurnDispatchCheckpoint>>,
}
impl<R: Runtime> std::fmt::Debug for AnswerCheckpoint<R> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("AnswerCheckpoint") }
}
#[async_trait::async_trait]
impl<R: Runtime> TurnDispatchCheckpoint for AnswerCheckpoint<R> {
    fn native_stop_generation(&self) -> Result<u64, crate::agent_provider::ProviderError> {
        self.verify_dispatch()?;
        Ok(self.generation)
    }
    fn verify_dispatch(&self) -> Result<(), crate::agent_provider::ProviderError> {
        self.app.state::<DatabaseStore>().verify_delivery_generation(&self.thread, self.generation)
            .map_err(|message| crate::agent_provider::ProviderError::ValidationError { message })?;
        if let Some(inner) = &self.inner { inner.verify_dispatch()?; }
        Ok(())
    }
    fn authorize_dispatch(&self) -> Result<(), crate::agent_provider::ProviderError> {
        self.verify_dispatch()?;
        if let Some(inner) = &self.inner { inner.authorize_dispatch()?; }
        Ok(())
    }
    async fn prepare(&self) { if let Some(inner) = &self.inner { inner.prepare().await; } }
    async fn commit(&self) { if let Some(inner) = &self.inner { inner.commit().await; } }
    async fn abort(&self) { if let Some(inner) = &self.inner { inner.abort().await; } }
    async fn accepted(&self, turn: &crate::agent_provider::TurnId) { if let Some(inner) = &self.inner { inner.accepted(turn).await; } }
}

#[tauri::command]
pub async fn agent_chat_answer_question<R: Runtime>(
    app: AppHandle<R>,
    thread_id: ThreadId,
    question_id: String,
    action: QuestionAction,
) -> Result<QuestionResolution, String> {
    answer_question_guarded(app, thread_id, question_id, action, None).await
}

/// The question card's action, taken for an outside controller when
/// `control` is set. Its authority (grant, thread binding, mode ceiling and
/// live worker mode) is rechecked before the answer claims the question,
/// through any resume, and again at the provider's dispatch, so an answer
/// still waiting for delivery stops once that authority is withdrawn.
pub(crate) async fn answer_question_guarded<R: Runtime>(
    app: AppHandle<R>,
    thread_id: ThreadId,
    question_id: String,
    action: QuestionAction,
    control: Option<NativeControlGuard>,
) -> Result<QuestionResolution, String> {
    let observability: State<'_, ObservabilityStore> = app.state();
    feature_flag_on(&observability)?;
    let db: State<'_, DatabaseStore> = app.state();
    let record = db
        .get_agent_chat_session(&thread_id.0)
        .ok_or("Conversation no longer exists.")?;
    let provider_kind: ProviderKind = serde_json::from_value(serde_json::json!(record.provider))
        .map_err(|_| "Unknown conversation provider.")?;
    let generation = db.delivery_generation(&thread_id.0)?.0;
    let registry: State<'_, ProviderRegistry> = app.state();
    let provider = lookup_provider(&registry, provider_kind).await?;
    if !provider.supports_async_questions() {
        return Err("This provider does not support asynchronous questions.".into());
    }
    let (question, previous) = db.async_question(&thread_id.0, &question_id)?;
    if let Some(control) = &control {
        control.verify_target(provider_kind, &thread_id.0)?;
        control.verify(&app)?;
    }

    let permission_mode_override = match &action {
        QuestionAction::Answer { permission_mode_override, .. } => permission_mode_override.clone(),
        _ => None,
    };
    let (submission_id, answers, reconcile) = match action {
        QuestionAction::Dismiss | QuestionAction::Reopen => {
            let next = match (&action, &previous) {
                (
                    QuestionAction::Dismiss,
                    QuestionResolution::Pending | QuestionResolution::Failed { .. },
                ) => QuestionResolution::Dismissed,
                (QuestionAction::Reopen, QuestionResolution::Dismissed) => {
                    QuestionResolution::Pending
                }
                _ => return Ok(previous),
            };
            change(&app, &thread_id, &question_id, &previous, &next)?;
            return Ok(db.async_question(&thread_id.0, &question_id)?.1);
        }
        QuestionAction::Reconcile => match &previous {
            QuestionResolution::Submitting {
                submission_id,
                answers,
            }
            | QuestionResolution::Unknown {
                submission_id,
                answers,
                ..
            } => (submission_id.clone(), answers.clone(), true),
            _ => return Ok(previous),
        },
        QuestionAction::Answer {
            answers,
            submission_id,
            retry_unknown,
            ..
        } => {
            // Reject arbitrary oversized identifiers before they reach RPC or DB.
            uuid::Uuid::parse_str(&submission_id).map_err(|_| "Invalid submission ID.")?;
            question.answer_text(&answers)?;
            if !matches!(
                previous,
                QuestionResolution::Pending | QuestionResolution::Failed { .. }
            ) && !(retry_unknown && matches!(previous, QuestionResolution::Unknown { .. }))
            {
                return Ok(previous);
            }
            (submission_id, answers, false)
        }
    };
    // Claim before any await, including resume. A second window sees submitting.
    let submitting = QuestionResolution::Submitting {
        submission_id: submission_id.clone(),
        answers: answers.clone(),
    };
    if !reconcile && change(&app, &thread_id, &question_id, &previous, &submitting)?.is_none() {
        return Ok(db.async_question(&thread_id.0, &question_id)?.1);
    }
    let expected = if reconcile { previous } else { submitting };
    let resume = ensure_live_session_guarded(&app, provider_kind, &thread_id, true, control.as_ref()).await;
    let result = match resume {
        Err(message) => if reconcile { Err(QuestionDeliveryError::Unknown(message)) } else { Err(QuestionDeliveryError::Rejected(message)) },
        Ok(()) if reconcile => match provider.find_question_answer(thread_id.clone(), question.target.clone(), submission_id.clone()).await {
            Ok(Some(delivery)) => Ok(delivery),
            Ok(None) => Err(QuestionDeliveryError::Unknown("The answer was not found in the available provider history. Sending it again may duplicate it.".into())),
            Err(message) => Err(QuestionDeliveryError::Unknown(message)),
        },
        Ok(()) => {
            let checkpoint: Option<Arc<dyn TurnDispatchCheckpoint>> = if run_checkpoints_enabled() && provider.capabilities().supports_conversation_rollback {
                record.cwd.clone().map(|cwd| Arc::new(GitTurnDispatchCheckpoint::new(app.clone(), thread_id.0.clone(), record.workspace_id, cwd, Some(submission_id.clone()))) as Arc<dyn TurnDispatchCheckpoint>)
            } else { None };
            let checkpoint = Some(Arc::new(AnswerCheckpoint {app:app.clone(),thread:thread_id.0.clone(),generation,inner:checkpoint}) as Arc<dyn TurnDispatchCheckpoint>);
            let checkpoint = super::turn_diff::wrap_dispatch_checkpoint(&app, &thread_id.0, record.cwd, Some(&submission_id), checkpoint);
            let checkpoint = match control {
                Some(control) => Some(Arc::new(GuardedTurnCheckpoint { app: app.clone(), control, inner: checkpoint }) as Arc<dyn TurnDispatchCheckpoint>),
                None => checkpoint,
            };
            // Resume may have waited on the worker's startup. The provider
            // authorizes again at the wire, before `turn/steer` or a new turn.
            let ready = checkpoint.as_ref().map_or(Ok(()), |checkpoint| checkpoint.verify_dispatch());
            let delivered = match ready {
                Err(error) => Err(QuestionDeliveryError::Rejected(error.to_string())),
                Ok(()) => provider.answer_question(AnswerQuestionInput { thread_id: thread_id.clone(), question, answers: answers.clone(), submission_id: submission_id.clone(), checkpoint, permission_mode_override }).await,
            };
            if let Ok(QuestionDelivery::NewTurn { turn_id }) = &delivered {
                super::turn_diff::on_turn_bound(&app, &thread_id.0, Some(&submission_id), &turn_id.0);
            }
            delivered
        }
    };
    let resolution = match result {
        Ok(delivery) => QuestionResolution::Answered {
            submission_id: submission_id.clone(),
            answers,
            delivery,
        },
        Err(QuestionDeliveryError::Rejected(message)) => QuestionResolution::Failed {
            submission_id: submission_id.clone(),
            answers,
            message,
        },
        Err(QuestionDeliveryError::Unknown(message)) => QuestionResolution::Unknown {
            submission_id: submission_id.clone(),
            answers,
            message,
        },
    };
    let row_id = change(&app, &thread_id, &question_id, &expected, &resolution)?;
    if row_id.is_none() && matches!(resolution, QuestionResolution::Answered { .. }) {
        let current = db.async_question(&thread_id.0, &question_id)?.1;
        if matches!(&current, QuestionResolution::Unknown { submission_id: id, .. } | QuestionResolution::Submitting { submission_id: id, .. } if id == &submission_id)
        {
            change(&app, &thread_id, &question_id, &current, &resolution)?;
        }
    }
    // New turns retain the checkpoint captured immediately before dispatch.
    // Binding to this late acknowledgment would retain output from the turn
    // being reverted. Its client nonce already associates the reply bubble.
    Ok(db.async_question(&thread_id.0, &question_id)?.1)
}

// ── Agent-facing tool (Claude) ──────────────────────────────────────────
//
// Codex asks natively (`request_user_input_async`). Claude only has the
// blocking `AskUserQuestion`, so Codemux serves `ask_user_async`: the call
// validates and returns at once, the Claude stream translator turns the
// same `tool_use` block into the question card, and the answer reaches
// Claude later as an ordinary user message (see `ClaudeSession::answer_question`).

pub const ASK_USER_ASYNC_TOOL: &str = "ask_user_async";
pub const ASK_USER_ASYNC_REGISTRY_NAME: &str = "mcp__codemux__ask_user_async";

pub const ASK_USER_ASYNC_GUIDANCE: &str = "## Asking the user without stopping in Codemux\n\n\
When you need a decision or detail from the user but still have work that does not depend on it, call Codemux's \
`ask_user_async` tool (listed with an MCP prefix) instead of `AskUserQuestion`. It shows the question as a card and returns \
at once: keep working on everything the answer does not affect, and do not ask the same question in prose. \
The answer arrives later as a user message that quotes your question. If nothing useful remains before the answer, \
say so briefly and end your turn rather than waiting. Use `AskUserQuestion` only when you cannot take any further step without the answer.";

const ASK_USER_ASYNC_DESCRIPTION: &str = "Ask the user one to four questions without stopping your work. The questions appear as a card in the Codemux chat and this call returns immediately; it does not return the answer. Continue with anything the answer does not affect. The user's answer arrives later as a new user message in the form \"Question: ...\\nAnswer: ...\", possibly while you are still working. Prefer this over AskUserQuestion whenever some work can continue. Options are suggestions; the user can always type their own answer.";

fn ask_user_async_tool() -> crate::mcp::runtime::McpTool {
    crate::mcp::runtime::McpTool {
        name: ASK_USER_ASYNC_TOOL.into(),
        prefixed_name: crate::mcp::runtime::prefix_tool_name("codemux", ASK_USER_ASYNC_TOOL),
        server_id: "codemux-host".into(),
        description: Some(ASK_USER_ASYNC_DESCRIPTION.into()),
        input_schema: serde_json::json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "questions": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": crate::agent_provider::questions::MAX_ASYNC_QUESTIONS,
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "question": {"type": "string", "description": "The complete question, ending with a question mark."},
                            "options": {
                                "type": "array",
                                "maxItems": crate::agent_provider::questions::MAX_ASYNC_OPTIONS,
                                "items": {"type": "string"},
                                "description": "Optional short answers to offer. The user can always write their own."
                            }
                        },
                        "required": ["question"]
                    }
                },
                "context": {"type": "string", "description": "Optional: one or two sentences shown above the questions explaining why you ask."}
            },
            "required": ["questions"]
        }),
    }
}

/// Whether a provider-visible tool name is `ask_user_async`
/// (Claude registers host tools as `mcp__codemux__mcp__codemux__<name>`).
pub fn is_ask_user_async_name(name: &str) -> bool {
    name == ASK_USER_ASYNC_TOOL
        || name == ASK_USER_ASYNC_REGISTRY_NAME
        || name.ends_with(&format!("__{ASK_USER_ASYNC_REGISTRY_NAME}"))
}

/// Serves `ask_user_async` to Claude chats. Codex asks natively and other
/// providers cannot deliver an answer into their conversation.
pub struct AsyncQuestionHost;

impl crate::mcp::registry::HostTools for AsyncQuestionHost {
    fn tools_for(&self, caller: &crate::mcp::registry::HostCaller) -> Vec<crate::mcp::runtime::McpTool> {
        if caller.provider == ProviderKind::Claude {
            vec![ask_user_async_tool()]
        } else {
            Vec::new()
        }
    }

    fn call(
        &self,
        caller: &crate::mcp::registry::HostCaller,
        name: &str,
        arguments: &serde_json::Value,
    ) -> Option<serde_json::Value> {
        if name != ASK_USER_ASYNC_REGISTRY_NAME {
            return None;
        }
        let (text, is_error) = if caller.provider != ProviderKind::Claude {
            ("ask_user_async is not available to this chat.".to_string(), true)
        } else {
            match crate::agent_provider::questions::parse_async_question_args(arguments) {
                Ok(_) => (
                    "Shown to the user as a question card. This is not the answer. Do not wait or repeat the question in prose: continue any work that does not depend on it, or end your turn if none is left. The answer will arrive as a later user message.".to_string(),
                    false,
                ),
                Err(refusal) => (refusal, true),
            }
        };
        Some(serde_json::json!({ "content": [{ "type": "text", "text": text }], "isError": is_error }))
    }
}

#[cfg(test)]
mod ask_tool_tests {
    use super::*;
    use crate::mcp::registry::{HostCaller, HostTools};

    fn caller(provider: ProviderKind) -> HostCaller {
        HostCaller { control: None, thread_id: "t".into(), provider, workspace_id: None, permission_mode: None }
    }

    #[test]
    fn offered_to_claude_only_and_validates() {
        assert_eq!(AsyncQuestionHost.tools_for(&caller(ProviderKind::Claude)).len(), 1);
        assert!(AsyncQuestionHost.tools_for(&caller(ProviderKind::Codex)).is_empty());
        let ok = AsyncQuestionHost
            .call(&caller(ProviderKind::Claude), ASK_USER_ASYNC_REGISTRY_NAME, &serde_json::json!({"questions":[{"question":"Which DB?","options":["SQLite","Postgres"]}]}))
            .unwrap();
        assert_eq!(ok["isError"], false);
        let bad = AsyncQuestionHost
            .call(&caller(ProviderKind::Claude), ASK_USER_ASYNC_REGISTRY_NAME, &serde_json::json!({"questions":[]}))
            .unwrap();
        assert_eq!(bad["isError"], true);
        assert!(AsyncQuestionHost.call(&caller(ProviderKind::Claude), "mcp__codemux__other", &serde_json::json!({})).is_none());
        assert!(is_ask_user_async_name("mcp__codemux__mcp__codemux__ask_user_async"));
        assert!(!is_ask_user_async_name("mcp__other__ask_user"));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::agent_provider::{AgentProvider, UserQuestion, UserQuestionSet};

    #[test]
    fn review600_async_questions_dispatch_wrappers_reject_stop_after_admission() {
        let app = tauri::test::mock_app();
        app.manage(DatabaseStore::new_in_memory());
        let db = app.state::<DatabaseStore>();
        db.stop_message_deliveries("answer").unwrap();
        db.resume_message_delivery_thread("answer").unwrap();
        let generation = db.delivery_generation("answer").unwrap().0;
        let answer = Arc::new(AnswerCheckpoint {app:app.handle().clone(),thread:"answer".into(),generation,inner:None});
        let wrapped = super::super::turn_diff::wrap_dispatch_checkpoint(app.handle(), "answer", Some("/not-a-repo".into()), Some("answer-nonce"), Some(answer)).unwrap();
        assert_eq!(wrapped.native_stop_generation().unwrap(), generation);
        db.stop_message_deliveries("answer").unwrap();
        db.resume_message_delivery_thread("answer").unwrap();
        assert!(wrapped.authorize_dispatch().is_err());
        assert!(wrapped.native_stop_generation().is_err());
    }

    #[tokio::test]
    async fn review600_async_questions_idle_answer_after_stop_resume_keeps_durable_generation() {
        let binary = crate::test_isolation::fixture_bin("fake_codex_app_server");
        assert!(binary.exists(), "build the fake_codex_app_server test fixture first");
        for capture_diff in [false, true] {
            let app = tauri::test::mock_app();
            let root = tempfile::tempdir().unwrap();
            let thread = format!("review600-answer-{capture_diff}");
            let db = DatabaseStore::new_in_memory();
            let cwd = capture_diff.then(|| root.path().to_string_lossy().to_string());
            db.upsert_agent_chat_session(&thread, "workspace", cwd.as_deref(), "codex").unwrap();
            let question = UserQuestionSet { id:"q".into(),target:"c-1".into(),source_item_id:"q-1".into(),source_turn_id:"old-turn".into(),text:String::new(),subagent_id:None,questions:vec![UserQuestion {title:"Which storage?".into(),options:vec![]}] };
            db.record_async_question(&thread, &question).unwrap();
            db.stop_message_deliveries(&thread).unwrap();
            db.resume_message_delivery_thread(&thread).unwrap();
            let expected_generation = db.delivery_generation(&thread).unwrap().0;
            assert!(expected_generation > 0);
            let provider = Arc::new(crate::agent_provider::codex::CodexAgentProvider::new(crate::agent_provider::codex::CodexProviderConfig {codex_binary:binary.clone(), ..Default::default()}));
            let input = serde_json::from_value(serde_json::json!({"thread_id":thread,"cwd":root.path(),"permission_mode":"danger-full-access","additional_directories":[],"env":{"FAKE_CODEX_ASYNC_MODE":"idle"}})).unwrap();
            provider.start_session(input).await.unwrap();
            let registry = ProviderRegistry::new();
            registry.set_codex(provider.clone()).await;
            app.manage(registry);
            app.manage(db);
            let observability = ObservabilityStore::default();
            let mut flags = observability.feature_flags(); flags.enable_agent_chat = true; observability.set_feature_flags(flags);
            app.manage(observability);
            app.manage(super::super::agent_chat::AgentChatChannelRegistry::default());
            let result = agent_chat_answer_question(app.handle().clone(), ThreadId(thread.clone()), "q".into(), QuestionAction::Answer {answers:vec!["SQLite".into()],submission_id:uuid::Uuid::new_v4().to_string(),retry_unknown:false,permission_mode_override:None}).await.unwrap();
            let identity = crate::delegation::authority::NativeAuthority::current_permit(&thread).identity();
            provider.stop_session(ThreadId(thread.clone())).await.unwrap();
            assert!(matches!(result, QuestionResolution::Answered {delivery:QuestionDelivery::NewTurn {..},..}), "{result:?}");
            let identity = identity.unwrap();
            assert_eq!(identity.stop_generation, expected_generation, "the answer must retain admission's durable Stop generation");
            app.state::<DatabaseStore>().verify_delivery_generation(&thread, identity.stop_generation).unwrap();
        }
    }

    /// A checkpoint whose authority was withdrawn: a revoked grant, a Stop.
    #[derive(Debug)]
    struct Withdrawn;
    #[async_trait::async_trait]
    impl TurnDispatchCheckpoint for Withdrawn {
        fn native_stop_generation(&self) -> Result<u64, crate::agent_provider::ProviderError> { Ok(0) }
        fn authorize_dispatch(&self) -> Result<(), crate::agent_provider::ProviderError> {
            Err(crate::agent_provider::ProviderError::ValidationError { message: "grant_revoked: withdrawn while the answer waited".into() })
        }
        async fn prepare(&self) {}
        async fn commit(&self) {}
        async fn abort(&self) {}
    }

    /// An answer steered into a running turn is authorized at the wire, as a
    /// new turn is before `turn/start`: withdrawn authority keeps it off the
    /// turn, and the same answer goes through once authorized.
    #[tokio::test]
    async fn steered_answer_is_authorized_before_turn_steer() {
        let binary = crate::test_isolation::fixture_bin("fake_codex_app_server");
        assert!(binary.exists(), "build the fake_codex_app_server test fixture first");
        let root = tempfile::tempdir().unwrap();
        let trace = root.path().join("trace.jsonl");
        let thread = ThreadId("steered-answer-authority".into());
        let provider = crate::agent_provider::codex::CodexAgentProvider::new(crate::agent_provider::codex::CodexProviderConfig {codex_binary:binary, ..Default::default()});
        let input = serde_json::from_value(serde_json::json!({"thread_id":thread,"cwd":root.path(),"permission_mode":"danger-full-access","additional_directories":[],"env":{"FAKE_CODEX_ASYNC_MODE":"running","FAKE_CODEX_TRACE":trace}})).unwrap();
        provider.start_session(input).await.unwrap();
        provider.send_turn(serde_json::from_value(serde_json::json!({"thread_id":thread,"text":"Build"})).unwrap()).await.unwrap();
        let question = UserQuestionSet { id:"q".into(),target:"c-1".into(),source_item_id:"q-1".into(),source_turn_id:"t-1".into(),text:String::new(),subagent_id:None,questions:vec![UserQuestion {title:"Which storage?".into(),options:vec![]}] };
        let submission = uuid::Uuid::new_v4().to_string();
        let answer = |checkpoint: Option<Arc<dyn TurnDispatchCheckpoint>>| AnswerQuestionInput {thread_id:thread.clone(),question:question.clone(),answers:vec!["SQLite".into()],submission_id:submission.clone(),checkpoint,permission_mode_override:None};
        let steers = || std::fs::read_to_string(&trace).unwrap().lines().filter(|line| line.contains("\"turn/steer\"")).count();

        let refused = provider.answer_question(answer(Some(Arc::new(Withdrawn)))).await;
        assert!(matches!(&refused, Err(QuestionDeliveryError::Rejected(message)) if message.contains("grant_revoked")), "{refused:?}");
        assert_eq!(steers(), 0, "nothing was steered into the running turn");
        let delivered = provider.answer_question(answer(None)).await;
        assert!(matches!(delivered, Ok(QuestionDelivery::Inflight { .. })), "{delivered:?}");
        assert_eq!(steers(), 1);
        provider.stop_session(thread).await.unwrap();
    }
}
