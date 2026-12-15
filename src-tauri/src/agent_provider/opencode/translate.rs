use crate::agent_provider::events::SubagentUsage;

use std::collections::HashMap;

use crate::agent_provider::context_usage::ContextUsageTracker;
use crate::agent_provider::events::{
    CompletedItem, ContentDelta, CostSource, ProviderRuntimeEvent, SubagentSnapshot,
    SubagentStatus, TaskSnapshotItem, TaskStatus, TasksSnapshot, TurnStatus,
};
use crate::agent_provider::pricing;
use crate::agent_provider::types::{
    ApprovalDecision, ProviderKind, ProviderSessionId, RequestId, SessionStatus, ThreadId, TurnId,
};

use super::protocol::{
    KnownEvent, ModelRef, OpenCodeApiError, OpenCodeEvent, PartInput, PartPayload, PermissionReply,
    PromptAsyncRequest, TaskMetadata, ToolStateValue,
};

/// Split a Codemux model id like `"openai/gpt-5"` into the OpenCode
/// federated `{providerID, modelID}` pair.
///
/// Returns `None` when the id has no `/`; the caller should treat that
/// as a validation error since OpenCode requires both halves on the
/// prompt body.
pub fn split_model_id(model_id: &str) -> Option<ModelRef> {
    let (provider, model) = model_id.split_once('/')?;
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    Some(ModelRef {
        provider_id: provider.to_string(),
        model_id: model.to_string(),
    })
}

pub fn build_prompt_async_request(
    text: String,
    model_id: Option<&str>,
    variant: Option<&str>,
    images: &[crate::agent_provider::types::ImageInput],
) -> Result<PromptAsyncRequest, String> {
    let model =
        match model_id {
            Some(id) => Some(split_model_id(id).ok_or_else(|| {
                format!("invalid_model_id: expected providerID/modelID, got {id:?}")
            })?),
            None => None,
        };
    let mut parts = Vec::with_capacity(1 + images.len());
    parts.push(PartInput::Text { text });
    for image in images {
        parts.push(PartInput::File {
            mime: image.media_type.clone(),
            url: data_uri_for_image(&image.media_type, &image.data),
            filename: None,
        });
    }
    Ok(PromptAsyncRequest {
        message_id: None,
        model,
        agent: None,
        variant: variant
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string),
        parts,
    })
}

fn data_uri_for_image(media_type: &str, bytes: &[u8]) -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:{media_type};base64,{b64}")
}

pub fn approval_decision_to_permission_reply(decision: &ApprovalDecision) -> PermissionReply {
    match decision {
        ApprovalDecision::Allow { .. } => PermissionReply::Once,
        ApprovalDecision::AllowForSession => PermissionReply::Always,
        ApprovalDecision::Deny { .. } => PermissionReply::Reject,
        ApprovalDecision::Cancel | ApprovalDecision::ProviderOption { .. } => {
            PermissionReply::Reject
        }
    }
}

#[derive(Debug, Clone)]
pub struct EventContext {
    pub thread_id: ThreadId,
    /// The active model's context-window size in tokens, when known.
    ///
    /// OpenCode states this only in the upstream provider catalogue
    /// (`limit.context`), never on the event stream, so the session
    /// probes for it in the background and drops the number here.
    /// `None` until (or unless) that lands — the meter then renders a
    /// bare token count rather than a guessed percentage.
    pub context_window_tokens: Option<u64>,
    /// The active model's upstream list price, when the background
    /// catalogue probe has resolved it.
    ///
    /// Harvested the same way as `context_window_tokens`, and for the
    /// same reason: OpenCode states prices only in the provider
    /// catalogue, never on the event stream. `None` falls the ledger
    /// back to the static [`pricing`] table, which covers models whose
    /// id names a known family and leaves the rest unpriced.
    pub model_cost: Option<crate::agent_provider::opencode::client::OpenCodeModelCost>,
    pub turn_id: TurnId,
    pub provider_session_id: ProviderSessionId,
    /// Whether a user turn is currently in flight for this session.
    /// Set true when `send_turn` posts a prompt, cleared when the
    /// parent turn settles (idle → `TurnCompleted`, or a terminal
    /// session state). The SSE give-up path reads it to decide whether
    /// the dead server left a dangling turn that must be settled with a
    /// synthetic `child_exited` `TurnCompleted`.
    pub turn_active: bool,
}

pub fn opencode_event_to_runtime(
    event: OpenCodeEvent,
    ctx: &EventContext,
    subagent_id: Option<&str>,
) -> Vec<ProviderRuntimeEvent> {
    opencode_event_to_runtime_with(event, ctx, subagent_id, &mut OpenCodeUsageState::default())
}

#[derive(Debug, Default)]
pub struct OpenCodeUsageState {
    tracker: ContextUsageTracker,
    seen_per_message: HashMap<String, u64>,
    ledger_per_message: HashMap<String, UsageSplit>,
    subagent_models: HashMap<String, String>,
    native_costs: HashMap<String, f64>,
    child_usage: HashMap<String, SubagentUsage>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct UsageSplit {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    reasoning: u64,
}

impl UsageSplit {
    fn from_tokens(tokens: &super::protocol::MessageTokens) -> Self {
        Self {
            input: tokens.input,
            output: tokens.output.saturating_add(tokens.reasoning),
            cache_read: tokens.cache.read,
            cache_write: tokens.cache.write,
            reasoning: tokens.reasoning,
        }
    }

    fn delta_since(&self, previous: &Self) -> Self {
        Self {
            input: self.input.saturating_sub(previous.input),
            output: self.output.saturating_sub(previous.output),
            cache_read: self.cache_read.saturating_sub(previous.cache_read),
            cache_write: self.cache_write.saturating_sub(previous.cache_write),
            reasoning: self.reasoning.saturating_sub(previous.reasoning),
        }
    }

    fn max(self, other: Self) -> Self {
        Self {
            input: self.input.max(other.input),
            output: self.output.max(other.output),
            cache_read: self.cache_read.max(other.cache_read),
            cache_write: self.cache_write.max(other.cache_write),
            reasoning: self.reasoning.max(other.reasoning),
        }
    }

