//! Pure translation layer: sidecar notifications → canonical
//! [`ProviderRuntimeEvent`].
//!
//! Two paths:
//!
//! * Structural SDK-message classification: the sidecar forwards
//!   every SDK message opaquely as JSON in an `sdk-message`
//!   notification. [`translate_sdk_message`] inspects the JSON shape
//!   (top-level `type`, optional `subtype`) and produces one or more
//!   canonical events. Unknown shapes become a
//!   [`ProviderRuntimeEvent::RuntimeWarning`] with the raw JSON
//!   preserved — we never silently drop.
//!
//! * Direct mapping for the sidecar's purpose-built notifications
//!   (`request-opened`, `user-input-requested`, `plan-proposed`,
//!   `session-ended`, `session-error`, `request-resolved`,
//!   `session-configured`).
//!
//! All functions here are pure. Callers run them inside a
//! `std::panic::catch_unwind` so a translation bug cannot silently
//! kill the notification task.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

use crate::agent_provider::{
    classify_task_kind, pricing, CacheWriteTtl, CompletedItem, ContentDelta, ContextUsageTracker, CostSource,
    PlanAuthMode,
    PlanUsageWindow, PlanWindowKind, ProviderKind, ProviderRuntimeEvent, ProviderSessionId,
    RequestId, SessionStatus, SubagentSnapshot, SubagentStatus, SubagentTaskKind, TaskSnapshotItem,
    TaskStatus, TasksSnapshot, ThreadId, TurnId, TurnStatus, TurnUsage, WorkflowPhaseSnapshot,
    WorkflowSnapshot,
};

use super::protocol::{SidecarError, SidecarNotification};

// ---------------------------------------------------------------------------
// Subagent demultiplexing state
// ---------------------------------------------------------------------------

/// Per-session state the Claude translator needs to demultiplex
/// subagents out of the otherwise-flat SDK message stream.
///
/// The translator is otherwise pure; this is the one bit of state it
/// carries across messages. [`super::session`] owns a single instance
/// per live session (created before the notification loop) and passes
/// `&mut` in on every message. Single-message unit tests can keep using
/// the stateless [`translate_sdk_message`] / [`translate_notification`]
/// wrappers, which allocate a throwaway demux.
#[derive(Debug, Default)]
pub struct SubagentDemux {
    /// `task_id` → spawning `tool_use_id` (== `subagent_id`). Built from
    /// `task_started` / `task_progress` / `task_notification` events that
    /// carry both ids; consulted for `task_updated`, which carries only a
    /// `task_id`.
    task_to_tool_use: HashMap<String, String>,
    /// Maps any Agent tool_use id to the ROOT (top-level) subagent id its
    /// stream flattens into. Top-level launches map to themselves;
    /// grandchildren map to their ancestor so v1 flattens nested
    /// subagents into the child's stream (no recursive drill-in yet).
    root_of: HashMap<String, String>,
    /// The `tool_use_id` (== `workflow_id`) of the currently in-flight
    /// top-level `Workflow` tool call, when one is active. `None` when no
    /// workflow is running. While `Some`, every top-level subagent
    /// snapshot is stamped with this id (see [`stamp_workflow_attribution`])
    /// so the frontend can route it into the workflow's phase view.
    active_workflow: Option<String>,
    /// Context-window accounting for this session's thread. Lives here
    /// because it needs exactly the same treatment as the subagent maps
    /// — per-session, mutated across messages, owned by the single
    /// notification task — so it rides the `&mut` the translator is
    /// already handed rather than inventing a second channel.
    context: ContextUsageTracker,
    /// `subagent_id` → watch-loop-vs-agent classification, learned from the
    /// `task_started` message's optional `task_type` and re-stamped onto every
    /// later snapshot for that subagent (see [`Self::record_task_kind`]).
    task_kinds: HashMap<String, SubagentTaskKind>,
    /// In-flight Claude TaskCreate/TaskUpdate/TaskList calls, keyed by
    /// tool_use_id until their structured result arrives.
    task_tools: HashMap<String, (String, serde_json::Value)>,
    /// Current task state accumulated from Claude's modern Task* tools.
    claude_tasks: Vec<TaskSnapshotItem>,
    /// Anthropic `message.id` → the largest usage split already written
    /// to the ledger for that message.
    ///
    /// The Claude Code CLI emits one `assistant` SDK message per
    /// committed content-block group, and every one of them repeats the
    /// **same** `message.id` carrying the **same cumulative**
    /// `message.usage` block for the API turn so far. A per-message emit
    /// would therefore bill a text-then-tool_use turn twice. Recording
    /// only the positive delta against this high-water mark makes the
    /// ledger correct whether the id appears once or five times, which
    /// is why it is preferred over "record on the final occurrence" —
    /// nothing in the stream marks which occurrence is final.
    ///
    /// The context meter never needed this because it treats usage as an
    /// occupancy *level* it overwrites, not a sum.
    usage_by_message: HashMap<String, UsageSplit>,
    /// Valid `ask_user_async` calls awaiting the host's receipt, by
    /// tool_use_id: the question card, and the tool card shown instead if
    /// the call fails (a deny rule, a hook, a transport error).
    async_questions: HashMap<String, (ProviderRuntimeEvent, ProviderRuntimeEvent)>,
}

/// A non-overlapping token split, in the shape
/// [`UsageRecorded`](ProviderRuntimeEvent::UsageRecorded) expects.
///
/// Anthropic's `usage` block is already disjoint — `input_tokens`
/// excludes both cache tiers — so unlike Codex there is nothing to carve
/// out here; the fields only need renaming.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct UsageSplit {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    /// Subset of `cache_write`: the part written at the 1-hour TTL,
    /// which bills at 2x input rather than the 5-minute tier's 1.25x.
    /// Carried for pricing only — it is never reported as a fifth token
    /// bucket, so the four-way non-overlapping invariant is untouched.
    cache_write_1h: u64,
}

impl UsageSplit {
    fn from_usage_block(usage: &serde_json::Value) -> Self {
        let field = |key: &str| usage.get(key).and_then(|v| v.as_u64()).unwrap_or(0);
        let ephemeral = usage.get("cache_creation");
        let ephemeral_field = |key: &str| {
            ephemeral
                .and_then(|c| c.get(key))
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
        };
        let cache_write_1h = ephemeral_field("ephemeral_1h_input_tokens");
        Self {
            input: field("input_tokens"),
            output: field("output_tokens"),
            cache_read: field("cache_read_input_tokens"),
            // The top-level counter under-reports when one response ran
            // several server-side iterations; the per-TTL tiers are then
            // the complete figure. Same rule as the log importer, and
            // for the same measured reason.
            cache_write: field("cache_creation_input_tokens")
                .max(cache_write_1h + ephemeral_field("ephemeral_5m_input_tokens")),
            cache_write_1h,
        }
    }

    /// This split minus `previous`, per field. Saturating so a report
    /// that comes back lower contributes zero rather than wrapping.
    fn delta_since(&self, previous: &Self) -> Self {
        Self {
            input: self.input.saturating_sub(previous.input),
            output: self.output.saturating_sub(previous.output),
            cache_read: self.cache_read.saturating_sub(previous.cache_read),
            cache_write: self.cache_write.saturating_sub(previous.cache_write),
            cache_write_1h: self.cache_write_1h.saturating_sub(previous.cache_write_1h),
        }
    }

    /// `1h` if any cache write in this split was at the 1-hour tier,
    /// else `5m` if there were cache writes at all.
    fn cache_write_ttl(&self) -> Option<CacheWriteTtl> {
        if self.cache_write_1h > 0 {
            Some(CacheWriteTtl::OneHour)
        } else if self.cache_write > 0 {
            Some(CacheWriteTtl::FiveMinutes)
        } else {
            None
        }
    }

    fn is_empty(&self) -> bool {
        self.input == 0 && self.output == 0 && self.cache_read == 0 && self.cache_write == 0
    }
}

impl SubagentDemux {
    /// Record a top-level `Agent`/`Task` launch (a `tool_use` block in a
    /// message with `parent_tool_use_id == null`). It becomes its own
    /// root.
    fn register_top_level_launch(&mut self, tool_use_id: &str) {
        self.root_of
            .insert(tool_use_id.to_string(), tool_use_id.to_string());
    }

    /// Record a nested (grandchild) launch seen inside a sub-transcript.
    /// It flattens into `root` — the top-level subagent that ultimately
    /// contains it.
    fn register_nested_launch(&mut self, tool_use_id: &str, root: &str) {
        self.root_of
            .insert(tool_use_id.to_string(), root.to_string());
    }

    /// Resolve the root subagent id for a `parent_tool_use_id`. Falls
    /// back to the id itself when unseen (defensive: a mid-session attach
    /// that missed the launch still routes inner items under a stable
    /// key).
    fn root_for(&self, parent_tool_use_id: &str) -> String {
        self.root_of
            .get(parent_tool_use_id)
            .cloned()
            .unwrap_or_else(|| parent_tool_use_id.to_string())
    }

    /// Whether `tool_use_id` is a known top-level subagent launch (as
    /// opposed to a grandchild, or an ordinary tool). Only top-level
    /// launches get a completion card; grandchild results flatten.
    fn is_top_level_launch(&self, tool_use_id: &str) -> bool {
        self.root_of
            .get(tool_use_id)
            .map(|r| r == tool_use_id)
            .unwrap_or(false)
    }

    /// Remember `task_id → tool_use_id` so a later `task_updated` (which
    /// omits the tool_use_id) can still be routed.
    fn record_task(&mut self, task_id: &str, tool_use_id: Option<&str>) {
        if let Some(tu) = tool_use_id {
            self.task_to_tool_use
                .insert(task_id.to_string(), tu.to_string());
        }
    }

    /// Remember the watch-loop-vs-agent classification for a subagent.
    ///
    /// Only `task_started` carries `task_type`; the progress / update /
    /// notification messages that follow do not. Without this the very next
    /// `task_progress` tick would ship a snapshot claiming the task is
    /// ordinary agent work and flip a monitoring pane back to `Working`.
    fn record_task_kind(&mut self, subagent_id: &str, kind: SubagentTaskKind) {
        self.task_kinds.insert(subagent_id.to_string(), kind);
    }

    fn task_kind_for(&self, subagent_id: &str) -> Option<SubagentTaskKind> {
        self.task_kinds.get(subagent_id).copied()
    }

    /// Resolve the subagent id for a task event, preferring an explicit
    /// `tool_use_id` and falling back to the recorded task→tool_use map.
    fn subagent_for_task(&self, task_id: &str, tool_use_id: Option<&str>) -> Option<String> {
        if let Some(tu) = tool_use_id {
            return Some(tu.to_string());
        }
        self.task_to_tool_use.get(task_id).cloned()
    }
}

