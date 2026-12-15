use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast::error::RecvError;

use super::{ClaudeSession, ClaudeSessionState};
use crate::agent_provider::{
    AnswerQuestionInput, ProviderError, ProviderRuntimeEvent, QuestionDelivery,
    QuestionDeliveryError, SendTurnInput, TurnStartResult,
};

const REMEMBERED_ANSWERS: usize = 64;
const QUEUE_RECHECK: Duration = Duration::from_secs(5);
const MISSING_RECHECKS: u32 = 3;

const SUBAGENT_PREFIX: &str = "Answer to a question one of your subagents asked with ask_user_async. Pass it on if that subagent still needs it.\n\n";
const OTHER_CONVERSATION: &str = "This question came from a Claude conversation that is no longer the live one, so the answer was not sent. Your answer has been kept; continue in the chat instead.";
const AWAITING_APPROVAL: &str = "Claude is waiting on an approval. Answer it first, then send your answer again.";
const REMOVED_FROM_QUEUE: &str = "The answer was removed from the queue before Claude read it.";

impl ClaudeSessionState {
    fn owns_conversation(&self, target: &str) -> bool {
        self.sdk_session_id.as_deref() == Some(target)
            || self.resumed_session.as_deref() == Some(target)
    }

    fn remembered_answer(&self, submission_id: &str) -> Option<QuestionDelivery> {
        self.answered_questions
            .iter()
            .find(|(id, _)| id == submission_id)
            .map(|(_, delivery)| delivery.clone())
    }

    fn remember_answer(&mut self, submission_id: String, delivery: QuestionDelivery) {
        if self.answered_questions.len() == REMEMBERED_ANSWERS {
            self.answered_questions.pop_front();
        }
        self.answered_questions.push_back((submission_id, delivery));
    }
}

impl ClaudeSession {
    pub async fn answer_question(
        self: &Arc<Self>,
        input: AnswerQuestionInput,
    ) -> Result<QuestionDelivery, QuestionDeliveryError> {
        use QuestionDeliveryError::{Rejected, Unknown};
        let answer = input.question.answer_text(&input.answers).map_err(Rejected)?;
        {
            let state = self.state.lock().await;
            if let Some(delivery) = state.remembered_answer(&input.submission_id) {
                return Ok(delivery);
            }
            if !state.owns_conversation(&input.question.target) {
                return Err(Rejected(OTHER_CONVERSATION.into()));
            }
            if state.active_turn.is_none() && !state.pending_approvals.is_empty() {
                return Err(Rejected(AWAITING_APPROVAL.into()));
            }
        }
        let text = match input.question.subagent_id {
            Some(_) => format!("{SUBAGENT_PREFIX}{answer}"),
            None => answer,
        };
        let mut events = self.event_tx.subscribe();
        let send = SendTurnInput {
            thread_id: self.thread_id.clone(),
            text,
            display_text: None,
            images: Vec::new(),
            skill_invocations: Vec::new(),
            model_override: None,
            effort_override: None,
            permission_mode_override: input.permission_mode_override,
            client_nonce: Some(input.submission_id.clone()),
            turn_checkpoint: input.checkpoint,
            dispatch_guard: None,
        };
        let delivery = match self.steer_turn(send).await {
            Ok(TurnStartResult { steered: true, turn_id, .. }) => QuestionDelivery::Inflight { turn_id },
            Ok(TurnStartResult { queued_id: Some(queued_id), .. }) => {
                self.await_queued_answer(&mut events, &queued_id).await?
            }
            Ok(TurnStartResult { turn_id, .. }) => QuestionDelivery::NewTurn { turn_id },
            Err(ProviderError::ValidationError { message }) => return Err(Rejected(message)),
            Err(error) => return Err(Unknown(error.to_string())),
        };
        self.state
            .lock()
            .await
            .remember_answer(input.submission_id, delivery.clone());
        Ok(delivery)
    }

    pub async fn find_question_answer(&self, submission_id: &str) -> Option<QuestionDelivery> {
        self.state.lock().await.remembered_answer(submission_id)
    }