    fn is_empty(&self) -> bool {
        self.input == 0 && self.output == 0 && self.cache_read == 0 && self.cache_write == 0
    }
}

impl OpenCodeUsageState {
    pub fn model_changed(&mut self, thread_id: &ThreadId) -> Vec<ProviderRuntimeEvent> {
        self.tracker.clear_max_tokens();
        let used = self.tracker.last_live_used();
        self.tracker.events(thread_id, used, None, None)
    }
}

pub fn opencode_event_to_runtime_with(
    event: OpenCodeEvent,
    ctx: &EventContext,
    subagent_id: Option<&str>,
    usage: &mut OpenCodeUsageState,
) -> Vec<ProviderRuntimeEvent> {
    match event {
        OpenCodeEvent::Known(known) => translate_known(known, ctx, subagent_id, usage),
        OpenCodeEvent::V2(event) => {
            let mut state = super::v2::State::default();
            state.mark_running(event.session_id().unwrap_or(&ctx.provider_session_id.0));
            match state.reduce(&event) {
                Ok(updates) => updates
                    .into_iter()
                    .flat_map(|update| v2_update_to_runtime(update, ctx, subagent_id, usage))
                    .collect(),
                Err(message) => vec![ProviderRuntimeEvent::RuntimeWarning {
                    thread_id: Some(ctx.thread_id.clone()),
                    message,
                    original_payload: Some(event.data),
                }],
            }
        }
        OpenCodeEvent::Other(payload) => {
            let event_type = payload
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("<unknown>")
                .to_string();
            vec![ProviderRuntimeEvent::RuntimeWarning {
                thread_id: Some(ctx.thread_id.clone()),
                message: format!("opencode_event_unhandled: {event_type}"),
                original_payload: Some(payload),
            }]
        }
    }
}

pub fn v2_update_to_runtime(
    update: super::v2::Update,
    ctx: &EventContext,
    subagent_id: Option<&str>,
    usage: &mut OpenCodeUsageState,
) -> Vec<ProviderRuntimeEvent> {
    use super::v2::Update as U;
    let item = |item| ProviderRuntimeEvent::ItemCompleted {
        subagent_id: subagent_id.map(str::to_string),
        thread_id: ctx.thread_id.clone(),
        turn_id: ctx.turn_id.clone(),
        item,
    };
    match update {
        U::UserDelivered(_) => vec![],
        U::Content {
            thinking,
            complete,
            text,
        } => {
            if complete {
                vec![item(if thinking {
                    CompletedItem::AssistantThinking { text }
                } else {
                    CompletedItem::AssistantText { text }
                })]
            } else {
                vec![ProviderRuntimeEvent::ContentDelta {
                    subagent_id: subagent_id.map(str::to_string),
                    thread_id: ctx.thread_id.clone(),
                    turn_id: ctx.turn_id.clone(),
                    delta: if thinking {
                        ContentDelta::Thinking { text }
                    } else {
                        ContentDelta::Text { text }
                    },
                }]
            }
        }
        U::ToolUse { id, name, input } => vec![item(CompletedItem::ToolUse {
            tool_use_id: id,
            tool_name: name,
            input,
        })],
        U::ToolResult { id, content, error } => vec![item(CompletedItem::ToolResult {
            tool_use_id: id,
            content,
            is_error: error,
        })],
        U::Usage(value) => {
            let Ok(info) = serde_json::from_value::<super::protocol::MessageInfo>(value.clone())
            else {
                return vec![];
            };
            translate_message_tokens_with_cost(
                &info, ctx, subagent_id, usage, value["cost"].as_f64(),
            )
        }
        U::Started | U::Terminal { .. } if subagent_id.is_some() => {
            let id = subagent_id.unwrap();
            let (status, result_text) = match update {
                U::Started => (SubagentStatus::Running, None),
                U::Terminal { outcome, error } => (
                    match outcome.as_str() {
                        "succeeded" => SubagentStatus::Completed,
                        "interrupted" => SubagentStatus::Stopped,
                        _ => SubagentStatus::Failed,
                    },
                    error.and_then(|e| e["message"].as_str().map(str::to_string)),
                ),
                _ => unreachable!(),
            };
            vec![subagent_event(
                ctx,
                SubagentSnapshot {
        task_id: None,
                    subagent_id: id.into(),
                    provider_ref: Some(id.into()),
                    status,
                    result_text,
                    ..Default::default()
                },
            )]
        }
        U::Started => {
            if ctx.turn_active {
                vec![ProviderRuntimeEvent::SessionStateChanged {
                    thread_id: ctx.thread_id.clone(),
                    status: SessionStatus::Running {
                        active_turn: ctx.turn_id.clone(),
                    },
                }]
            } else {
                vec![]
            }
        }
        U::Terminal { outcome, error } => {
            if !ctx.turn_active {
                return vec![];
            }
            let status = match outcome.as_str() {
                "succeeded" => TurnStatus::Success,
                "interrupted" => TurnStatus::Error {
                    subtype: "interrupted".into(),
                    message: "OpenCode execution interrupted".into(),
                },
                _ => TurnStatus::Error {
                    subtype: error
                        .as_ref()
                        .and_then(|e| e["type"].as_str())
                        .unwrap_or("opencode_execution_failed")
                        .into(),
                    message: error
                        .as_ref()
                        .and_then(|e| e["message"].as_str())
                        .unwrap_or("OpenCode execution failed")
                        .into(),
                },
            };
            vec![
                ProviderRuntimeEvent::TurnCompleted {
                    thread_id: ctx.thread_id.clone(),
                    turn_id: ctx.turn_id.clone(),
                    status,
                    usage: None,
                },
                ProviderRuntimeEvent::SessionStateChanged {
                    thread_id: ctx.thread_id.clone(),
                    status: SessionStatus::Ready,
                },
            ]
        }
        U::Child { id, status, detail } => vec![subagent_event(
            ctx,
            SubagentSnapshot {
        task_id: None,
                subagent_id: id.clone(),
                provider_ref: Some(id),
                parent_item_id: detail["id"].as_str().map(str::to_string),
                description: detail["input"]["description"].as_str().map(str::to_string),
                agent_type: detail["input"]["agent"].as_str().map(str::to_string),
                status: if status == "completed" {
                    SubagentStatus::Completed
                } else {
                    SubagentStatus::Running
                },
                ..Default::default()
            },
        )],
        U::Permission(p) => vec![ProviderRuntimeEvent::RequestOpened {
            subagent_id: subagent_id.map(str::to_string),
            thread_id: ctx.thread_id.clone(),
            turn_id: ctx.turn_id.clone(),
            request_id: RequestId(p["id"].as_str().unwrap_or_default().into()),
            request_kind: "tool_permission".into(),
            tool_use_id: p["source"]["id"].as_str().map(str::to_string),
            payload: serde_json::json!({"permission":p["action"],"patterns":p["resources"],"metadata":p["metadata"],"message":p["message"]}),
        }],
        U::Form(form) => match super::v2::question_payload(&form) {
            Ok(payload) => vec![ProviderRuntimeEvent::RequestOpened {
                subagent_id: subagent_id.map(str::to_string),
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                request_id: RequestId(form["id"].as_str().unwrap_or_default().into()),
                request_kind: "user-input".into(),
                tool_use_id: form["metadata"]["tool"]["id"].as_str().map(str::to_string),
                payload,
            }],
            Err(message) => vec![ProviderRuntimeEvent::RuntimeWarning {
                thread_id: Some(ctx.thread_id.clone()),
                message,
                original_payload: None,
            }],
        },
        U::Resolved { id, answer } => vec![ProviderRuntimeEvent::RequestResolved {
            thread_id: ctx.thread_id.clone(),
            request_id: RequestId(id),
            decision: match answer.as_ref() {
                Some(serde_json::Value::String(reply)) if reply == "always" => {
                    ApprovalDecision::AllowForSession
                }
                Some(serde_json::Value::String(reply)) if reply == "reject" => {
                    ApprovalDecision::Cancel
                }
                None | Some(serde_json::Value::Null) => ApprovalDecision::Cancel,
                _ => ApprovalDecision::Allow {
                    updated_input: answer,
                    updated_permissions: None,
                },
            },
        }],
        U::Compacted => vec![ProviderRuntimeEvent::ContextCompactionChanged {
            thread_id: ctx.thread_id.clone(),
            active: false,
        }],
    }
}

fn translate_known(
    event: KnownEvent,
    ctx: &EventContext,
    subagent_id: Option<&str>,
    usage: &mut OpenCodeUsageState,
) -> Vec<ProviderRuntimeEvent> {
    match event {
        KnownEvent::MessagePartDelta(delta) => translate_part_delta(delta, ctx, subagent_id),
        KnownEvent::MessagePartUpdated(updated) => {
            translate_part_updated(updated, ctx, subagent_id)
        }
        KnownEvent::MessagePartRemoved(_) => vec![],
        KnownEvent::MessageUpdated(env) => translate_message_updated(env, ctx, subagent_id, usage),
        KnownEvent::MessageRemoved(_) => vec![],
        KnownEvent::SessionIdle(_) => {
            if subagent_id.is_some() {
                return vec![];
            }
            vec![ProviderRuntimeEvent::TurnCompleted {
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                status: TurnStatus::Success,
                usage: None,
            }]
        }
        KnownEvent::SessionStatus(status) => translate_session_status(status, ctx, subagent_id),
        KnownEvent::SessionError(err) => {
            if let Some(id) = subagent_id {
                let activity = err
                    .error
                    .as_ref()
                    .map(|e| e.display_pair().1)
                    .unwrap_or_else(|| "subagent session error".into());
                return vec![subagent_event(
                    ctx,
                    SubagentSnapshot {
        task_id: None,
                        subagent_id: id.to_string(),
                        status: SubagentStatus::Failed,
                        result_text: Some(activity),
                        provider_ref: Some(id.to_string()),
                        ..empty_snapshot(id)
                    },
                )];
            }
            translate_session_error(err.error, ctx)
        }
        KnownEvent::PermissionAsked(p) => {
            let payload = serde_json::json!({
                "permission": p.permission,
                "patterns": p.patterns,
                "metadata": p.metadata,
            });
            vec![ProviderRuntimeEvent::RequestOpened {
                subagent_id: subagent_id.map(str::to_string),
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                request_id: RequestId(p.id),
                request_kind: "tool_permission".to_string(),
                payload,
                tool_use_id: p.tool.map(|t| t.call_id),
            }]
        }
        KnownEvent::PermissionReplied(reply) => {
            let decision = match reply.reply {
                PermissionReply::Once => ApprovalDecision::Allow {
                    updated_input: None,
                    updated_permissions: None,
                },
                PermissionReply::Always => ApprovalDecision::AllowForSession,
                PermissionReply::Reject => ApprovalDecision::Cancel,
            };
            vec![ProviderRuntimeEvent::RequestResolved {
                thread_id: ctx.thread_id.clone(),
                request_id: RequestId(reply.request_id),
                decision,
            }]
        }
        KnownEvent::TodoUpdated(update) => {
            if subagent_id.is_some() {
                return vec![];
            }
            let tasks = update
                .todos
                .into_iter()
                .enumerate()
                .filter_map(|(index, todo)| {
                    let title = todo.content.trim().to_string();
                    if title.is_empty() {
                        return None;
                    }
                    Some(TaskSnapshotItem {
                        task_id: if todo.id.is_empty() {
                            format!("opencode-{index}")
                        } else {
                            todo.id
                        },
                        title,
                        status: match todo.status.as_str() {
                            "completed" | "cancelled" => TaskStatus::Completed,
                            "in_progress" | "inProgress" => TaskStatus::InProgress,
                            _ => TaskStatus::Pending,
                        },
                        detail: None,
                        blocked_by: Vec::new(),
                    })
                })
                .collect();
            vec![ProviderRuntimeEvent::TasksUpdated {
                thread_id: ctx.thread_id.clone(),
                tasks: TasksSnapshot {
                    explanation: None,
                    tasks,
                },
            }]
        }
        KnownEvent::SessionCreated(_)
        | KnownEvent::SessionUpdated(_)
        | KnownEvent::SessionDeleted(_) => vec![],
    }
}

fn translate_part_delta(
    delta: super::protocol::MessagePartDelta,
    ctx: &EventContext,
    subagent_id: Option<&str>,
) -> Vec<ProviderRuntimeEvent> {
    if delta.field != "text" {
        return vec![];
    }
    vec![ProviderRuntimeEvent::ContentDelta {
        subagent_id: subagent_id.map(str::to_string),
        thread_id: ctx.thread_id.clone(),
        turn_id: ctx.turn_id.clone(),
        delta: ContentDelta::Text { text: delta.delta },
    }]
}

fn translate_part_updated(
    updated: super::protocol::MessagePartUpdated,
    ctx: &EventContext,
    subagent_id: Option<&str>,
) -> Vec<ProviderRuntimeEvent> {
    let sid = || subagent_id.map(str::to_string);
    match updated.part {
        PartPayload::Text(text) => {
            if text.synthetic.unwrap_or(false) || text.text.is_empty() {
                return vec![];
            }
            vec![ProviderRuntimeEvent::ItemCompleted {
                subagent_id: sid(),
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                item: CompletedItem::AssistantText { text: text.text },
            }]
        }
        PartPayload::Reasoning(reasoning) => {
            if reasoning.text.is_empty() {
                return vec![];
            }
            vec![ProviderRuntimeEvent::ItemCompleted {
                subagent_id: sid(),
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                item: CompletedItem::AssistantThinking {
                    text: reasoning.text,
                },
            }]
        }
        PartPayload::Tool(tool) if tool.tool == "task" => translate_task_part(tool, ctx, subagent_id),
        PartPayload::Tool(tool) => translate_tool_part(tool, ctx, subagent_id),
        PartPayload::Agent(_) | PartPayload::Subtask(_) => vec![],
        PartPayload::Other => vec![],
    }
}

fn translate_tool_part(
    tool: super::protocol::ToolPart,
    ctx: &EventContext,
    subagent_id: Option<&str>,
) -> Vec<ProviderRuntimeEvent> {
    let sid = || subagent_id.map(str::to_string);
    match tool.state {
        ToolStateValue::Pending { .. } | ToolStateValue::Running { .. } => vec![],
        ToolStateValue::Completed { input, output, .. } => vec![
            ProviderRuntimeEvent::ItemCompleted {
                subagent_id: sid(),
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                item: CompletedItem::ToolUse {
                    tool_name: tool.tool.clone(),
                    input,
                    tool_use_id: tool.call_id.clone(),
                },
            },
            ProviderRuntimeEvent::ItemCompleted {
                subagent_id: sid(),
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                item: CompletedItem::ToolResult {
                    tool_use_id: tool.call_id,
                    content: serde_json::Value::String(output),
                    is_error: false,
                },
            },
        ],
        ToolStateValue::Error { input, error, .. } => vec![
            ProviderRuntimeEvent::ItemCompleted {
                subagent_id: sid(),
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                item: CompletedItem::ToolUse {
                    tool_name: tool.tool.clone(),
                    input,
                    tool_use_id: tool.call_id.clone(),
                },
            },
            ProviderRuntimeEvent::ItemCompleted {
                subagent_id: sid(),
                thread_id: ctx.thread_id.clone(),
                turn_id: ctx.turn_id.clone(),
                item: CompletedItem::ToolResult {
                    tool_use_id: tool.call_id,
                    content: serde_json::Value::String(error),
                    is_error: true,
                },
            },
        ],
    }
}

fn translate_task_part(
    tool: super::protocol::ToolPart,
    ctx: &EventContext,
    parent_subagent_id: Option<&str>,
) -> Vec<ProviderRuntimeEvent> {
    match tool.state {
        ToolStateValue::Pending { .. } => vec![],
        ToolStateValue::Running {
            input,
            title,
            metadata,
            ..
        } => {
            let md = TaskMetadata::from_value(&metadata);
            let Some(child) = md.session_id.clone() else {
                return vec![];
            };
            vec![subagent_event(
                ctx,
                SubagentSnapshot {
        task_id: None,
                    subagent_id: child.clone(),
                    parent_item_id: Some(tool.call_id),
                    parent_subagent_id: parent_subagent_id.map(str::to_string),
                    name: task_name(title.as_deref(), &input),
                    agent_type: string_field(&input, "subagent_type"),
                    description: string_field(&input, "description"),
                    model: md.model_id(),
                    status: SubagentStatus::Running,
                    provider_ref: Some(child),
                    ..empty_snapshot("")
                },
            )]
        }
        ToolStateValue::Completed {
            input,
            output,
            title,
            metadata,
            time,
        } => {
            let md = TaskMetadata::from_value(&metadata);
            let Some(child) = md.session_id.clone() else {
                return vec![];
            };
            let envelope = parse_task_envelope(&output);
            let status = if envelope.is_error {
                SubagentStatus::Failed
            } else {
                SubagentStatus::Completed
            };
            let duration_ms = time.as_ref().and_then(|t| match (t.start, t.end) {
                (Some(start), Some(end)) if end >= start => Some(end - start),
                _ => None,
            });
            vec![subagent_event(
                ctx,
                SubagentSnapshot {
        task_id: None,
                    subagent_id: child.clone(),
                    parent_item_id: Some(tool.call_id),
                    parent_subagent_id: parent_subagent_id.map(str::to_string),
                    name: task_name(title.as_deref(), &input),
                    agent_type: string_field(&input, "subagent_type"),
                    description: string_field(&input, "description"),
                    model: md.model_id(),
                    status,
                    result_text: Some(envelope.text),
                    duration_ms,
                    provider_ref: Some(child),
                    ..empty_snapshot("")
                },
            )]
        }
        ToolStateValue::Error {
            input,
            error,
            metadata,
            time,
        } => {
            let md = TaskMetadata::from_value(&metadata);
            let child = md
                .session_id
                .clone()
                .unwrap_or_else(|| tool.call_id.clone());
            let duration_ms = time.as_ref().and_then(|t| match (t.start, t.end) {
                (Some(start), Some(end)) if end >= start => Some(end - start),
                _ => None,
            });
            vec![subagent_event(
                ctx,
                SubagentSnapshot {
        task_id: None,
                    subagent_id: child.clone(),
                    parent_item_id: Some(tool.call_id),
                    parent_subagent_id: parent_subagent_id.map(str::to_string),
                    agent_type: string_field(&input, "subagent_type"),
                    description: string_field(&input, "description"),
                    model: md.model_id(),
                    status: SubagentStatus::Failed,
                    result_text: Some(error),
                    duration_ms,
                    provider_ref: Some(child),
                    ..empty_snapshot("")
                },
            )]
        }
    }
}

struct TaskEnvelope {
    text: String,
    is_error: bool,
}

fn parse_task_envelope(output: &str) -> TaskEnvelope {
    let opening_is_error = output
        .split_once('>')
        .map(|(head, _)| head)
        .unwrap_or("")
        .contains("state=\"error\"");
    if let Some(inner) = extract_between(output, "<task_error>", "</task_error>") {
        return TaskEnvelope {
            text: inner.trim().to_string(),
            is_error: true,
        };
    }
    if let Some(inner) = extract_between(output, "<task_result>", "</task_result>") {
        return TaskEnvelope {
            text: inner.trim().to_string(),
            is_error: opening_is_error,
        };
    }
    TaskEnvelope {
        text: output.trim().to_string(),
        is_error: opening_is_error,
    }
}

fn extract_between<'a>(haystack: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = haystack.find(open)? + open.len();
    let end = haystack[start..].find(close)? + start;
    Some(&haystack[start..end])
}