/// Read the wire-level `parent_tool_use_id` (top-level on the SDK
/// message, NOT inside `message`). Empty / null / absent all map to
/// `None`, i.e. "this is a parent-thread message".
pub(super) fn parent_tool_use_id(msg: &serde_json::Value) -> Option<String> {
    msg.get("parent_tool_use_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// The Agent-spawning tool was renamed `Agent` in CLI v2.1.63 but
/// `system:init.tools` still lists `Task`; match both.
fn is_agent_tool(name: &str) -> bool {
    name == "Agent" || name == "Task"
}

/// The dynamic-workflow orchestration tool. A top-level `tool_use` block
/// naming it launches a `Workflow` run (see [`translate_assistant`]).
fn is_workflow_tool(name: &str) -> bool {
    name == "Workflow"
}

fn is_claude_task_tool(name: &str) -> bool {
    matches!(name, "TaskCreate" | "TaskUpdate" | "TaskList")
}

fn task_status(value: Option<&str>) -> TaskStatus {
    match value {
        Some("completed") | Some("cancelled") => TaskStatus::Completed,
        Some("in_progress") | Some("inProgress") => TaskStatus::InProgress,
        _ => TaskStatus::Pending,
    }
}

fn string_array(value: Option<&serde_json::Value>) -> Vec<String> {
    value
        .and_then(|value| value.as_array())
        .map(|values| {
            values
                .iter()
                .filter_map(|value| value.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn tasks_event(thread_id: &ThreadId, tasks: Vec<TaskSnapshotItem>) -> ProviderRuntimeEvent {
    ProviderRuntimeEvent::TasksUpdated {
        thread_id: thread_id.clone(),
        tasks: TasksSnapshot {
            explanation: None,
            tasks,
        },
    }
}

/// Legacy TodoWrite is already a complete replacement snapshot, so it can
/// publish as soon as the assistant's finalized tool input arrives.
fn todo_write_event(
    thread_id: &ThreadId,
    input: &serde_json::Value,
) -> Option<ProviderRuntimeEvent> {
    let todos = input.get("todos")?.as_array()?;
    let tasks = todos
        .iter()
        .enumerate()
        .filter_map(|(index, todo)| {
            let title = todo
                .get("content")
                .and_then(|value| value.as_str())
                .unwrap_or("Task")
                .trim();
            let title = if title.is_empty() { "Task" } else { title };
            Some(TaskSnapshotItem {
                task_id: todo
                    .get("id")
                    .and_then(|value| value.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("claude-todo-{index}")),
                title: title.to_string(),
                status: task_status(todo.get("status").and_then(|value| value.as_str())),
                detail: todo
                    .get("activeForm")
                    .and_then(|value| value.as_str())
                    .filter(|value| !value.trim().is_empty())
                    .map(str::to_string),
                blocked_by: Vec::new(),
            })
        })
        .collect();
    Some(tasks_event(thread_id, tasks))
}

fn task_from_value(value: &serde_json::Value) -> Option<TaskSnapshotItem> {
    let task_id = value.get("id")?.as_str()?.to_string();
    let title = value.get("subject")?.as_str()?.trim().to_string();
    if task_id.is_empty() || title.is_empty() {
        return None;
    }
    Some(TaskSnapshotItem {
        task_id,
        title,
        status: task_status(value.get("status").and_then(|status| status.as_str())),
        detail: value
            .get("activeForm")
            .and_then(|detail| detail.as_str())
            .map(str::to_string),
        blocked_by: string_array(value.get("blockedBy")),
    })
}

/// Apply a successful modern Task* result to the per-session task map.
/// Returns a complete replacement snapshot when the tool supplied enough
/// structured data to change state.
fn apply_claude_task_result(
    thread_id: &ThreadId,
    tool_use_id: &str,
    result: Option<&serde_json::Value>,
    is_error: bool,
    demux: &mut SubagentDemux,
) -> Option<ProviderRuntimeEvent> {
    let (tool_name, input) = demux.task_tools.remove(tool_use_id)?;
    if is_error {
        return None;
    }
    match tool_name.as_str() {
        "TaskList" => {
            let values = result?.get("tasks")?.as_array()?;
            demux.claude_tasks = values.iter().filter_map(task_from_value).collect();
        }
        "TaskCreate" => {
            let task = result
                .and_then(|value| value.get("task"))
                .and_then(task_from_value)
                .or_else(|| {
                    let id = result
                        .and_then(|value| value.get("task"))
                        .and_then(|task| task.get("id"))
                        .and_then(|id| id.as_str())?;
                    let title = input.get("subject")?.as_str()?.trim();
                    if title.is_empty() {
                        return None;
                    }
                    Some(TaskSnapshotItem {
                        task_id: id.to_string(),
                        title: title.to_string(),
                        status: TaskStatus::Pending,
                        detail: input
                            .get("activeForm")
                            .and_then(|value| value.as_str())
                            .map(str::to_string),
                        blocked_by: string_array(input.get("blockedBy")),
                    })
                })?;
            if let Some(index) = demux
                .claude_tasks
                .iter()
                .position(|existing| existing.task_id == task.task_id)
            {
                demux.claude_tasks[index] = task;
            } else {
                demux.claude_tasks.push(task);
            }
        }
        "TaskUpdate" => {
            let task_id = input
                .get("taskId")
                .and_then(|value| value.as_str())
                .or_else(|| result.and_then(|value| value.get("taskId")).and_then(|v| v.as_str()))?;
            let task = demux
                .claude_tasks
                .iter_mut()
                .find(|task| task.task_id == task_id)?;
            if let Some(title) = input.get("subject").and_then(|value| value.as_str()) {
                if !title.trim().is_empty() {
                    task.title = title.trim().to_string();
                }
            }
            if let Some(status) = input.get("status").and_then(|value| value.as_str()) {
                task.status = task_status(Some(status));
            }
            if let Some(detail) = input.get("activeForm").and_then(|value| value.as_str()) {
                task.detail = Some(detail.to_string());
            }
            for dependency in string_array(input.get("addBlockedBy")) {
                if !task.blocked_by.contains(&dependency) {
                    task.blocked_by.push(dependency);
                }
            }
            let removed = string_array(input.get("removeBlockedBy"));
            task.blocked_by.retain(|dependency| !removed.contains(dependency));
        }
        _ => return None,
    }
    Some(tasks_event(thread_id, demux.claude_tasks.clone()))
}

// ---------------------------------------------------------------------------
// Top-level entry point
// ---------------------------------------------------------------------------

/// Translate one sidecar notification into zero or more canonical
/// events, using a throwaway subagent demux.
///
/// Convenience entry point for single-message contexts (tests, callers
/// that do not care about cross-message subagent state). Live sessions
/// use [`translate_notification_with`] with a persistent
/// [`SubagentDemux`] so multi-message subagent routing works.
pub fn translate_notification(
    thread_id: &ThreadId,
    notification: SidecarNotification,
) -> Vec<ProviderRuntimeEvent> {
    translate_notification_with(thread_id, notification, &mut SubagentDemux::default())
}

/// Translate one sidecar notification into zero or more canonical
/// events, threading the session's [`SubagentDemux`] so subagent launch
/// / routing / completion spans multiple messages.
pub fn translate_notification_with(
    thread_id: &ThreadId,
    notification: SidecarNotification,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    match notification {
        SidecarNotification::SessionConfigured {
            thread_id: _,
            path_to_claude_code_executable: _,
        } => vec![ProviderRuntimeEvent::SessionStateChanged {
            thread_id: thread_id.clone(),
            status: SessionStatus::Ready,
        }],
        SidecarNotification::SdkMessage { message, .. } => {
            translate_sdk_message_with(thread_id, &message, demux)
        }
        SidecarNotification::RequestOpened {
            thread_id: _,
            request_id,
            tool_name,
            tool_input,
            plugin_bridge_target,
            tool_use_id,
            kind,
        } => {
            let turn_id = extract_turn_id(&tool_input);
            // Only bridge approvals add target metadata. Native and remote
            // approvals retain their original input without an envelope.
            let tool_input = if plugin_bridge_target {
                serde_json::json!({"plugin_bridge_target":true,"tool_name":tool_name,"tool_input":tool_input})
            } else {
                tool_input
            };
            vec![ProviderRuntimeEvent::RequestOpened {
                thread_id: thread_id.clone(),
                turn_id,
                request_id: RequestId(request_id),
                request_kind: if kind.is_empty() {
                    classify_tool(&tool_name)
                } else {
                    kind
                },
                payload: tool_input,
                tool_use_id,
                // Claude's `request-opened` notification does not yet
                // carry the spawning `parent_tool_use_id`, so a subagent's
                // own approval cannot be attributed here in Stage 1. Left
                // `None`; a later sidecar enrichment can populate it.
                subagent_id: None,
            }]
        }
        SidecarNotification::RequestResolved {
            thread_id: _,
            request_id,
            decision,
        } => {
            // Translate the sidecar-shaped decision (behavior: allow|deny,
            // plus optional message/interrupt) back into the canonical
            // enum. Previously this event was suppressed, which left the
            // UI's optimistic "Submitting decision…" state stuck forever.
            // Emitting it here lets the frontend reducer flip the
            // permission-request row to its final resolved state.
            vec![ProviderRuntimeEvent::RequestResolved {
                thread_id: thread_id.clone(),
                request_id: RequestId(request_id),
                decision: sidecar_decision_to_approval(&decision),
            }]
        }
        SidecarNotification::UserInputRequested {
            thread_id: _,
            tool_use_id,
            input,
        } => {
            vec![ProviderRuntimeEvent::RequestOpened {
                thread_id: thread_id.clone(),
                turn_id: TurnId(String::new()),
                request_id: RequestId(tool_use_id.clone().unwrap_or_default()),
                request_kind: "user-input".into(),
                payload: input,
                tool_use_id,
                subagent_id: None,
            }]
        }
        SidecarNotification::PlanProposed {
            thread_id: _,
            tool_use_id,
            plan,
        } => {
            vec![ProviderRuntimeEvent::RequestOpened {
                thread_id: thread_id.clone(),
                turn_id: TurnId(String::new()),
                request_id: RequestId(tool_use_id.clone().unwrap_or_default()),
                request_kind: "plan".into(),
                payload: plan,
                tool_use_id,
                subagent_id: None,
            }]
        }
        SidecarNotification::SessionEnded { reason, .. } => {
            let turn_id = TurnId(String::new());
            let status = match reason.as_str() {
                "iteration-complete" => TurnStatus::Success,
                "interrupted" => TurnStatus::Error {
                    subtype: "interrupted".into(),
                    message: "session interrupted".into(),
                },
                other => TurnStatus::Error {
                    subtype: other.to_string(),
                    message: format!("session ended with reason {other}"),
                },
            };
            vec![
                ProviderRuntimeEvent::TurnCompleted {
                    thread_id: thread_id.clone(),
                    turn_id,
                    status,
                    usage: None,
                },
                ProviderRuntimeEvent::SessionStateChanged {
                    thread_id: thread_id.clone(),
                    status: if reason == "iteration-complete" {
                        SessionStatus::Ready
                    } else {
                        SessionStatus::Closed
                    },
                },
            ]
        }
        SidecarNotification::TurnInterrupted { .. } => {
            // An explicit interrupt RPC ended the active turn but the
            // session survives (the sidecar rebuilds a resumed query on
            // the next send-turn). Mirror the `session-ended` shape —
            // a `TurnCompleted(Error)` closes out the interrupted turn —
            // but keep the session `Ready`, NOT `Closed`.
            vec![
                ProviderRuntimeEvent::TurnCompleted {
                    thread_id: thread_id.clone(),
                    turn_id: TurnId(String::new()),
                    status: TurnStatus::Error {
                        subtype: "interrupted".into(),
                        message: "turn interrupted".into(),
                    },
                    usage: None,
                },
                ProviderRuntimeEvent::SessionStateChanged {
                    thread_id: thread_id.clone(),
                    status: SessionStatus::Ready,
                },
            ]
        }
        SidecarNotification::SessionError {
            thread_id: _,
            error: SidecarError { message, .. },
        } => vec![
            ProviderRuntimeEvent::SessionStateChanged {
                thread_id: thread_id.clone(),
                status: SessionStatus::Error {
                    message: message.clone(),
                },
            },
            ProviderRuntimeEvent::RuntimeWarning {
                thread_id: Some(thread_id.clone()),
                message: format!("sidecar session error: {message}"),
                original_payload: None,
            },
        ],
        SidecarNotification::SdkSessionId {
            thread_id: _,
            session_id,
        } => vec![ProviderRuntimeEvent::ResumeCursorUpdated {
            thread_id: thread_id.clone(),
            resume_cursor: serde_json::json!({ "resume": session_id }),
        }],
        SidecarNotification::ResumeFallback { .. } => vec![
            // A `null` resume cursor is the "clear the persisted id"
            // signal (the stale session's on-disk JSONL was gone). The
            // persist path clears the DB column on exactly JSON null; the
            // rebuilt query emits a fresh `sdk-session-id` shortly, which
            // repopulates it.
            ProviderRuntimeEvent::ResumeCursorUpdated {
                thread_id: thread_id.clone(),
                resume_cursor: serde_json::Value::Null,
            },
            // The `"resume-fallback: "` prefix is a contract with the
            // frontend classifier, which promotes this warning to an
            // inline transcript notice (the remainder after the prefix).
            ProviderRuntimeEvent::RuntimeWarning {
                thread_id: Some(thread_id.clone()),
                message: "resume-fallback: Previous session context couldn't be restored, so this turn continues in a fresh session. Your chat history is preserved.".into(),
                original_payload: None,
            },
        ],
        SidecarNotification::Unknown { method, params } => {
            vec![ProviderRuntimeEvent::RuntimeWarning {
                thread_id: Some(thread_id.clone()),
                message: format!("unknown sidecar notification: {method}"),
                original_payload: Some(params),
            }]
        }
    }
}

// ---------------------------------------------------------------------------
// SDK message classifier
// ---------------------------------------------------------------------------

/// Inspect an SDK-emitted message (opaque JSON) and emit zero or
/// more canonical events, using a throwaway subagent demux. Never
/// panics; never silently drops.
///
/// Live sessions call [`translate_sdk_message_with`] with a persistent
/// [`SubagentDemux`]; this stateless wrapper serves single-message
/// tests and callers that do not track subagents.
pub fn translate_sdk_message(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
) -> Vec<ProviderRuntimeEvent> {
    translate_sdk_message_with(thread_id, msg, &mut SubagentDemux::default())
}

/// Inspect an SDK-emitted message (opaque JSON), threading the
/// session's [`SubagentDemux`] so subagent launch / inner-transcript
/// routing / progress / completion work across messages.
pub fn translate_sdk_message_with(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    let Some(ty) = msg.get("type").and_then(|v| v.as_str()) else {
        return warning(thread_id, "sdk message missing `type`", msg);
    };
    match ty {
        "assistant" => translate_assistant(thread_id, msg, demux),
        "user" => translate_user(thread_id, msg, demux),
        "user-replay" => {
            // Replays are transcript-rebuild hints; we forward them
            // as a warning so the orchestrator can decide whether to
            // render them.
            warning(thread_id, "sdk user-replay message", msg)
        }
        "result" => translate_result(thread_id, msg, demux),
        "system" => translate_system(thread_id, msg, demux),
        "stream_event" => translate_stream_event(thread_id, msg, demux),
        "auth_status" => warning(thread_id, "auth status changed", msg),
        "tool_progress" | "tool_use_summary" => {
            warning(thread_id, &format!("sdk {ty}"), msg)
        }
        "rate_limit_event" => translate_rate_limit_event(thread_id, msg),
        "prompt_suggestion" => warning(thread_id, "prompt suggestion", msg),
        _ => warning(thread_id, &format!("unknown sdk message type: {ty}"), msg),
    }
}

/// Decode an SDK `rate_limit_event` into a plan-quota snapshot.
///
/// The CLI builds this from the `anthropic-ratelimit-unified-*` response
/// headers and emits it **only for claude.ai subscription logins** — an
/// API-key user never sees one. Its mere presence is therefore a reliable
/// "this Claude session is plan-covered" signal, which is why
/// `auth_mode` is set unconditionally here rather than inferred from the
/// payload's contents.
///
/// Two unit conversions happen at this boundary, both easy to get wrong:
/// `utilization` is a **0..1 fraction** (the CLI multiplies by 100 for
/// display) and `resetsAt` is in **epoch seconds**.
fn translate_rate_limit_event(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
) -> Vec<ProviderRuntimeEvent> {
    let Some(info) = msg.get("rate_limit_info") else {
        // Shape we don't recognize — keep the old behavior rather than
        // silently reporting an empty quota.
        return warning(thread_id, RATE_LIMIT_WARNING_MESSAGE, msg);
    };

    let raw_kind = info.get("rateLimitType").and_then(|v| v.as_str());
    let kind = match raw_kind {
        Some("five_hour") => PlanWindowKind::FiveHour,
        Some("seven_day") => PlanWindowKind::SevenDay,
        Some("seven_day_opus") => PlanWindowKind::SevenDayOpus,
        Some("seven_day_sonnet") => PlanWindowKind::SevenDaySonnet,
        Some("overage") => PlanWindowKind::Overage,
        _ => PlanWindowKind::Other,
    };

    // 0..1 → 0..100. Clamped defensively: an out-of-range value would
    // otherwise render as a bar overflowing its track.
    let used_pct = info
        .get("utilization")
        .and_then(|v| v.as_f64())
        .map(|fraction| (fraction * 100.0).clamp(0.0, 100.0))
        .unwrap_or(0.0);

    // Epoch seconds → milliseconds, matching every other timestamp on
    // the wire.
    let resets_at_ms = info
        .get("resetsAt")
        .and_then(|v| v.as_f64())
        .map(|secs| (secs * 1000.0) as i64);

    let mut windows = vec![PlanUsageWindow {
        kind,
        used_pct,
        resets_at_ms,
        label: raw_kind.map(|s| s.to_string()),
        window_mins: kind.implied_window_mins(),
    }];

    // The overage bucket rides along on the same event when the account
    // has one, with its own reset clock. Surfaced as a separate window so
    // the UI can show it beside the plan windows.
    if info
        .get("isUsingOverage")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        && kind != PlanWindowKind::Overage
    {
        windows.push(PlanUsageWindow {
            kind: PlanWindowKind::Overage,
            // The SDK reports no separate overage utilization — only
            // that it is in use — so the bar is left at zero and the
            // label carries the meaning.
            used_pct: 0.0,
            resets_at_ms: info
                .get("overageResetsAt")
                .and_then(|v| v.as_f64())
                .map(|secs| (secs * 1000.0) as i64),
            label: Some("overage".to_string()),
            window_mins: None,
        });
    }

    let mut events = vec![ProviderRuntimeEvent::PlanUsageUpdated {
        thread_id: thread_id.clone(),
        provider: ProviderKind::Claude,
        windows,
        // Filled in later from the account info the sidecar reports; the
        // rate-limit event itself carries no plan name.
        plan_label: None,
        auth_mode: Some(PlanAuthMode::Subscription),
    }];

    // A `rejected` status means the provider refused the turn: the
    // subscription usage limit is hit. `PlanUsageUpdated` alone cannot say
    // that — `forward_event` intercepts that variant for the quota store and
    // returns before persistence and fan-out — so a dedicated
    // `UsageLimitReached` rides alongside it. It carries the reset the
    // provider REPORTED (never an invented one); `forward_event` decides
    // whether to arm an automatic resume and fills `auto_resume_at_ms`.
    if info.get("status").and_then(|v| v.as_str()) == Some(RATE_LIMIT_REJECTED_STATUS) {
        events.push(ProviderRuntimeEvent::UsageLimitReached {
            thread_id: thread_id.clone(),
            provider: ProviderKind::Claude,
            resets_at_ms,
            auto_resume_at_ms: None,
            auto_resume_blocked_reason: None,
            window: raw_kind.map(|s| s.to_string()),
        });
    }

    events
}

/// Warning text for a rate-limit payload whose shape we do not recognize.
const RATE_LIMIT_WARNING_MESSAGE: &str = "rate limit event";

/// `rate_limit_info.status` value meaning the provider stopped the run.
const RATE_LIMIT_REJECTED_STATUS: &str = "rejected";

fn warning(
    thread_id: &ThreadId,
    message: &str,
    payload: &serde_json::Value,
) -> Vec<ProviderRuntimeEvent> {
    vec![ProviderRuntimeEvent::RuntimeWarning {
        thread_id: Some(thread_id.clone()),
        message: message.to_string(),
        original_payload: Some(payload.clone()),
    }]
}

/// `type: "assistant"` — may carry text, thinking, and/or tool_use
/// blocks. Each is emitted as an `ItemCompleted`. The assistant
/// `error` field identifies a usage-limit stop or a runtime warning.
///
/// Subagent handling:
/// * A top-level `Agent`/`Task` `tool_use` block (in a message with
///   `parent_tool_use_id == null`) becomes a [`SubagentUpdated`] card
///   and its generic `ToolUse` item is suppressed.
/// * When the message itself carries a non-null `parent_tool_use_id`,
///   every item is tagged with the resolved subagent id so it lands in
///   that subagent's sub-transcript. A nested `Agent`/`Task` launch is
///   registered so its own children flatten into the same root, and it
///   renders as an ordinary (flattened) tool item.
fn translate_assistant(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    let mut out = Vec::new();
    let turn_id = extract_turn_id(msg);
    let parent = parent_tool_use_id(msg);
    let subagent_id = parent.as_ref().map(|p| demux.root_for(p));
    // The launch tool's `model` input is optional when a Claude subagent
    // inherits its model. The child assistant envelope is authoritative and
    // always describes the model that actually produced this message, so
    // merge it into the row as soon as it arrives. This is the same in-band
    // source the usage ledger relies on below and avoids guessing from parent
    // session state (which can differ from an explicitly-routed child).
    //
    // Gated on the *direct* parent being the top-level launch: a grandchild's
    // messages flatten into the root's transcript, but their `message.model`
    // describes the grandchild, and the consumer's merge is
    // last-non-`None`-wins — so emitting for them would relabel the root row
    // with a nested agent's model.
    if let (Some(id), Some(model)) = (
        parent.as_deref().filter(|p| demux.is_top_level_launch(p)),
        msg.get("message")
            .and_then(|message| message.get("model"))
            .and_then(|model| model.as_str())
            .filter(|model| !model.is_empty()),
    ) {
        let mut snapshot = base_snapshot(id);
        snapshot.model = Some(model.to_string());
        stamp_task_classification(&mut snapshot, demux);
        out.push(ProviderRuntimeEvent::SubagentUpdated {
            thread_id: thread_id.clone(),
            subagent: snapshot,
        });
    }
    let error = msg.get("error").and_then(|v| v.as_str());
    if let Some(err) = error {
        // The SDK can omit rate_limit_event. The enumerated assistant error
        // still identifies a limit; the backend can fill in a quota reset.
        let notice = parent.is_none().then(|| crate::agent_provider::usage_limit::usage_limit_notice(
            thread_id, ProviderKind::Claude, msg, err,
        )).flatten();
        if let Some(notice) = notice { out.push(notice); }
        else {
            out.push(ProviderRuntimeEvent::RuntimeWarning {
                thread_id: Some(thread_id.clone()),
                message: format!("assistant error: {err}"),
                original_payload: Some(msg.clone()),
            });
        }
    }
    // On a signed-out CLI the message text is the CLI's own "Please run
    // /login" hint, which names a command the chat cannot run. The warning
    // above already becomes a sign-in notice with a working action.
    let suppress_text = error == Some("authentication_failed");
    let content = msg
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array());
    // A block held back until a later message, not an unrecognized one.
    let mut deferred = false;
    if let Some(blocks) = content {
        for block in blocks {
            let Some(bty) = block.get("type").and_then(|v| v.as_str()) else {
                continue;
            };
            match bty {
                "text" if suppress_text => {}
                "text" => {
                    if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
                        out.push(ProviderRuntimeEvent::ItemCompleted {
                            thread_id: thread_id.clone(),
                            turn_id: turn_id.clone(),
                            item: CompletedItem::AssistantText {
                                text: text.to_string(),
                            },
                            subagent_id: subagent_id.clone(),
                        });
                    }
                }
                "thinking" => {
                    if let Some(text) = block.get("thinking").and_then(|v| v.as_str()) {
                        out.push(ProviderRuntimeEvent::ItemCompleted {
                            thread_id: thread_id.clone(),
                            turn_id: turn_id.clone(),
                            item: CompletedItem::AssistantThinking {
                                text: text.to_string(),
                            },
                            subagent_id: subagent_id.clone(),
                        });
                    }
                }
                "tool_use" => {
                    let tool_name = block
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let tool_use_id = block
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let input = block.get("input").cloned().unwrap_or_default();
                    if subagent_id.is_none() {
                        // Claude integrations occasionally namespace tool
                        // names (for example `mcp__...__TodoWrite`). Match
                        // the semantic suffix just as the SDK adapter does.
                        if tool_name.to_ascii_lowercase().contains("todowrite") {
                            if let Some(event) = todo_write_event(thread_id, &input) {
                                out.push(event);
                            }
                        } else if is_claude_task_tool(&tool_name) {
                            demux.task_tools.insert(
                                tool_use_id.clone(),
                                (tool_name.clone(), input.clone()),
                            );
                        }
                    }
                    // A valid `ask_user_async` call becomes the question card
                    // once the host confirms it was shown (`translate_user`).
                    if crate::commands::async_questions::is_ask_user_async_name(&tool_name) {
                        if let Some(event) = async_question_event(
                            thread_id,
                            msg,
                            &turn_id,
                            &tool_use_id,
                            &input,
                            subagent_id.clone(),
                        ) {
                            let tool_card = ProviderRuntimeEvent::ItemCompleted {
                                thread_id: thread_id.clone(),
                                turn_id: turn_id.clone(),
                                item: CompletedItem::ToolUse {
                                    tool_name,
                                    input,
                                    tool_use_id: tool_use_id.clone(),
                                },
                                subagent_id: subagent_id.clone(),
                            };
                            demux.async_questions.insert(tool_use_id, (event, tool_card));
                            deferred = true;
                            continue;
                        }
                    }
                    // A top-level `Workflow` launch becomes a
                    // WorkflowUpdated card and suppresses the generic
                    // ToolUse, exactly like a top-level Agent launch does
                    // for subagents. Nested (subagent-spawned) Workflow
                    // calls are not expected and fall through unchanged.
                    if is_workflow_tool(&tool_name) && subagent_id.is_none() {
                        demux.active_workflow = Some(tool_use_id.clone());
                        out.push(ProviderRuntimeEvent::WorkflowUpdated {
                            thread_id: thread_id.clone(),
                            workflow: workflow_snapshot_from_launch(&tool_use_id, &input),
                        });
                        continue;
                    }
                    if is_agent_tool(&tool_name) {
                        match subagent_id.as_ref() {
                            // Top-level launch: emit the card, suppress the
                            // generic ToolUse (the card replaces it).
                            None => {
                                demux.register_top_level_launch(&tool_use_id);
                                let mut snap = snapshot_from_launch(&tool_use_id, &input);
                                stamp_workflow_attribution(&mut snap, demux);
                                out.push(ProviderRuntimeEvent::SubagentUpdated {
                                    thread_id: thread_id.clone(),
                                    subagent: snap,
                                });
                                continue;
                            }
                            // Nested (grandchild) launch: register so its
                            // own children flatten into the same root, then
                            // fall through to render it as an ordinary
                            // flattened tool item.
                            Some(root) => {
                                demux.register_nested_launch(&tool_use_id, root);
                            }
                        }
                    }
                    out.push(ProviderRuntimeEvent::ItemCompleted {
                        thread_id: thread_id.clone(),
                        turn_id: turn_id.clone(),
                        item: CompletedItem::ToolUse {
                            tool_name,
                            input,
                            tool_use_id,
                        },
                        subagent_id: subagent_id.clone(),
                    });
                }
                _ => {}
            }
        }
    }
    if out.is_empty() && !deferred {
        // Nothing mapped — emit a warning so we know the variant
        // was seen.
        out = warning(thread_id, "assistant message with no recognized blocks", msg);
    }
    // Live context-occupancy update, from the `message.usage` block the
    // SDK stamps on every assistant message.
    //
    // Subagent messages are excluded: a subagent runs against its OWN
    // context window, so folding its tokens into the parent's meter
    // would overstate the parent. This is the same usage-hygiene rule
    // that drops subagent `message_delta` events in
    // `translate_stream_event`.
    if subagent_id.is_none() {
        if let Some(usage) = msg.get("message").and_then(|m| m.get("usage")) {
            out.extend(demux.context.events(
                thread_id,
                usage_block_tokens(usage),
                None,
                CLAUDE_COMPACTS_AUTOMATICALLY,
            ));
        }
    }

    // The ledger, by contrast, counts subagent work — flagged, not
    // dropped. Deliberately NOT inside the guard above.
    out.extend(record_usage(
        thread_id,
        msg,
        demux,
        subagent_id.is_some(),
    ));
    out
}

/// Emit the ledger delta for one assistant SDK message, if it moved.
///
/// The model comes from `message.model` — the in-band value, which is
/// the model that actually produced *these* tokens. That matters more
/// than it sounds: a subagent may run a different model than its parent,
/// and a per-turn model override never reaches session state, so any
/// out-of-band source would misattribute both cases.
fn record_usage(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
    subagent: bool,
) -> Vec<ProviderRuntimeEvent> {
    let Some(message) = msg.get("message") else {
        return Vec::new();
    };
    let Some(usage) = message.get("usage") else {
        return Vec::new();
    };
    let current = UsageSplit::from_usage_block(usage);

    // A message with no id cannot be deduped, so it is recorded as-is:
    // under-counting a turn is worse than the (unobserved) risk of
    // double-counting one that omits the field.
    let delta = match message.get("id").and_then(|v| v.as_str()) {
        Some(id) => {
            let previous = demux.usage_by_message.get(id).copied().unwrap_or_default();
            let delta = current.delta_since(&previous);
            demux.usage_by_message.insert(id.to_string(), current);
            delta
        }
        None => current,
    };
    if delta.is_empty() {
        return Vec::new();
    }

    let model = message
        .get("model")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let cost_usd = pricing::cost_for_with_1h(
        model.as_deref(),
        delta.input,
        delta.output,
        delta.cache_read,
        delta.cache_write,
        delta.cache_write_1h,
    );
    vec![ProviderRuntimeEvent::UsageRecorded {
        thread_id: thread_id.clone(),
        provider: ProviderKind::Claude,
        model,
        subagent,
        input_tokens: delta.input,
        output_tokens: delta.output,
        cache_read_tokens: delta.cache_read,
        cache_write_tokens: delta.cache_write,
        // The Anthropic usage block carries no reasoning split — thinking
        // tokens are billed as, and reported as, plain output.
        reasoning_tokens: 0,
        cost_usd,
        // Claude has no rate catalogue; every priced row is table-priced.
        cost_source: cost_usd.map(|_| CostSource::Table),
        cache_write_ttl: delta.cache_write_ttl(),
    }]
}

/// Claude Code compacts the context automatically once the window
/// fills, and Codemux exposes no toggle to turn that off — so every
/// Claude snapshot reports automatic compaction as on.
const CLAUDE_COMPACTS_AUTOMATICALLY: Option<bool> = Some(true);

/// Sum an Anthropic `usage` block into live context occupancy.
///
/// All four token classes count: fresh input, both cache tiers, and
/// output. Cache reads in particular are *not* free context — they are
/// prompt content the model sees on this request, so they occupy the
/// window exactly like uncached input does.
fn usage_block_tokens(usage: &serde_json::Value) -> u64 {
    [
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "output_tokens",
    ]
    .iter()
    .filter_map(|key| usage.get(key).and_then(|v| v.as_u64()))
    .fold(0u64, |acc, v| acc.saturating_add(v))
}

/// Build the initial [`SubagentSnapshot`] from an `Agent`/`Task`
/// tool_use block's `input`. Name precedence: `name` → `subagent_type`
/// → `description`.
fn snapshot_from_launch(tool_use_id: &str, input: &serde_json::Value) -> SubagentSnapshot {
    let get = |k: &str| {
        input
            .get(k)
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
    };
    let name = get("name").or_else(|| get("subagent_type")).or_else(|| get("description"));
    SubagentSnapshot {
        task_id: None,
        subagent_id: tool_use_id.to_string(),
        parent_item_id: Some(tool_use_id.to_string()),
        name,
        agent_type: get("subagent_type"),
        description: get("description"),
        // Learned from `task_started`'s `task_type`, which arrives later; the
        // demux re-stamps it onto every subsequent snapshot for this id.
        task_kind: None,
        model: get("model"),
        effort: None,
        status: SubagentStatus::Running,
        activity: None,
        result_text: None,
        tool_use_count: None,
        total_tokens: None,
        duration_ms: None,
        provider_ref: None,
        workflow_id: None,
        phase: None,
        // A launch snapshot only ever comes from a real `Agent`/`Task`
        // tool_use block, so it is by definition not a background task.
        background_task: false,
    }
}

/// Build the initial [`WorkflowSnapshot`] from a top-level `Workflow`
/// tool_use block's `input`. `input.script` carries the workflow's JS
/// source, which opens with an `export const meta = { name, description,
/// phases: [{ title, detail }, ...] }` literal; [`parse_workflow_meta`]
/// best-effort extracts it. `input.name` (a saved workflow's name) is the
/// fallback when the script has no `meta.name`.
fn workflow_snapshot_from_launch(tool_use_id: &str, input: &serde_json::Value) -> WorkflowSnapshot {
    let script = input.get("script").and_then(|v| v.as_str()).unwrap_or("");
    let meta = parse_workflow_meta(script);
    let input_name = input
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    WorkflowSnapshot {
        workflow_id: tool_use_id.to_string(),
        status: "running".to_string(),
        name: meta.name.or(input_name),
        description: meta.description,
        script: if script.is_empty() {
            None
        } else {
            Some(script.to_string())
        },
        phases: meta.phases,
        result_text: None,
        total_tokens: None,
        agent_count: None,
        duration_ms: None,
    }
}

/// Best-effort fields extracted from a workflow script's
/// `export const meta = { ... }` literal.
#[derive(Debug, Default)]
struct ParsedWorkflowMeta {
    name: Option<String>,
    description: Option<String>,
    phases: Option<Vec<WorkflowPhaseSnapshot>>,
}

static META_DECL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"export\s+const\s+meta\s*=\s*\{").unwrap());
static META_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"name\s*:\s*['"]([^'"]*)['"]"#).unwrap());
static META_DESCRIPTION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"description\s*:\s*['"]([^'"]*)['"]"#).unwrap());
static META_PHASE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\{\s*title\s*:\s*['"]([^'"]*)['"](?:\s*,\s*detail\s*:\s*['"]([^'"]*)['"])?[^{}]*\}"#)
        .unwrap()
});

/// Scan `text` starting at `open_idx` (the index of an opening `open`
/// delimiter) and return the slice up to and including its matching
/// `close`, tracking nesting depth. `None` if the delimiter never closes
/// (malformed / truncated script — never panics on bad input).
fn extract_delimited(text: &str, open_idx: usize, open: char, close: char) -> Option<&str> {
    let mut depth = 0i32;
    for (i, ch) in text[open_idx..].char_indices() {
        if ch == open {
            depth += 1;
        } else if ch == close {
            depth -= 1;
            if depth == 0 {
                return Some(&text[open_idx..open_idx + i + ch.len_utf8()]);
            }
        }
    }
    None
}

/// Tolerant, regex-based extraction of `name` / `description` / `phases`
/// out of a workflow script's `meta` literal. Never panics — any parse
/// failure just leaves the corresponding field `None` so the launch still
/// gets a card (with the raw script text always preserved separately).
fn parse_workflow_meta(script: &str) -> ParsedWorkflowMeta {
    let mut out = ParsedWorkflowMeta::default();
    let Some(decl) = META_DECL_RE.find(script) else {
        return out;
    };
    // `decl` matches up to and including the opening `{`.
    let brace_idx = decl.end() - 1;
    let Some(block) = extract_delimited(script, brace_idx, '{', '}') else {
        return out;
    };
    out.name = META_NAME_RE
        .captures(block)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());
    out.description = META_DESCRIPTION_RE
        .captures(block)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());
    if let Some(phases_key) = block.find("phases") {
        if let Some(bracket_rel) = block[phases_key..].find('[') {
            let bracket_idx = phases_key + bracket_rel;
            if let Some(array_text) = extract_delimited(block, bracket_idx, '[', ']') {
                let phases: Vec<WorkflowPhaseSnapshot> = META_PHASE_RE
                    .captures_iter(array_text)
                    .filter_map(|c| {
                        let title = c.get(1)?.as_str().to_string();
                        let detail = c.get(2).map(|m| m.as_str().to_string());
                        Some(WorkflowPhaseSnapshot { title, detail })
                    })
                    .collect();
                if !phases.is_empty() {
                    out.phases = Some(phases);
                }
            }
        }
    }
    out
}

