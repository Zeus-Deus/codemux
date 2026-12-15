//! Wire-format types for the OpenCode HTTP server.
//!
//! These structs mirror `@opencode-ai/sdk@1.14.31` at
//! `dist/v2/gen/types.gen.d.ts`, trimmed to the subset Codemux needs
//! to drive a chat session end-to-end. Field names match the SDK's
//! camelCase names verbatim (`messageID`, `sessionID`, `providerID`,
//! `modelID`) so JSON round-trips without rename annotations.
//!
//! Decoder tolerance: every type uses `#[serde(default)]` on optional
//! fields and ignores unknown fields by default. A future OpenCode
//! release adding new keys does not break the chat path; the parts /
//! events Codemux does not understand are surfaced as
//! [`crate::agent_provider::ProviderRuntimeEvent::RuntimeWarning`]
//! by the [`super::translate`] layer, never silently dropped.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize)]
pub struct SessionCreateRequest {
    #[serde(rename = "parentID", skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// Reference to an OpenCode model — the federated `{providerID, modelID}`
/// pair the prompt body expects.
///
/// Codemux model ids look like `"openai/gpt-5"` or
/// `"anthropic/claude-sonnet-4-6"`; the [`super::translate`] layer
/// splits them into this shape before sending.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelRef {
    #[serde(rename = "providerID")]
    pub provider_id: String,
    #[serde(rename = "modelID")]
    pub model_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OpenCodeCommand {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub hints: Vec<String>,
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PartInput {
    Text {
        text: String,
    },
    File {
        mime: String,
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        filename: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct PromptAsyncRequest {
    #[serde(rename = "messageID", skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    pub parts: Vec<PartInput>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PermissionRespondRequest {
    pub response: PermissionReply,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionReply {
    Once,
    Always,
    Reject,
}

/// Response from `POST /session`. Codemux only consumes `id`; other
/// fields are accepted to keep the decoder tolerant of upstream
/// additions.
#[derive(Debug, Clone, Deserialize)]
pub struct SessionResponse {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum OpenCodeEvent {
    Known(KnownEvent),
    V2(super::v2::Event),
    Other(serde_json::Value),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", content = "properties")]
pub enum KnownEvent {
    #[serde(rename = "session.created")]
    SessionCreated(SessionEnvelope),
    #[serde(rename = "session.updated")]
    SessionUpdated(SessionEnvelope),
    #[serde(rename = "session.deleted")]
    SessionDeleted(SessionEnvelope),
    #[serde(rename = "session.idle")]
    SessionIdle(SessionIdle),
    #[serde(rename = "session.status")]
    SessionStatus(SessionStatusEvent),
    #[serde(rename = "session.error")]
    SessionError(SessionErrorEvent),
    #[serde(rename = "message.updated")]
    MessageUpdated(MessageEnvelope),
    #[serde(rename = "message.removed")]
    MessageRemoved(MessageRemoved),
    #[serde(rename = "message.part.updated")]
    MessagePartUpdated(MessagePartUpdated),
    #[serde(rename = "message.part.delta")]
    MessagePartDelta(MessagePartDelta),
    #[serde(rename = "message.part.removed")]
    MessagePartRemoved(MessagePartRemoved),
    #[serde(rename = "permission.asked")]
    PermissionAsked(PermissionAskedEvent),
    #[serde(rename = "permission.replied")]
    PermissionReplied(PermissionRepliedEvent),
    #[serde(rename = "todo.updated")]
    TodoUpdated(TodoUpdatedEvent),
}

#[derive(Debug, Clone, Deserialize)]
pub struct TodoUpdatedEvent {
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(default)]
    pub todos: Vec<OpenCodeTodo>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OpenCodeTodo {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionEnvelope {
    pub info: SessionInfo,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionInfo {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, rename = "parentID")]
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionIdle {
    #[serde(rename = "sessionID")]
    pub session_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionStatusEvent {
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub status: SessionStatusValue,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SessionStatusValue {
    Idle,
    Busy,
    Retry {
        attempt: u32,
        message: String,
        next: u64,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionErrorEvent {
    #[serde(default, rename = "sessionID")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub error: Option<OpenCodeApiError>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OpenCodeApiError {
    pub name: String,
    #[serde(default)]
    pub data: serde_json::Value,
}

impl OpenCodeApiError {
    pub fn display_pair(&self) -> (String, String) {
        let message = self
            .data
            .get("message")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| match self.name.as_str() {
                "MessageOutputLengthError" => "model output length cap reached".into(),
                _ => "unknown error".into(),
            });
        let payload = serde_json::json!({"name": self.name, "data": self.data});
        let subtype = if crate::agent_provider::context_exhaustion::opencode(&self.name, &self.data) {
            crate::agent_provider::events::CONTEXT_EXHAUSTED_SUBTYPE.into()
        } else if crate::agent_provider::usage_limit::is_usage_limit_error(&message, &payload) {
            crate::agent_provider::events::RATE_LIMIT_SUBTYPE.into()
        } else {
            self.name.clone()
        };
        (subtype, message)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct MessageEnvelope {
    pub info: MessageInfo,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionMessage {
    pub info: MessageInfo,
    #[serde(default)]
    pub parts: Vec<PartPayload>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MessageInfo {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub role: String,
    #[serde(default)]
    pub summary: serde_json::Value,
    #[serde(default)]
    pub error: Option<OpenCodeApiError>,
    #[serde(default)]
    pub time: Option<MessageTime>,
    #[serde(default)]
    pub tokens: Option<MessageTokens>,
    /// The upstream provider that served this message (`"anthropic"`,
    /// `"openrouter"`, …). Assistant messages only.
    #[serde(default, rename = "providerID")]
    pub provider_id: Option<String>,
    #[serde(default, rename = "modelID")]
    pub model_id: Option<String>,
}

impl MessageInfo {
    pub fn qualified_model_id(&self) -> Option<String> {
        match (self.provider_id.as_deref(), self.model_id.as_deref()) {
            (Some(provider), Some(model)) if !provider.is_empty() && !model.is_empty() => {
                Some(format!("{provider}/{model}"))
            }
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct MessageTokens {
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub reasoning: u64,
    #[serde(default)]
    pub cache: MessageCacheTokens,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct MessageCacheTokens {
    #[serde(default)]
    pub read: u64,
    #[serde(default)]
    pub write: u64,
}

impl MessageTokens {
    pub fn total(&self) -> u64 {
        [
            self.input,
            self.cache.read,
            self.cache.write,
            self.output,
            self.reasoning,
        ]
        .iter()
        .fold(0u64, |acc, v| acc.saturating_add(*v))
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct MessageTime {
    #[serde(default)]
    pub created: Option<u64>,
    #[serde(default)]
    pub completed: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MessageRemoved {
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "messageID")]
    pub message_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MessagePartUpdated {
    pub part: PartPayload,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
pub enum PartPayload {
    #[serde(rename = "text")]
    Text(TextPart),
    #[serde(rename = "reasoning")]
    Reasoning(ReasoningPart),
    #[serde(rename = "tool")]
    Tool(ToolPart),
    #[serde(rename = "agent")]
    Agent(AgentPart),
    #[serde(rename = "subtask")]
    Subtask(SubtaskPart),
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TextPart {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "messageID")]
    pub message_id: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub synthetic: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReasoningPart {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "messageID")]
    pub message_id: String,
    #[serde(default)]
    pub text: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ToolPart {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "messageID")]
    pub message_id: String,
    #[serde(rename = "callID")]
    pub call_id: String,
    pub tool: String,
    pub state: ToolStateValue,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum ToolStateValue {
    Pending {
        #[serde(default)]
        input: serde_json::Value,
    },
    Running {
        #[serde(default)]
        input: serde_json::Value,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        metadata: serde_json::Value,
        #[serde(default)]
        time: Option<ToolTime>,
    },
    Completed {
        #[serde(default)]
        input: serde_json::Value,
        #[serde(default)]
        output: String,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        metadata: serde_json::Value,
        #[serde(default)]
        time: Option<ToolTime>,
    },
    Error {
        #[serde(default)]
        input: serde_json::Value,
        #[serde(default)]
        error: String,
        #[serde(default)]
        metadata: serde_json::Value,
        #[serde(default)]
        time: Option<ToolTime>,
    },
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ToolTime {
    #[serde(default)]
    pub start: Option<u64>,
    #[serde(default)]
    pub end: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct TaskMetadata {
    #[serde(default, rename = "parentSessionId")]
    pub parent_session_id: Option<String>,
    #[serde(default, rename = "sessionId")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub model: Option<TaskModelRef>,
}

impl TaskMetadata {
    pub fn from_value(value: &serde_json::Value) -> Self {
        serde_json::from_value(value.clone()).unwrap_or_default()
    }

    pub fn model_id(&self) -> Option<String> {
        self.model.as_ref().map(|m| m.as_model_id())
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct TaskModelRef {
    #[serde(default, rename = "providerID")]
    pub provider_id: String,
    #[serde(default, rename = "modelID")]
    pub model_id: String,
}

impl TaskModelRef {
    pub fn as_model_id(&self) -> String {
        format!("{}/{}", self.provider_id, self.model_id)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentPart {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "messageID")]
    pub message_id: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SubtaskPart {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "messageID")]
    pub message_id: String,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<TaskModelRef>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MessagePartDelta {
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "messageID")]
    pub message_id: String,
    #[serde(rename = "partID")]
    pub part_id: String,
    pub field: String,
    pub delta: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MessagePartRemoved {
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "messageID")]
    pub message_id: String,
    #[serde(rename = "partID")]
    pub part_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PermissionAskedEvent {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub permission: String,
    #[serde(default)]
    pub patterns: Vec<String>,
    #[serde(default)]
    pub metadata: serde_json::Value,
    #[serde(default)]
    pub tool: Option<PermissionToolRef>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PermissionToolRef {
    #[serde(rename = "messageID")]
    pub message_id: String,
    #[serde(rename = "callID")]
    pub call_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PermissionRepliedEvent {
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "requestID")]
    pub request_id: String,
    pub reply: PermissionReply,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_v2_envelope_is_not_an_unknown_legacy_event() {
        let event: OpenCodeEvent = serde_json::from_value(serde_json::json!({
            "id":"evt_1", "type":"session.text.delta",
            "data":{"sessionID":"ses_1","assistantMessageID":"msg_1","ordinal":0,"delta":"hello"}
        }))
        .unwrap();
        assert!(
            !matches!(event, OpenCodeEvent::Other(_)),
            "native data envelope must have its own decoder"
        );
    }

    #[test]
    fn session_create_request_serialises_only_set_fields() {
        let req = SessionCreateRequest {
            parent_id: None,
            title: Some("hello".into()),
        };
        let json = serde_json::to_value(&req).unwrap();
        assert_eq!(json, serde_json::json!({ "title": "hello" }));
    }

    #[test]
    fn prompt_async_request_emits_camel_case_keys() {
        let req = PromptAsyncRequest {
            message_id: None,
            model: Some(ModelRef {
                provider_id: "openai".into(),
                model_id: "gpt-5".into(),
            }),
            agent: None,
            variant: None,
            parts: vec![PartInput::Text { text: "hi".into() }],
        };
        let json = serde_json::to_value(&req).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "model": { "providerID": "openai", "modelID": "gpt-5" },
                "parts": [{ "type": "text", "text": "hi" }]
            })
        );
    }

    #[test]
    fn permission_respond_request_uses_lowercase_response() {
        let req = PermissionRespondRequest {
            response: PermissionReply::Always,
        };
        let json = serde_json::to_value(&req).unwrap();
        assert_eq!(json, serde_json::json!({ "response": "always" }));
    }

    #[test]
    fn part_input_file_omits_filename_when_none() {
        let part = PartInput::File {
            mime: "image/png".into(),
            url: "data:image/png;base64,AAA".into(),
            filename: None,
        };
        let json = serde_json::to_value(&part).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "type": "file",
                "mime": "image/png",
                "url": "data:image/png;base64,AAA"
            })
        );
    }

    #[test]
    fn session_response_decodes_minimal_payload() {
        let raw = serde_json::json!({ "id": "sess_abc" });
        let resp: SessionResponse = serde_json::from_value(raw).unwrap();
        assert_eq!(resp.id, "sess_abc");
        assert_eq!(resp.title, None);
    }

    #[test]
    fn opencode_event_decodes_message_part_delta() {
        let raw = serde_json::json!({
            "type": "message.part.delta",
            "properties": {
                "sessionID": "s1",
                "messageID": "m1",
                "partID": "p1",
                "field": "text",
                "delta": "Hello "
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::MessagePartDelta(d)) => {
                assert_eq!(d.session_id, "s1");
                assert_eq!(d.message_id, "m1");
                assert_eq!(d.part_id, "p1");
                assert_eq!(d.field, "text");
                assert_eq!(d.delta, "Hello ");
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn opencode_event_decodes_session_idle() {
        let raw = serde_json::json!({
            "type": "session.idle",
            "properties": { "sessionID": "s1" }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::SessionIdle(SessionIdle { session_id })) => {
                assert_eq!(session_id, "s1");
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn opencode_event_decodes_session_error_with_inner_error() {
        let raw = serde_json::json!({
            "type": "session.error",
            "properties": {
                "sessionID": "s1",
                "error": {
                    "name": "ProviderAuthError",
                    "data": { "providerID": "openai", "message": "no key" }
                }
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::SessionError(payload)) => {
                assert_eq!(payload.session_id.as_deref(), Some("s1"));
                let err = payload.error.expect("error present");
                let (name, message) = err.display_pair();
                assert_eq!(name, "ProviderAuthError");
                assert_eq!(message, "no key");
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn opencode_event_decodes_message_part_updated_text() {
        let raw = serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "id": "p1",
                    "sessionID": "s1",
                    "messageID": "m1",
                    "type": "text",
                    "text": "Hello, world."
                }
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(MessagePartUpdated {
                part: PartPayload::Text(t),
            })) => {
                assert_eq!(t.text, "Hello, world.");
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn opencode_event_decodes_tool_part_completed() {
        let raw = serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "id": "tp1",
                    "sessionID": "s1",
                    "messageID": "m1",
                    "type": "tool",
                    "callID": "call_xyz",
                    "tool": "read",
                    "state": {
                        "status": "completed",
                        "input": { "path": "src/main.rs" },
                        "output": "fn main() {}",
                        "title": "src/main.rs"
                    }
                }
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(MessagePartUpdated {
                part: PartPayload::Tool(tool),
            })) => {
                assert_eq!(tool.tool, "read");
                assert_eq!(tool.call_id, "call_xyz");
                match tool.state {
                    ToolStateValue::Completed { output, .. } => {
                        assert_eq!(output, "fn main() {}");
                    }
                    other => panic!("wrong tool state: {other:?}"),
                }
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn opencode_event_falls_through_unknown_to_other() {
        let raw = serde_json::json!({
            "type": "vcs.branch.updated",
            "properties": { "branch": "main" }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw.clone()).unwrap();
        match event {
            OpenCodeEvent::Other(payload) => {
                assert_eq!(payload, raw);
            }
            other => panic!("expected Other, got {other:?}"),
        }
    }

    #[test]
    fn session_info_decodes_parent_id_for_child_session() {
        let raw = serde_json::json!({
            "type": "session.created",
            "properties": {
                "sessionID": "ses_child",
                "info": {
                    "id": "ses_child",
                    "parentID": "ses_root",
                    "title": "List current directory files (@explore subagent)"
                }
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::SessionCreated(env)) => {
                assert_eq!(env.info.id, "ses_child");
                assert_eq!(env.info.parent_id.as_deref(), Some("ses_root"));
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn session_info_parent_id_absent_on_root_session() {
        let raw = serde_json::json!({
            "type": "session.created",
            "properties": { "info": { "id": "ses_root", "title": "root" } }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::SessionCreated(env)) => {
                assert!(env.info.parent_id.is_none());
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn task_tool_running_decodes_metadata_and_input() {
        let raw = serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "id": "prt_1",
                    "sessionID": "ses_root",
                    "messageID": "msg_1",
                    "type": "tool",
                    "callID": "call_task",
                    "tool": "task",
                    "state": {
                        "title": "List current directory files",
                        "metadata": {
                            "parentSessionId": "ses_root",
                            "sessionId": "ses_child",
                            "model": { "modelID": "big-pickle", "providerID": "opencode" }
                        },
                        "status": "running",
                        "input": {
                            "description": "List current directory files",
                            "prompt": "List all files in the current directory (/).",
                            "subagent_type": "explore"
                        },
                        "time": { "start": 1783362470235u64 }
                    }
                }
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        let OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(MessagePartUpdated {
            part: PartPayload::Tool(tool),
        })) = event
        else {
            panic!("expected tool part");
        };
        assert_eq!(tool.tool, "task");
        match tool.state {
            ToolStateValue::Running {
                title,
                metadata,
                time,
                input,
            } => {
                assert_eq!(title.as_deref(), Some("List current directory files"));
                let md = TaskMetadata::from_value(&metadata);
                assert_eq!(md.session_id.as_deref(), Some("ses_child"));
                assert_eq!(md.parent_session_id.as_deref(), Some("ses_root"));
                assert_eq!(md.model_id().as_deref(), Some("opencode/big-pickle"));
                assert_eq!(time.unwrap().start, Some(1783362470235));
                assert_eq!(input["subagent_type"], "explore");
            }
            other => panic!("wrong state: {other:?}"),
        }
    }

    #[test]
    fn task_metadata_from_non_task_tool_metadata_is_all_none() {
        let md = TaskMetadata::from_value(&serde_json::json!({
            "preview": "a\nb\nc",
            "truncated": false,
            "loaded": []
        }));
        assert!(md.session_id.is_none());
        assert!(md.parent_session_id.is_none());
        assert!(md.model_id().is_none());
    }

    #[test]
    fn agent_part_decodes_as_agent_variant() {
        let raw = serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "type": "agent",
                    "name": "explore",
                    "messageID": "msg_1",
                    "sessionID": "ses_root",
                    "id": "prt_agent"
                }
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(MessagePartUpdated {
                part: PartPayload::Agent(agent),
            })) => {
                assert_eq!(agent.name.as_deref(), Some("explore"));
                assert_eq!(agent.session_id, "ses_root");
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn subtask_part_decodes_as_subtask_variant() {
        let raw = serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "type": "subtask",
                    "id": "prt_sub",
                    "sessionID": "ses_root",
                    "messageID": "msg_1",
                    "prompt": "do the thing",
                    "description": "a thing",
                    "agent": "explore",
                    "model": { "providerID": "opencode", "modelID": "big-pickle" }
                }
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(MessagePartUpdated {
                part: PartPayload::Subtask(sub),
            })) => {
                assert_eq!(sub.agent.as_deref(), Some("explore"));
                assert_eq!(sub.model.unwrap().as_model_id(), "opencode/big-pickle");
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn session_message_decodes_info_and_parts_for_backfill() {
        let raw = serde_json::json!([
            {
                "info": {
                    "id": "msg_1",
                    "sessionID": "ses_child",
                    "role": "assistant",
                    "time": { "created": 1, "completed": 2 }
                },
                "parts": [
                    { "type": "text", "id": "p1", "sessionID": "ses_child", "messageID": "msg_1", "text": "hi" },
                    { "type": "step-start", "id": "p2" }
                ]
            }
        ]);
        let msgs: Vec<SessionMessage> = serde_json::from_value(raw).unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].info.session_id, "ses_child");
        assert_eq!(msgs[0].parts.len(), 2);
        assert!(matches!(msgs[0].parts[0], PartPayload::Text(_)));
        assert!(matches!(msgs[0].parts[1], PartPayload::Other));
    }

    #[test]
    fn permission_asked_event_decodes_with_optional_tool() {
        let raw = serde_json::json!({
            "type": "permission.asked",
            "properties": {
                "id": "perm_1",
                "sessionID": "s1",
                "permission": "bash",
                "patterns": ["ls *"],
                "metadata": {},
                "always": [],
                "tool": { "messageID": "m1", "callID": "call_y" }
            }
        });
        let event: OpenCodeEvent = serde_json::from_value(raw).unwrap();
        match event {
            OpenCodeEvent::Known(KnownEvent::PermissionAsked(p)) => {
                assert_eq!(p.id, "perm_1");
                assert_eq!(p.permission, "bash");
                assert_eq!(p.patterns, vec!["ls *"]);
                assert_eq!(p.tool.unwrap().call_id, "call_y");
            }
            other => panic!("wrong variant: {other:?}"),
        }
    }
}