fn task_name(title: Option<&str>, input: &serde_json::Value) -> Option<String> {
    title
        .map(str::to_string)
        .or_else(|| string_field(input, "description"))
}

fn string_field(value: &serde_json::Value, key: &str) -> Option<String> {
    value.get(key).and_then(|v| v.as_str()).map(str::to_string)
}

fn empty_snapshot(id: &str) -> SubagentSnapshot {
    SubagentSnapshot {
        task_id: None,
        subagent_id: id.to_string(),
        parent_item_id: None,
        parent_subagent_id: None,
        name: None,
        agent_type: None,
        description: None,
        task_kind: None,
        model: None,
        effort: None,
        metadata_only: false,
        status: SubagentStatus::Pending,
        activity: None,
        result_text: None,
        tool_use_count: None,
        total_tokens: None,
        cost_usd: None,
        duration_ms: None,
        provider_ref: None,
        workflow_id: None,
        phase: None,
        background_task: false,
    }
}

fn subagent_event(ctx: &EventContext, subagent: SubagentSnapshot) -> ProviderRuntimeEvent {
    ProviderRuntimeEvent::SubagentUpdated {
        thread_id: ctx.thread_id.clone(),
        subagent,
    }
}

fn translate_session_status(
    status: super::protocol::SessionStatusEvent,
    ctx: &EventContext,
    subagent_id: Option<&str>,
) -> Vec<ProviderRuntimeEvent> {
    use super::protocol::SessionStatusValue as S;
    if let Some(id) = subagent_id {
        return match status.status {
            S::Busy => vec![subagent_event(
                ctx,
                SubagentSnapshot {
        task_id: None,
                    subagent_id: id.to_string(),
                    status: SubagentStatus::Running,
                    provider_ref: Some(id.to_string()),
                    ..empty_snapshot(id)
                },
            )],
            S::Idle | S::Retry { .. } => vec![],
        };
    }
    match status.status {
        S::Idle => vec![ProviderRuntimeEvent::SessionStateChanged {
            thread_id: ctx.thread_id.clone(),
            status: SessionStatus::Ready,
        }],
        S::Busy => vec![ProviderRuntimeEvent::SessionStateChanged {
            thread_id: ctx.thread_id.clone(),
            status: SessionStatus::Running {
                active_turn: ctx.turn_id.clone(),
            },
        }],
        S::Retry { message, .. } => vec![ProviderRuntimeEvent::RuntimeWarning {
            thread_id: Some(ctx.thread_id.clone()),
            message: format!("opencode_retry: {message}"),
            original_payload: None,
        }],
    }
}

fn translate_message_updated(
    env: super::protocol::MessageEnvelope,
    ctx: &EventContext,
    subagent_id: Option<&str>,
    usage: &mut OpenCodeUsageState,
) -> Vec<ProviderRuntimeEvent> {
    if env.info.role != "assistant" {
        return vec![];
    }
    if let Some(err) = env.info.error {
        if let Some(id) = subagent_id {
            let (_, message) = err.display_pair();
            return vec![subagent_event(
                ctx,
                SubagentSnapshot {
        task_id: None,
                    subagent_id: id.to_string(),
                    status: SubagentStatus::Failed,
                    result_text: Some(message),
                    provider_ref: Some(id.to_string()),
                    ..empty_snapshot(id)
                },
            )];
        }
        return translate_assistant_error(err, ctx);
    }
    let mut events = translate_message_tokens(&env.info, ctx, subagent_id, usage);
    if subagent_id.is_none() && env.info.summary.as_bool() == Some(true) {
        events.push(ProviderRuntimeEvent::ContextCompactionChanged {
            thread_id: ctx.thread_id.clone(),
            active: env
                .info
                .time
                .as_ref()
                .and_then(|time| time.completed)
                .is_none(),
        });
    }
    events
}