/// `phase:X` hint scanner, applied to a subagent's activity / result text
/// while a workflow is active. Case-insensitive; the value runs to the
/// next whitespace or closing bracket/paren/comma. `None` when no hint is
/// present — the frontend falls back to the workflow's last planned phase.
static PHASE_HINT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)phase\s*:\s*([^\s\]\),]+)").unwrap());

fn extract_phase_hint(text: &str) -> Option<String> {
    PHASE_HINT_RE
        .captures(text)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
        .filter(|s| !s.is_empty())
}

/// While a `Workflow` run is active, stamp its id (and a best-effort
/// phase hint derived from the snapshot's own activity/result text) onto
/// a top-level subagent snapshot. No-op when no workflow is active, so
/// existing subagent behavior is byte-identical outside a workflow run.
fn stamp_workflow_attribution(snap: &mut SubagentSnapshot, demux: &SubagentDemux) {
    let Some(workflow_id) = demux.active_workflow.clone() else {
        return;
    };
    snap.workflow_id = Some(workflow_id);
    snap.phase = snap
        .activity
        .as_deref()
        .and_then(extract_phase_hint)
        .or_else(|| snap.result_text.as_deref().and_then(extract_phase_hint));
}

/// Join / stringify a `tool_result` content payload for the workflow's
/// `result_text`, truncated to `max_chars` (character count, not bytes)
/// so a runaway report can't bloat the transcript. `None` for empty
/// content.
fn stringify_content_truncated(content: &serde_json::Value, max_chars: usize) -> Option<String> {
    let text = match content {
        serde_json::Value::Null => return None,
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(arr) => {
            let mut joined = String::new();
            for block in arr {
                if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                    if !joined.is_empty() {
                        joined.push('\n');
                    }
                    joined.push_str(t);
                }
            }
            if joined.is_empty() {
                content.to_string()
            } else {
                joined
            }
        }
        other => other.to_string(),
    };
    if text.is_empty() {
        return None;
    }
    if text.chars().count() > max_chars {
        let truncated: String = text.chars().take(max_chars).collect();
        Some(format!("{truncated}…"))
    } else {
        Some(text)
    }
}

/// A `SubagentSnapshot` carrying only identity (id + `parent_item_id`)
/// and a default `Running` status. Callers overwrite the fields a given
/// event actually reports; the frontend merges non-`None` fields.
fn base_snapshot(subagent_id: &str) -> SubagentSnapshot {
    SubagentSnapshot {
        task_id: None,
        subagent_id: subagent_id.to_string(),
        parent_item_id: Some(subagent_id.to_string()),
        name: None,
        agent_type: None,
        description: None,
        task_kind: None,
        model: None,
        effort: None,
        status: SubagentStatus::Running,
        activity: None,
        result_text: None,
        tool_use_count: None,
        total_tokens: None,
        duration_ms: None,
        provider_ref: None,
        workflow_id: None,
        phase: None,
        // Task-event snapshots stamp this from the demux — see
        // [`stamp_task_classification`].
        background_task: false,
    }
}

/// Stamp both halves of a task's classification onto `snap`.
///
/// The two facts are complementary, not alternatives, and a task can carry
/// both — so they are learned and replayed together, once per
/// `translate_task_*` fn, rather than by two stamps that could drift out of
/// step:
///
/// * **`background_task`** — the row is not a registered top-level
///   `Agent`/`Task` launch. Claude emits the same `system.task_*` family for
///   a real delegated subagent **and** for a background tool run
///   (`Bash { run_in_background: true }`), keyed by the spawning
///   `tool_use_id`. Only a real launch is registered in the demux
///   ([`SubagentDemux::register_top_level_launch`]), so "not a top-level
///   launch" is the exact discriminator: those rows can outlive the turn
///   forever (a dev server never exits, so its terminal `task_notification`
///   never arrives) and must never pin the workspace to `Working` after
///   `TurnCompleted`.
///
///   The discriminator is *top-level* launch, so a **nested** subagent — one
///   an already-delegated agent spawns — is also stamped `background_task`,
///   since only the root launch is registered. That is deliberate and benign:
///   the root stays in the run-blocking set for as long as the whole subtree
///   is alive, so the nested row has nothing left to hold open, and the flag
///   only ever means "do not let this row block settlement on its own".
///
/// * **`task_kind`** — the watch-loop-vs-agent classification learned from
///   `task_started`'s optional `task_type`. This is the sibling of
///   [`stamp_workflow_attribution`], and for the same reason: the per-event
///   snapshots are partial, so a fact learned once at `task_started` has to
///   be replayed onto every later snapshot or the consumer's merge sees it
///   disappear. No-op for tasks whose kind was never learned (an SDK that
///   predates `task_type`), which reads downstream as ordinary agent work.
///
/// The two are independent on purpose. `background_task` is derived from the
/// launch registry and therefore always available; `task_kind` is precise but
/// needs the SDK to say so. A background bash watch loop is both: it settles
/// the run (background) *and* shows the calm Monitoring badge (monitor).
fn stamp_task_classification(snap: &mut SubagentSnapshot, demux: &SubagentDemux) {
    snap.background_task = !demux.is_top_level_launch(&snap.subagent_id);
    if let Some(kind) = demux.task_kind_for(&snap.subagent_id) {
        snap.task_kind = Some(kind);
    }
}

/// `type: "user"` — sent by the SDK when a tool_result is appended
/// to the transcript. Emit `ItemCompleted::ToolResult` for each
/// tool_result block.
///
/// Subagent handling:
/// * Synthetic `origin: { kind: "task-notification" }` user messages are
///   suppressed entirely — the card already reflects the state and they
///   must not render as user bubbles.
/// * A parent-level `tool_result` whose `tool_use_id` is a known
///   top-level subagent launch is a completion: the wire message's
///   structured `tool_use_result` (`AgentOutput`) drives a
///   [`SubagentUpdated`] and the raw `ToolResult` item is suppressed.
///   The **background** variant (`status: "async_launched"`) is NOT a
///   completion — it is suppressed and the subagent stays `Running`
///   until a later `task_notification`.
/// * `tool_result`s inside a sub-transcript (message-level
///   `parent_tool_use_id` set) are tagged with the resolved subagent id.
fn translate_user(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    if is_task_notification_synthetic(msg) {
        // Suppress silently — not a warning; the card owns this state.
        return Vec::new();
    }
    let turn_id = extract_turn_id(msg);
    let parent = parent_tool_use_id(msg);
    let subagent_id = parent.as_ref().map(|p| demux.root_for(p));
    let Some(blocks) = msg
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array())
    else {
        return warning(thread_id, "user message without content array", msg);
    };
    let mut out = Vec::new();
    let mut saw_tool_result = false;
    for block in blocks {
        if block.get("type").and_then(|v| v.as_str()) == Some("tool_result") {
            saw_tool_result = true;
            let tool_use_id = block
                .get("tool_use_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let content = block.get("content").cloned().unwrap_or_default();
            let is_error = block
                .get("is_error")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if parent.is_none() {
                if let Some(event) = apply_claude_task_result(
                    thread_id,
                    &tool_use_id,
                    msg.get("tool_use_result"),
                    is_error,
                    demux,
                ) {
                    out.push(event);
                }
            }
            // The host's receipt for `ask_user_async`: shown, so the card
            // appears; refused, so the call renders as a failed tool.
            if let Some((card, tool_card)) = demux.async_questions.remove(&tool_use_id) {
                if !is_error {
                    out.push(card);
                    continue;
                }
                out.push(tool_card);
            }
            // Parent-level completion of the active Workflow tool run.
            if parent.is_none() && demux.active_workflow.as_deref() == Some(tool_use_id.as_str())
            {
                let result_text = stringify_content_truncated(&content, 4000);
                out.push(ProviderRuntimeEvent::WorkflowUpdated {
                    thread_id: thread_id.clone(),
                    workflow: WorkflowSnapshot {
                        workflow_id: tool_use_id.clone(),
                        status: if is_error { "failed" } else { "completed" }.to_string(),
                        result_text,
                        ..Default::default()
                    },
                });
                demux.active_workflow = None;
                // Suppress the raw ToolResult item.
                continue;
            }
            // Parent-level completion of a top-level subagent.
            if parent.is_none() && demux.is_top_level_launch(&tool_use_id) {
                let tur = msg.get("tool_use_result");
                match completion_from_agent_output(&tool_use_id, tur, is_error, demux) {
                    // Background launch: do not mark done; card stays
                    // Running until task_notification arrives.
                    CompletionOutcome::Pending => {}
                    CompletionOutcome::Done(snapshot) => {
                        out.push(ProviderRuntimeEvent::SubagentUpdated {
                            thread_id: thread_id.clone(),
                            subagent: snapshot,
                        });
                    }
                }
                // Suppress the raw ToolResult item either way.
                continue;
            }
            out.push(ProviderRuntimeEvent::ItemCompleted {
                thread_id: thread_id.clone(),
                turn_id: turn_id.clone(),
                item: CompletedItem::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                },
                subagent_id: subagent_id.clone(),
            });
        }
    }
    if out.is_empty() {
        // A message whose only tool_result was a suppressed
        // subagent completion (e.g. async_launched) is legitimately
        // empty — not a warning. A message with no tool_result blocks
        // at all still warns.
        if saw_tool_result {
            return Vec::new();
        }
        return warning(thread_id, "user message without tool_result blocks", msg);
    }
    out
}

/// Whether a `type: "user"` message is a synthetic task-notification
/// injection (`origin.kind == "task-notification"`) that must not render
/// as a user bubble.
fn is_task_notification_synthetic(msg: &serde_json::Value) -> bool {
    msg.get("origin")
        .and_then(|o| o.get("kind"))
        .and_then(|k| k.as_str())
        == Some("task-notification")
}

/// Outcome of inspecting a subagent `tool_result`'s structured
/// `tool_use_result` (`AgentOutput`).
enum CompletionOutcome {
    /// Background launch (`status: "async_launched"`) — not done yet.
    Pending,
    /// Terminal completion snapshot to emit.
    Done(SubagentSnapshot),
}