    async fn await_queued_answer(
        &self,
        events: &mut tokio::sync::broadcast::Receiver<ProviderRuntimeEvent>,
        queued_id: &str,
    ) -> Result<QuestionDelivery, QuestionDeliveryError> {
        use QuestionDeliveryError::Unknown;
        let mut missing = 0;
        loop {
            let event = match tokio::time::timeout(QUEUE_RECHECK, events.recv()).await {
                Ok(Ok(event)) => event,
                Ok(Err(RecvError::Closed)) => {
                    return Err(Unknown("The Claude session ended before the answer was sent.".into()))
                }
                Ok(Err(RecvError::Lagged(_))) | Err(_) => {
                    if self.is_dead() {
                        return Err(Unknown("The Claude session ended before the answer was sent.".into()));
                    }
                    let state = self.state.lock().await;
                    let queued = state.queued_turns.iter().any(|q| q.queued_id == queued_id);
                    if queued || state.dispatching {
                        missing = 0;
                        continue;
                    }
                    drop(state);
                    if let Some(outcome) = drain_outcome(events, queued_id) {
                        return outcome;
                    }
                    missing += 1;
                    if missing < MISSING_RECHECKS {
                        continue;
                    }
                    return Err(Unknown(
                        "Lost track of the queued answer. Check the conversation before sending it again.".into(),
                    ));
                }
            };
            if let Some(outcome) = queued_outcome(&event, queued_id) {
                return outcome;
            }
        }
    }
}

fn queued_outcome(
    event: &ProviderRuntimeEvent,
    queued_id: &str,
) -> Option<Result<QuestionDelivery, QuestionDeliveryError>> {
    match event {
        ProviderRuntimeEvent::QueuedTurnDispatched { queued_id: id, turn_id, steered, .. } if id == queued_id => {
            let turn_id = turn_id.clone();
            Some(Ok(if *steered {
                QuestionDelivery::Inflight { turn_id }
            } else {
                QuestionDelivery::NewTurn { turn_id }
            }))
        }
        ProviderRuntimeEvent::QueuedTurnCancelled { queued_id: id, .. }
        | ProviderRuntimeEvent::QueuedTurnDisposed { queued_id: id, .. }
            if id == queued_id =>
        {
            Some(Err(QuestionDeliveryError::Rejected(REMOVED_FROM_QUEUE.into())))
        }
        _ => None,
    }
}

fn drain_outcome(
    events: &mut tokio::sync::broadcast::Receiver<ProviderRuntimeEvent>,
    queued_id: &str,
) -> Option<Result<QuestionDelivery, QuestionDeliveryError>> {
    loop {
        match events.try_recv() {
            Ok(event) => {
                if let Some(outcome) = queued_outcome(&event, queued_id) {
                    return Some(outcome);
                }
            }
            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => continue,
            Err(_) => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_provider::{ThreadId, TurnId};

    #[test]
    fn queued_answer_outcomes_follow_their_own_queue_item() {
        let thread_id = ThreadId("t".into());
        let dispatched = |id: &str, steered| ProviderRuntimeEvent::QueuedTurnDispatched {
            steered,
            thread_id: thread_id.clone(),
            queued_id: id.into(),
            turn_id: TurnId("turn-2".into()),
            text: String::new(),
        };
        assert!(queued_outcome(&dispatched("other", false), "q").is_none());
        assert!(matches!(
            queued_outcome(&dispatched("q", false), "q"),
            Some(Ok(QuestionDelivery::NewTurn { turn_id })) if turn_id.0 == "turn-2"
        ));
        assert!(matches!(
            queued_outcome(&dispatched("q", true), "q"),
            Some(Ok(QuestionDelivery::Inflight { .. }))
        ));
        let cancelled = ProviderRuntimeEvent::QueuedTurnCancelled { thread_id, queued_id: "q".into() };
        assert!(matches!(
            queued_outcome(&cancelled, "q"),
            Some(Err(QuestionDeliveryError::Rejected(_)))
        ));
    }
}