fn translate_message_tokens(
    info: &super::protocol::MessageInfo,
    ctx: &EventContext,
    subagent_id: Option<&str>,
    usage: &mut OpenCodeUsageState,
) -> Vec<ProviderRuntimeEvent> {
    translate_message_tokens_with_cost(info, ctx, subagent_id, usage, None)
}

fn translate_message_tokens_with_cost(
    info: &super::protocol::MessageInfo,
    ctx: &EventContext,
    subagent_id: Option<&str>,
    usage: &mut OpenCodeUsageState,
    native_cost: Option<f64>,
) -> Vec<ProviderRuntimeEvent> {
    let mut events = record_usage(info, ctx, subagent_id.is_some(), usage);
    if let Some(cost) = native_cost.filter(|c| c.is_finite() && *c >= 0.0) {
        let seen = usage.native_costs.entry(info.id.clone()).or_default();
        let delta = (cost - *seen).max(0.0);
        *seen = cost.max(*seen);
        for event in &mut events {
            if let ProviderRuntimeEvent::UsageRecorded { cost_usd, cost_source, .. } = event {
                *cost_usd = Some(delta);
                *cost_source = Some(CostSource::Provider);
            }
        }
    }

    if let Some(id) = subagent_id {
        let model = info.qualified_model_id().filter(|model| usage.subagent_models.get(id) != Some(model));
        if let Some(model) = &model {
            usage.subagent_models.insert(id.to_string(), model.clone());
        }
        let mut snapshot = empty_snapshot(id);
        if let Some(event) = events.first() {
            let child = usage.child_usage.entry(id.to_string()).or_default();
            child.add_recorded(event);
            snapshot.total_tokens = Some(child.tokens);
            snapshot.cost_usd = child.cost_usd;
        }
        if model.is_some() || snapshot.total_tokens.is_some() {
            snapshot.metadata_only = true;
            snapshot.model = model;
            snapshot.provider_ref = Some(id.to_string());
            events.push(subagent_event(ctx, snapshot));
        }
        return events;
    }
    let Some(tokens) = info.tokens.as_ref() else {
        return events;
    };
    let used = tokens.total();
    if used == 0 {
        return events;
    }
    let seen = usage.seen_per_message.entry(info.id.clone()).or_insert(0);
    if used > *seen {
        usage.tracker.add_processed(used - *seen);
        *seen = used;
    }
    usage.tracker.observe_max_tokens(ctx.context_window_tokens);
    // OpenCode does not advertise whether the upstream compacts
    // automatically, and it varies by upstream provider — so it stays
    // unknown rather than being asserted either way.
    events.extend(usage.tracker.events(&ctx.thread_id, used, None, None));
    events
}

/// Emit the ledger delta for one assistant message envelope.
///
/// OpenCode re-broadcasts the same message id with a growing `tokens`
/// block, so the row is the growth since that id's last report — the
/// same shape as the context meter's high-water map, but per-field and
/// including subagent messages.
///
/// Cost is left to the sink: the model catalogue that carries OpenCode's
/// real per-token prices is an HTTP resource the translator cannot
/// reach, and inventing a static price for an arbitrary upstream model
/// would be worse than reporting none. The static table is applied as a
/// fallback where the id happens to name a known family.
fn record_usage(
    info: &super::protocol::MessageInfo,
    ctx: &EventContext,
    subagent: bool,
    usage: &mut OpenCodeUsageState,
) -> Vec<ProviderRuntimeEvent> {
    let Some(tokens) = info.tokens.as_ref() else {
        return Vec::new();
    };
    let current = UsageSplit::from_tokens(tokens);
    let previous = usage
        .ledger_per_message
        .get(&info.id)
        .copied()
        .unwrap_or_default();
    let delta = current.delta_since(&previous);
    usage.ledger_per_message.insert(info.id.clone(), current.max(previous));

    if delta.is_empty() {
        return Vec::new();
    }

    let model = info.qualified_model_id();
    // Catalogue price wins: it is the upstream's own rate for this exact
    // model, whereas the static table can only recognize families it has
    // heard of. The fallback still matters — the probe is fire-and-forget
    // and may not have landed yet.
    let (cost_usd, cost_source) = match ctx.model_cost.as_ref().filter(|_| !subagent) {
        Some(rates) => (
            Some(
                pricing::ModelRates {
                    input: rates.input,
                    output: rates.output,
                    cache_read: rates.cache_read,
                    cache_write: rates.cache_write,
                    cache_write_1h: rates.cache_write,
                }
                .cost_usd(
                    delta.input,
                    delta.output,
                    delta.cache_read,
                    delta.cache_write,
                ),
            ),
            Some(CostSource::Provider),
        ),
        None => {
            let cost = pricing::cost_for(
                model.as_deref(),
                delta.input,
                delta.output,
                delta.cache_read,
                delta.cache_write,
            );
            let source = cost.map(|_| CostSource::Table);
            (cost, source)
        }
    };
    vec![ProviderRuntimeEvent::UsageRecorded {
        thread_id: ctx.thread_id.clone(),
        provider: ProviderKind::OpenCode,
        model,
        subagent,
        input_tokens: delta.input,
        output_tokens: delta.output,
        cache_read_tokens: delta.cache_read,
        cache_write_tokens: delta.cache_write,
        reasoning_tokens: delta.reasoning,
        cost_usd,
        cost_source,
        cache_write_ttl: None,
    }]
}

fn translate_session_error(
    error: Option<OpenCodeApiError>,
    ctx: &EventContext,
) -> Vec<ProviderRuntimeEvent> {
    let Some(err) = error else {
        return vec![ProviderRuntimeEvent::TurnCompleted {
            thread_id: ctx.thread_id.clone(),
            turn_id: ctx.turn_id.clone(),
            status: TurnStatus::Error {
                subtype: "unknown".into(),
                message: "session.error with empty payload".into(),
            },
            usage: None,
        }];
    };
    let (subtype, message) = err.display_pair();
    let mut events = crate::agent_provider::usage_limit::usage_limit_notice(
        &ctx.thread_id,
        crate::agent_provider::ProviderKind::OpenCode,
        &serde_json::json!({"name": err.name, "data": err.data}),
        &message,
    )
    .into_iter()
    .collect::<Vec<_>>();
    events.push(ProviderRuntimeEvent::TurnCompleted {
        thread_id: ctx.thread_id.clone(),
        turn_id: ctx.turn_id.clone(),
        status: TurnStatus::Error { subtype, message },
        usage: None,
    });
    events
}

fn translate_assistant_error(
    err: OpenCodeApiError,
    ctx: &EventContext,
) -> Vec<ProviderRuntimeEvent> {
    let (subtype, message) = err.display_pair();
    let mut events = crate::agent_provider::usage_limit::usage_limit_notice(
        &ctx.thread_id,
        crate::agent_provider::ProviderKind::OpenCode,
        &serde_json::json!({"name": err.name, "data": err.data}),
        &message,
    )
    .into_iter()
    .collect::<Vec<_>>();
    events.push(ProviderRuntimeEvent::TurnCompleted {
        thread_id: ctx.thread_id.clone(),
        turn_id: ctx.turn_id.clone(),
        status: TurnStatus::Error { subtype, message },
        usage: None,
    });
    events
}

#[cfg(test)]
mod tests {
    use super::super::protocol::KnownEvent;
    use super::*;
    use crate::agent_provider::types::{ImageInput, ProviderSessionId, ThreadId, TurnId};
    use serde_json::json;

    fn ctx() -> EventContext {
        EventContext {
            thread_id: ThreadId("thread_1".into()),
            turn_id: TurnId("turn_1".into()),
            provider_session_id: ProviderSessionId("sess_1".into()),
            turn_active: true,
            context_window_tokens: None,
            model_cost: None,
        }
    }

    fn ctx_with_window(window: u64) -> EventContext {
        EventContext {
            context_window_tokens: Some(window),
            ..ctx()
        }
    }

    #[test]
    fn native_form_reply_preserves_structured_answer_as_allow() {
        let answer = json!({"q0": "A", "q1": ["with, comma", "B"]});
        let event: OpenCodeEvent = serde_json::from_value(json!({
            "id": "reply_form", "type": "form.replied",
            "data": {"sessionID": "sess_1", "id": "form_1", "answer": answer}
        }))
        .unwrap();
        let events = opencode_event_to_runtime(event, &ctx(), None);
        assert!(matches!(events.as_slice(),
            [ProviderRuntimeEvent::RequestResolved {
                request_id,
                decision: ApprovalDecision::Allow { updated_input: Some(input), updated_permissions: None },
                ..
            }] if request_id.0 == "form_1" && *input == answer));
    }

    #[test]
    fn native_request_resolution_retains_permission_and_cancel_decisions() {
        for (reply, expected) in [
            ("always", "allow_for_session"),
            ("reject", "cancel"),
            ("once", "allow"),
        ] {
            let event: OpenCodeEvent = serde_json::from_value(json!({
                "id": format!("permission_{reply}"), "type": "permission.replied",
                "data": {"sessionID": "sess_1", "requestID": "permission_1", "reply": reply}
            }))
            .unwrap();
            let events = opencode_event_to_runtime(event, &ctx(), None);
            let [ProviderRuntimeEvent::RequestResolved { decision, .. }] = events.as_slice() else {
                panic!("expected a permission resolution");
            };
            assert_eq!(
                serde_json::to_value(decision).unwrap()["decision"],
                expected
            );
        }
        let event: OpenCodeEvent = serde_json::from_value(json!({
            "id": "cancel_form", "type": "form.cancelled",
            "data": {"sessionID": "sess_1", "id": "form_1"}
        }))
        .unwrap();
        assert!(matches!(
            opencode_event_to_runtime(event, &ctx(), None).as_slice(),
            [ProviderRuntimeEvent::RequestResolved {
                decision: ApprovalDecision::Cancel,
                ..
            }]
        ));
    }