/// Map a subagent completion `tool_result` to a [`CompletionOutcome`].
///
/// `tur` is the wire message's top-level `tool_use_result` field
/// (structured `AgentOutput`). When it is absent or unstructured we fall
/// back to a plain completion honouring the tool_result `is_error` flag.
fn completion_from_agent_output(
    tool_use_id: &str,
    tur: Option<&serde_json::Value>,
    is_error: bool,
    demux: &SubagentDemux,
) -> CompletionOutcome {
    let Some(tur) = tur else {
        // No structured output — mark done from the tool_result flag.
        let mut snap = base_snapshot(tool_use_id);
        snap.status = if is_error {
            SubagentStatus::Failed
        } else {
            SubagentStatus::Completed
        };
        stamp_workflow_attribution(&mut snap, demux);
        return CompletionOutcome::Done(snap);
    };
    let status = tur.get("status").and_then(|v| v.as_str());
    if status == Some("async_launched") {
        return CompletionOutcome::Pending;
    }
    let mut snap = base_snapshot(tool_use_id);
    snap.status = if is_error {
        SubagentStatus::Failed
    } else {
        SubagentStatus::Completed
    };
    snap.provider_ref = tur
        .get("agentId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    snap.agent_type = tur
        .get("agentType")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    snap.tool_use_count = tur.get("totalToolUseCount").and_then(|v| v.as_u64());
    snap.total_tokens = tur.get("totalTokens").and_then(|v| v.as_u64());
    snap.duration_ms = tur.get("totalDurationMs").and_then(|v| v.as_u64());
    snap.result_text = agent_output_text(tur);
    stamp_workflow_attribution(&mut snap, demux);
    CompletionOutcome::Done(snap)
}

/// Join the `content: [{type:"text", text}]` blocks of an `AgentOutput`
/// into the subagent's final report text.
fn agent_output_text(tur: &serde_json::Value) -> Option<String> {
    let arr = tur.get("content").and_then(|v| v.as_array())?;
    let mut out = String::new();
    for block in arr {
        if block.get("type").and_then(|v| v.as_str()) == Some("text") {
            if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(t);
            }
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// `type: "result"` — turn terminus. 4 error subtypes plus success.
fn translate_result(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    // Opaque SDK payloads share the outer parent thread. An inner result
    // is not parent completion or parent context usage. Retain it as data;
    // existing assistant/user/task messages still own subagent demux.
    if parent_tool_use_id(msg).is_some() {
        return warning(thread_id, "sdk inner subagent result", msg);
    }
    let turn_id = extract_turn_id(msg);
    let subtype = msg
        .get("subtype")
        .and_then(|v| v.as_str())
        .unwrap_or("success");
    // The SDK reports API failures (signed out, invalid key, no credit,
    // overloaded) as a `success` result with `is_error: true` and the error
    // text in `result`. Reading only the subtype would settle those turns as
    // a clean success.
    let api_error = subtype == "success"
        && msg.get("is_error").and_then(|v| v.as_bool()) == Some(true);
    let mut status = match subtype {
        "success" if api_error => TurnStatus::Error {
            subtype: "api_error".into(),
            message: msg
                .get("result")
                .and_then(|v| v.as_str())
                .map(|text| text.trim().chars().take(200).collect::<String>())
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "API error".to_string()),
        },
        "success" => TurnStatus::Success,
        "error_max_turns" => TurnStatus::MaxTurns,
        "error_max_budget_usd" => TurnStatus::MaxBudget,
        "error_during_execution" => TurnStatus::Error {
            subtype: subtype.into(),
            message: msg
                .get("errors")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|v| v.as_str())
                .unwrap_or("error during execution")
                .to_string(),
        },
        "error_max_structured_output_retries" => TurnStatus::Error {
            subtype: subtype.into(),
            message: "max structured-output retries exceeded".into(),
        },
        other => TurnStatus::Error {
            subtype: other.into(),
            message: format!("result subtype {other}"),
        },
    };
    let usage = extract_usage(msg);
    // Context usage first, so the meter is already correct by the time
    // the UI processes the turn settling.
    let mut out = result_context_usage(thread_id, msg, &mut demux.context);
    if let TurnStatus::Error { subtype, message } = &mut status {
        if let Some(notice) = crate::agent_provider::usage_limit::usage_limit_notice(
            thread_id, ProviderKind::Claude, msg, message,
        ) {
            *subtype = crate::agent_provider::events::RATE_LIMIT_SUBTYPE.into();
            out.push(notice);
        }
    }
    // A top-level `ask_user_async` call whose receipt never came (for
    // example an interrupt without a synthetic result) was never confirmed
    // shown: keep it in the transcript as its plain tool card. A crashed
    // sidecar sends no result, so its call is not recovered here. Subagent
    // calls are left alone; a background subagent can outlive the turn.
    let unconfirmed: Vec<String> = demux
        .async_questions
        .iter()
        .filter(|(_, (_, tool_card))| {
            matches!(tool_card, ProviderRuntimeEvent::ItemCompleted { subagent_id: None, .. })
        })
        .map(|(id, _)| id.clone())
        .collect();
    for id in unconfirmed {
        if let Some((_, tool_card)) = demux.async_questions.remove(&id) {
            out.push(tool_card);
        }
    }
    out.push(ProviderRuntimeEvent::TurnCompleted {
        thread_id: thread_id.clone(),
        turn_id,
        status,
        usage,
    });
    out
}

/// Turn-end context accounting, derived from the `result` message.
///
/// Two things only the result knows:
///
/// * `modelUsage` — a map keyed by model id whose entries carry the
///   `contextWindow` that model ran with. This is the ONLY place Claude
///   states a window size, so it is the sole source for `max_tokens`;
///   the largest window across the entries wins, since a turn that
///   spilled across models is bounded by the biggest one it used.
/// * `usage` — the turn's *cumulative* token consumption, which is the
///   per-turn figure that feeds the lifetime accumulator. It is
///   deliberately NOT used as live occupancy: cache reads repeat in
///   full on every iteration within a turn, so the cumulative sum runs
///   far ahead of what actually sits in the window.
///
/// The emitted snapshot therefore re-states the last live occupancy
/// observed from an assistant message, now stamped with the freshly
/// learned window and lifetime total. When no assistant reading exists
/// (a single-iteration turn whose assistant message carried no usage)
/// the turn figure is the occupancy, so it is used as the fallback.
fn result_context_usage(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    tracker: &mut crate::agent_provider::ContextUsageTracker,
) -> Vec<ProviderRuntimeEvent> {
    tracker.observe_max_tokens(model_usage_context_window(msg));
    let mut turn_tokens = 0;
    if let Some(usage) = msg.get("usage") {
        turn_tokens = usage_block_tokens(usage);
        // An explicit total wins over the summed breakdown when the
        // result states one — it is the provider's own arithmetic.
        let processed = usage
            .get("total_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(turn_tokens);
        // Once per turn. Accumulating this per assistant message
        // instead would multiply every repeated cache read by the
        // iteration count.
        tracker.add_processed(processed);
    }
    // A result with no `usage` at all still re-emits, so a window
    // learned from `modelUsage` reaches the meter.
    let live = match tracker.last_live_used() {
        0 => turn_tokens,
        seen => seen,
    };
    tracker.events(thread_id, live, None, CLAUDE_COMPACTS_AUTOMATICALLY)
}

/// Largest `modelUsage[*].contextWindow` reported on a `result`.
fn model_usage_context_window(msg: &serde_json::Value) -> Option<u64> {
    msg.get("modelUsage")
        .and_then(|v| v.as_object())
        .and_then(|entries| {
            entries
                .values()
                .filter_map(|entry| entry.get("contextWindow").and_then(|v| v.as_u64()))
                .max()
        })
}

/// `type: "system"` family — discriminated by `subtype`.
fn translate_system(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    let subtype = msg
        .get("subtype")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    match subtype {
        "init" => {
            let sid = msg
                .get("session_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            vec![ProviderRuntimeEvent::SessionConfigured {
                thread_id: thread_id.clone(),
                provider_session_id: ProviderSessionId(sid),
            }]
        }
        "status" => {
            if parent_tool_use_id(msg).is_some() {
                return vec![];
            }
            let state = msg
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            vec![ProviderRuntimeEvent::ContextCompactionChanged {
                thread_id: thread_id.clone(),
                active: state == "compacting",
            }]
        }
        "session_state_changed" => {
            let state = msg
                .get("state")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let status = match state {
                "running" => SessionStatus::Running {
                    active_turn: TurnId(String::new()),
                },
                "requires_action" => SessionStatus::Ready,
                _ => SessionStatus::Ready,
            };
            vec![ProviderRuntimeEvent::SessionStateChanged {
                thread_id: thread_id.clone(),
                status,
            }]
        }
        // Subagent lifecycle system events — translated into
        // SubagentUpdated snapshots rather than dropped as warnings.
        "task_started" => translate_task_started(thread_id, msg, demux),
        "task_progress" => translate_task_progress(thread_id, msg, demux),
        "task_updated" => translate_task_updated(thread_id, msg, demux),
        "task_notification" => translate_task_notification(thread_id, msg, demux),
        // A compaction just rewrote the window. Clear the activity and
        // emit token facts, then keep surfacing the raw event so anything
        // already keyed off the warning still sees it.
        "compact_boundary" => {
            if parent_tool_use_id(msg).is_some() {
                return vec![];
            }
            let mut out = vec![ProviderRuntimeEvent::ContextCompactionChanged {
                thread_id: thread_id.clone(),
                active: false,
            }];
            out.extend(translate_compact_boundary(thread_id, msg, &mut demux.context));
            out.extend(warning(thread_id, "sdk system.compact_boundary", msg));
            out
        }
        "hook_started"
        | "hook_progress"
        | "hook_response"
        | "files_persisted"
        | "api_retry"
        | "local_command_output"
        | "plugin_install"
        | "notification"
        | "memory_recall"
        | "elicitation_complete"
        | "mirror_error" => {
            warning(thread_id, &format!("sdk system.{subtype}"), msg)
        }
        _ => warning(thread_id, &format!("unknown sdk system subtype: {subtype}"), msg),
    }
}

/// `system.compact_boundary` — the SDK just compacted the thread.
///
/// `compact_metadata` carries the occupancy on both sides of the
/// boundary: `post_tokens` is what survived into the fresh window (the
/// new live occupancy) and `pre_tokens` is the high-water mark it
/// replaced. The lifetime total is untouched and carries forward, so
/// the meter drops while the informational lifetime figure keeps
/// climbing — which is exactly what a compaction means.
///
/// Emits nothing when the post-compaction figure is missing or zero:
/// an unknown occupancy is worse than a stale-but-real one.
fn translate_compact_boundary(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    tracker: &mut crate::agent_provider::ContextUsageTracker,
) -> Vec<ProviderRuntimeEvent> {
    let meta = msg.get("compact_metadata");
    let field = |snake: &str, camel: &str| {
        meta.and_then(|m| m.get(snake).or_else(|| m.get(camel)))
            .and_then(|v| v.as_u64())
    };
    let post = field("post_tokens", "postTokens").unwrap_or(0);
    let pre = field("pre_tokens", "preTokens");
    tracker.events(thread_id, post, pre, CLAUDE_COMPACTS_AUTOMATICALLY)
}

/// Pull the `usage` block ({ total_tokens, tool_uses, duration_ms })
/// carried by `task_progress` / `task_notification` into a snapshot.
fn apply_task_usage(snap: &mut SubagentSnapshot, usage: Option<&serde_json::Value>) {
    let Some(usage) = usage else { return };
    snap.total_tokens = usage.get("total_tokens").and_then(|v| v.as_u64());
    snap.tool_use_count = usage.get("tool_uses").and_then(|v| v.as_u64());
    snap.duration_ms = usage.get("duration_ms").and_then(|v| v.as_u64());
}

/// `system.task_started { task_id, tool_use_id?, description, task_type? }` —
/// the subagent has begun. Records the `task_id → tool_use_id` mapping and
/// emits a `Running` snapshot whose activity is the description.
/// Ambient / housekeeping tasks (`skip_transcript: true`) are dropped so
/// they never spawn a card.
///
/// The SDK emits this family for background *tool* runs too (a
/// `Bash { run_in_background: true }`), keyed by the Bash tool_use_id.
/// Those are stamped `background_task` (see [`stamp_task_classification`]) so
/// the pane-status tracker never lets them hold the workspace in
/// `Working` after the turn ends.
///
/// `task_type` is read opportunistically on the same message: it is the only
/// message in the task family that carries it, and older installed SDK
/// versions do not send it at all. When it is absent the task classifies as
/// ordinary agent work and the whole Monitoring feature degrades to exactly
/// the pre-existing behavior — which is the intended failure mode, not an
/// oversight.
fn translate_task_started(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    if msg.get("skip_transcript").and_then(|v| v.as_bool()) == Some(true) {
        return Vec::new();
    }
    let task_id = str_field(msg, "task_id");
    let tool_use_id = opt_str_field(msg, "tool_use_id");
    demux.record_task(&task_id, tool_use_id.as_deref());
    let Some(subagent_id) = demux.subagent_for_task(&task_id, tool_use_id.as_deref()) else {
        return warning(thread_id, "task_started without resolvable tool_use_id", msg);
    };
    demux.record_task_kind(
        &subagent_id,
        classify_task_kind(opt_str_field(msg, "task_type").as_deref()),
    );
    let mut snap = base_snapshot(&subagent_id);
    snap.status = SubagentStatus::Running;
    let description = str_field(msg, "description");
    if !description.is_empty() {
        snap.activity = Some(description.clone());
        snap.description = Some(description);
    }
    stamp_task_classification(&mut snap, demux);
    stamp_workflow_attribution(&mut snap, demux);
    vec![ProviderRuntimeEvent::SubagentUpdated {
        thread_id: thread_id.clone(),
        subagent: snap,
    }]
}

/// `system.task_progress { task_id, tool_use_id?, usage, last_tool_name?,
/// summary? }` — a live progress tick. Activity precedence: pushed
/// `summary` (needs `Options.agentProgressSummaries: true`) → the child's
/// `last_tool_name`.
fn translate_task_progress(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    let task_id = str_field(msg, "task_id");
    let tool_use_id = opt_str_field(msg, "tool_use_id");
    demux.record_task(&task_id, tool_use_id.as_deref());
    let Some(subagent_id) = demux.subagent_for_task(&task_id, tool_use_id.as_deref()) else {
        return warning(thread_id, "task_progress without resolvable tool_use_id", msg);
    };
    let mut snap = base_snapshot(&subagent_id);
    snap.status = SubagentStatus::Running;
    snap.activity = opt_str_field(msg, "summary").or_else(|| opt_str_field(msg, "last_tool_name"));
    apply_task_usage(&mut snap, msg.get("usage"));
    stamp_task_classification(&mut snap, demux);
    stamp_workflow_attribution(&mut snap, demux);
    vec![ProviderRuntimeEvent::SubagentUpdated {
        thread_id: thread_id.clone(),
        subagent: snap,
    }]
}

/// `system.task_updated { task_id, patch: { status?, description?,
/// error? } }` — carries NO `tool_use_id`, so it is routed via the
/// recorded `task_id → tool_use_id` map. `patch.status` maps onto
/// [`SubagentStatus`]; an `error` marks the subagent `Failed`.
fn translate_task_updated(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    let task_id = str_field(msg, "task_id");
    let Some(subagent_id) = demux.subagent_for_task(&task_id, None) else {
        return warning(thread_id, "task_updated for unknown task_id", msg);
    };
    let mut snap = base_snapshot(&subagent_id);
    let mut changed = false;
    if let Some(patch) = msg.get("patch") {
        if let Some(status) = patch.get("status").and_then(|v| v.as_str()) {
            snap.status = map_patch_status(status);
            changed = true;
        }
        if let Some(desc) = patch
            .get("description")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            snap.activity = Some(desc.to_string());
            changed = true;
        }
        if let Some(err) = patch
            .get("error")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            snap.status = SubagentStatus::Failed;
            snap.result_text = Some(err.to_string());
            changed = true;
        }
    }
    if !changed {
        return Vec::new();
    }
    stamp_task_classification(&mut snap, demux);
    stamp_workflow_attribution(&mut snap, demux);
    vec![ProviderRuntimeEvent::SubagentUpdated {
        thread_id: thread_id.clone(),
        subagent: snap,
    }]
}

/// `system.task_notification { task_id, tool_use_id?, status, summary,
/// usage? }` — terminal notice, the completion path for background
/// (`async_launched`) subagents. `status` ∈ completed|failed|stopped.
fn translate_task_notification(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    let task_id = str_field(msg, "task_id");
    let tool_use_id = opt_str_field(msg, "tool_use_id");
    demux.record_task(&task_id, tool_use_id.as_deref());
    let Some(subagent_id) = demux.subagent_for_task(&task_id, tool_use_id.as_deref()) else {
        return warning(thread_id, "task_notification without resolvable tool_use_id", msg);
    };
    let mut snap = base_snapshot(&subagent_id);
    snap.status = match str_field(msg, "status").as_str() {
        "failed" => SubagentStatus::Failed,
        "stopped" => SubagentStatus::Stopped,
        _ => SubagentStatus::Completed,
    };
    let summary = str_field(msg, "summary");
    if !summary.is_empty() {
        snap.result_text = Some(summary);
    }
    apply_task_usage(&mut snap, msg.get("usage"));
    stamp_task_classification(&mut snap, demux);
    stamp_workflow_attribution(&mut snap, demux);
    vec![ProviderRuntimeEvent::SubagentUpdated {
        thread_id: thread_id.clone(),
        subagent: snap,
    }]
}

/// Map a `task_updated.patch.status` string onto [`SubagentStatus`].
fn map_patch_status(status: &str) -> SubagentStatus {
    match status {
        "completed" => SubagentStatus::Completed,
        "failed" => SubagentStatus::Failed,
        "killed" => SubagentStatus::Stopped,
        "pending" => SubagentStatus::Pending,
        // "running" and any unknown future value stay Running.
        _ => SubagentStatus::Running,
    }
}

fn str_field(msg: &serde_json::Value, key: &str) -> String {
    msg.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string()
}

