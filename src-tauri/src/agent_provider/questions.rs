//! Conversation-owned clarification questions. They are not approval callbacks.
use super::{ThreadId, TurnDispatchCheckpoint, TurnId};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Codex encodes some MCP tool approvals as user-input questions.
pub(crate) fn is_tool_approval_question(questions: Option<&serde_json::Value>) -> bool {
    questions
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .any(|question| {
            question["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("mcp_tool_call_approval"))
        })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserQuestion {
    pub title: String,
    #[serde(default)]
    pub options: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserQuestionSet {
    pub id: String,
    /// Opaque provider-owned conversation route. Never taken from answer IPC.
    pub target: String,
    pub source_item_id: String,
    pub source_turn_id: String,
    pub text: String,
    pub questions: Vec<UserQuestion>,
    #[serde(default)]
    pub subagent_id: Option<String>,
}

impl UserQuestionSet {
    pub fn answer_text(&self, answers: &[String]) -> Result<String, String> {
        if answers.len() != self.questions.len()
            || answers
                .iter()
                .any(|a| a.trim().is_empty() || a.len() > 32_000)
        {
            return Err("Answer each question with at most 32,000 bytes of text.".into());
        }
        Ok(self
            .questions
            .iter()
            .zip(answers)
            .map(|(q, a)| format!("Question: {}\nAnswer: {}", q.title, a.trim()))
            .collect::<Vec<_>>()
            .join("\n\n"))
    }
}

pub const MAX_ASYNC_QUESTIONS: usize = 4;
pub const MAX_ASYNC_OPTIONS: usize = 6;
const MAX_QUESTION_CHARS: usize = 1_000;
const MAX_OPTION_CHARS: usize = 200;
const MAX_CONTEXT_CHARS: usize = 4_000;

#[derive(Deserialize)]
struct AskArgs {
    questions: Vec<AskArg>,
    #[serde(default)]
    context: Option<String>,
}

#[derive(Deserialize)]
struct AskArg {
    question: String,
    #[serde(default)]
    options: Vec<String>,
}

/// Validate the arguments of Codemux's `ask_user_async` tool. The host tool
/// and the stream translator share it, so a card appears exactly when the
/// call succeeds. `Err` is the one-sentence refusal the model sees.
pub fn parse_async_question_args(
    arguments: &serde_json::Value,
) -> Result<(String, Vec<UserQuestion>), String> {
    let args: AskArgs = serde_json::from_value(arguments.clone()).map_err(|_| {
        "Pass `questions`: an array of { question, options? } objects, and optionally `context`."
            .to_string()
    })?;
    if args.questions.is_empty() || args.questions.len() > MAX_ASYNC_QUESTIONS {
        return Err(format!("Ask between 1 and {MAX_ASYNC_QUESTIONS} questions at a time."));
    }
    let context = args.context.unwrap_or_default().trim().to_string();
    if context.chars().count() > MAX_CONTEXT_CHARS {
        return Err(format!("Keep `context` under {MAX_CONTEXT_CHARS} characters."));
    }
    let questions = args
        .questions
        .into_iter()
        .enumerate()
        .map(|(index, arg)| {
            let title = arg.question.trim();
            if title.is_empty() || title.chars().count() > MAX_QUESTION_CHARS {
                return Err(format!(
                    "Question {} must be non-empty and under {MAX_QUESTION_CHARS} characters.",
                    index + 1
                ));
            }
            let options: Vec<String> = arg
                .options
                .iter()
                .map(|option| option.trim().to_string())
                .filter(|option| !option.is_empty())
                .collect();
            if options.len() > MAX_ASYNC_OPTIONS
                || options.iter().any(|option| option.chars().count() > MAX_OPTION_CHARS)
            {
                return Err(format!(
                    "Question {} may have at most {MAX_ASYNC_OPTIONS} options of under {MAX_OPTION_CHARS} characters.",
                    index + 1
                ));
            }
            Ok(UserQuestion { title: title.into(), options })
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((context, questions))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QuestionDelivery {
    Inflight { turn_id: TurnId },
    NewTurn { turn_id: TurnId },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum QuestionResolution {
    Pending,
    Submitting {
        submission_id: String,
        answers: Vec<String>,
    },
    Answered {
        submission_id: String,
        answers: Vec<String>,
        delivery: QuestionDelivery,
    },
    Dismissed,
    Failed {
        submission_id: String,
        answers: Vec<String>,
        message: String,
    },
    Unknown {
        submission_id: String,
        answers: Vec<String>,
        message: String,
    },
}

#[derive(Debug)]
pub struct AnswerQuestionInput {
    pub thread_id: ThreadId,
    pub question: UserQuestionSet,
    pub answers: Vec<String>,
    pub submission_id: String,
    pub checkpoint: Option<Arc<dyn TurnDispatchCheckpoint>>,
    /// The composer mode the answer was given in, as on
    /// [`super::SendTurnInput::permission_mode_override`]. Codex uses it when
    /// the answer starts a new turn.
    pub permission_mode_override: Option<String>,
}

/// A rejection is known not to have been accepted. Transport failures after
/// dispatch must remain uncertain, so callers cannot blindly retry them.
#[derive(Debug)]
pub enum QuestionDeliveryError {
    Rejected(String),
    Unknown(String),
}