    #[test]
    fn native_image_tool_result_preserves_renderer_fixture() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../src/lib/agent-chat/__fixtures__/opencode-native-image-tool-result.json"
        ))
        .unwrap();
        let event: OpenCodeEvent = serde_json::from_value(fixture.clone()).unwrap();
        let events = opencode_event_to_runtime(event, &ctx(), None);
        let result = events
            .iter()
            .find_map(|event| match event {
                ProviderRuntimeEvent::ItemCompleted {
                    item: CompletedItem::ToolResult { content, .. },
                    ..
                } => Some(content),
                _ => None,
            })
            .expect("native tool completion must reach the renderer");
        assert_eq!(*result, fixture["data"]["content"]);
    }

    #[test]
    fn context_compaction_uses_assistant_summary_lifecycle() {
        for (completed, active) in [(None, true), (Some(42u64), false)] {
            let event: OpenCodeEvent = serde_json::from_value(json!({
                "type": "message.updated", "properties": {"info": {
                    "id": "summary", "sessionID": "s1", "role": "assistant",
                    "summary": true, "time": {"created": 1, "completed": completed}
                }}
            }))
            .unwrap();
            let out = opencode_event_to_runtime(event.clone(), &ctx(), None);
            assert!(matches!(out.as_slice(),
                [ProviderRuntimeEvent::ContextCompactionChanged { active: actual, .. }] if *actual == active));
            assert!(opencode_event_to_runtime(event, &ctx(), Some("child")).is_empty());
        }
        let event: OpenCodeEvent = serde_json::from_value(json!({
            "type": "message.updated", "properties": {"info": {
                "id": "user", "sessionID": "s1", "role": "user",
                "summary": {"title": "A normal user summary"}
            }}
        }))
        .unwrap();
        assert!(opencode_event_to_runtime(event, &ctx(), None).is_empty());
    }

    #[test]
    fn split_model_id_requires_both_halves() {
        let r = split_model_id("openai/gpt-5").unwrap();
        assert_eq!(r.provider_id, "openai");
        assert_eq!(r.model_id, "gpt-5");
        for bad in ["gpt-5", "/gpt-5", "openai/"] {
            assert!(split_model_id(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn build_prompt_async_request_attaches_text_and_images() {
        let images = vec![ImageInput {
            data: vec![1, 2, 3, 4],
            media_type: "image/png".into(),
        }];
        let req = build_prompt_async_request("hello".into(), Some("openai/gpt-5"), None, &images)
            .unwrap();
        assert_eq!(req.parts.len(), 2);
        assert_eq!(req.variant, None);
        match &req.parts[0] {
            PartInput::Text { text } => assert_eq!(text, "hello"),
            other => panic!("wrong part: {other:?}"),
        }
        match &req.parts[1] {
            PartInput::File { mime, url, .. } => {
                assert_eq!(mime, "image/png");
                assert!(url.starts_with("data:image/png;base64,"));
            }
            other => panic!("wrong part: {other:?}"),
        }
    }

    #[test]
    fn build_prompt_async_request_carries_the_reasoning_variant() {
        for (variant, expected) in [(Some("high"), Some("high")), (Some("   "), None)] {
            let req = build_prompt_async_request("hi".into(), Some("openai/gpt-5"), variant, &[])
                .unwrap();
            assert_eq!(req.variant.as_deref(), expected, "{variant:?}");
            let json = serde_json::to_value(&req).unwrap();
            assert_eq!(json.get("variant").and_then(|v| v.as_str()), expected, "{variant:?}");
        }
    }

    #[test]
    fn build_prompt_async_request_rejects_invalid_model() {
        let err = build_prompt_async_request("hi".into(), Some("invalid"), None, &[]).unwrap_err();
        assert!(err.starts_with("invalid_model_id"));
    }

    #[test]
    fn approval_decision_maps_to_three_replies() {
        assert_eq!(
            approval_decision_to_permission_reply(&ApprovalDecision::Allow {
                updated_input: None,
                updated_permissions: None
            }),
            PermissionReply::Once
        );
        assert_eq!(
            approval_decision_to_permission_reply(&ApprovalDecision::AllowForSession),
            PermissionReply::Always
        );
        assert_eq!(
            approval_decision_to_permission_reply(&ApprovalDecision::Deny {
                message: "no".into()
            }),
            PermissionReply::Reject
        );
        assert_eq!(
            approval_decision_to_permission_reply(&ApprovalDecision::Cancel),
            PermissionReply::Reject
        );
    }

    fn idle_event(session: &str) -> OpenCodeEvent {
        OpenCodeEvent::Known(KnownEvent::SessionIdle(super::super::protocol::SessionIdle {
            session_id: session.into(),
        }))
    }

    fn delta_event(session: &str, field: &str, delta: &str) -> OpenCodeEvent {
        OpenCodeEvent::Known(KnownEvent::MessagePartDelta(
            super::super::protocol::MessagePartDelta {
                session_id: session.into(),
                message_id: "m1".into(),
                part_id: "p1".into(),
                field: field.into(),
                delta: delta.into(),
            },
        ))
    }

    fn text_part_event(session: &str, text: &str, synthetic: Option<bool>) -> OpenCodeEvent {
        OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(
            super::super::protocol::MessagePartUpdated {
                part: PartPayload::Text(super::super::protocol::TextPart {
                    id: "p1".into(),
                    session_id: session.into(),
                    message_id: "m1".into(),
                    text: text.into(),
                    synthetic,
                }),
            },
        ))
    }

    #[test]
    fn session_idle_completes_only_the_parent_turn() {
        let out = opencode_event_to_runtime(idle_event("s1"), &ctx(), None);
        assert!(
            matches!(
                out.as_slice(),
                [ProviderRuntimeEvent::TurnCompleted { status: TurnStatus::Success, .. }]
            ),
            "{out:?}"
        );
        assert!(
            opencode_event_to_runtime(idle_event("ses_child"), &ctx(), Some("ses_child"))
                .is_empty(),
            "child idle must not emit TurnCompleted"
        );
    }

    #[test]
    fn part_delta_streams_text_fields_tagged_by_session() {
        for subagent in [None, Some("ses_child")] {
            let out = opencode_event_to_runtime(delta_event("s1", "text", "hi"), &ctx(), subagent);
            assert!(
                matches!(
                    out.as_slice(),
                    [ProviderRuntimeEvent::ContentDelta { delta: ContentDelta::Text { text }, subagent_id, .. }]
                        if text == "hi" && subagent_id.as_deref() == subagent
                ),
                "{subagent:?}: {out:?}"
            );
        }
        assert!(
            opencode_event_to_runtime(delta_event("s1", "title", "filename.rs"), &ctx(), None)
                .is_empty()
        );
    }

    #[test]
    fn text_part_updated_emits_assistant_text_tagged_by_session() {
        for subagent in [None, Some("ses_child")] {
            let out = opencode_event_to_runtime(
                text_part_event("s1", "Hello, world.", None),
                &ctx(),
                subagent,
            );
            assert!(
                matches!(
                    out.as_slice(),
                    [ProviderRuntimeEvent::ItemCompleted { item: CompletedItem::AssistantText { text }, subagent_id, .. }]
                        if text == "Hello, world." && subagent_id.as_deref() == subagent
                ),
                "{subagent:?}: {out:?}"
            );
        }
        assert!(opencode_event_to_runtime(
            text_part_event("s1", "synthetic", Some(true)),
            &ctx(),
            None
        )
        .is_empty());
    }

    #[test]
    fn translate_completed_tool_part_emits_use_and_result() {
        let event = OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(
            super::super::protocol::MessagePartUpdated {
                part: PartPayload::Tool(super::super::protocol::ToolPart {
                    id: "tp".into(),
                    session_id: "s1".into(),
                    message_id: "m1".into(),
                    call_id: "call_x".into(),
                    tool: "read".into(),
                    state: ToolStateValue::Completed {
                        input: serde_json::json!({ "path": "src/main.rs" }),
                        output: "fn main() {}".into(),
                        title: None,
                        metadata: serde_json::Value::Null,
                        time: None,
                    },
                }),
            },
        ));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        assert_eq!(out.len(), 2, "expected ToolUse + ToolResult");
        match &out[0] {
            ProviderRuntimeEvent::ItemCompleted {
                item:
                    CompletedItem::ToolUse {
                        tool_name,
                        tool_use_id,
                        ..
                    },
                ..
            } => {
                assert_eq!(tool_name, "read");
                assert_eq!(tool_use_id, "call_x");
            }
            other => panic!("wrong first event: {other:?}"),
        }
        match &out[1] {
            ProviderRuntimeEvent::ItemCompleted {
                item:
                    CompletedItem::ToolResult {
                        tool_use_id,
                        is_error,
                        ..
                    },
                ..
            } => {
                assert_eq!(tool_use_id, "call_x");
                assert!(!is_error);
            }
            other => panic!("wrong second event: {other:?}"),
        }
    }

    #[test]
    fn translate_error_tool_part_emits_use_and_error_result() {
        let event = OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(
            super::super::protocol::MessagePartUpdated {
                part: PartPayload::Tool(super::super::protocol::ToolPart {
                    id: "tp".into(),
                    session_id: "s1".into(),
                    message_id: "m1".into(),
                    call_id: "call_x".into(),
                    tool: "bash".into(),
                    state: ToolStateValue::Error {
                        input: serde_json::json!({ "command": "exit 1" }),
                        error: "exit code 1".into(),
                        metadata: serde_json::Value::Null,
                        time: None,
                    },
                }),
            },
        ));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        assert!(matches!(
            out.as_slice(),
            [
                ProviderRuntimeEvent::ItemCompleted { item: CompletedItem::ToolUse { .. }, .. },
                ProviderRuntimeEvent::ItemCompleted { item: CompletedItem::ToolResult { is_error: true, .. }, .. },
            ]
        ), "{out:?}");
    }

    #[test]
    fn translate_session_error_emits_turn_completed_with_error() {
        let event = OpenCodeEvent::Known(KnownEvent::SessionError(
            super::super::protocol::SessionErrorEvent {
                session_id: Some("s1".into()),
                error: Some(OpenCodeApiError {
                    name: "ProviderAuthError".into(),
                    data: serde_json::json!({ "providerID": "openai", "message": "no key" }),
                }),
            },
        ));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        assert_eq!(out.len(), 1);
        match &out[0] {
            ProviderRuntimeEvent::TurnCompleted { status, .. } => match status {
                TurnStatus::Error { subtype, message } => {
                    assert_eq!(subtype, "ProviderAuthError");
                    assert_eq!(message, "no key");
                }
                other => panic!("wrong status: {other:?}"),
            },
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn usage_limit_opencode_errors_report_retry_timing_and_a_failed_turn() {
        for assistant in [false, true] {
            let error = OpenCodeApiError {
                name: "APIError".into(),
                data: json!({"statusCode":429,"message":"Too many requests",
                    "responseHeaders":{"retry-after":"120"}}),
            };
            let before = crate::agent_provider::usage_limit::now_ms();
            let out = if assistant {
                translate_assistant_error(error, &ctx())
            } else {
                translate_session_error(Some(error), &ctx())
            };
            assert!(matches!(&out[0], ProviderRuntimeEvent::UsageLimitReached {
                provider: crate::agent_provider::ProviderKind::OpenCode,
                resets_at_ms: Some(at), ..
            } if *at >= before + 120_000));
            assert!(matches!(&out[1], ProviderRuntimeEvent::TurnCompleted {
                status: TurnStatus::Error { subtype, .. }, ..
            } if subtype == "rate_limit"));
        }
    }

    #[test]
    fn translate_permission_asked_emits_request_opened() {
        let event = OpenCodeEvent::Known(KnownEvent::PermissionAsked(
            super::super::protocol::PermissionAskedEvent {
                id: "perm_1".into(),
                session_id: "s1".into(),
                permission: "bash".into(),
                patterns: vec!["ls *".into()],
                metadata: serde_json::json!({}),
                tool: Some(super::super::protocol::PermissionToolRef {
                    message_id: "m1".into(),
                    call_id: "call_x".into(),
                }),
            },
        ));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        assert_eq!(out.len(), 1);
        match &out[0] {
            ProviderRuntimeEvent::RequestOpened {
                request_id,
                request_kind,
                tool_use_id,
                ..
            } => {
                assert_eq!(request_id.0, "perm_1");
                assert_eq!(request_kind, "tool_permission");
                assert_eq!(tool_use_id.as_deref(), Some("call_x"));
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn translate_unknown_event_emits_runtime_warning() {
        let out =
            opencode_event_to_runtime(OpenCodeEvent::Other(serde_json::Value::Null), &ctx(), None);
        assert_eq!(out.len(), 1);
        assert!(matches!(
            out[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    fn task_part_event(state: serde_json::Value) -> OpenCodeEvent {
        serde_json::from_value(serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "id": "prt_task",
                    "sessionID": "ses_root",
                    "messageID": "msg_1",
                    "type": "tool",
                    "callID": "call_task",
                    "tool": "task",
                    "state": state
                }
            }
        }))
        .expect("task event decodes")
    }

    #[test]
    fn task_pending_emits_nothing_no_metadata_yet() {
        let event = task_part_event(serde_json::json!({
            "status": "pending",
            "input": {},
            "raw": ""
        }));
        assert!(
            opencode_event_to_runtime(event, &ctx(), None).is_empty(),
            "pending task emits no subagent row"
        );
    }

    #[test]
    fn task_running_emits_running_subagent_from_metadata() {
        let event = task_part_event(serde_json::json!({
            "title": "List current directory files",
            "metadata": {
                "parentSessionId": "ses_root",
                "sessionId": "ses_child",
                "model": { "modelID": "big-pickle", "providerID": "opencode" }
            },
            "status": "running",
            "input": {
                "description": "List current directory files",
                "prompt": "List all files.",
                "subagent_type": "explore"
            },
            "time": { "start": 1000 }
        }));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        assert_eq!(out.len(), 1);
        match &out[0] {
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. } => {
                assert_eq!(subagent.subagent_id, "ses_child");
                assert_eq!(subagent.provider_ref.as_deref(), Some("ses_child"));
                assert_eq!(subagent.parent_item_id.as_deref(), Some("call_task"));
                assert_eq!(subagent.status, SubagentStatus::Running);
                assert_eq!(
                    subagent.name.as_deref(),
                    Some("List current directory files")
                );
                assert_eq!(subagent.agent_type.as_deref(), Some("explore"));
                assert_eq!(subagent.model.as_deref(), Some("opencode/big-pickle"));
                assert!(subagent.result_text.is_none());
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn task_running_falls_back_to_input_description_for_name() {
        let event = task_part_event(serde_json::json!({
            "metadata": { "sessionId": "ses_child" },
            "status": "running",
            "input": { "description": "Investigate the bug", "subagent_type": "explore" }
        }));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        match &out[0] {
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. } => {
                assert_eq!(subagent.name.as_deref(), Some("Investigate the bug"));
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn task_completed_parses_result_envelope_and_duration() {
        let event = task_part_event(serde_json::json!({
            "status": "completed",
            "input": { "subagent_type": "explore" },
            "output": "<task id=\"ses_child\" state=\"completed\">\n<task_result>\nDone: 19 entries.\n</task_result>\n</task>",
            "metadata": {
                "parentSessionId": "ses_root",
                "sessionId": "ses_child",
                "model": { "modelID": "big-pickle", "providerID": "opencode" }
            },
            "title": "List current directory files",
            "time": { "start": 1000, "end": 4500 }
        }));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        assert_eq!(out.len(), 1);
        match &out[0] {
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. } => {
                assert_eq!(subagent.subagent_id, "ses_child");
                assert_eq!(subagent.status, SubagentStatus::Completed);
                assert_eq!(subagent.result_text.as_deref(), Some("Done: 19 entries."));
                assert_eq!(subagent.duration_ms, Some(3500));
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn task_completed_with_error_envelope_marks_failed() {
        let event = task_part_event(serde_json::json!({
            "status": "completed",
            "input": {},
            "output": "<task id=\"ses_child\" state=\"error\">\n<task_error>\nSubagent hit a wall.\n</task_error>\n</task>",
            "metadata": { "sessionId": "ses_child" },
            "time": { "start": 1000, "end": 2000 }
        }));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        match &out[0] {
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. } => {
                assert_eq!(subagent.status, SubagentStatus::Failed);
                assert_eq!(
                    subagent.result_text.as_deref(),
                    Some("Subagent hit a wall.")
                );
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn task_error_state_marks_failed() {
        let event = task_part_event(serde_json::json!({
            "status": "error",
            "input": { "subagent_type": "explore" },
            "error": "spawn failed",
            "metadata": { "sessionId": "ses_child" }
        }));
        let out = opencode_event_to_runtime(event, &ctx(), None);
        match &out[0] {
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. } => {
                assert_eq!(subagent.subagent_id, "ses_child");
                assert_eq!(subagent.status, SubagentStatus::Failed);
                assert_eq!(subagent.result_text.as_deref(), Some("spawn failed"));
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn parse_task_envelope_extracts_result_and_error_bodies() {
        let ok = parse_task_envelope(
            "<task id=\"ses_x\" state=\"completed\">\n<task_result>\nhello\n</task_result>\n</task>",
        );
        assert_eq!(ok.text, "hello");
        assert!(!ok.is_error);

        let err = parse_task_envelope(
            "<task id=\"ses_x\" state=\"error\">\n<task_error>\nboom\n</task_error>\n</task>",
        );
        assert_eq!(err.text, "boom");
        assert!(err.is_error);

        let bare = parse_task_envelope("just some text");
        assert_eq!(bare.text, "just some text");
        assert!(!bare.is_error);
    }

    #[test]
    fn child_tool_part_routes_with_subagent_id() {
        let event = task_child_tool_event();
        let out = opencode_event_to_runtime(event, &ctx(), Some("ses_child"));
        assert_eq!(out.len(), 2);
        for e in &out {
            match e {
                ProviderRuntimeEvent::ItemCompleted { subagent_id, .. } => {
                    assert_eq!(subagent_id.as_deref(), Some("ses_child"));
                }
                other => panic!("wrong event: {other:?}"),
            }
        }
    }

    fn task_child_tool_event() -> OpenCodeEvent {
        serde_json::from_value(serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "id": "tp", "sessionID": "ses_child", "messageID": "m1",
                    "type": "tool", "callID": "call_read", "tool": "read",
                    "state": { "status": "completed", "input": {}, "output": "contents" }
                }
            }
        }))
        .unwrap()
    }

    #[test]
    fn child_session_status_busy_ticks_subagent_running() {
        let event = OpenCodeEvent::Known(KnownEvent::SessionStatus(
            super::super::protocol::SessionStatusEvent {
                session_id: "ses_child".into(),
                status: super::super::protocol::SessionStatusValue::Busy,
            },
        ));
        let out = opencode_event_to_runtime(event, &ctx(), Some("ses_child"));
        match &out[0] {
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. } => {
                assert_eq!(subagent.subagent_id, "ses_child");
                assert_eq!(subagent.status, SubagentStatus::Running);
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn child_session_status_idle_is_noop() {
        let event = OpenCodeEvent::Known(KnownEvent::SessionStatus(
            super::super::protocol::SessionStatusEvent {
                session_id: "ses_child".into(),
                status: super::super::protocol::SessionStatusValue::Idle,
            },
        ));
        assert!(opencode_event_to_runtime(event, &ctx(), Some("ses_child")).is_empty());
    }

    #[test]
    fn child_permission_asked_tags_subagent_id() {
        let event = OpenCodeEvent::Known(KnownEvent::PermissionAsked(
            super::super::protocol::PermissionAskedEvent {
                id: "per_1".into(),
                session_id: "ses_child".into(),
                permission: "external_directory".into(),
                patterns: vec!["/*".into()],
                metadata: serde_json::json!({ "filepath": "/" }),
                tool: Some(super::super::protocol::PermissionToolRef {
                    message_id: "m1".into(),
                    call_id: "call_y".into(),
                }),
            },
        ));
        let out = opencode_event_to_runtime(event, &ctx(), Some("ses_child"));
        match &out[0] {
            ProviderRuntimeEvent::RequestOpened {
                subagent_id,
                request_id,
                ..
            } => {
                assert_eq!(subagent_id.as_deref(), Some("ses_child"));
                assert_eq!(request_id.0, "per_1");
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn agent_mention_part_is_inert() {
        let event = OpenCodeEvent::Known(KnownEvent::MessagePartUpdated(
            super::super::protocol::MessagePartUpdated {
                part: PartPayload::Agent(super::super::protocol::AgentPart {
                    id: "p".into(),
                    session_id: "ses_root".into(),
                    message_id: "m1".into(),
                    name: Some("explore".into()),
                }),
            },
        ));
        assert!(opencode_event_to_runtime(event, &ctx(), None).is_empty());
    }

    fn usage_snapshots(
        events: &[ProviderRuntimeEvent],
    ) -> Vec<crate::agent_provider::ContextUsageSnapshot> {
        events
            .iter()
            .filter_map(|e| match e {
                ProviderRuntimeEvent::ContextUsageUpdated { usage, .. } => Some(usage.clone()),
                _ => None,
            })
            .collect()
    }

    fn assistant_tokens_event(
        message_id: &str,
        input: u64,
        cache_read: u64,
        cache_write: u64,
        output: u64,
        reasoning: u64,
    ) -> OpenCodeEvent {
        serde_json::from_value(json!({
            "type": "message.updated",
            "properties": {
                "info": {
                    "id": message_id,
                    "sessionID": "sess_1",
                    "role": "assistant",
                    "tokens": {
                        "input": input,
                        "output": output,
                        "reasoning": reasoning,
                        "cache": {"read": cache_read, "write": cache_write}
                    }
                }
            }
        }))
        .unwrap()
    }

    #[test]
    fn assistant_tokens_block_sums_every_bucket() {
        let mut usage = OpenCodeUsageState::default();
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 4, 21_144, 2_715, 679, 0),
            &ctx(),
            None,
            &mut usage,
        );
        let snaps = usage_snapshots(&events);
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].used_tokens, 24_542);
        // No window known yet, and OpenCode never states whether the
        // upstream auto-compacts.
        assert!(snaps[0].max_tokens.is_none());
        assert!(snaps[0].compacts_automatically.is_none());
    }

    #[test]
    fn reasoning_tokens_are_counted_toward_occupancy() {
        let mut usage = OpenCodeUsageState::default();
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 100, 0, 0, 50, 25),
            &ctx(),
            None,
            &mut usage,
        );
        assert_eq!(usage_snapshots(&events)[0].used_tokens, 175);
    }

    #[test]
    fn context_window_from_the_session_seeds_the_denominator_and_clamps() {
        let mut usage = OpenCodeUsageState::default();
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 250_000, 0, 0, 1_000, 0),
            &ctx_with_window(200_000),
            None,
            &mut usage,
        );
        let snap = &usage_snapshots(&events)[0];
        assert_eq!(snap.max_tokens, Some(200_000));
        assert_eq!(snap.used_tokens, 200_000, "never renders above 100%");
    }

    #[test]
    fn a_model_swap_drops_the_previous_model_s_window_until_the_probe_lands() {
        let mut usage = OpenCodeUsageState::default();
        let thread = ThreadId("thread_1".into());
        let big = ctx_with_window(1_000_000);
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 300_000, 0, 0, 0, 0),
            &big,
            None,
            &mut usage,
        );
        assert_eq!(usage_snapshots(&events)[0].max_tokens, Some(1_000_000));

        let swap = usage.model_changed(&thread);
        let snap = &usage_snapshots(&swap)[0];
        assert!(
            snap.max_tokens.is_none(),
            "no denominator beats a wrong one — the meter degrades to a bare token count"
        );
        assert_eq!(snap.used_tokens, 300_000, "occupancy carries over");

        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_2", 310_000, 0, 0, 0, 0),
            &ctx(),
            None,
            &mut usage,
        );
        assert!(usage_snapshots(&events)[0].max_tokens.is_none());

        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_3", 320_000, 0, 0, 0, 0),
            &ctx_with_window(200_000),
            None,
            &mut usage,
        );
        let snap = &usage_snapshots(&events)[0];
        assert_eq!(snap.max_tokens, Some(200_000));
        assert_eq!(snap.used_tokens, 200_000, "clamped to the new window");
    }

    #[test]
    fn a_model_swap_keeps_the_lifetime_total_and_its_per_message_high_water() {
        let mut usage = OpenCodeUsageState::default();
        let thread = ThreadId("thread_1".into());
        let ctx = ctx_with_window(200_000);
        opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 1_000, 0, 0, 0, 0),
            &ctx,
            None,
            &mut usage,
        );
        usage.model_changed(&thread);
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 1_000, 0, 0, 200, 0),
            &ctx,
            None,
            &mut usage,
        );
        let snap = &usage_snapshots(&events)[0];
        assert_eq!(snap.used_tokens, 1_200);
        assert_eq!(
            snap.total_processed_tokens, None,
            "lifetime is 1200 — equal to used, so it stays omitted rather than \
             doubling to 2200"
        );
    }

    #[test]
    fn a_model_swap_with_no_reading_yet_emits_nothing() {
        let mut usage = OpenCodeUsageState::default();
        assert!(usage.model_changed(&ThreadId("thread_1".into())).is_empty());
    }

    #[test]
    fn incremental_updates_of_one_message_do_not_compound_the_lifetime_total() {
        let mut usage = OpenCodeUsageState::default();
        let ctx = ctx();
        opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 1_000, 0, 0, 0, 0),
            &ctx,
            None,
            &mut usage,
        );
        opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 1_000, 0, 0, 500, 0),
            &ctx,
            None,
            &mut usage,
        );
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_2", 2_000, 0, 0, 100, 0),
            &ctx,
            None,
            &mut usage,
        );
        let snap = &usage_snapshots(&events)[0];
        assert_eq!(snap.used_tokens, 2_100, "live occupancy is this message");
        assert_eq!(
            snap.total_processed_tokens,
            Some(3_600),
            "1500 from msg_1 (not 1000+1500) plus 2100 from msg_2"
        );
    }

    #[test]
    fn a_lower_re_report_does_not_let_the_next_one_re_add() {
        let mut usage = OpenCodeUsageState::default();
        let ctx = ctx();
        opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 5_000, 0, 0, 0, 0),
            &ctx,
            None,
            &mut usage,
        );
        opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 1_000, 0, 0, 0, 0),
            &ctx,
            None,
            &mut usage,
        );
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 6_000, 0, 0, 0, 0),
            &ctx,
            None,
            &mut usage,
        );
        let snap = &usage_snapshots(&events)[0];
        assert_eq!(snap.used_tokens, 6_000);
        assert!(snap.total_processed_tokens.is_none());
    }

    #[test]
    fn repeated_identical_token_report_is_suppressed() {
        let mut usage = OpenCodeUsageState::default();
        let ctx = ctx();
        let first = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 100, 0, 0, 20, 0),
            &ctx,
            None,
            &mut usage,
        );
        assert_eq!(usage_snapshots(&first).len(), 1);
        let second = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 100, 0, 0, 20, 0),
            &ctx,
            None,
            &mut usage,
        );
        assert!(usage_snapshots(&second).is_empty());
    }

    #[test]
    fn zeroed_token_block_emits_nothing() {
        let mut usage = OpenCodeUsageState::default();
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_1", 0, 0, 0, 0, 0),
            &ctx(),
            None,
            &mut usage,
        );
        assert!(usage_snapshots(&events).is_empty());
    }

    #[test]
    fn assistant_message_without_a_tokens_block_emits_nothing() {
        let mut usage = OpenCodeUsageState::default();
        let event: OpenCodeEvent = serde_json::from_value(json!({
            "type": "message.updated",
            "properties": {
                "info": {"id": "msg_1", "sessionID": "sess_1", "role": "assistant"}
            }
        }))
        .unwrap();
        let events = opencode_event_to_runtime_with(event, &ctx(), None, &mut usage);
        assert!(usage_snapshots(&events).is_empty());
    }

    #[test]
    fn user_message_tokens_are_ignored() {
        let mut usage = OpenCodeUsageState::default();
        let event: OpenCodeEvent = serde_json::from_value(json!({
            "type": "message.updated",
            "properties": {
                "info": {
                    "id": "msg_1", "sessionID": "sess_1", "role": "user",
                    "tokens": {"input": 999, "output": 0, "reasoning": 0,
                               "cache": {"read": 0, "write": 0}}
                }
            }
        }))
        .unwrap();
        let events = opencode_event_to_runtime_with(event, &ctx(), None, &mut usage);
        assert!(usage_snapshots(&events).is_empty());
    }

    #[test]
    fn subagent_tokens_do_not_feed_the_parent_meter() {
        let mut usage = OpenCodeUsageState::default();
        let events = opencode_event_to_runtime_with(
            assistant_tokens_event("msg_child", 500_000, 0, 0, 1_000, 0),
            &ctx(),
            Some("child_sess"),
            &mut usage,
        );
        assert!(usage_snapshots(&events).is_empty());
    }

    #[test]
    fn todo_updated_maps_to_parent_tasks_snapshot() {
        let event: OpenCodeEvent = serde_json::from_value(serde_json::json!({
            "type": "todo.updated",
            "properties": {
                "sessionID": "ses_root",
                "todos": [
                    {"id": "a", "content": "Inspect", "status": "completed"},
                    {"id": "b", "content": "Build", "status": "in_progress"}
                ]
            }
        }))
        .unwrap();
        let out = opencode_event_to_runtime(event, &ctx(), None);
        match &out[0] {
            ProviderRuntimeEvent::TasksUpdated { tasks, .. } => {
                assert_eq!(tasks.tasks.len(), 2);
                assert_eq!(tasks.tasks[1].status, TaskStatus::InProgress);
            }
            other => panic!("expected TasksUpdated, got {other:?}"),
        }
    }
}