fn opt_str_field(msg: &serde_json::Value, key: &str) -> Option<String> {
    msg.get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// `type: "stream_event"` — partial SDK delta. Extract the delta
/// payload and emit the right `ContentDelta`.
///
/// When the wire message carries a non-null `parent_tool_use_id` the
/// delta belongs to a subagent's sub-transcript and is tagged with the
/// resolved subagent id. Non-render subagent stream events (message
/// start/stop/delta, incl. `message_delta` usage) are dropped silently —
/// this is the usage-hygiene step that keeps subagent token deltas out
/// of the parent's accounting.
fn translate_stream_event(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    demux: &mut SubagentDemux,
) -> Vec<ProviderRuntimeEvent> {
    let turn_id = extract_turn_id(msg);
    let parent = parent_tool_use_id(msg);
    let subagent_id = parent.as_ref().map(|p| demux.root_for(p));
    let Some(event) = msg.get("event") else {
        return warning(thread_id, "stream_event without event payload", msg);
    };
    let event_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if event_type != "content_block_delta" {
        // Subagent non-render stream events (message_start/message_delta/
        // …) are dropped silently — dropping message_delta here is the
        // usage-hygiene step. Parent-thread ones stay a warning.
        if subagent_id.is_some() {
            return Vec::new();
        }
        return warning(thread_id, &format!("stream_event {event_type}"), msg);
    }
    let Some(delta) = event.get("delta") else {
        return warning(thread_id, "content_block_delta without delta", msg);
    };
    let delta_type = delta.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let content = match delta_type {
        "text_delta" => ContentDelta::Text {
            text: delta
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        },
        "thinking_delta" => ContentDelta::Thinking {
            text: delta
                .get("thinking")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        },
        "input_json_delta" => ContentDelta::ToolInput {
            tool_name: String::new(),
            partial_json: delta
                .get("partial_json")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        },
        _ => {
            return warning(
                thread_id,
                &format!("unknown content_block_delta: {delta_type}"),
                msg,
            );
        }
    };
    vec![ProviderRuntimeEvent::ContentDelta {
        thread_id: thread_id.clone(),
        turn_id,
        delta: content,
        subagent_id,
    }]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// A Claude `ask_user_async` call as a durable question card. The question
/// belongs to the SDK session that asked it, so an answer is never delivered
/// into a different conversation. `None` (malformed input) leaves the call
/// as an ordinary tool card next to the host's refusal.
fn async_question_event(
    thread_id: &ThreadId,
    msg: &serde_json::Value,
    turn_id: &TurnId,
    tool_use_id: &str,
    input: &serde_json::Value,
    subagent_id: Option<String>,
) -> Option<ProviderRuntimeEvent> {
    let session = msg.get("session_id").and_then(|v| v.as_str())?;
    if session.is_empty() || tool_use_id.is_empty() {
        return None;
    }
    let (text, questions) =
        crate::agent_provider::questions::parse_async_question_args(input).ok()?;
    Some(ProviderRuntimeEvent::QuestionsAsked {
        thread_id: thread_id.clone(),
        question: crate::agent_provider::UserQuestionSet {
            id: format!("claude:{session}:{tool_use_id}"),
            target: session.to_string(),
            source_item_id: tool_use_id.to_string(),
            source_turn_id: turn_id.0.clone(),
            text,
            questions,
            subagent_id,
        },
    })
}

/// Pull a turn id out of whatever SDK shape we just got, falling
/// back to an empty TurnId. The SDK doesn't always stamp turn ids on
/// partials, so an empty id is semantically valid.
fn extract_turn_id(msg: &serde_json::Value) -> TurnId {
    msg.get("turn_id")
        .or_else(|| msg.get("turnId"))
        .and_then(|v| v.as_str())
        .map(|s| TurnId(s.to_string()))
        .unwrap_or_else(|| TurnId(String::new()))
}

fn extract_usage(msg: &serde_json::Value) -> Option<TurnUsage> {
    let duration_ms = msg
        .get("duration_ms")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let num_turns = msg
        .get("num_turns")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u32;
    let cost = msg.get("total_cost_usd").and_then(|v| v.as_f64());
    if duration_ms == 0 && num_turns == 0 && cost.is_none() {
        return None;
    }
    Some(TurnUsage {
        total_cost_usd: cost,
        duration_ms,
        num_turns,
    })
}

/// Turn the sidecar-shaped decision blob (opaque JSON we emitted
/// outbound as a `SidecarDecision`) back into the canonical
/// [`ApprovalDecision`]. The sidecar's `request-resolved`
/// notification carries this same shape — `{behavior, message?,
/// interrupt?, updatedInput?, updatedPermissions?}`. We lose the
/// `AllowForSession` distinction on the way through since the wire
/// shape doesn't preserve it; the UI only needs allow / deny /
/// cancel to render resolution state, so that trade-off is safe.
fn sidecar_decision_to_approval(v: &serde_json::Value) -> crate::agent_provider::ApprovalDecision {
    use crate::agent_provider::ApprovalDecision;
    let behavior = v.get("behavior").and_then(|b| b.as_str()).unwrap_or("");
    match behavior {
        "allow" => {
            let updated_input = v.get("updatedInput").cloned();
            let updated_permissions = v
                .get("updatedPermissions")
                .and_then(|p| p.as_array())
                .map(|arr| arr.clone());
            ApprovalDecision::Allow {
                updated_input,
                updated_permissions,
            }
        }
        "deny" => {
            let interrupt = v.get("interrupt").and_then(|b| b.as_bool()).unwrap_or(false);
            if interrupt {
                ApprovalDecision::Cancel
            } else {
                let message = v
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or_default()
                    .to_string();
                ApprovalDecision::Deny { message }
            }
        }
        _ => ApprovalDecision::Cancel,
    }
}

fn classify_tool(tool_name: &str) -> String {
    let n = tool_name.to_ascii_lowercase();
    if n == "bash" || n.contains("shell") || n.contains("command") {
        "command".into()
    } else if n.contains("read") || n == "fileread" {
        "file-read".into()
    } else if n.contains("edit") || n.contains("write") {
        "file-change".into()
    } else {
        "other".into()
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_provider::ContextUsageSnapshot;
    use serde_json::json;

    #[test]
    fn ask_user_async_becomes_a_question_card_once_the_host_shows_it() {
        let thread = ThreadId("t".into());
        let mut demux = SubagentDemux::default();
        // Real SDK messages carry no turn id; the session stamps the active turn.
        let call = |id: &str, input: serde_json::Value, parent: Option<&str>| json!({
            "type": "assistant", "session_id": "sess", "parent_tool_use_id": parent,
            "message": { "role": "assistant", "content": [{
                "type": "tool_use", "id": id,
                "name": "mcp__codemux__mcp__codemux__ask_user_async", "input": input }] } });
        let receipt = |id: &str, is_error: bool, parent: Option<&str>| json!({
            "type": "user", "parent_tool_use_id": parent,
            "message": { "role": "user", "content": [{
                "type": "tool_result", "tool_use_id": id, "content": "Shown", "is_error": is_error }] } });
        let valid = json!({"context": "Picking storage.", "questions": [{"question": "Which DB?"}]});

        // Nothing renders until the host confirms; no warning either.
        assert!(translate_sdk_message_with(&thread, &call("toolu_1", valid.clone(), None), &mut demux).is_empty());
        let events = translate_sdk_message_with(&thread, &receipt("toolu_1", false, None), &mut demux);
        let [ProviderRuntimeEvent::QuestionsAsked { question, .. }] = events.as_slice() else {
            panic!("{events:?}");
        };
        assert_eq!(question.id, "claude:sess:toolu_1");
        assert_eq!(question.target, "sess");
        assert_eq!(question.source_item_id, "toolu_1");
        assert_eq!(question.text, "Picking storage.");
        assert!(question.questions[0].options.is_empty());
        assert!(question.subagent_id.is_none());

        // A call the host never showed (deny rule, hook, transport) is a
        // failed tool call, never an answerable card.
        translate_sdk_message_with(&thread, &call("toolu_2", valid.clone(), None), &mut demux);
        let events = translate_sdk_message_with(&thread, &receipt("toolu_2", true, None), &mut demux);
        assert!(matches!(
            events.as_slice(),
            [
                ProviderRuntimeEvent::ItemCompleted { item: CompletedItem::ToolUse { .. }, .. },
                ProviderRuntimeEvent::ItemCompleted { item: CompletedItem::ToolResult { is_error: true, .. }, .. },
            ]
        ), "{events:?}");

        // Invalid input stays an ordinary tool card beside the host's refusal.
        let events = translate_sdk_message_with(&thread, &call("toolu_3", json!({"questions": []}), None), &mut demux);
        assert!(matches!(
            events.as_slice(),
            [ProviderRuntimeEvent::ItemCompleted { item: CompletedItem::ToolUse { .. }, .. }]
        ), "{events:?}");

        // A top-level call whose receipt never came stays visible as its
        // tool card when the turn ends.
        translate_sdk_message_with(&thread, &call("toolu_5", valid.clone(), None), &mut demux);
        let events = translate_sdk_message_with(
            &thread,
            &json!({"type": "result", "subtype": "success", "duration_ms": 1, "num_turns": 1}),
            &mut demux,
        );
        assert!(events.iter().any(|ev| matches!(ev,
            ProviderRuntimeEvent::ItemCompleted { item: CompletedItem::ToolUse { tool_use_id, .. }, .. } if tool_use_id == "toolu_5"
        )), "{events:?}");
        assert!(matches!(events.last(), Some(ProviderRuntimeEvent::TurnCompleted { .. })));

        // A subagent's question keeps its attribution.
        translate_sdk_message_with(&thread, &call("toolu_4", valid, Some("toolu_agent")), &mut demux);
        let events = translate_sdk_message_with(&thread, &receipt("toolu_4", false, Some("toolu_agent")), &mut demux);
        assert!(matches!(
            events.first(),
            Some(ProviderRuntimeEvent::QuestionsAsked { question, .. }) if question.subagent_id.as_deref() == Some("toolu_agent")
        ), "{events:?}");
    }

    fn tid() -> ThreadId {
        ThreadId("t-local".into())
    }

    fn assistant_text(text: &str) -> serde_json::Value {
        json!({
            "type": "assistant",
            "turn_id": "turn-1",
            "message": {
                "content": [{"type": "text", "text": text}]
            }
        })
    }

    #[test]
    fn assistant_text_emits_item_completed() {
        let msg = assistant_text("hi");
        let events = translate_sdk_message(&tid(), &msg);
        assert_eq!(events.len(), 1);
        match &events[0] {
            ProviderRuntimeEvent::ItemCompleted { item, .. } => match item {
                CompletedItem::AssistantText { text } => assert_eq!(text, "hi"),
                _ => panic!("expected AssistantText"),
            },
            _ => panic!("expected ItemCompleted"),
        }
    }

    #[test]
    fn assistant_thinking_emits_thinking_item() {
        let msg = json!({
            "type": "assistant",
            "turn_id": "t",
            "message": {"content": [{"type": "thinking", "thinking": "pondering"}]}
        });
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::ItemCompleted {
                item: CompletedItem::AssistantThinking { .. },
                ..
            }
        ));
    }

    #[test]
    fn assistant_tool_use_emits_tool_use_item() {
        let msg = json!({
            "type": "assistant",
            "turn_id": "t1",
            "message": {"content": [{
                "type": "tool_use",
                "id": "u-1",
                "name": "Bash",
                "input": {"command": "ls"}
            }]}
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::ItemCompleted { item, .. } => match item {
                CompletedItem::ToolUse {
                    tool_name,
                    input,
                    tool_use_id,
                } => {
                    assert_eq!(tool_name, "Bash");
                    assert_eq!(input, &json!({"command": "ls"}));
                    assert_eq!(tool_use_id, "u-1");
                }
                _ => panic!("expected ToolUse"),
            },
            _ => panic!("expected ItemCompleted"),
        }
    }

    #[test]
    fn usage_limit_assistant_error_surfaces_notice_without_reset_event() {
        let msg = json!({
            "type": "assistant",
            "error": "rate_limit",
            "turn_id": "t",
            "message": {"content": [{"type": "text", "text": "partial"}]}
        });
        let events = translate_sdk_message(&tid(), &msg);
        assert!(events.iter().any(|e| matches!(
            e,
            ProviderRuntimeEvent::UsageLimitReached { resets_at_ms: None, .. }
        )));
        assert!(!events.iter().any(|e| matches!(e, ProviderRuntimeEvent::RuntimeWarning { .. })));
        assert!(events.iter().any(|e| matches!(
            e,
            ProviderRuntimeEvent::ItemCompleted { .. }
        )));
    }

    #[test]
    fn signed_out_error_drops_the_cli_login_hint_text() {
        let msg = json!({
            "type": "assistant",
            "error": "authentication_failed",
            "turn_id": "t",
            "message": {"content": [{"type": "text", "text": "Not logged in · Please run /login"}]}
        });
        let events = translate_sdk_message(&tid(), &msg);
        assert!(events.iter().any(|e| matches!(
            e,
            ProviderRuntimeEvent::RuntimeWarning { message, .. }
                if message == "assistant error: authentication_failed"
        )));
        assert!(!events
            .iter()
            .any(|e| matches!(e, ProviderRuntimeEvent::ItemCompleted { .. })));
    }

    #[test]
    fn usage_limit_execution_error_preserves_reported_reset() {
        let msg = json!({"type":"result", "subtype":"error_during_execution",
            "errors":["You've hit your usage limit"], "reset_at_ms":1_800_000_000_000_i64});
        let events = translate_sdk_message(&tid(), &msg);
        assert!(events.iter().any(|e| matches!(e, ProviderRuntimeEvent::UsageLimitReached {
            resets_at_ms: Some(1_800_000_000_000), ..
        })));
        assert!(events.iter().any(|e| matches!(e, ProviderRuntimeEvent::TurnCompleted {
            status: TurnStatus::Error { subtype, .. }, ..
        } if subtype == "rate_limit")));
    }

    #[test]
    fn user_tool_result_emits_tool_result_item() {
        let msg = json!({
            "type": "user",
            "turn_id": "t1",
            "message": {"content": [{
                "type": "tool_result",
                "tool_use_id": "u-1",
                "content": "stdout line",
                "is_error": false
            }]}
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::ItemCompleted { item, .. } => match item {
                CompletedItem::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => {
                    assert_eq!(tool_use_id, "u-1");
                    assert_eq!(content, "stdout line");
                    assert!(!*is_error);
                }
                _ => panic!("expected ToolResult"),
            },
            _ => panic!("expected ItemCompleted"),
        }
    }

    #[test]
    fn result_success_emits_turn_completed_success() {
        let msg = json!({
            "type": "result",
            "subtype": "success",
            "turn_id": "t",
            "duration_ms": 150,
            "num_turns": 1,
            "total_cost_usd": 0.001,
            "result": "ok",
            "stop_reason": null,
            "usage": {},
            "modelUsage": {},
            "permission_denials": []
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::TurnCompleted { status, usage, .. } => {
                assert!(matches!(status, TurnStatus::Success));
                assert!(usage.is_some());
                assert_eq!(usage.as_ref().unwrap().duration_ms, 150);
            }
            _ => panic!("expected TurnCompleted"),
        }
    }

    #[test]
    fn result_success_with_is_error_emits_api_error() {
        let long = "Invalid API key · Please run /login ".repeat(20);
        let msg = json!({
            "type": "result",
            "subtype": "success",
            "turn_id": "t",
            "is_error": true,
            "result": long,
            "usage": {},
            "modelUsage": {}
        });
        let events = translate_sdk_message(&tid(), &msg);
        let Some(ProviderRuntimeEvent::TurnCompleted { status, .. }) = events
            .iter()
            .find(|e| matches!(e, ProviderRuntimeEvent::TurnCompleted { .. }))
        else {
            panic!("expected TurnCompleted");
        };
        match status {
            TurnStatus::Error { subtype, message } => {
                assert_eq!(subtype, "api_error");
                assert!(message.starts_with("Invalid API key"));
                assert_eq!(message.chars().count(), 200);
            }
            other => panic!("expected api_error, got {other:?}"),
        }

        // `is_error: false` (and an absent flag) stays a plain success.
        let ok = json!({"type": "result", "subtype": "success", "turn_id": "t", "is_error": false, "result": "done"});
        assert!(matches!(
            translate_sdk_message(&tid(), &ok)
                .iter()
                .find(|e| matches!(e, ProviderRuntimeEvent::TurnCompleted { .. })),
            Some(ProviderRuntimeEvent::TurnCompleted { status: TurnStatus::Success, .. })
        ));
    }

    #[test]
    fn result_error_during_execution_emits_turn_error() {
        let msg = json!({
            "type": "result",
            "subtype": "error_during_execution",
            "turn_id": "t",
            "errors": ["boom"]
        });
        let events = translate_sdk_message(&tid(), &msg);
        if let ProviderRuntimeEvent::TurnCompleted { status, .. } = &events[0] {
            match status {
                TurnStatus::Error { subtype, message } => {
                    assert_eq!(subtype, "error_during_execution");
                    assert_eq!(message, "boom");
                }
                _ => panic!("expected TurnStatus::Error"),
            }
        } else {
            panic!("expected TurnCompleted");
        }
    }

    #[test]
    fn result_success_subtype_with_error_flag_preserves_failure_and_usage() {
        let msg = json!({
            "type": "result",
            "subtype": "success",
            "is_error": true,
            "turn_id": "t",
            "result": "API Error: response exceeded the output token maximum",
            "total_cost_usd": 0.002,
            "usage": {},
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::TurnCompleted { turn_id, status, usage, .. } => {
                assert_eq!(turn_id.0, "t");
                assert!(matches!(status, TurnStatus::Error { subtype, message }
                    if subtype == "api_error"
                        && message == "API Error: response exceeded the output token maximum"));
                assert_eq!(usage.as_ref().unwrap().total_cost_usd, Some(0.002));
            }
            _ => panic!("expected failed TurnCompleted"),
        }
    }

    #[test]
    fn result_max_turns_emits_turn_max_turns() {
        let msg = json!({"type": "result", "subtype": "error_max_turns", "turn_id": "t"});
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::TurnCompleted {
                status: TurnStatus::MaxTurns,
                ..
            }
        ));
    }

    #[test]
    fn result_max_budget_emits_turn_max_budget() {
        let msg = json!({"type": "result", "subtype": "error_max_budget_usd", "turn_id": "t"});
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::TurnCompleted {
                status: TurnStatus::MaxBudget,
                ..
            }
        ));
    }

    #[test]
    fn result_max_structured_output_retries_emits_turn_error() {
        let msg = json!({
            "type": "result",
            "subtype": "error_max_structured_output_retries",
            "turn_id": "t"
        });
        let events = translate_sdk_message(&tid(), &msg);
        if let ProviderRuntimeEvent::TurnCompleted { status, .. } = &events[0] {
            match status {
                TurnStatus::Error { subtype, .. } => {
                    assert_eq!(subtype, "error_max_structured_output_retries")
                }
                _ => panic!("expected Error"),
            }
        } else {
            panic!("expected TurnCompleted");
        }
    }

    #[test]
    fn system_init_emits_session_configured() {
        let msg = json!({
            "type": "system",
            "subtype": "init",
            "session_id": "sdk-sess-1"
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::SessionConfigured {
                provider_session_id,
                ..
            } => assert_eq!(provider_session_id.0, "sdk-sess-1"),
            _ => panic!("expected SessionConfigured"),
        }
    }

    #[test]
    fn context_compaction_start_is_not_a_new_turn() {
        let msg = json!({"type": "system", "subtype": "status", "status": "compacting"});
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::ContextCompactionChanged {
                active: true,
                ..
            }
        ));
    }

    #[test]
    fn context_compaction_in_child_does_not_change_parent() {
        for msg in [
            json!({"type": "system", "subtype": "status", "status": "compacting",
                "parent_tool_use_id": "child"}),
            json!({"type": "system", "subtype": "status", "status": null,
                "parent_tool_use_id": "child"}),
            json!({"type": "system", "subtype": "compact_boundary",
                "parent_tool_use_id": "child",
                "compact_metadata": {"pre_tokens": 100_000, "post_tokens": 10_000}}),
        ] {
            assert!(translate_sdk_message(&tid(), &msg).is_empty());
        }
    }

    #[test]
    fn context_compaction_end_is_not_session_ready() {
        let events = translate_sdk_message(&tid(), &json!({
            "type": "system", "subtype": "status", "status": null
        }));
        assert!(matches!(events.as_slice(),
            [ProviderRuntimeEvent::ContextCompactionChanged { active: false, .. }]));
    }

    #[test]
    fn system_hook_started_emits_warning() {
        let msg = json!({
            "type": "system",
            "subtype": "hook_started",
            "hook_id": "h1",
            "hook_name": "PreToolUse"
        });
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    #[test]
    fn system_files_persisted_emits_warning() {
        let msg = json!({
            "type": "system",
            "subtype": "files_persisted",
            "files": []
        });
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    #[test]
    fn system_unknown_subtype_emits_warning_with_payload() {
        let msg = json!({"type": "system", "subtype": "brand_new_thing"});
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::RuntimeWarning {
                message,
                original_payload,
                ..
            } => {
                assert!(message.contains("brand_new_thing"));
                assert!(original_payload.is_some());
            }
            _ => panic!("expected RuntimeWarning"),
        }
    }

    #[test]
    fn stream_event_text_delta_emits_content_delta_text() {
        let msg = json!({
            "type": "stream_event",
            "turn_id": "t1",
            "event": {
                "type": "content_block_delta",
                "delta": {"type": "text_delta", "text": "hel"}
            }
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::ContentDelta { delta, .. } => match delta {
                ContentDelta::Text { text } => assert_eq!(text, "hel"),
                _ => panic!("expected text delta"),
            },
            _ => panic!("expected ContentDelta"),
        }
    }

    #[test]
    fn stream_event_thinking_delta_emits_thinking_delta() {
        let msg = json!({
            "type": "stream_event",
            "turn_id": "t1",
            "event": {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "hmm"}
            }
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::ContentDelta { delta, .. } => match delta {
                ContentDelta::Thinking { text } => assert_eq!(text, "hmm"),
                _ => panic!("expected thinking delta"),
            },
            _ => panic!("expected ContentDelta"),
        }
    }

    #[test]
    fn stream_event_input_json_delta_emits_tool_input_delta() {
        let msg = json!({
            "type": "stream_event",
            "turn_id": "t1",
            "event": {
                "type": "content_block_delta",
                "delta": {"type": "input_json_delta", "partial_json": "{\"cmd\":"}
            }
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::ContentDelta { delta, .. } => match delta {
                ContentDelta::ToolInput { partial_json, .. } => {
                    assert_eq!(partial_json, "{\"cmd\":")
                }
                _ => panic!("expected tool input delta"),
            },
            _ => panic!("expected ContentDelta"),
        }
    }

    #[test]
    fn stream_event_message_start_emits_warning() {
        let msg = json!({
            "type": "stream_event",
            "turn_id": "t",
            "event": {"type": "message_start"}
        });
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    #[test]
    fn auth_status_emits_warning() {
        let msg = json!({"type": "auth_status", "isAuthenticating": false});
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    #[test]
    /// Was `rate_limit_event_emits_warning`: the payload used to be
    /// dropped into an untyped warning. It now decodes into plan-quota
    /// state, and a rate-limit event at all means a subscription login
    /// (the CLI only builds these from claude.ai response headers).
    fn rate_limit_event_decodes_into_plan_usage() {
        let msg = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {"status": "rejected"}
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::PlanUsageUpdated {
                provider,
                auth_mode,
                windows,
                ..
            } => {
                assert_eq!(*provider, ProviderKind::Claude);
                assert_eq!(*auth_mode, Some(PlanAuthMode::Subscription));
                // No utilization stated → a zero bar, not a missing one.
                assert_eq!(windows.len(), 1);
                assert_eq!(windows[0].used_pct, 0.0);
                assert_eq!(windows[0].kind, PlanWindowKind::Other);
            }
            other => panic!("expected PlanUsageUpdated, got {other:?}"),
        }
    }

    /// Regression guard for the "Usage limit reached" transcript notice.
    ///
    /// `forward_event` intercepts `PlanUsageUpdated` for the quota store and
    /// returns BEFORE persistence and fan-out, so a rejected rate-limit event
    /// that decoded into nothing else would never reach the transcript. The
    /// assertions below are the wire contract the frontend reads, checked on
    /// the SERIALIZED payload, which is what the frontend actually receives.
    #[test]
    fn rejected_rate_limit_event_emits_usage_limit_reached() {
        let msg = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "rejected",
                "rateLimitType": "five_hour",
                "utilization": 1.0,
                "resetsAt": 1_800_000_000_i64,
            }
        });
        let events = translate_sdk_message(&tid(), &msg);
        assert_eq!(
            events.len(),
            2,
            "a rejected event carries BOTH quota state and the usage-limit notice"
        );
        assert!(
            matches!(&events[0], ProviderRuntimeEvent::PlanUsageUpdated { .. }),
            "quota state still flows to the meter"
        );

        let wire = serde_json::to_value(&events[1]).expect("serialize notice");
        assert_eq!(wire["type"], "usage_limit_reached");
        assert_eq!(wire["provider"], "claude");
        assert_eq!(wire["resets_at_ms"], 1_800_000_000_000_i64);
        assert_eq!(wire["window"], "five_hour");
        assert!(
            wire["auto_resume_at_ms"].is_null(),
            "arming is the command layer's decision, never the adapter's"
        );
    }

    /// A rejection without a reported reset still surfaces, with the reset
    /// left unknown rather than guessed.
    #[test]
    fn rejected_rate_limit_event_without_reset_reports_unknown_reset() {
        let msg = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {"status": "rejected"}
        });
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[1],
            ProviderRuntimeEvent::UsageLimitReached {
                resets_at_ms: None,
                window: None,
                auto_resume_at_ms: None,
                auto_resume_blocked_reason: None,
                ..
            }
        ));
    }

    /// The mirror case: an informational reading must NOT spam the transcript.
    /// The classifier would drop it anyway, but emitting one warning per
    /// rate-limit tick would put a row through persistence and fan-out.
    #[test]
    fn non_rejected_rate_limit_event_emits_quota_state_only() {
        for status in ["allowed", "allowed_warning"] {
            let msg = json!({
                "type": "rate_limit_event",
                "rate_limit_info": {"status": status, "utilization": 0.5}
            });
            let events = translate_sdk_message(&tid(), &msg);
            assert_eq!(events.len(), 1, "for {status}");
            assert!(matches!(
                &events[0],
                ProviderRuntimeEvent::PlanUsageUpdated { .. }
            ));
        }
    }

    /// The two unit conversions this boundary owns: `utilization` is a
    /// 0..1 FRACTION (not a percent) and `resetsAt` is epoch SECONDS.
    #[test]
    fn rate_limit_scales_fraction_to_percent_and_seconds_to_ms() {
        let msg = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "allowed_warning",
                "rateLimitType": "five_hour",
                "utilization": 0.41,
                "resetsAt": 1_800_000_000_i64,
            }
        });
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::PlanUsageUpdated { windows, .. } => {
                assert_eq!(windows[0].kind, PlanWindowKind::FiveHour);
                assert!((windows[0].used_pct - 41.0).abs() < 1e-9, "0.41 → 41%");
                assert_eq!(windows[0].resets_at_ms, Some(1_800_000_000_000));
            }
            other => panic!("expected PlanUsageUpdated, got {other:?}"),
        }
    }

    /// An out-of-range utilization must not render a bar overflowing its
    /// track.
    #[test]
    fn rate_limit_utilization_is_clamped() {
        let over = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {"status": "rejected", "utilization": 1.4}
        });
        let under = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {"status": "allowed", "utilization": -0.2}
        });
        for (msg, expected) in [(over, 100.0), (under, 0.0)] {
            match &translate_sdk_message(&tid(), &msg)[0] {
                ProviderRuntimeEvent::PlanUsageUpdated { windows, .. } => {
                    assert_eq!(windows[0].used_pct, expected);
                }
                other => panic!("expected PlanUsageUpdated, got {other:?}"),
            }
        }
    }

    #[test]
    fn rate_limit_maps_every_known_window_kind() {
        for (raw, expected) in [
            ("five_hour", PlanWindowKind::FiveHour),
            ("seven_day", PlanWindowKind::SevenDay),
            ("seven_day_opus", PlanWindowKind::SevenDayOpus),
            ("seven_day_sonnet", PlanWindowKind::SevenDaySonnet),
            ("overage", PlanWindowKind::Overage),
            ("something_new", PlanWindowKind::Other),
        ] {
            let msg = json!({
                "type": "rate_limit_event",
                "rate_limit_info": {"status": "allowed", "rateLimitType": raw}
            });
            match &translate_sdk_message(&tid(), &msg)[0] {
                ProviderRuntimeEvent::PlanUsageUpdated { windows, .. } => {
                    assert_eq!(windows[0].kind, expected, "for {raw}");
                    // The raw name is retained so an `Other` window can
                    // still be named in the UI.
                    assert_eq!(windows[0].label.as_deref(), Some(raw));
                }
                other => panic!("expected PlanUsageUpdated, got {other:?}"),
            }
        }
    }

    /// An account spending into overage gets a second window alongside
    /// the plan one.
    #[test]
    fn rate_limit_surfaces_overage_as_its_own_window() {
        let msg = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "allowed",
                "rateLimitType": "five_hour",
                "utilization": 0.9,
                "isUsingOverage": true,
                "overageResetsAt": 1_800_000_000_i64,
            }
        });
        match &translate_sdk_message(&tid(), &msg)[0] {
            ProviderRuntimeEvent::PlanUsageUpdated { windows, .. } => {
                assert_eq!(windows.len(), 2);
                assert_eq!(windows[1].kind, PlanWindowKind::Overage);
                assert_eq!(windows[1].resets_at_ms, Some(1_800_000_000_000));
            }
            other => panic!("expected PlanUsageUpdated, got {other:?}"),
        }
    }

    /// A payload without the block we expect falls back to the old
    /// warning rather than reporting an empty quota.
    #[test]
    fn rate_limit_without_info_block_still_warns() {
        let msg = json!({"type": "rate_limit_event"});
        assert!(matches!(
            &translate_sdk_message(&tid(), &msg)[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    #[test]
    fn unknown_sdk_type_emits_warning_with_payload() {
        let msg = json!({"type": "never_seen_this_before", "foo": "bar"});
        let events = translate_sdk_message(&tid(), &msg);
        match &events[0] {
            ProviderRuntimeEvent::RuntimeWarning {
                message,
                original_payload,
                ..
            } => {
                assert!(message.contains("never_seen_this_before"));
                assert_eq!(
                    original_payload.as_ref().unwrap(),
                    &json!({"type": "never_seen_this_before", "foo": "bar"})
                );
            }
            _ => panic!("expected RuntimeWarning"),
        }
    }

    #[test]
    fn missing_type_field_emits_warning() {
        let msg = json!({"no_type": true});
        let events = translate_sdk_message(&tid(), &msg);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    // ----------------------- notification-level -------------------------

    #[test]
    fn notification_session_configured_emits_ready_state_change() {
        let n = SidecarNotification::SessionConfigured {
            thread_id: "t".into(),
            path_to_claude_code_executable: "/usr/bin/claude".into(),
        };
        let events = translate_notification(&tid(), n);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Ready,
                ..
            }
        ));
    }

    #[test]
    fn plugin_mcp_claude_bridge_permission_payload_keeps_target_identity() {
        let note = SidecarNotification::from_method_params(
            "request-opened",
            json!({"threadId":"t","requestId":"r","toolName":"mcp__codemux__fixture__x","toolInput":{"value":7},"pluginBridgeTarget":true,"toolUseId":"outer-bridge-call","kind":"other"}),
        );
        let events = translate_notification(&tid(), note);
        let ProviderRuntimeEvent::RequestOpened {
            payload,
            tool_use_id,
            ..
        } = &events[0]
        else {
            panic!("approval expected");
        };
        assert_eq!(
            payload,
            &json!({"plugin_bridge_target":true,"tool_name":"mcp__codemux__fixture__x","tool_input":{"value":7}})
        );
        assert_eq!(tool_use_id.as_deref(), Some("outer-bridge-call"));
    }

    #[test]
    fn plugin_mcp_non_bridge_approval_preserves_raw_input_and_native_identity() {
        let raw = json!({
            "text": "Original\r\nCRLF\nLF\rCR λ雪",
            "input": {"text": "nested\r\nbytes", "flag": false, "value": null},
            "tool_input": ["Array\r\nbytes"],
            "plugin_bridge_target": true,
        });
        let original_bytes = serde_json::to_vec(&raw).unwrap();
        for (tool, kind) in [
            ("WebSearch", "other"),
            ("Bash", "command"),
            ("Edit", "file-change"),
            ("Read", "file-read"),
        ] {
            let note = SidecarNotification::from_method_params(
                "request-opened",
                json!({"threadId":"child-1", "requestId":"native-request", "toolName":tool, "toolInput":raw, "toolUseId":"opaque-native-call", "kind":kind}),
            );
            let events = translate_notification(&tid(), note);
            let ProviderRuntimeEvent::RequestOpened {
                payload,
                request_id,
                request_kind,
                tool_use_id,
                ..
            } = &events[0]
            else {
                panic!("approval expected");
            };
            assert_eq!(serde_json::to_vec(payload).unwrap(), original_bytes);
            assert_eq!(request_id.0, "native-request");
            assert_eq!(request_kind, kind);
            assert_eq!(tool_use_id.as_deref(), Some("opaque-native-call"));
        }
    }

    #[test]
    fn notification_request_opened_with_kind_passes_through() {
        let n = SidecarNotification::RequestOpened {
            thread_id: "t".into(),
            request_id: "r-1".into(),
            tool_name: "Bash".into(),
            tool_input: json!({"command": "ls"}),
            plugin_bridge_target: false,
            tool_use_id: Some("tu-abc".into()),
            kind: "command".into(),
        };
        let events = translate_notification(&tid(), n);
        match &events[0] {
            ProviderRuntimeEvent::RequestOpened {
                request_kind,
                request_id,
                tool_use_id,
                ..
            } => {
                assert_eq!(request_kind, "command");
                assert_eq!(request_id.0, "r-1");
                // Stage 1 wire change — tool_use_id flows through so the
                // frontend reducer can merge the approval with its
                // originating tool_call row.
                assert_eq!(tool_use_id.as_deref(), Some("tu-abc"));
            }
            _ => panic!("expected RequestOpened"),
        }
    }

    #[test]
    fn notification_request_opened_without_kind_falls_back_to_classifier() {
        let n = SidecarNotification::RequestOpened {
            thread_id: "t".into(),
            request_id: "r-2".into(),
            tool_name: "Read".into(),
            tool_input: json!({"path": "/a"}),
            plugin_bridge_target: false,
            tool_use_id: None,
            kind: String::new(),
        };
        let events = translate_notification(&tid(), n);
        match &events[0] {
            ProviderRuntimeEvent::RequestOpened {
                request_kind,
                tool_use_id,
                ..
            } => {
                assert_eq!(request_kind, "file-read");
                // No tool_use_id on this path — standalone approval.
                assert!(tool_use_id.is_none());
            }
            _ => panic!("expected RequestOpened"),
        }
    }

    #[test]
    fn notification_plan_proposed_emits_plan_request_opened() {
        let n = SidecarNotification::PlanProposed {
            thread_id: "t".into(),
            tool_use_id: Some("tu-1".into()),
            plan: json!("step one"),
        };
        let events = translate_notification(&tid(), n);
        match &events[0] {
            ProviderRuntimeEvent::RequestOpened { request_kind, .. } => {
                assert_eq!(request_kind, "plan")
            }
            _ => panic!("expected RequestOpened"),
        }
    }

    #[test]
    fn notification_user_input_requested_emits_user_input_request_opened() {
        let n = SidecarNotification::UserInputRequested {
            thread_id: "t".into(),
            tool_use_id: Some("tu-2".into()),
            input: json!({"questions": []}),
        };
        let events = translate_notification(&tid(), n);
        match &events[0] {
            ProviderRuntimeEvent::RequestOpened { request_kind, .. } => {
                assert_eq!(request_kind, "user-input")
            }
            _ => panic!("expected RequestOpened"),
        }
    }

    #[test]
    fn notification_session_ended_iteration_complete_emits_success_and_ready() {
        let n = SidecarNotification::SessionEnded {
            thread_id: "t".into(),
            reason: "iteration-complete".into(),
        };
        let events = translate_notification(&tid(), n);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::TurnCompleted {
                status: TurnStatus::Success,
                ..
            }
        ));
        assert!(matches!(
            &events[1],
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Ready,
                ..
            }
        ));
    }

    #[test]
    fn notification_session_ended_interrupted_emits_error_and_closed() {
        let n = SidecarNotification::SessionEnded {
            thread_id: "t".into(),
            reason: "interrupted".into(),
        };
        let events = translate_notification(&tid(), n);
        match &events[0] {
            ProviderRuntimeEvent::TurnCompleted { status, .. } => match status {
                TurnStatus::Error { subtype, .. } => assert_eq!(subtype, "interrupted"),
                _ => panic!("expected Error"),
            },
            _ => panic!("expected TurnCompleted"),
        }
        assert!(matches!(
            &events[1],
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Closed,
                ..
            }
        ));
    }

    #[test]
    fn notification_turn_interrupted_emits_error_and_ready() {
        // An explicit interrupt RPC keeps the session alive: the turn
        // closes out as an interrupted error but the session returns to
        // Ready (NOT Closed like a spontaneous `session-ended`).
        let n = SidecarNotification::TurnInterrupted {
            thread_id: "t".into(),
        };
        let events = translate_notification(&tid(), n);
        assert_eq!(events.len(), 2);
        match &events[0] {
            ProviderRuntimeEvent::TurnCompleted { status, .. } => match status {
                TurnStatus::Error { subtype, message } => {
                    assert_eq!(subtype, "interrupted");
                    assert_eq!(message, "turn interrupted");
                }
                _ => panic!("expected Error"),
            },
            _ => panic!("expected TurnCompleted"),
        }
        assert!(matches!(
            &events[1],
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Ready,
                ..
            }
        ));
    }

    #[test]
    fn notification_resume_fallback_clears_cursor_and_warns() {
        // The sidecar rebuilt a fresh query after a stale-session resume
        // failure. Translation must emit exactly two events: a null
        // resume cursor (clear the persisted id) and a `resume-fallback:`
        // -prefixed warning the frontend promotes to an inline notice.
        let n = SidecarNotification::ResumeFallback {
            thread_id: "t".into(),
            stale_session_id: Some("dead-uuid".into()),
        };
        let events = translate_notification(&tid(), n);
        assert_eq!(events.len(), 2);
        match &events[0] {
            ProviderRuntimeEvent::ResumeCursorUpdated { resume_cursor, .. } => {
                assert_eq!(*resume_cursor, serde_json::Value::Null);
            }
            _ => panic!("expected ResumeCursorUpdated(null)"),
        }
        match &events[1] {
            ProviderRuntimeEvent::RuntimeWarning {
                message,
                original_payload,
                ..
            } => {
                assert!(message.starts_with("resume-fallback: "));
                assert_eq!(
                    message,
                    "resume-fallback: Previous session context couldn't be restored, so this turn continues in a fresh session. Your chat history is preserved."
                );
                assert!(original_payload.is_none());
            }
            _ => panic!("expected RuntimeWarning"),
        }
    }

    #[test]
    fn notification_request_resolved_allow_emits_canonical_event() {
        // Stage 1 fix: the sidecar's `request-resolved` notification
        // is now forwarded as a canonical `RequestResolved` event so
        // the frontend reducer can flip the UI out of its optimistic
        // "Submitting decision…" state. Previously suppressed.
        let n = SidecarNotification::RequestResolved {
            thread_id: "t".into(),
            request_id: "r-1".into(),
            decision: json!({"behavior": "allow"}),
        };
        let events = translate_notification(&tid(), n);
        assert_eq!(events.len(), 1);
        match &events[0] {
            ProviderRuntimeEvent::RequestResolved {
                request_id,
                decision,
                ..
            } => {
                assert_eq!(request_id.0, "r-1");
                assert!(matches!(
                    decision,
                    crate::agent_provider::ApprovalDecision::Allow { .. }
                ));
            }
            _ => panic!("expected RequestResolved"),
        }
    }

    #[test]
    fn notification_request_resolved_deny_preserves_message() {
        let n = SidecarNotification::RequestResolved {
            thread_id: "t".into(),
            request_id: "r-2".into(),
            decision: json!({"behavior": "deny", "message": "nope"}),
        };
        let events = translate_notification(&tid(), n);
        match &events[0] {
            ProviderRuntimeEvent::RequestResolved { decision, .. } => match decision {
                crate::agent_provider::ApprovalDecision::Deny { message } => {
                    assert_eq!(message, "nope");
                }
                _ => panic!("expected Deny"),
            },
            _ => panic!("expected RequestResolved"),
        }
    }

    #[test]
    fn notification_request_resolved_deny_with_interrupt_becomes_cancel() {
        // The sidecar's Cancel variant round-trips as
        // `{behavior: "deny", interrupt: true}` — classify it back into
        // `ApprovalDecision::Cancel` so the UI renders "Cancelled".
        let n = SidecarNotification::RequestResolved {
            thread_id: "t".into(),
            request_id: "r-3".into(),
            decision: json!({"behavior": "deny", "interrupt": true}),
        };
        let events = translate_notification(&tid(), n);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::RequestResolved {
                decision: crate::agent_provider::ApprovalDecision::Cancel,
                ..
            }
        ));
    }

    #[test]
    fn notification_session_error_emits_state_change_plus_warning() {
        let n = SidecarNotification::SessionError {
            thread_id: "t".into(),
            error: SidecarError {
                message: "bad".into(),
                stack: None,
            },
        };
        let events = translate_notification(&tid(), n);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::SessionStateChanged {
                status: SessionStatus::Error { .. },
                ..
            }
        ));
        assert!(matches!(
            &events[1],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    #[test]
    fn notification_unknown_method_emits_warning() {
        let n = SidecarNotification::Unknown {
            method: "mystery".into(),
            params: json!({"x": 1}),
        };
        let events = translate_notification(&tid(), n);
        match &events[0] {
            ProviderRuntimeEvent::RuntimeWarning {
                message,
                original_payload,
                ..
            } => {
                assert!(message.contains("mystery"));
                assert_eq!(original_payload.as_ref().unwrap(), &json!({"x": 1}));
            }
            _ => panic!("expected RuntimeWarning"),
        }
    }

    // =======================================================================
    // Subagent mapping (Stage 1)
    // =======================================================================

    /// Assistant message launching an `Agent`/`Task` subagent.
    fn launch_msg(name: &str, tool_use_id: &str, input: serde_json::Value) -> serde_json::Value {
        json!({
            "type": "assistant",
            "parent_tool_use_id": null,
            "turn_id": "turn-1",
            "message": { "content": [{
                "type": "tool_use",
                "id": tool_use_id,
                "name": name,
                "input": input
            }]}
        })
    }

    fn only_subagent(events: &[ProviderRuntimeEvent]) -> &SubagentSnapshot {
        assert_eq!(events.len(), 1, "expected exactly one event: {events:?}");
        match &events[0] {
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. } => subagent,
            other => panic!("expected SubagentUpdated, got {other:?}"),
        }
    }

    #[test]
    fn agent_tool_use_launches_subagent_and_suppresses_tool_use() {
        let mut demux = SubagentDemux::default();
        let msg = launch_msg(
            "Agent",
            "toolu_root",
            json!({
                "description": "explore the repo",
                "subagent_type": "Explore",
                "model": "claude-sonnet-4",
                "prompt": "look around"
            }),
        );
        let events = translate_sdk_message_with(&tid(), &msg, &mut demux);
        // No generic ToolUse item — the card replaces it.
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ProviderRuntimeEvent::ItemCompleted { .. })),
            "generic ToolUse must be suppressed for an Agent launch"
        );
        let snap = only_subagent(&events);
        assert_eq!(snap.subagent_id, "toolu_root");
        assert_eq!(snap.parent_item_id.as_deref(), Some("toolu_root"));
        // name falls back to subagent_type when `name` is absent; the
        // task description rides along separately for the pane's titles.
        assert_eq!(snap.name.as_deref(), Some("Explore"));
        assert_eq!(snap.agent_type.as_deref(), Some("Explore"));
        assert_eq!(snap.description.as_deref(), Some("explore the repo"));
        assert_eq!(snap.model.as_deref(), Some("claude-sonnet-4"));
        assert_eq!(snap.status, SubagentStatus::Running);
    }

    #[test]
    fn legacy_task_tool_name_also_launches_subagent() {
        // CLI < v2.1.63 named the tool `Task`; match it too.
        let mut demux = SubagentDemux::default();
        let msg = launch_msg("Task", "toolu_task", json!({"name": "Nickname"}));
        let snap_events = translate_sdk_message_with(&tid(), &msg, &mut demux);
        let snap = only_subagent(&snap_events);
        assert_eq!(snap.subagent_id, "toolu_task");
        // Explicit `name` wins over subagent_type/description.
        assert_eq!(snap.name.as_deref(), Some("Nickname"));
    }

    #[test]
    fn subagent_name_precedence_falls_back_to_description() {
        let mut demux = SubagentDemux::default();
        let msg = launch_msg("Agent", "toolu_d", json!({"description": "just a desc"}));
        let snap_events = translate_sdk_message_with(&tid(), &msg, &mut demux);
        let snap = only_subagent(&snap_events);
        assert_eq!(snap.name.as_deref(), Some("just a desc"));
    }

    #[test]
    fn inner_assistant_message_routes_to_subagent_id() {
        let mut demux = SubagentDemux::default();
        // Launch first so the demux knows toolu_root is a subagent.
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let inner = json!({
            "type": "assistant",
            "parent_tool_use_id": "toolu_root",
            "turn_id": "turn-1",
            "message": { "model": "claude-opus-4-8", "content": [
                {"type": "text", "text": "working on it"},
                {"type": "tool_use", "id": "tu-bash", "name": "Bash", "input": {"command": "ls"}}
            ]}
        });
        let events = translate_sdk_message_with(&tid(), &inner, &mut demux);
        assert_eq!(events.len(), 3);
        assert!(events.iter().any(|event| matches!(
            event,
            ProviderRuntimeEvent::SubagentUpdated { subagent, .. }
                if subagent.subagent_id == "toolu_root"
                    && subagent.model.as_deref() == Some("claude-opus-4-8")
        )));
        for e in events
            .iter()
            .filter(|event| matches!(event, ProviderRuntimeEvent::ItemCompleted { .. }))
        {
            match e {
                ProviderRuntimeEvent::ItemCompleted { subagent_id, .. } => {
                    assert_eq!(subagent_id.as_deref(), Some("toolu_root"));
                }
                other => panic!("expected ItemCompleted, got {other:?}"),
            }
        }
    }

    #[test]
    fn grandchild_assistant_message_does_not_relabel_root_model() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        // The root subagent spawns a nested Agent — registered so its own
        // items flatten into `toolu_root`.
        translate_sdk_message_with(
            &tid(),
            &json!({
                "type": "assistant",
                "parent_tool_use_id": "toolu_root",
                "turn_id": "turn-1",
                "message": { "model": "claude-opus-4-8", "content": [{
                    "type": "tool_use",
                    "id": "toolu_nested",
                    "name": "Agent",
                    "input": {"subagent_type": "Explore"}
                }]}
            }),
            &mut demux,
        );
        // The grandchild's own assistant envelope reports the grandchild's
        // model. It flattens into the root transcript, but must NOT restamp
        // the root row's badge.
        let grandchild = json!({
            "type": "assistant",
            "parent_tool_use_id": "toolu_nested",
            "turn_id": "turn-1",
            "message": { "model": "claude-haiku-4-5", "content": [
                {"type": "text", "text": "nested work"}
            ]}
        });
        let events = translate_sdk_message_with(&tid(), &grandchild, &mut demux);
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ProviderRuntimeEvent::SubagentUpdated { .. })),
            "grandchild model must not emit a snapshot: {events:?}"
        );
        // …while still routing its transcript under the root.
        assert!(events.iter().any(|e| matches!(
            e,
            ProviderRuntimeEvent::ItemCompleted { subagent_id, .. }
                if subagent_id.as_deref() == Some("toolu_root")
        )));
    }

    #[test]
    fn assistant_model_snapshot_is_stamped_as_foreground_task() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let inner = json!({
            "type": "assistant",
            "parent_tool_use_id": "toolu_root",
            "turn_id": "turn-1",
            "message": { "model": "claude-opus-4-8", "content": [
                {"type": "text", "text": "working on it"}
            ]}
        });
        let events = translate_sdk_message_with(&tid(), &inner, &mut demux);
        let snap = events
            .iter()
            .find_map(|e| match e {
                ProviderRuntimeEvent::SubagentUpdated { subagent, .. } => Some(subagent),
                _ => None,
            })
            .expect("model snapshot");
        assert_eq!(snap.model.as_deref(), Some("claude-opus-4-8"));
        // A registered top-level launch is never background work; shipping
        // the raw default would classify the row as unreported live work.
        assert!(!snap.background_task);
    }

    #[test]
    fn unseen_parent_assistant_message_does_not_emit_model_snapshot() {
        // Mid-session attach: the launch was never seen, so the row is not a
        // known top-level subagent. Emitting here would invent a phantom
        // live subagent that has no terminal event.
        let mut demux = SubagentDemux::default();
        let inner = json!({
            "type": "assistant",
            "parent_tool_use_id": "toolu_unseen",
            "turn_id": "turn-1",
            "message": { "model": "claude-opus-4-8", "content": [
                {"type": "text", "text": "hi"}
            ]}
        });
        let events = translate_sdk_message_with(&tid(), &inner, &mut demux);
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ProviderRuntimeEvent::SubagentUpdated { .. })),
            "unseen parent must not emit a subagent snapshot: {events:?}"
        );
    }

    #[test]
    fn inner_stream_event_delta_routes_to_subagent_id() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let delta = json!({
            "type": "stream_event",
            "parent_tool_use_id": "toolu_root",
            "turn_id": "turn-1",
            "event": {
                "type": "content_block_delta",
                "delta": {"type": "text_delta", "text": "hel"}
            }
        });
        let events = translate_sdk_message_with(&tid(), &delta, &mut demux);
        match &events[0] {
            ProviderRuntimeEvent::ContentDelta { subagent_id, delta, .. } => {
                assert_eq!(subagent_id.as_deref(), Some("toolu_root"));
                assert!(matches!(delta, ContentDelta::Text { text } if text == "hel"));
            }
            other => panic!("expected ContentDelta, got {other:?}"),
        }
    }

    #[test]
    fn subagent_message_delta_is_dropped_for_usage_hygiene() {
        // A subagent's message_delta (carrying usage) must not reach the
        // parent's accounting nor render — drop it silently.
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let md = json!({
            "type": "stream_event",
            "parent_tool_use_id": "toolu_root",
            "event": {
                "type": "message_delta",
                "usage": {"output_tokens": 42}
            }
        });
        let events = translate_sdk_message_with(&tid(), &md, &mut demux);
        assert!(events.is_empty(), "subagent message_delta must be dropped");
    }

    #[test]
    fn parent_level_message_start_still_warns() {
        // Regression guard: the usage-hygiene drop only applies to
        // subagent stream events; parent-thread ones keep warning.
        let mut demux = SubagentDemux::default();
        let md = json!({
            "type": "stream_event",
            "parent_tool_use_id": null,
            "event": {"type": "message_start"}
        });
        let events = translate_sdk_message_with(&tid(), &md, &mut demux);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    #[test]
    fn task_started_then_progress_then_updated_route_via_task_map() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        // task_started carries both ids — records task_1 → toolu_root.
        let started = json!({
            "type": "system", "subtype": "task_started",
            "task_id": "task_1", "tool_use_id": "toolu_root",
            "description": "Exploring the tree"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &started, &mut demux)).clone();
        assert_eq!(snap.subagent_id, "toolu_root");
        assert_eq!(snap.status, SubagentStatus::Running);
        assert_eq!(snap.activity.as_deref(), Some("Exploring the tree"));

        // task_progress: summary wins over last_tool_name; usage flows.
        let progress = json!({
            "type": "system", "subtype": "task_progress",
            "task_id": "task_1", "tool_use_id": "toolu_root",
            "usage": {"total_tokens": 1200, "tool_uses": 3, "duration_ms": 5000},
            "last_tool_name": "Read", "summary": "Reading files"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &progress, &mut demux)).clone();
        assert_eq!(snap.activity.as_deref(), Some("Reading files"));
        assert_eq!(snap.tool_use_count, Some(3));
        assert_eq!(snap.total_tokens, Some(1200));
        assert_eq!(snap.duration_ms, Some(5000));

        // task_updated carries NO tool_use_id — must resolve via the map.
        let updated = json!({
            "type": "system", "subtype": "task_updated",
            "task_id": "task_1", "patch": {"status": "completed"}
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &updated, &mut demux)).clone();
        assert_eq!(snap.subagent_id, "toolu_root");
        assert_eq!(snap.status, SubagentStatus::Completed);
    }

    // A background *tool* run (`Bash { run_in_background: true }`) rides
    // the same `system.task_*` family as a real subagent, keyed by the
    // Bash tool_use_id — which is never registered as a top-level
    // `Agent`/`Task` launch. Those snapshots must carry `background_task`
    // so the pane-status tracker refuses to let a never-exiting dev server
    // hold the workspace in "Working" after the turn ends.
    #[test]
    fn background_shell_task_events_are_flagged_as_background_tasks() {
        let mut demux = SubagentDemux::default();
        // No `register_top_level_launch` — a Bash tool_use never registers.
        let started = json!({
            "type": "system", "subtype": "task_started",
            "task_id": "task_bg", "tool_use_id": "toolu_bash",
            "description": "npm run dev"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &started, &mut demux)).clone();
        assert_eq!(snap.subagent_id, "toolu_bash");
        assert!(
            snap.background_task,
            "an unregistered tool_use id is a background task, not a subagent"
        );

        // The same flag rides progress / updated / notification, so no
        // later event can quietly re-enter the running-set unflagged.
        let progress = json!({
            "type": "system", "subtype": "task_progress",
            "task_id": "task_bg", "tool_use_id": "toolu_bash",
            "last_tool_name": "Bash"
        });
        let snap =
            only_subagent(&translate_sdk_message_with(&tid(), &progress, &mut demux)).clone();
        assert!(snap.background_task);

        let updated = json!({
            "type": "system", "subtype": "task_updated",
            "task_id": "task_bg", "patch": {"status": "running"}
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &updated, &mut demux)).clone();
        assert!(snap.background_task);

        let note = json!({
            "type": "system", "subtype": "task_notification",
            "task_id": "task_bg", "tool_use_id": "toolu_bash",
            "status": "completed", "summary": "server stopped"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &note, &mut demux)).clone();
        assert!(snap.background_task);
        assert_eq!(snap.status, SubagentStatus::Completed);
    }

    // The counterpart: a real `Agent`/`Task` launch is registered in the
    // demux, so its task events stay unflagged and keep the deliberate
    // deferred-`Review` behavior.
    #[test]
    fn real_agent_launch_task_events_are_not_background_tasks() {
        let mut demux = SubagentDemux::default();
        let launch = translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        assert!(
            !only_subagent(&launch).background_task,
            "the launch snapshot itself is never a background task"
        );
        let started = json!({
            "type": "system", "subtype": "task_started",
            "task_id": "task_1", "tool_use_id": "toolu_root",
            "description": "Exploring the tree"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &started, &mut demux)).clone();
        assert!(!snap.background_task);

        let note = json!({
            "type": "system", "subtype": "task_notification",
            "task_id": "task_1", "tool_use_id": "toolu_root",
            "status": "completed", "summary": "done"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &note, &mut demux)).clone();
        assert!(!snap.background_task);
    }

    #[test]
    fn task_progress_falls_back_to_last_tool_name_without_summary() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let progress = json!({
            "type": "system", "subtype": "task_progress",
            "task_id": "task_1", "tool_use_id": "toolu_root",
            "usage": {"total_tokens": 10, "tool_uses": 1, "duration_ms": 20},
            "last_tool_name": "Grep"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &progress, &mut demux)).clone();
        assert_eq!(snap.activity.as_deref(), Some("Grep"));
    }

    #[test]
    fn foreground_completion_emits_completed_and_suppresses_tool_result() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let done = json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [{
                "type": "tool_result",
                "tool_use_id": "toolu_root",
                "content": "Report",
                "is_error": false
            }]},
            "tool_use_result": {
                "status": "completed",
                "agentId": "agent_xyz",
                "agentType": "Explore",
                "totalToolUseCount": 7,
                "totalDurationMs": 42000,
                "totalTokens": 9000,
                "content": [{"type": "text", "text": "Final report line"}],
                "prompt": "look around"
            }
        });
        let events = translate_sdk_message_with(&tid(), &done, &mut demux);
        // No raw ToolResult item — the card owns completion.
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ProviderRuntimeEvent::ItemCompleted { .. })),
            "raw ToolResult must be suppressed for a subagent completion"
        );
        let snap = only_subagent(&events);
        assert_eq!(snap.subagent_id, "toolu_root");
        assert_eq!(snap.status, SubagentStatus::Completed);
        assert_eq!(snap.provider_ref.as_deref(), Some("agent_xyz"));
        assert_eq!(snap.tool_use_count, Some(7));
        assert_eq!(snap.total_tokens, Some(9000));
        assert_eq!(snap.duration_ms, Some(42000));
        assert_eq!(snap.result_text.as_deref(), Some("Final report line"));
    }

    #[test]
    fn background_async_launched_does_not_complete_until_task_notification() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        // Background launch: tool_result arrives immediately with
        // status async_launched — must NOT mark done, must suppress.
        let launched = json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [{
                "type": "tool_result",
                "tool_use_id": "toolu_root",
                "content": "launched in background",
                "is_error": false
            }]},
            "tool_use_result": {
                "status": "async_launched",
                "agentId": "agent_xyz",
                "description": "bg task",
                "prompt": "p",
                "outputFile": "/tmp/out"
            }
        });
        let events = translate_sdk_message_with(&tid(), &launched, &mut demux);
        assert!(
            events.is_empty(),
            "async_launched must not emit a completion or a ToolResult"
        );

        // Later, task_notification delivers the real completion.
        let note = json!({
            "type": "system", "subtype": "task_notification",
            "task_id": "task_9", "tool_use_id": "toolu_root",
            "status": "completed", "summary": "All done",
            "output_file": "/tmp/out",
            "usage": {"total_tokens": 500, "tool_uses": 2, "duration_ms": 3000}
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &note, &mut demux)).clone();
        assert_eq!(snap.subagent_id, "toolu_root");
        assert_eq!(snap.status, SubagentStatus::Completed);
        assert_eq!(snap.result_text.as_deref(), Some("All done"));
        assert_eq!(snap.total_tokens, Some(500));
        assert_eq!(snap.tool_use_count, Some(2));
    }

    #[test]
    fn task_notification_failed_and_stopped_map_status() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let failed = json!({
            "type": "system", "subtype": "task_notification",
            "task_id": "t", "tool_use_id": "toolu_root",
            "status": "failed", "summary": "boom"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &failed, &mut demux)).clone();
        assert_eq!(snap.status, SubagentStatus::Failed);

        let stopped = json!({
            "type": "system", "subtype": "task_notification",
            "task_id": "t", "tool_use_id": "toolu_root",
            "status": "stopped", "summary": "cancelled"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &stopped, &mut demux)).clone();
        assert_eq!(snap.status, SubagentStatus::Stopped);
    }

    #[test]
    fn synthetic_task_notification_user_message_is_suppressed() {
        let mut demux = SubagentDemux::default();
        let synthetic = json!({
            "type": "user",
            "parent_tool_use_id": null,
            "isSynthetic": true,
            "origin": {"kind": "task-notification"},
            "message": {"content": [{"type": "text", "text": "Task finished"}]}
        });
        let events = translate_sdk_message_with(&tid(), &synthetic, &mut demux);
        assert!(
            events.is_empty(),
            "synthetic task-notification user messages must not render"
        );
    }

    #[test]
    fn nested_grandchild_flattens_into_root_subagent_stream() {
        let mut demux = SubagentDemux::default();
        // Top-level launch.
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        // Inside the child's stream, the child spawns a grandchild Agent.
        let nested_launch = json!({
            "type": "assistant",
            "parent_tool_use_id": "toolu_root",
            "turn_id": "turn-1",
            "message": { "content": [{
                "type": "tool_use", "id": "toolu_child", "name": "Agent",
                "input": {"subagent_type": "Sub"}
            }]}
        });
        let events = translate_sdk_message_with(&tid(), &nested_launch, &mut demux);
        // A nested launch does NOT create a second card — it flattens as
        // an ordinary tool item tagged with the ROOT subagent id.
        assert_eq!(events.len(), 1);
        match &events[0] {
            ProviderRuntimeEvent::ItemCompleted {
                subagent_id, item, ..
            } => {
                assert_eq!(subagent_id.as_deref(), Some("toolu_root"));
                assert!(matches!(item, CompletedItem::ToolUse { .. }));
            }
            other => panic!("expected flattened ItemCompleted, got {other:?}"),
        }
        // The grandchild's OWN messages (parent = toolu_child) flatten
        // into the root's stream too.
        let grandchild_msg = json!({
            "type": "assistant",
            "parent_tool_use_id": "toolu_child",
            "message": { "content": [{"type": "text", "text": "deep work"}]}
        });
        let events = translate_sdk_message_with(&tid(), &grandchild_msg, &mut demux);
        match &events[0] {
            ProviderRuntimeEvent::ItemCompleted { subagent_id, .. } => {
                assert_eq!(subagent_id.as_deref(), Some("toolu_root"));
            }
            other => panic!("expected ItemCompleted, got {other:?}"),
        }
    }

    #[test]
    fn parent_tool_result_for_non_subagent_stays_a_normal_item() {
        // A tool_result whose id is NOT a known subagent launch must
        // render as an ordinary (untagged) ToolResult item.
        let mut demux = SubagentDemux::default();
        let msg = json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [{
                "type": "tool_result",
                "tool_use_id": "tu-bash",
                "content": "stdout",
                "is_error": false
            }]}
        });
        let events = translate_sdk_message_with(&tid(), &msg, &mut demux);
        match &events[0] {
            ProviderRuntimeEvent::ItemCompleted { subagent_id, item, .. } => {
                assert!(subagent_id.is_none());
                assert!(matches!(item, CompletedItem::ToolResult { .. }));
            }
            other => panic!("expected untagged ItemCompleted, got {other:?}"),
        }
    }

    #[test]
    fn task_event_without_resolvable_id_warns_not_drops() {
        // task_started with no tool_use_id and no prior mapping — surface
        // a warning so drift is visible (never silently dropped).
        let mut demux = SubagentDemux::default();
        let started = json!({
            "type": "system", "subtype": "task_started",
            "task_id": "orphan", "description": "no id"
        });
        let events = translate_sdk_message_with(&tid(), &started, &mut demux);
        assert!(matches!(
            &events[0],
            ProviderRuntimeEvent::RuntimeWarning { .. }
        ));
    }

    #[test]
    fn ambient_skip_transcript_task_started_is_dropped() {
        let mut demux = SubagentDemux::default();
        let started = json!({
            "type": "system", "subtype": "task_started",
            "task_id": "amb", "tool_use_id": "toolu_x",
            "description": "housekeeping", "skip_transcript": true
        });
        let events = translate_sdk_message_with(&tid(), &started, &mut demux);
        assert!(events.is_empty(), "skip_transcript tasks must not spawn a card");
    }

    #[test]
    fn top_level_agent_tool_result_without_structured_output_completes() {
        // Defensive: a subagent tool_result lacking `tool_use_result`
        // still completes (honouring the error flag) rather than leaking
        // a raw ToolResult item.
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let done = json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [{
                "type": "tool_result",
                "tool_use_id": "toolu_root",
                "content": "err",
                "is_error": true
            }]}
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &done, &mut demux)).clone();
        assert_eq!(snap.status, SubagentStatus::Failed);
    }

    // =======================================================================
    // Workflow tool mapping
    // =======================================================================

    fn only_workflow(events: &[ProviderRuntimeEvent]) -> &WorkflowSnapshot {
        assert_eq!(events.len(), 1, "expected exactly one event: {events:?}");
        match &events[0] {
            ProviderRuntimeEvent::WorkflowUpdated { workflow, .. } => workflow,
            other => panic!("expected WorkflowUpdated, got {other:?}"),
        }
    }

    fn workflow_launch_msg(tool_use_id: &str, input: serde_json::Value) -> serde_json::Value {
        json!({
            "type": "assistant",
            "parent_tool_use_id": null,
            "turn_id": "turn-1",
            "message": { "content": [{
                "type": "tool_use",
                "id": tool_use_id,
                "name": "Workflow",
                "input": input
            }]}
        })
    }

    const SAMPLE_WORKFLOW_SCRIPT: &str = r#"
export const meta = {
  name: 'Bug Hunt',
  description: 'Find and fix bugs across the repo',
  phases: [
    { title: 'Explore', detail: 'scan the code for suspects' },
    { title: 'Fix', detail: 'apply the fixes' },
  ],
};

async function run() {
  // ... orchestration body ...
}
"#;

    #[test]
    fn workflow_launch_parses_meta_and_emits_running_snapshot_suppressing_tool_use() {
        let mut demux = SubagentDemux::default();
        let msg = workflow_launch_msg(
            "toolu_wf1",
            json!({"script": SAMPLE_WORKFLOW_SCRIPT}),
        );
        let events = translate_sdk_message_with(&tid(), &msg, &mut demux);
        // No generic ToolUse item — the workflow card replaces it.
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ProviderRuntimeEvent::ItemCompleted { .. })),
            "generic ToolUse must be suppressed for a Workflow launch"
        );
        let wf = only_workflow(&events);
        assert_eq!(wf.workflow_id, "toolu_wf1");
        assert_eq!(wf.status, "running");
        assert_eq!(wf.name.as_deref(), Some("Bug Hunt"));
        assert_eq!(
            wf.description.as_deref(),
            Some("Find and fix bugs across the repo")
        );
        assert_eq!(wf.script.as_deref(), Some(SAMPLE_WORKFLOW_SCRIPT));
        let phases = wf.phases.as_ref().expect("phases parsed");
        assert_eq!(phases.len(), 2);
        assert_eq!(phases[0].title, "Explore");
        assert_eq!(phases[0].detail.as_deref(), Some("scan the code for suspects"));
        assert_eq!(phases[1].title, "Fix");
        assert_eq!(phases[1].detail.as_deref(), Some("apply the fixes"));
        // The demux now tracks this workflow as active.
        assert_eq!(demux.active_workflow.as_deref(), Some("toolu_wf1"));
    }

    #[test]
    fn workflow_launch_falls_back_to_input_name_when_meta_missing() {
        let mut demux = SubagentDemux::default();
        let msg = workflow_launch_msg(
            "toolu_wf2",
            json!({"script": "console.log('no meta here')", "name": "Saved Workflow"}),
        );
        let wf = only_workflow(&translate_sdk_message_with(&tid(), &msg, &mut demux)).clone();
        assert_eq!(wf.name.as_deref(), Some("Saved Workflow"));
        assert!(wf.phases.is_none());
        assert!(wf.description.is_none());
    }

    #[test]
    fn workflow_tool_result_completes_workflow_and_suppresses_tool_result() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &workflow_launch_msg("toolu_wf1", json!({"script": SAMPLE_WORKFLOW_SCRIPT})),
            &mut demux,
        );
        let done = json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [{
                "type": "tool_result",
                "tool_use_id": "toolu_wf1",
                "content": "All phases completed successfully.",
                "is_error": false
            }]}
        });
        let events = translate_sdk_message_with(&tid(), &done, &mut demux);
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ProviderRuntimeEvent::ItemCompleted { .. })),
            "raw ToolResult must be suppressed for a workflow completion"
        );
        let wf = only_workflow(&events);
        assert_eq!(wf.workflow_id, "toolu_wf1");
        assert_eq!(wf.status, "completed");
        assert_eq!(
            wf.result_text.as_deref(),
            Some("All phases completed successfully.")
        );
        // The demux clears the active workflow on completion.
        assert!(demux.active_workflow.is_none());
    }

    #[test]
    fn workflow_tool_result_error_marks_failed() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &workflow_launch_msg("toolu_wf1", json!({"script": SAMPLE_WORKFLOW_SCRIPT})),
            &mut demux,
        );
        let failed = json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [{
                "type": "tool_result",
                "tool_use_id": "toolu_wf1",
                "content": "boom",
                "is_error": true
            }]}
        });
        let wf = only_workflow(&translate_sdk_message_with(&tid(), &failed, &mut demux)).clone();
        assert_eq!(wf.status, "failed");
        assert_eq!(wf.result_text.as_deref(), Some("boom"));
    }

    #[test]
    fn workflow_result_text_is_truncated_to_4000_chars() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &workflow_launch_msg("toolu_wf1", json!({"script": SAMPLE_WORKFLOW_SCRIPT})),
            &mut demux,
        );
        let long_text = "x".repeat(5000);
        let done = json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [{
                "type": "tool_result",
                "tool_use_id": "toolu_wf1",
                "content": long_text,
                "is_error": false
            }]}
        });
        let wf = only_workflow(&translate_sdk_message_with(&tid(), &done, &mut demux)).clone();
        let result = wf.result_text.expect("result text present");
        // 4000 chars + the truncation ellipsis marker.
        assert_eq!(result.chars().count(), 4001);
        assert!(result.ends_with('…'));
    }

    #[test]
    fn subagent_task_progress_during_active_workflow_gets_workflow_id_and_phase() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &workflow_launch_msg("toolu_wf1", json!({"script": SAMPLE_WORKFLOW_SCRIPT})),
            &mut demux,
        );
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let progress = json!({
            "type": "system", "subtype": "task_progress",
            "task_id": "task_1", "tool_use_id": "toolu_root",
            "usage": {"total_tokens": 10, "tool_uses": 1, "duration_ms": 20},
            "summary": "scanning [phase:Explore] for bugs"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &progress, &mut demux)).clone();
        assert_eq!(snap.workflow_id.as_deref(), Some("toolu_wf1"));
        assert_eq!(snap.phase.as_deref(), Some("Explore"));
    }

    #[test]
    fn subagent_events_without_active_workflow_have_no_workflow_attribution() {
        // Regression guard: outside a workflow run, subagent snapshots
        // must be byte-identical to pre-workflow behavior (no
        // `workflow_id` / `phase` stamped).
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let progress = json!({
            "type": "system", "subtype": "task_progress",
            "task_id": "task_1", "tool_use_id": "toolu_root",
            "usage": {"total_tokens": 10, "tool_uses": 1, "duration_ms": 20},
            "summary": "scanning phase:Explore for bugs"
        });
        let snap = only_subagent(&translate_sdk_message_with(&tid(), &progress, &mut demux)).clone();
        assert!(snap.workflow_id.is_none());
        assert!(snap.phase.is_none());
    }

    #[test]
    fn workflow_launch_top_level_agent_gets_workflow_id_immediately() {
        // The initial Agent-launch snapshot (before any task_* event)
        // should already carry the active workflow's id.
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &workflow_launch_msg("toolu_wf1", json!({"script": SAMPLE_WORKFLOW_SCRIPT})),
            &mut demux,
        );
        let snap = only_subagent(&translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        ))
        .clone();
        assert_eq!(snap.workflow_id.as_deref(), Some("toolu_wf1"));
    }

    // ── Context-window usage ──
    //
    // The meter's numerator is *live occupancy*: fresh input + both
    // cache tiers + output of the latest report. Cache reads count —
    // they are prompt content the model sees, not free context.

    /// Extract the single `ContextUsageUpdated` snapshot from a batch,
    /// asserting exactly one was emitted.
    fn only_usage(events: &[ProviderRuntimeEvent]) -> ContextUsageSnapshot {
        let mut found = events.iter().filter_map(|e| match e {
            ProviderRuntimeEvent::ContextUsageUpdated { usage, .. } => Some(usage.clone()),
            _ => None,
        });
        let snap = found.next().expect("expected a ContextUsageUpdated");
        assert!(found.next().is_none(), "expected exactly one snapshot");
        snap
    }

    fn usage_snapshots(events: &[ProviderRuntimeEvent]) -> Vec<ContextUsageSnapshot> {
        events
            .iter()
            .filter_map(|e| match e {
                ProviderRuntimeEvent::ContextUsageUpdated { usage, .. } => Some(usage.clone()),
                _ => None,
            })
            .collect()
    }

    fn assistant_with_usage(usage: serde_json::Value) -> serde_json::Value {
        json!({
            "type": "assistant",
            "turn_id": "turn-1",
            "message": {
                "content": [{"type": "text", "text": "hi"}],
                "usage": usage
            }
        })
    }

    fn result_msg(usage: serde_json::Value, model_usage: serde_json::Value) -> serde_json::Value {
        json!({
            "type": "result",
            "subtype": "success",
            "turn_id": "turn-1",
            "duration_ms": 1000,
            "num_turns": 1,
            "usage": usage,
            "modelUsage": model_usage
        })
    }

    #[test]
    fn assistant_usage_sums_all_four_token_classes() {
        let msg = assistant_with_usage(json!({
            "input_tokens": 4,
            "cache_creation_input_tokens": 2715,
            "cache_read_input_tokens": 21144,
            "output_tokens": 679
        }));
        let events = translate_sdk_message(&tid(), &msg);
        let snap = only_usage(&events);
        assert_eq!(snap.used_tokens, 24_542);
        // No window reported yet, and nothing accumulated.
        assert!(snap.max_tokens.is_none());
        assert!(snap.total_processed_tokens.is_none());
        assert_eq!(snap.compacts_automatically, Some(true));
        // The transcript item still lands alongside the snapshot.
        assert!(events
            .iter()
            .any(|e| matches!(e, ProviderRuntimeEvent::ItemCompleted { .. })));
    }

    #[test]
    fn assistant_without_usage_block_emits_no_snapshot() {
        let events = translate_sdk_message(&tid(), &assistant_text("hi"));
        assert!(usage_snapshots(&events).is_empty());
    }

    #[test]
    fn zero_usage_emits_no_snapshot() {
        let msg = assistant_with_usage(json!({"input_tokens": 0, "output_tokens": 0}));
        let events = translate_sdk_message(&tid(), &msg);
        assert!(usage_snapshots(&events).is_empty());
    }

    #[test]
    fn repeated_identical_usage_is_suppressed() {
        let mut demux = SubagentDemux::default();
        let msg = assistant_with_usage(json!({"input_tokens": 100, "output_tokens": 20}));
        let first = translate_sdk_message_with(&tid(), &msg, &mut demux);
        assert_eq!(only_usage(&first).used_tokens, 120);
        let second = translate_sdk_message_with(&tid(), &msg, &mut demux);
        assert!(
            usage_snapshots(&second).is_empty(),
            "an identical repeat snapshot must not re-emit"
        );
    }

    #[test]
    fn subagent_assistant_usage_does_not_feed_the_parent_meter() {
        // Usage hygiene: a subagent burns its OWN context window, so
        // its tokens must never move the parent's meter.
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &launch_msg("Agent", "toolu_root", json!({"subagent_type": "Explore"})),
            &mut demux,
        );
        let inner = json!({
            "type": "assistant",
            "parent_tool_use_id": "toolu_root",
            "turn_id": "turn-1",
            "message": {
                "content": [{"type": "text", "text": "working"}],
                "usage": {"input_tokens": 500_000, "output_tokens": 1000}
            }
        });
        let events = translate_sdk_message_with(&tid(), &inner, &mut demux);
        assert!(
            usage_snapshots(&events).is_empty(),
            "subagent usage must not emit a parent context snapshot"
        );
    }

    #[test]
    fn result_model_usage_supplies_the_context_window() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &assistant_with_usage(json!({"input_tokens": 30_000, "output_tokens": 500})),
            &mut demux,
        );
        let result = result_msg(
            json!({"input_tokens": 30_000, "output_tokens": 500}),
            json!({"claude-opus-4-8": {"contextWindow": 200_000, "inputTokens": 30_000}}),
        );
        let events = translate_sdk_message_with(&tid(), &result, &mut demux);
        let snap = only_usage(&events);
        assert_eq!(snap.max_tokens, Some(200_000));
        // Live occupancy is the assistant reading, not the turn total.
        assert_eq!(snap.used_tokens, 30_500);
        // The turn settles after the meter is already correct.
        assert!(matches!(
            events.last(),
            Some(ProviderRuntimeEvent::TurnCompleted { .. })
        ));
    }

    #[test]
    fn result_takes_the_largest_window_across_models() {
        let mut demux = SubagentDemux::default();
        let result = result_msg(
            json!({"input_tokens": 10, "output_tokens": 5}),
            json!({
                "claude-haiku-4-5": {"contextWindow": 200_000},
                "claude-opus-4-8": {"contextWindow": 1_000_000}
            }),
        );
        let events = translate_sdk_message_with(&tid(), &result, &mut demux);
        assert_eq!(only_usage(&events).max_tokens, Some(1_000_000));
    }

    #[test]
    fn used_is_clamped_to_the_window_while_the_lifetime_total_stays_real() {
        let mut demux = SubagentDemux::default();
        // A reading that overshoots the window (provider drift, or a
        // window that shrank mid-session) must never render >100%.
        translate_sdk_message_with(
            &tid(),
            &assistant_with_usage(json!({"input_tokens": 240_000, "output_tokens": 10_000})),
            &mut demux,
        );
        let result = result_msg(
            json!({"input_tokens": 240_000, "output_tokens": 10_000, "total_tokens": 250_000}),
            json!({"claude-opus-4-8": {"contextWindow": 200_000}}),
        );
        let events = translate_sdk_message_with(&tid(), &result, &mut demux);
        let snap = only_usage(&events);
        assert_eq!(snap.used_tokens, 200_000, "clamped to the window");
        assert_eq!(
            snap.total_processed_tokens,
            Some(250_000),
            "the lifetime figure keeps the real number"
        );
    }

    #[test]
    fn lifetime_total_accumulates_once_per_turn_and_only_when_above_used() {
        let mut demux = SubagentDemux::default();
        let usage = json!({"input_tokens": 1_000, "output_tokens": 200});
        // Turn 1: the assistant reading is the whole story. At the
        // result the lifetime total merely equals the live occupancy,
        // so it is omitted — leaving a snapshot identical to the one
        // already emitted, which the no-op suppression drops entirely.
        let opening =
            translate_sdk_message_with(&tid(), &assistant_with_usage(usage.clone()), &mut demux);
        let opening = only_usage(&opening);
        assert_eq!(opening.used_tokens, 1_200);
        assert!(opening.total_processed_tokens.is_none());
        let first = translate_sdk_message_with(
            &tid(),
            &result_msg(usage.clone(), json!({})),
            &mut demux,
        );
        assert!(
            usage_snapshots(&first).is_empty(),
            "a result that changes nothing must not re-emit"
        );
        // Turn 2: the same live occupancy repeats (still suppressed),
        // but the second turn's tokens push the lifetime figure past
        // it — so the result snapshot now carries a real total.
        let repeat =
            translate_sdk_message_with(&tid(), &assistant_with_usage(usage.clone()), &mut demux);
        assert!(usage_snapshots(&repeat).is_empty());
        let second =
            translate_sdk_message_with(&tid(), &result_msg(usage, json!({})), &mut demux);
        assert_eq!(
            only_usage(&second).total_processed_tokens,
            Some(2_400),
            "each turn contributes exactly once"
        );
    }

    #[test]
    fn result_explicit_total_wins_over_the_summed_breakdown() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &assistant_with_usage(json!({"input_tokens": 100, "output_tokens": 10})),
            &mut demux,
        );
        // The breakdown sums to 110 but the provider states 9_000.
        let result = result_msg(
            json!({"input_tokens": 100, "output_tokens": 10, "total_tokens": 9_000}),
            json!({}),
        );
        let events = translate_sdk_message_with(&tid(), &result, &mut demux);
        assert_eq!(only_usage(&events).total_processed_tokens, Some(9_000));
    }

    #[test]
    fn result_without_a_prior_assistant_reading_falls_back_to_the_turn_figure() {
        let mut demux = SubagentDemux::default();
        let events = translate_sdk_message_with(
            &tid(),
            &result_msg(json!({"input_tokens": 800, "output_tokens": 200}), json!({})),
            &mut demux,
        );
        assert_eq!(only_usage(&events).used_tokens, 1_000);
    }

    #[test]
    fn result_without_usage_still_delivers_a_window_learned_from_model_usage() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &assistant_with_usage(json!({"input_tokens": 5_000, "output_tokens": 100})),
            &mut demux,
        );
        // No `usage` block, but `modelUsage` states the window — the
        // meter must still learn its denominator.
        let result = json!({
            "type": "result",
            "subtype": "success",
            "turn_id": "turn-1",
            "duration_ms": 10,
            "num_turns": 1,
            "modelUsage": {"claude-opus-4-8": {"contextWindow": 200_000}}
        });
        let events = translate_sdk_message_with(&tid(), &result, &mut demux);
        let snap = only_usage(&events);
        assert_eq!(snap.max_tokens, Some(200_000));
        assert_eq!(snap.used_tokens, 5_100);
    }

    #[test]
    fn compact_boundary_drops_used_and_records_the_pre_compaction_mark() {
        let mut demux = SubagentDemux::default();
        translate_sdk_message_with(
            &tid(),
            &assistant_with_usage(json!({"input_tokens": 150_000, "output_tokens": 5_000})),
            &mut demux,
        );
        translate_sdk_message_with(
            &tid(),
            &result_msg(
                json!({"input_tokens": 150_000, "output_tokens": 5_000, "total_tokens": 400_000}),
                json!({"claude-opus-4-8": {"contextWindow": 200_000}}),
            ),
            &mut demux,
        );
        let boundary = json!({
            "type": "system",
            "subtype": "compact_boundary",
            "compact_metadata": {"pre_tokens": 155_000, "post_tokens": 30_000, "trigger": "auto"}
        });
        let events = translate_sdk_message_with(&tid(), &boundary, &mut demux);
        let snap = only_usage(&events);
        assert_eq!(snap.used_tokens, 30_000, "post-compaction occupancy");
        assert_eq!(
            snap.last_used_tokens,
            Some(155_000),
            "pre-compaction high-water mark is preserved"
        );
        assert_eq!(
            snap.total_processed_tokens,
            Some(400_000),
            "the lifetime total carries forward across the compaction"
        );
        assert_eq!(snap.max_tokens, Some(200_000), "the window stays known");
        // The raw system event is still surfaced for existing consumers.
        assert!(events
            .iter()
            .any(|e| matches!(e, ProviderRuntimeEvent::RuntimeWarning { .. })));
    }

    #[test]
    fn compact_boundary_without_post_tokens_emits_no_snapshot() {
        // An unknown post-compaction occupancy is worse than none — the
        // previous (stale but real) reading stands.
        let mut demux = SubagentDemux::default();
        let boundary = json!({
            "type": "system",
            "subtype": "compact_boundary",
            "compact_metadata": {"pre_tokens": 155_000}
        });
        let events = translate_sdk_message_with(&tid(), &boundary, &mut demux);
        assert!(usage_snapshots(&events).is_empty());
        assert!(events
            .iter()
            .any(|e| matches!(e, ProviderRuntimeEvent::RuntimeWarning { .. })));
    }

    #[test]
    fn compact_boundary_accepts_camel_case_metadata() {
        // Wire-drift tolerance: both casings decode.
        let mut demux = SubagentDemux::default();
        let boundary = json!({
            "type": "system",
            "subtype": "compact_boundary",
            "compact_metadata": {"preTokens": 90_000, "postTokens": 12_000}
        });
        let events = translate_sdk_message_with(&tid(), &boundary, &mut demux);
        let snap = only_usage(&events);
        assert_eq!(snap.used_tokens, 12_000);
        assert_eq!(snap.last_used_tokens, Some(90_000));
    }

    #[test]
    fn todo_write_emits_complete_tasks_snapshot() {
        let message = json!({
            "type": "assistant",
            "message": {"id": "turn-1", "content": [{
                "type": "tool_use",
                "id": "todo-1",
                "name": "TodoWrite",
                "input": {"todos": [
                    {"content": "Research", "status": "completed"},
                    {"content": "Implement", "status": "in_progress", "activeForm": "Implementing"}
                ]}
            }]}
        });
        let events = translate_sdk_message(&tid(), &message);
        let tasks = events.iter().find_map(|event| match event {
            ProviderRuntimeEvent::TasksUpdated { tasks, .. } => Some(tasks),
            _ => None,
        }).expect("tasks snapshot");
        assert_eq!(tasks.tasks.len(), 2);
        assert_eq!(tasks.tasks[1].status, TaskStatus::InProgress);
        assert_eq!(tasks.tasks[1].detail.as_deref(), Some("Implementing"));
    }

    #[test]
    fn modern_task_create_result_updates_snapshot() {
        let mut state = SubagentDemux::default();
        let use_message = json!({
            "type": "assistant",
            "message": {"id": "turn-1", "content": [{
                "type": "tool_use", "id": "create-1", "name": "TaskCreate",
                "input": {"subject": "Test the panel", "activeForm": "Testing"}
            }]}
        });
        translate_sdk_message_with(&tid(), &use_message, &mut state);
        let result_message = json!({
            "type": "user",
            "message": {"id": "turn-1", "content": [{
                "type": "tool_result", "tool_use_id": "create-1", "content": "created"
            }]},
            "tool_use_result": {"task": {"id": "42", "subject": "Test the panel", "status": "pending"}}
        });
        let events = translate_sdk_message_with(&tid(), &result_message, &mut state);
        let tasks = events.iter().find_map(|event| match event {
            ProviderRuntimeEvent::TasksUpdated { tasks, .. } => Some(tasks),
            _ => None,
        }).expect("tasks snapshot");
        assert_eq!(tasks.tasks[0].task_id, "42");
        assert_eq!(tasks.tasks[0].title, "Test the panel");
    }
}