#[cfg(test)]
mod usage_ledger_tests {
    use super::*;
    use crate::agent_provider::types::{ProviderSessionId, ThreadId, TurnId};
    use serde_json::json;

    fn ctx() -> EventContext {
        EventContext {
            thread_id: ThreadId("thread_1".into()),
            turn_id: TurnId("turn_1".into()),
            provider_session_id: ProviderSessionId("sess_1".into()),
            turn_active: true,
            context_window_tokens: None,
            model_cost: None,
        }
    }

    fn info(
        id: &str,
        tokens: serde_json::Value,
        model: Option<(&str, &str)>,
    ) -> super::super::protocol::MessageInfo {
        let mut payload = json!({
            "id": id,
            "sessionID": "sess_1",
            "role": "assistant",
            "tokens": tokens,
        });
        if let Some((provider, model)) = model {
            payload["providerID"] = json!(provider);
            payload["modelID"] = json!(model);
        }
        serde_json::from_value(payload).unwrap()
    }

    fn tokens(input: u64, output: u64, reasoning: u64, read: u64, write: u64) -> serde_json::Value {
        json!({
            "input": input,
            "output": output,
            "reasoning": reasoning,
            "cache": {"read": read, "write": write},
        })
    }

    fn rows(
        events: &[ProviderRuntimeEvent],
    ) -> Vec<(u64, u64, u64, u64, bool, Option<String>, Option<f64>)> {
        events
            .iter()
            .filter_map(|e| match e {
                ProviderRuntimeEvent::UsageRecorded {
                    input_tokens,
                    output_tokens,
                    cache_read_tokens,
                    cache_write_tokens,
                    subagent,
                    model,
                    cost_usd,
                    ..
                } => Some((
                    *input_tokens,
                    *output_tokens,
                    *cache_read_tokens,
                    *cache_write_tokens,
                    *subagent,
                    model.clone(),
                    *cost_usd,
                )),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn normalization_keeps_cache_tiers_as_siblings_and_folds_reasoning() {
        let split =
            UsageSplit::from_tokens(&serde_json::from_value(tokens(100, 40, 60, 500, 25)).unwrap());
        assert_eq!(split.input, 100, "input is NOT reduced by the cache tiers");
        assert_eq!(split.output, 100, "output + reasoning");
        assert_eq!(split.cache_read, 500);
        assert_eq!(split.cache_write, 25);
    }

    #[test]
    fn growing_message_records_only_the_growth() {
        let mut usage = OpenCodeUsageState::default();
        let ctx = ctx();
        let first = translate_message_tokens(
            &info(
                "msg_1",
                tokens(100, 10, 0, 0, 0),
                Some(("anthropic", "claude-sonnet-4-5")),
            ),
            &ctx,
            None,
            &mut usage,
        );
        assert_eq!(rows(&first)[0].0, 100);

        let second = translate_message_tokens(
            &info(
                "msg_1",
                tokens(100, 60, 0, 0, 0),
                Some(("anthropic", "claude-sonnet-4-5")),
            ),
            &ctx,
            None,
            &mut usage,
        );
        let r = rows(&second);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].0, 0, "input must not be re-billed");
        assert_eq!(r[0].1, 50, "only the output growth");
    }

    #[test]
    fn subagent_messages_are_recorded_deduped_and_flagged() {
        let mut usage = OpenCodeUsageState::default();
        let ctx = ctx();

        let first = translate_message_tokens(
            &info(
                "msg_child",
                tokens(200, 20, 0, 0, 0),
                Some(("anthropic", "claude-haiku-4-5")),
            ),
            &ctx,
            Some("child_session"),
            &mut usage,
        );
        let r = rows(&first);
        assert_eq!(r.len(), 1);
        assert!(r[0].4, "subagent flag must be set");
        assert_eq!(r[0].0, 200);
        assert!(first.iter().any(|event| matches!(
            event,
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. }
                if subagent.subagent_id == "child_session"
                    && subagent.model.as_deref()
                        == Some("anthropic/claude-haiku-4-5")
        )));
        assert!(
            !first
                .iter()
                .any(|e| matches!(e, ProviderRuntimeEvent::ContextUsageUpdated { .. })),
            "subagent usage must not move the composer meter"
        );

        let second = translate_message_tokens(
            &info(
                "msg_child",
                tokens(200, 90, 0, 0, 0),
                Some(("anthropic", "claude-haiku-4-5")),
            ),
            &ctx,
            Some("child_session"),
            &mut usage,
        );
        let r2 = rows(&second);
        assert_eq!(r2[0].0, 0);
        assert_eq!(r2[0].1, 70);
        assert!(second.iter().any(|event| matches!(
            event,
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. }
                if subagent.total_tokens == Some(290)
                    && subagent.cost_usd.is_some_and(|cost| cost > 0.0)
                    && subagent.model.is_none()
                    && subagent.status == SubagentStatus::Pending
        )));

    }

    #[test]
    fn reasoning_is_deltaed_per_message_and_folded_into_output() {
        let mut usage = OpenCodeUsageState::default();
        let ctx = ctx();
        let first = translate_message_tokens(
            &info(
                "m1",
                tokens(10, 30, 20, 0, 0),
                Some(("openai", "gpt-5-mini")),
            ),
            &ctx,
            None,
            &mut usage,
        );
        let e = first
            .iter()
            .find_map(|e| match e {
                ProviderRuntimeEvent::UsageRecorded {
                    output_tokens,
                    reasoning_tokens,
                    ..
                } => Some((*output_tokens, *reasoning_tokens)),
                _ => None,
            })
            .unwrap();
        assert_eq!(
            e,
            (50, 20),
            "output = 30 + 20 reasoning; reasoning reported alongside"
        );

        let second = translate_message_tokens(
            &info(
                "m1",
                tokens(10, 30, 55, 0, 0),
                Some(("openai", "gpt-5-mini")),
            ),
            &ctx,
            None,
            &mut usage,
        );
        let e2 = second
            .iter()
            .find_map(|e| match e {
                ProviderRuntimeEvent::UsageRecorded {
                    reasoning_tokens, ..
                } => Some(*reasoning_tokens),
                _ => None,
            })
            .unwrap();
        assert_eq!(e2, 35, "growth only");
    }

    #[test]
    fn cost_source_records_which_price_list_was_used() {
        let mut usage = OpenCodeUsageState::default();
        let known = info(
            "m1",
            tokens(1_000, 0, 0, 0, 0),
            Some(("anthropic", "claude-sonnet-4-5")),
        );
        let table = translate_message_tokens(&known, &ctx(), None, &mut usage);
        let src = |events: &[ProviderRuntimeEvent]| {
            events.iter().find_map(|e| match e {
                ProviderRuntimeEvent::UsageRecorded { cost_source, .. } => Some(*cost_source),
                _ => None,
            })
        };
        assert_eq!(src(&table), Some(Some(CostSource::Table)));

        let mut usage = OpenCodeUsageState::default();
        let priced = EventContext {
            model_cost: Some(crate::agent_provider::opencode::client::OpenCodeModelCost {
                input: 2.0,
                output: 8.0,
                cache_read: 0.2,
                cache_write: 2.5,
            }),
            ..ctx()
        };
        let catalogue = translate_message_tokens(&known, &priced, None, &mut usage);
        assert_eq!(src(&catalogue), Some(Some(CostSource::Provider)));

        let mut usage = OpenCodeUsageState::default();
        let unknown = info(
            "m2",
            tokens(10, 0, 0, 0, 0),
            Some(("openrouter", "kimi-k2")),
        );
        let none = translate_message_tokens(&unknown, &ctx(), None, &mut usage);
        assert_eq!(src(&none), Some(None));
    }

    #[test]
    fn model_is_the_qualified_provider_slash_model_pair() {
        let mut usage = OpenCodeUsageState::default();
        let events = translate_message_tokens(
            &info(
                "m",
                tokens(10, 10, 0, 0, 0),
                Some(("openrouter", "kimi-k2")),
            ),
            &ctx(),
            None,
            &mut usage,
        );
        assert_eq!(rows(&events)[0].5.as_deref(), Some("openrouter/kimi-k2"));
    }

    #[test]
    fn catalogue_price_beats_the_static_fallback() {
        let mut usage = OpenCodeUsageState::default();
        let unknown = info(
            "m1",
            tokens(1_000_000, 0, 0, 0, 0),
            Some(("openrouter", "kimi-k2")),
        );
        let without = translate_message_tokens(&unknown, &ctx(), None, &mut usage);
        assert_eq!(
            rows(&without)[0].6,
            None,
            "unknown model has no static price"
        );

        let mut usage = OpenCodeUsageState::default();
        let priced = EventContext {
            model_cost: Some(crate::agent_provider::opencode::client::OpenCodeModelCost {
                input: 2.0,
                output: 8.0,
                cache_read: 0.2,
                cache_write: 2.5,
            }),
            ..ctx()
        };
        let with = translate_message_tokens(&unknown, &priced, None, &mut usage);
        assert_eq!(rows(&with)[0].6, Some(2.0));
    }

    #[test]
    fn missing_tokens_block_records_nothing() {
        let mut usage = OpenCodeUsageState::default();
        let bare: super::super::protocol::MessageInfo = serde_json::from_value(json!({
            "id": "m",
            "sessionID": "s",
            "role": "assistant",
        }))
        .unwrap();
        let events = translate_message_tokens(&bare, &ctx(), None, &mut usage);
        assert!(rows(&events).is_empty());
    }
}