// ── usage ledger ──

#[cfg(test)]
mod usage_ledger_tests {
    use super::*;
    use serde_json::json;

    fn tid() -> ThreadId {
        ThreadId("thread-1".into())
    }

    /// One assistant SDK message as the sidecar forwards it.
    fn assistant(
        id: &str,
        model: &str,
        usage: serde_json::Value,
        parent_tool_use_id: Option<&str>,
    ) -> serde_json::Value {
        json!({
            "type": "assistant",
            "parent_tool_use_id": parent_tool_use_id,
            "message": {
                "id": id,
                "model": model,
                "usage": usage,
                "content": [{"type": "text", "text": "hi"}],
            }
        })
    }

    fn usage(input: u64, output: u64, cache_read: u64, cache_write: u64) -> serde_json::Value {
        json!({
            "input_tokens": input,
            "output_tokens": output,
            "cache_read_input_tokens": cache_read,
            "cache_creation_input_tokens": cache_write,
        })
    }

    fn rows(
        events: &[ProviderRuntimeEvent],
    ) -> Vec<(u64, u64, u64, u64, bool, Option<String>)> {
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
                    ..
                } => Some((
                    *input_tokens,
                    *output_tokens,
                    *cache_read_tokens,
                    *cache_write_tokens,
                    *subagent,
                    model.clone(),
                )),
                _ => None,
            })
            .collect()
    }

    /// Anthropic's usage block is already disjoint, so the four fields
    /// map straight across — this pins the field NAMES, which is the
    /// part that silently breaks.
    #[test]
    fn usage_block_maps_onto_the_four_disjoint_fields() {
        let mut demux = SubagentDemux::default();
        let events = translate_sdk_message_with(
            &tid(),
            &assistant("msg_1", "claude-opus-4-5", usage(100, 20, 3_000, 500), None),
            &mut demux,
        );
        let r = rows(&events);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].0, 100, "input_tokens");
        assert_eq!(r[0].1, 20, "output_tokens");
        assert_eq!(r[0].2, 3_000, "cache_read_input_tokens");
        assert_eq!(r[0].3, 500, "cache_creation_input_tokens");
        assert_eq!(r[0].5.as_deref(), Some("claude-opus-4-5"));
    }

    /// `cache_write_ttl` names the tier of this increment's cache writes:
    /// 1h wins when any 1-hour write happened, 5m for plain writes, none
    /// without writes. It is carried for plugins (`host.chat.onEvent`) and
    /// never changes the four token fields.
    #[test]
    fn usage_recorded_carries_the_cache_write_ttl() {
        let ttl = |usage: serde_json::Value| {
            let mut demux = SubagentDemux::default();
            let events = translate_sdk_message_with(
                &tid(),
                &assistant("msg_ttl", "claude-opus-4-5", usage, None),
                &mut demux,
            );
            events
                .iter()
                .find_map(|e| match e {
                    ProviderRuntimeEvent::UsageRecorded { cache_write_ttl, .. } => Some(*cache_write_ttl),
                    _ => None,
                })
                .expect("a usage row")
        };
        let mut one_hour = usage(10, 1, 0, 0);
        one_hour["cache_creation"] =
            json!({ "ephemeral_1h_input_tokens": 300, "ephemeral_5m_input_tokens": 0 });
        assert_eq!(ttl(one_hour), Some(CacheWriteTtl::OneHour));
        let mut five_min = usage(10, 1, 0, 0);
        five_min["cache_creation"] =
            json!({ "ephemeral_1h_input_tokens": 0, "ephemeral_5m_input_tokens": 200 });
        assert_eq!(ttl(five_min), Some(CacheWriteTtl::FiveMinutes));
        assert_eq!(ttl(usage(10, 1, 0, 50)), Some(CacheWriteTtl::FiveMinutes));
        assert_eq!(ttl(usage(10, 1, 400, 0)), None);

        // Wire form plugins see.
        let event = ProviderRuntimeEvent::UsageRecorded {
            thread_id: tid(),
            provider: crate::agent_provider::ProviderKind::Claude,
            model: None,
            subagent: true,
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_write_tokens: 1,
            reasoning_tokens: 0,
            cost_usd: None,
            cost_source: None,
            cache_write_ttl: Some(CacheWriteTtl::OneHour),
        };
        let v = serde_json::to_value(&event).unwrap();
        assert_eq!(v["type"], "usage_recorded");
        assert_eq!(v["cache_write_ttl"], "1h");
        assert_eq!(v["subagent"], true);
    }

    /// THE dedup invariant this design rests on.
    ///
    /// The CLI emits one `assistant` message per committed content-block
    /// group, all repeating the same `message.id` and the same
    /// **cumulative** usage. Recording the raw block per message would
    /// bill this turn twice; recording the delta bills it once.
    #[test]
    fn repeated_message_id_carrying_cumulative_usage_bills_once() {
        let mut demux = SubagentDemux::default();
        let first = translate_sdk_message_with(
            &tid(),
            &assistant("msg_same", "claude-opus-4-5", usage(100, 10, 0, 0), None),
            &mut demux,
        );
        assert_eq!(rows(&first)[0].0, 100);
        assert_eq!(rows(&first)[0].1, 10);

        // Same id, usage grown to include the second content block.
        let second = translate_sdk_message_with(
            &tid(),
            &assistant("msg_same", "claude-opus-4-5", usage(100, 45, 0, 0), None),
            &mut demux,
        );
        let r = rows(&second);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].0, 0, "input must not be re-billed");
        assert_eq!(r[0].1, 35, "only the output growth is new");
    }

    /// An exact repeat (no growth) is not work.
    #[test]
    fn identical_repeat_records_nothing() {
        let mut demux = SubagentDemux::default();
        let msg = assistant("msg_same", "claude-opus-4-5", usage(100, 10, 0, 0), None);
        assert_eq!(rows(&translate_sdk_message_with(&tid(), &msg, &mut demux)).len(), 1);
        assert_eq!(rows(&translate_sdk_message_with(&tid(), &msg, &mut demux)).len(), 0);
    }

    /// Different ids are different turns and must each bill in full.
    #[test]
    fn distinct_message_ids_each_bill_in_full() {
        let mut demux = SubagentDemux::default();
        let a = translate_sdk_message_with(
            &tid(),
            &assistant("msg_a", "claude-opus-4-5", usage(100, 10, 0, 0), None),
            &mut demux,
        );
        let b = translate_sdk_message_with(
            &tid(),
            &assistant("msg_b", "claude-opus-4-5", usage(80, 20, 0, 0), None),
            &mut demux,
        );
        assert_eq!(rows(&a)[0].0, 100);
        assert_eq!(rows(&b)[0].0, 80);
    }

    /// The context meter drops subagent messages; the ledger records
    /// them with the flag set. Both behaviours asserted together
    /// because the whole point is that they diverge.
    #[test]
    fn subagent_messages_are_recorded_flagged_but_move_no_meter() {
        let mut demux = SubagentDemux::default();
        let events = translate_sdk_message_with(
            &tid(),
            &assistant(
                "msg_child",
                "claude-haiku-4-5",
                usage(50, 5, 0, 0),
                Some("toolu_parent"),
            ),
            &mut demux,
        );
        let r = rows(&events);
        assert_eq!(r.len(), 1);
        assert!(r[0].4, "subagent flag must be set");
        assert_eq!(r[0].5.as_deref(), Some("claude-haiku-4-5"));
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ProviderRuntimeEvent::ContextUsageUpdated { .. })),
            "subagent usage must not move the composer meter"
        );
    }

    /// A parent message still drives the meter — the ledger addition
    /// must not have disturbed the existing hygiene path.
    #[test]
    fn parent_messages_still_drive_the_context_meter() {
        let mut demux = SubagentDemux::default();
        let events = translate_sdk_message_with(
            &tid(),
            &assistant("msg_p", "claude-opus-4-5", usage(100, 10, 0, 0), None),
            &mut demux,
        );
        assert!(events
            .iter()
            .any(|e| matches!(e, ProviderRuntimeEvent::ContextUsageUpdated { .. })));
    }

    #[test]
    fn zero_usage_records_nothing() {
        let mut demux = SubagentDemux::default();
        let events = translate_sdk_message_with(
            &tid(),
            &assistant("msg_z", "claude-opus-4-5", usage(0, 0, 0, 0), None),
            &mut demux,
        );
        assert!(rows(&events).is_empty());
    }

    /// Reconciliation check against the turn-end `result` message.
    ///
    /// Per-message recording is the source of truth, so this asserts the
    /// two agree rather than adding a second recording path (which would
    /// double-count). `modelUsage` is keyed by model id and carries the
    /// same four counters.
    #[test]
    fn per_message_totals_reconcile_with_result_model_usage() {
        let mut demux = SubagentDemux::default();
        let mut recorded = (0u64, 0u64, 0u64, 0u64);
        for (id, u) in [
            ("msg_a", usage(1_000, 200, 5_000, 800)),
            // Same message growing — must contribute only the growth.
            ("msg_a", usage(1_000, 500, 5_000, 800)),
            ("msg_b", usage(300, 100, 2_000, 0)),
        ] {
            let events = translate_sdk_message_with(
                &tid(),
                &assistant(id, "claude-opus-4-5", u, None),
                &mut demux,
            );
            for r in rows(&events) {
                recorded.0 += r.0;
                recorded.1 += r.1;
                recorded.2 += r.2;
                recorded.3 += r.3;
            }
        }
        // What the turn-end result would report for this model.
        let model_usage = json!({
            "claude-opus-4-5": {
                "inputTokens": 1_300,
                "outputTokens": 600,
                "cacheReadInputTokens": 7_000,
                "cacheCreationInputTokens": 800,
                "contextWindow": 200_000,
            }
        });
        let entry = &model_usage["claude-opus-4-5"];
        assert_eq!(recorded.0, entry["inputTokens"].as_u64().unwrap());
        assert_eq!(recorded.1, entry["outputTokens"].as_u64().unwrap());
        assert_eq!(recorded.2, entry["cacheReadInputTokens"].as_u64().unwrap());
        assert_eq!(recorded.3, entry["cacheCreationInputTokens"].as_u64().unwrap());
    }
}
