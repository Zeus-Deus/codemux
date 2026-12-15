use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::agent_provider::ApprovalDecision;

/// Substrings that identify a "thread not known" error from a failed
/// `thread/resume` JSON-RPC call, triggering an automatic fallback to
/// `thread/start`.
///
/// Matching is case-insensitive against whatever error message the RPC call
/// surfaces. `no rollout found` is pinned from a real desktop-restart failure;
/// the remaining phrases cover older/provider-equivalent wording.
///
/// An incomplete list is safe: a resume error that does not match falls
/// through to a plain [`ProviderError::RpcError`](crate::agent_provider::ProviderError::RpcError)
/// instead of being auto-recovered. The session ends up broken, but
/// nothing misbehaves silently.
///
pub const RECOVERABLE_THREAD_RESUME_ERROR_SNIPPETS: &[&str] = &[
    "no rollout found",
    "thread not found",
    "missing thread",
    "unknown thread",
    "no such thread",
    "thread does not exist",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    pub client_info: ClientInfo,
    pub capabilities: Capabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientInfo {
    pub name: String,
    pub title: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub experimental_api: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadStartParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collaboration_mode: Option<String>,
    /// Approval policy — one of `"untrusted" | "on-request" | "never"`.
    /// Paired with `sandbox` via the Codex runtime-mode table.
    #[serde(skip_serializing_if = "Option::is_none", rename = "approvalPolicy")]
    pub approval_policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dynamic_tools: Option<Vec<DynamicToolSpec>>,
    pub experimental_raw_events: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DynamicToolSpec {
    Function {
        name: String,
        description: String,
        #[serde(rename = "inputSchema")]
        input_schema: Value,
        #[serde(rename = "deferLoading", skip_serializing_if = "Option::is_none")]
        defer_loading: Option<bool>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicToolCallParams {
    pub thread_id: String,
    pub turn_id: String,
    pub call_id: String,
    pub namespace: Option<String>,
    pub tool: String,
    pub arguments: Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResumeParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collaboration_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "approvalPolicy")]
    pub approval_policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    pub experimental_raw_events: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ThreadStartResponse {
    Nested {
        thread: ThreadInfo,
        #[serde(default)]
        model: Option<String>,
        /// The thread's effective collaboration mode: on `thread/resume`, the
        /// mode its last turn ran in. Absent from older servers.
        #[serde(default, rename = "collaborationMode")]
        collaboration_mode: Option<ReportedCollaborationMode>,
        #[serde(default, rename = "approvalPolicy")]
        approval_policy: Option<Value>,
        #[serde(default)]
        sandbox: Option<Value>,
    },
    Flat {
        #[serde(rename = "threadId")]
        thread_id: String,
    },
}

impl ThreadStartResponse {
    pub fn thread_id(&self) -> &str {
        match self {
            Self::Nested { thread, .. } => &thread.id,
            Self::Flat { thread_id } => thread_id,
        }
    }

    pub fn model(&self) -> Option<&str> {
        match self {
            Self::Nested { model, .. } => model.as_deref(),
            Self::Flat { .. } => None,
        }
    }

    pub fn turn_policy(&self) -> Option<(Value, Value)> {
        match self {
            Self::Nested { sandbox: Some(sandbox), approval_policy: Some(approval), .. }
                if sandbox["type"].is_string() && (approval.is_string() || approval.is_object()) =>
            {
                Some((approval.clone(), sandbox.clone()))
            }
            _ => None,
        }
    }

    /// Whether the thread's last turn ran in Codex's `plan` collaboration
    /// mode, as reported when it is resumed. `None` when the server does not
    /// say (fresh threads, and older servers).
    pub fn plan_mode(&self) -> Option<bool> {
        match self {
            Self::Nested { collaboration_mode: Some(mode), .. } => Some(mode.mode == "plan"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReportedCollaborationMode {
    pub mode: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ThreadInfo {
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartParams {
    pub thread_id: String,
    pub input: Vec<TurnInputItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_tier_for_turn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collaboration_mode: Option<CollaborationMode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollaborationMode {
    pub mode: String,
    pub settings: CollaborationModeSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollaborationModeSettings {
    pub model: String,
    pub reasoning_effort: Option<String>,
    pub developer_instructions: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TurnInputItem {
    Text {
        text: String,
        text_elements: Vec<Value>,
    },
    Image {
        url: String,
    },
    Skill { name: String, path: String },
}

#[derive(Debug, Clone, Deserialize)]
pub struct TurnStartResponse {
    pub turn: TurnInfo,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TurnInfo {
    #[serde(deserialize_with = "nonempty_turn_id")]
    pub id: String,
}

fn nonempty_turn_id<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let id = String::deserialize(deserializer)?;
    if id.is_empty() {
        return Err(serde::de::Error::custom(
            "native turn acknowledgement has an empty identifier",
        ));
    }
    Ok(id)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInterruptParams {
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRollbackParams {
    pub thread_id: String,
    pub num_turns: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountReadResponse {
    #[serde(default)]
    pub account: Option<AccountInfo>,
    /// Whether the active model provider needs OpenAI credentials. This is
    /// not itself an authentication-status bit: it remains `true` after a
    /// successful ChatGPT or API-key login.
    #[serde(default)]
    pub requires_openai_auth: bool,
}

impl AccountReadResponse {
    /// Whether Codex cannot serve the active provider until the user logs in.
    ///
    /// The app-server contract deliberately represents three useful states:
    ///
    /// * account present + OpenAI auth required: logged in to ChatGPT/API key;
    /// * no account + OpenAI auth required: login is missing;
    /// * no account + OpenAI auth not required: local/custom provider usable.
    pub fn needs_login(&self) -> bool {
        self.requires_openai_auth && self.account.is_none()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    #[serde(default, rename = "type")]
    pub account_type: Option<String>,
    #[serde(default)]
    pub plan_type: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindow {
    #[serde(default)]
    pub used_percent: f64,
    #[serde(default)]
    pub window_duration_mins: Option<f64>,
    #[serde(default)]
    pub resets_at: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitSnapshot {
    #[serde(default)]
    pub limit_name: Option<String>,
    #[serde(default)]
    pub primary: Option<RateLimitWindow>,
    #[serde(default)]
    pub secondary: Option<RateLimitWindow>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRateLimitsUpdatedParams {
    #[serde(default)]
    pub rate_limits: RateLimitSnapshot,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAccountRateLimitsResponse {
    #[serde(default)]
    pub rate_limits: RateLimitSnapshot,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelListResponse {
    pub data: Vec<ModelEntry>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    pub id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub default_reasoning_effort: String,
    #[serde(default)]
    pub supported_reasoning_efforts: Vec<ReasoningEffortOption>,
    #[serde(default)]
    pub input_modalities: Vec<String>,
    #[serde(default)]
    pub additional_speed_tiers: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_service_tiers")]
    pub service_tiers: Vec<ModelServiceTier>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelServiceTier {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
}

fn deserialize_service_tiers<'de, D>(deserializer: D) -> Result<Vec<ModelServiceTier>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let Value::Array(entries) = Value::deserialize(deserializer)? else {
        return Ok(vec![]);
    };
    Ok(entries
        .into_iter()
        .filter_map(|value| serde_json::from_value::<ModelServiceTier>(value).ok())
        .filter(|tier| !tier.id.is_empty() && !tier.name.is_empty())
        .collect())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningEffortOption {
    /// Effort level identifier — one of `"none" | "minimal" | "low" |
    /// "medium" | "high" | "xhigh" | "max" | "ultra"`. Kept as a plain
    /// string so a level added upstream still round-trips instead of
    /// failing the whole `model/list` decode.
    pub reasoning_effort: String,
    #[serde(default)]
    pub description: String,
}

/// A server-pushed notification. Dispatched on the JSON-RPC `method`
/// string.
///
/// Variants carry the decoded `params` payload. Anything with a method we
/// do not recognise lands in [`NotificationMessage::Unknown`] with the raw
/// JSON preserved so the adapter can emit a
/// [`ProviderRuntimeEvent::RuntimeWarning`](crate::agent_provider::ProviderRuntimeEvent::RuntimeWarning).
#[derive(Debug, Clone)]
pub enum NotificationMessage {
    ThreadStarted(ThreadStartedParams),
    TurnStarted(TurnStartedParams),
    TurnCompleted(TurnCompletedParams),
    ThreadTokenUsageUpdated(ThreadTokenUsageUpdatedParams),
    Error(ErrorParams),
    AgentMessageDelta(DeltaParams),
    ReasoningTextDelta(ReasoningTextDeltaParams),
    ReasoningSummaryTextDelta(ReasoningSummaryTextDeltaParams),
    ReasoningSummaryPartAdded(ReasoningSummaryPartAddedParams),
    CommandExecutionOutputDelta(DeltaParams),
    TerminalInteraction(TerminalInteractionParams),
    FileChangeOutputDelta(DeltaParams),
    FileChangePatchUpdated(FileChangePatchUpdatedParams),
    McpToolCallProgress(McpToolCallProgressParams),
    PlanDelta(DeltaParams),
    TurnPlanUpdated(TurnPlanUpdatedParams),
    AccountRateLimitsUpdated(AccountRateLimitsUpdatedParams),
    ItemStarted(ItemEnvelope),
    ItemCompleted(ItemEnvelope),
    Unknown {
        method: String,
        params: Value,
    },
}

impl NotificationMessage {
    pub fn from_raw(method: &str, params: Value) -> Self {
        macro_rules! decode {
            ($variant:ident) => {{
                match serde_json::from_value(params.clone()) {
                    Ok(p) => Self::$variant(p),
                    Err(_) => Self::Unknown {
                        method: method.to_string(),
                        params,
                    },
                }
            }};
        }

        match method {
            "thread/started" => decode!(ThreadStarted),
            "turn/started" => decode!(TurnStarted),
            "turn/completed" => decode!(TurnCompleted),
            "thread/tokenUsage/updated" => decode!(ThreadTokenUsageUpdated),
            "error" => decode!(Error),
            "item/agentMessage/delta" => decode!(AgentMessageDelta),
            "item/reasoning/textDelta" => decode!(ReasoningTextDelta),
            "item/reasoning/summaryTextDelta" => decode!(ReasoningSummaryTextDelta),
            "item/reasoning/summaryPartAdded" => decode!(ReasoningSummaryPartAdded),
            "item/commandExecution/outputDelta" => decode!(CommandExecutionOutputDelta),
            "item/commandExecution/terminalInteraction" => decode!(TerminalInteraction),
            "item/fileChange/outputDelta" => decode!(FileChangeOutputDelta),
            "item/fileChange/patchUpdated" => decode!(FileChangePatchUpdated),
            "item/mcpToolCall/progress" => decode!(McpToolCallProgress),
            "item/plan/delta" => decode!(PlanDelta),
            "turn/plan/updated" => decode!(TurnPlanUpdated),
            "account/rateLimits/updated" => decode!(AccountRateLimitsUpdated),
            "item/started" => decode!(ItemStarted),
            "item/completed" => decode!(ItemCompleted),
            _ => Self::Unknown {
                method: method.to_string(),
                params,
            },
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPlanUpdatedParams {
    pub thread_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub explanation: Option<String>,
    #[serde(default)]
    pub plan: Vec<TurnPlanStep>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TurnPlanStep {
    #[serde(default)]
    pub step: String,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Clone)]
pub struct ThreadStartedParams {
    pub thread_id: String,
    pub parent_thread_id: Option<String>,
    pub agent_nickname: Option<String>,
    pub agent_role: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ThreadStartedWire {
    Nested { thread: ThreadStartedThread },
    Flat {
        #[serde(rename = "threadId")]
        thread_id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadStartedThread {
    id: String,
    #[serde(default)]
    parent_thread_id: Option<String>,
    #[serde(default)]
    agent_nickname: Option<String>,
    #[serde(default)]
    agent_role: Option<String>,
}

impl<'de> Deserialize<'de> for ThreadStartedParams {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        Ok(match ThreadStartedWire::deserialize(deserializer)? {
            ThreadStartedWire::Nested { thread } => Self {
                thread_id: thread.id,
                parent_thread_id: thread.parent_thread_id,
                agent_nickname: thread.agent_nickname,
                agent_role: thread.agent_role,
            },
            ThreadStartedWire::Flat { thread_id } => Self {
                thread_id,
                parent_thread_id: None,
                agent_nickname: None,
                agent_role: None,
            },
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnObj {
    id: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    error: Option<TurnErrorObj>,
    #[serde(default)]
    duration_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnErrorObj {
    message: String,
    #[serde(default)]
    codex_error_info: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTokenUsageUpdatedParams {
    pub thread_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    pub token_usage: ThreadTokenUsage,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTokenUsage {
    #[serde(default)]
    pub last: TokenUsageBreakdown,
    #[serde(default)]
    pub total: TokenUsageBreakdown,
    #[serde(default)]
    pub model_context_window: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageBreakdown {
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub cached_input_tokens: u64,
    #[serde(default)]
    pub cache_write_input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub reasoning_output_tokens: u64,
}

impl TokenUsageBreakdown {
    pub fn tokens(&self) -> u64 {
        if self.total_tokens > 0 {
            return self.total_tokens;
        }
        self.input_tokens.saturating_add(self.output_tokens)
    }
}

#[derive(Debug, Clone)]
pub struct TurnStartedParams {
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TurnStartedWire {
    Nested {
        #[serde(rename = "threadId")]
        thread_id: String,
        turn: TurnObj,
    },
    Flat {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
    },
}

impl<'de> Deserialize<'de> for TurnStartedParams {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        Ok(match TurnStartedWire::deserialize(deserializer)? {
            TurnStartedWire::Nested { thread_id, turn } => Self {
                thread_id,
                turn_id: turn.id,
            },
            TurnStartedWire::Flat {
                thread_id,
                turn_id,
            } => Self { thread_id, turn_id },
        })
    }
}

#[derive(Debug, Clone)]
pub struct TurnCompletedParams {
    pub thread_id: String,
    pub turn_id: String,
    pub status: String,
    pub error: Option<String>,
    pub duration_ms: Option<u64>,
    pub error_info: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TurnCompletedWire {
    Nested {
        #[serde(rename = "threadId")]
        thread_id: String,
        turn: TurnObj,
    },
    Flat {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
        status: String,
        #[serde(default)]
        error: Option<String>,
    },
}

impl<'de> Deserialize<'de> for TurnCompletedParams {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        Ok(match TurnCompletedWire::deserialize(deserializer)? {
            TurnCompletedWire::Nested { thread_id, turn } => {
                let (error, error_info) = match turn.error {
                    Some(e) => (Some(e.message), e.codex_error_info),
                    None => (None, None),
                };
                Self {
                    thread_id,
                    turn_id: turn.id,
                    status: turn.status.unwrap_or_default(),
                    error,
                    duration_ms: turn.duration_ms,
                    error_info,
                }
            }
            TurnCompletedWire::Flat {
                thread_id,
                turn_id,
                status,
                error,
            } => Self {
                thread_id,
                turn_id,
                status,
                error,
                duration_ms: None,
                error_info: None,
            },
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabAgentToolCallItem {
    pub id: String,
    pub tool: String,
    pub status: String,
    #[serde(default)]
    pub sender_thread_id: Option<String>,
    #[serde(default)]
    pub receiver_thread_ids: Vec<String>,
    #[serde(default)]
    pub agents_states: std::collections::BTreeMap<String, CollabAgentStateObj>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabAgentStateObj {
    pub status: String,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubAgentActivityItem {
    pub id: String,
    pub agent_thread_id: String,
    #[serde(default)]
    pub agent_path: Option<String>,
    pub kind: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorParams {
    pub message: String,
    #[serde(default)]
    pub will_retry: bool,
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaParams {
    pub delta: String,
    pub item_id: String,
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningTextDeltaParams {
    pub delta: String,
    pub content_index: i64,
    pub item_id: String,
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningSummaryTextDeltaParams {
    pub delta: String,
    pub summary_index: i64,
    pub item_id: String,
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningSummaryPartAddedParams {
    pub item_id: String,
    pub summary_index: i64,
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInteractionParams {
    pub item_id: String,
    pub process_id: String,
    pub stdin: String,
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangePatchUpdatedParams {
    pub changes: Value,
    pub item_id: String,
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolCallProgressParams {
    pub item_id: String,
    pub message: String,
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemEnvelope {
    pub item: Value,
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone)]
pub enum ServerRequestMessage {
    CommandExecutionApproval(Value),
    FileChangeApproval(Value),
    FileReadApproval(Value),
    UserInputRequest(Value),
    PermissionsApproval(Value),
    ToolCall(Value),
    Unknown {
        method: String,
        params: Value,
    },
}

impl ServerRequestMessage {
    pub fn from_raw(method: &str, params: Value) -> Self {
        match method {
            "item/commandExecution/requestApproval" => Self::CommandExecutionApproval(params),
            "item/fileChange/requestApproval" => Self::FileChangeApproval(params),
            "item/fileRead/requestApproval" => Self::FileReadApproval(params),
            "item/tool/requestUserInput" => Self::UserInputRequest(params),
            "item/permissions/requestApproval" => Self::PermissionsApproval(params),
            "item/tool/call" => Self::ToolCall(params),
            _ => Self::Unknown {
                method: method.to_string(),
                params,
            },
        }
    }

    pub fn request_kind(&self) -> &str {
        match self {
            Self::CommandExecutionApproval(_) => "command",
            Self::FileChangeApproval(_) => "file-change",
            Self::FileReadApproval(_) => "file-read",
            Self::UserInputRequest(_) => "user-input",
            Self::PermissionsApproval(_) => "permissions",
            Self::ToolCall(_) => "tool-call",
            Self::Unknown { .. } => "unknown",
        }
    }

    pub fn payload(&self) -> &Value {
        match self {
            Self::CommandExecutionApproval(v)
            | Self::FileChangeApproval(v)
            | Self::FileReadApproval(v)
            | Self::UserInputRequest(v)
            | Self::PermissionsApproval(v)
            | Self::ToolCall(v) => v,
            Self::Unknown { params, .. } => params,
        }
    }
}

impl ServerRequestMessage {
    pub fn response(&self, decision: ApprovalDecision) -> Value {
        use ApprovalDecision::{Allow, AllowForSession, Cancel, Deny, ProviderOption};
        match self {
            Self::UserInputRequest(params) => user_input_response(params, decision),
            Self::PermissionsApproval(params) => {
                let requested = || params.get("permissions").cloned().unwrap_or_else(|| json!({}));
                let (permissions, scope) = match decision {
                    Allow { .. } => (requested(), "turn"),
                    AllowForSession => (requested(), "session"),
                    Deny { .. } | Cancel | ProviderOption { .. } => (json!({}), "turn"),
                };
                json!({ "permissions": permissions, "scope": scope })
            }
            Self::Unknown { method, .. } if method == "mcpServer/elicitation/request" => {
                let (action, content, meta) = match decision {
                    Allow { updated_input, .. } => {
                        ("accept", updated_input.unwrap_or(Value::Null), Value::Null)
                    }
                    AllowForSession => ("accept", Value::Null, json!({ "persist": "session" })),
                    Deny { .. } => ("decline", Value::Null, Value::Null),
                    Cancel | ProviderOption { .. } => ("cancel", Value::Null, Value::Null),
                };
                json!({ "action": action, "content": content, "_meta": meta })
            }
            _ => json!({
                "decision": match decision {
                    Allow { .. } => "accept",
                    AllowForSession => "acceptForSession",
                    Deny { .. } => "decline",
                    Cancel | ProviderOption { .. } => "cancel",
                }
            }),
        }
    }
}

fn user_input_response(params: &Value, decision: ApprovalDecision) -> Value {
    let ApprovalDecision::Allow {
        updated_input: Some(input),
        ..
    } = decision
    else {
        return json!({ "answers": {} });
    };
    let questions = params
        .get("questions")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut answers = serde_json::Map::new();
    for (key, answer) in input.get("answers").and_then(Value::as_object).into_iter().flatten() {
        let id = questions
            .iter()
            .find(|question| question.get("question").and_then(Value::as_str) == Some(key))
            .and_then(|question| question.get("id").and_then(Value::as_str))
            .unwrap_or(key);
        let list = match answer {
            Value::String(text) => vec![text.clone()],
            Value::Array(items) => items.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
            _ => continue,
        };
        answers.insert(id.to_owned(), json!({ "answers": list }));
    }
    json!({ "answers": answers })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn needs_login_only_when_openai_auth_is_required_without_an_account() {
        for (account, requires, expected) in [
            (json!({"type": "chatgpt", "planType": "pro"}), true, false),
            (json!(null), true, true),
            // A provider without OpenAI auth can run without an account.
            (json!(null), false, false),
        ] {
            let response: AccountReadResponse = serde_json::from_value(json!({
                "account": account,
                "requiresOpenaiAuth": requires
            }))
            .unwrap();
            assert_eq!(response.needs_login(), expected, "{account} / {requires}");
        }
    }

    #[test]
    fn thread_start_response_parses_nested_shape() {
        let v = json!({ "thread": { "id": "t-123" } });
        let r: ThreadStartResponse = serde_json::from_value(v).unwrap();
        assert_eq!(r.thread_id(), "t-123");
        assert_eq!(r.model(), None);

        let v = json!({ "thread": { "id": "t-123" }, "model": "gpt-5.6-sol" });
        let r: ThreadStartResponse = serde_json::from_value(v).unwrap();
        assert_eq!(r.model(), Some("gpt-5.6-sol"));
    }

    #[test]
    fn thread_start_response_parses_flat_shape() {
        let v = json!({ "threadId": "t-456" });
        let r: ThreadStartResponse = serde_json::from_value(v).unwrap();
        assert_eq!(r.thread_id(), "t-456");
    }

    #[test]
    fn thread_start_tier_override_serializes_fast_or_explicit_null() {
        for (tier, expected) in [(Some("fast".to_string()), json!("fast")), (None, json!(null))] {
            let params = ThreadStartParams {
                service_tier: Some(tier),
                ..ThreadStartParams::default()
            };
            let value = serde_json::to_value(params).unwrap();
            assert_eq!(value.get("serviceTier"), Some(&expected));
        }
    }

    #[test]
    fn turn_start_tier_uses_the_per_turn_field_only() {
        let params = TurnStartParams {
            thread_id: "t-codex".into(),
            input: vec![],
            model: None,
            service_tier_for_turn: Some("default".into()),
            effort: None,
            collaboration_mode: None,
        };
        let value = serde_json::to_value(&params).unwrap();
        assert_eq!(value["serviceTierForTurn"], "default");
        assert!(value.get("serviceTier").is_none());
    }

    #[test]
    fn turn_input_items_serialize_with_type_tags() {
        let cases = [
            (
                TurnInputItem::Text { text: "hello".into(), text_elements: vec![] },
                json!({"type": "text", "text": "hello", "text_elements": []}),
            ),
            (
                TurnInputItem::Image { url: "data:image/png;base64,xxx".into() },
                json!({"type": "image", "url": "data:image/png;base64,xxx"}),
            ),
            (
                TurnInputItem::Skill {
                    name: "deploy".into(),
                    path: "/skills/deploy/SKILL.md".into(),
                },
                json!({"type": "skill", "name": "deploy", "path": "/skills/deploy/SKILL.md"}),
            ),
        ];
        for (item, expected) in cases {
            assert_eq!(serde_json::to_value(&item).unwrap(), expected);
        }
    }

    #[test]
    fn turn_start_input_array_places_images_before_text() {
        let params = TurnStartParams {
            thread_id: "t-codex".into(),
            input: vec![
                TurnInputItem::Image {
                    url: "data:image/png;base64,AAA".into(),
                },
                TurnInputItem::Image {
                    url: "data:image/jpeg;base64,BBB".into(),
                },
                TurnInputItem::Text {
                    text: "what's in these?".into(),
                    text_elements: vec![],
                },
            ],
            model: Some("gpt-5.4".into()),
            service_tier_for_turn: None,
            effort: None,
            collaboration_mode: None,
        };
        let v = serde_json::to_value(&params).unwrap();
        let arr = v["input"].as_array().expect("input must be array");
        assert_eq!(arr.len(), 3);
        assert_eq!(arr[0]["type"], "image");
        assert_eq!(arr[1]["type"], "image");
        assert_eq!(arr[2]["type"], "text");
        assert_eq!(arr[0]["url"], "data:image/png;base64,AAA");
        assert_eq!(arr[2]["text"], "what's in these?");
    }

    #[test]
    fn turn_start_input_text_only_path_keeps_legacy_shape() {
        let params = TurnStartParams {
            thread_id: "t-codex".into(),
            input: vec![TurnInputItem::Text {
                text: "hi".into(),
                text_elements: vec![],
            }],
            model: None,
            service_tier_for_turn: None,
            effort: None,
            collaboration_mode: None,
        };
        let v = serde_json::to_value(&params).unwrap();
        let arr = v["input"].as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["type"], "text");
    }

    #[test]
    fn turn_start_serializes_runtime_collaboration_settings() {
        let params = TurnStartParams {
            thread_id: "t-codex".into(),
            input: vec![],
            model: Some("gpt-5.6-sol".into()),
            service_tier_for_turn: None,
            effort: Some("high".into()),
            collaboration_mode: Some(CollaborationMode {
                mode: "default".into(),
                settings: CollaborationModeSettings {
                    model: "gpt-5.6-sol".into(),
                    reasoning_effort: Some("high".into()),
                    developer_instructions: Some("runtime identity".into()),
                },
            }),
        };

        let value = serde_json::to_value(params).unwrap();
        let mode = &value["collaborationMode"];
        assert_eq!(mode["mode"], "default");
        assert_eq!(mode["settings"]["model"], "gpt-5.6-sol");
        assert_eq!(mode["settings"]["reasoning_effort"], "high");
        assert_eq!(
            mode["settings"]["developer_instructions"],
            "runtime identity"
        );
    }

    fn allow() -> ApprovalDecision {
        ApprovalDecision::Allow {
            updated_input: None,
            updated_permissions: None,
        }
    }

    fn deny() -> ApprovalDecision {
        ApprovalDecision::Deny {
            message: "no".into(),
        }
    }

    #[test]
    fn command_and_file_change_replies_use_v2_decisions() {
        for method in [
            "item/commandExecution/requestApproval",
            "item/fileChange/requestApproval",
        ] {
            let request = ServerRequestMessage::from_raw(method, json!({"itemId": "i"}));
            let edited = ApprovalDecision::Allow {
                updated_input: Some(json!({"command": "ls -a"})),
                updated_permissions: Some(vec![json!({"rule": "x"})]),
            };
            assert_eq!(request.response(edited), json!({"decision": "accept"}));
            assert_eq!(
                request.response(ApprovalDecision::AllowForSession),
                json!({"decision": "acceptForSession"})
            );
            assert_eq!(request.response(deny()), json!({"decision": "decline"}));
            assert_eq!(
                request.response(ApprovalDecision::Cancel),
                json!({"decision": "cancel"})
            );
            assert_eq!(
                request.response(ApprovalDecision::ProviderOption {
                    option_id: "x".into()
                }),
                json!({"decision": "cancel"})
            );
        }
    }

    #[test]
    fn permissions_reply_grants_the_requested_profile() {
        let permissions = json!({
            "network": {"enabled": true},
            "fileSystem": {"read": null, "write": ["/tmp/out"]}
        });
        let request = ServerRequestMessage::from_raw(
            "item/permissions/requestApproval",
            json!({"itemId": "i", "cwd": "/tmp", "reason": null, "permissions": permissions}),
        );
        assert_eq!(
            request.response(allow()),
            json!({"permissions": permissions, "scope": "turn"})
        );
        assert_eq!(
            request.response(ApprovalDecision::AllowForSession),
            json!({"permissions": permissions, "scope": "session"})
        );
        for decision in [deny(), ApprovalDecision::Cancel] {
            assert_eq!(
                request.response(decision),
                json!({"permissions": {}, "scope": "turn"})
            );
        }
    }

    #[test]
    fn user_input_reply_keys_answers_by_question_id() {
        let questions = json!([
            {"id": "scope", "header": "Scope", "question": "Which files?", "options": null},
            {"id": "mode", "header": "Mode", "question": "Fast or safe?", "options": [
                {"label": "Fast", "description": "Skip checks"}
            ]}
        ]);
        let request = ServerRequestMessage::from_raw(
            "item/tool/requestUserInput",
            json!({"threadId": "t", "turnId": "u", "itemId": "i", "questions": questions}),
        );
        let answered = ApprovalDecision::Allow {
            updated_input: Some(json!({
                "questions": questions,
                "answers": {"Which files?": "Only src", "Fast or safe?": "Fast"}
            })),
            updated_permissions: None,
        };
        assert_eq!(
            request.response(answered),
            json!({"answers": {
                "scope": {"answers": ["Only src"]},
                "mode": {"answers": ["Fast"]}
            }})
        );
        for decision in [deny(), ApprovalDecision::Cancel, allow()] {
            assert_eq!(request.response(decision), json!({"answers": {}}));
        }
    }

    #[test]
    fn mcp_elicitation_reply_uses_actions() {
        let request = ServerRequestMessage::from_raw(
            "mcpServer/elicitation/request",
            json!({"threadId": "t", "turnId": null, "serverName": "s", "mode": "form",
                   "_meta": null, "message": "Run tool?", "requestedSchema": {"type": "object", "properties": {}}}),
        );
        assert_eq!(request.request_kind(), "unknown");
        assert_eq!(
            request.response(allow()),
            json!({"action": "accept", "content": null, "_meta": null})
        );
        let filled = ApprovalDecision::Allow {
            updated_input: Some(json!({"name": "x"})),
            updated_permissions: None,
        };
        assert_eq!(
            request.response(filled),
            json!({"action": "accept", "content": {"name": "x"}, "_meta": null})
        );
        assert_eq!(
            request.response(ApprovalDecision::AllowForSession),
            json!({"action": "accept", "content": null, "_meta": {"persist": "session"}})
        );
        assert_eq!(
            request.response(deny()),
            json!({"action": "decline", "content": null, "_meta": null})
        );
        assert_eq!(
            request.response(ApprovalDecision::Cancel),
            json!({"action": "cancel", "content": null, "_meta": null})
        );
    }

    #[test]
    fn notification_from_raw_legacy_tool_call_falls_through_to_unknown() {
        for method in ["item/toolCall/started", "foo/bar"] {
            match NotificationMessage::from_raw(method, json!({"k": "v"})) {
                NotificationMessage::Unknown { method: m, params } => {
                    assert_eq!(m, method);
                    assert_eq!(params, json!({"k": "v"}));
                }
                _ => panic!("{method}: expected Unknown"),
            }
        }
    }

    #[test]
    fn notification_from_raw_agent_message_delta_decodes_real_sdk_fields() {
        let m = NotificationMessage::from_raw(
            "item/agentMessage/delta",
            json!({
                "delta": "hi",
                "itemId": "i-1",
                "threadId": "c1",
                "turnId": "t1"
            }),
        );
        match m {
            NotificationMessage::AgentMessageDelta(p) => {
                assert_eq!(p.delta, "hi");
                assert_eq!(p.item_id, "i-1");
            }
            _ => panic!("expected AgentMessageDelta"),
        }
    }

    #[test]
    fn notification_from_raw_item_completed_carries_item_payload() {
        let m = NotificationMessage::from_raw(
            "item/completed",
            json!({
                "threadId": "c1",
                "turnId": "t1",
                "item": { "type": "agentMessage", "id": "am-1", "text": "done" }
            }),
        );
        match m {
            NotificationMessage::ItemCompleted(env) => {
                assert_eq!(env.thread_id, "c1");
                assert_eq!(env.item.get("type").and_then(|v| v.as_str()), Some("agentMessage"));
            }
            _ => panic!("expected ItemCompleted"),
        }
    }

    #[test]
    fn notification_from_raw_malformed_params_falls_through_to_unknown() {
        let m = NotificationMessage::from_raw("thread/started", json!({"wrong": 1}));
        match m {
            NotificationMessage::Unknown { method, .. } => {
                assert_eq!(method, "thread/started")
            }
            _ => panic!("expected Unknown"),
        }
    }

    #[test]
    fn server_request_classification() {
        let r = ServerRequestMessage::from_raw(
            "item/commandExecution/requestApproval",
            json!({"cmd": "ls"}),
        );
        assert_eq!(r.request_kind(), "command");

        let r = ServerRequestMessage::from_raw(
            "item/fileChange/requestApproval",
            json!({}),
        );
        assert_eq!(r.request_kind(), "file-change");

        let r = ServerRequestMessage::from_raw(
            "item/fileRead/requestApproval",
            json!({}),
        );
        assert_eq!(r.request_kind(), "file-read");

        let r = ServerRequestMessage::from_raw("item/tool/requestUserInput", json!({}));
        assert_eq!(r.request_kind(), "user-input");

        let r = ServerRequestMessage::from_raw("foo/baz", json!({}));
        assert_eq!(r.request_kind(), "unknown");
    }

    #[test]
    fn thread_started_decodes_legacy_flat_shape() {
        let m = NotificationMessage::from_raw("thread/started", json!({"threadId": "flat-1"}));
        match m {
            NotificationMessage::ThreadStarted(p) => {
                assert_eq!(p.thread_id, "flat-1");
                assert!(p.parent_thread_id.is_none());
                assert!(p.agent_nickname.is_none());
                assert!(p.agent_role.is_none());
            }
            _ => panic!("expected ThreadStarted"),
        }
    }

    #[test]
    fn thread_started_decodes_v2_nested_shape_with_subagent_identity() {
        let m = NotificationMessage::from_raw(
            "thread/started",
            json!({
                "thread": {
                    "id": "child-1",
                    "parentThreadId": "parent-1",
                    "agentNickname": "Explore",
                    "agentRole": "explore",
                    "cwd": "/tmp",
                    "status": "running",
                    "turns": []
                }
            }),
        );
        match m {
            NotificationMessage::ThreadStarted(p) => {
                assert_eq!(p.thread_id, "child-1");
                assert_eq!(p.parent_thread_id.as_deref(), Some("parent-1"));
                assert_eq!(p.agent_nickname.as_deref(), Some("Explore"));
                assert_eq!(p.agent_role.as_deref(), Some("explore"));
            }
            _ => panic!("expected ThreadStarted"),
        }
    }

    #[test]
    fn turn_started_decodes_legacy_flat_and_v2_nested_shapes() {
        for params in [
            json!({"threadId": "c1", "turnId": "t1"}),
            json!({"threadId": "c1", "turn": {"id": "t1", "status": "inProgress", "items": []}}),
        ] {
            match NotificationMessage::from_raw("turn/started", params.clone()) {
                NotificationMessage::TurnStarted(p) => {
                    assert_eq!((p.thread_id.as_str(), p.turn_id.as_str()), ("c1", "t1"), "{params}");
                }
                _ => panic!("expected TurnStarted for {params}"),
            }
        }
    }

    #[test]
    fn turn_completed_decodes_legacy_flat_and_v2_nested_shapes() {
        let cases = [
            (
                json!({"threadId": "c1", "turnId": "t1", "status": "succeeded"}),
                ("succeeded", None, None),
            ),
            (
                json!({"threadId": "c1", "turnId": "t1", "status": "failed", "error": "boom"}),
                ("failed", Some("boom"), None),
            ),
            (
                json!({"threadId": "c1", "turn": {
                    "id": "t1", "status": "failed", "durationMs": 4321,
                    "error": {"message": "kaboom", "additionalDetails": null}, "items": []
                }}),
                ("failed", Some("kaboom"), Some(4321)),
            ),
            (
                json!({"threadId": "c1", "turn": {"id": "t1", "status": "completed", "items": []}}),
                ("completed", None, None),
            ),
        ];
        for (params, (status, error, duration)) in cases {
            match NotificationMessage::from_raw("turn/completed", params.clone()) {
                NotificationMessage::TurnCompleted(p) => {
                    assert_eq!((p.thread_id.as_str(), p.turn_id.as_str()), ("c1", "t1"), "{params}");
                    assert_eq!(p.status, status, "{params}");
                    assert_eq!(p.error.as_deref(), error, "{params}");
                    assert_eq!(p.duration_ms, duration, "{params}");
                }
                _ => panic!("expected TurnCompleted for {params}"),
            }
        }
    }

    #[test]
    fn collab_agent_tool_call_item_decodes_spawn_fields() {
        let call: CollabAgentToolCallItem = serde_json::from_value(json!({
            "type": "collabAgentToolCall",
            "id": "call-1",
            "tool": "spawnAgent",
            "status": "completed",
            "senderThreadId": "parent-1",
            "receiverThreadIds": ["child-1"],
            "model": "gpt-5.4",
            "prompt": "explore the repo",
            "agentsStates": {
                "child-1": {"status": "running", "message": "reading files"}
            }
        }))
        .unwrap();
        assert_eq!(call.id, "call-1");
        assert_eq!(call.tool, "spawnAgent");
        assert_eq!(call.status, "completed");
        assert_eq!(call.sender_thread_id.as_deref(), Some("parent-1"));
        assert_eq!(call.receiver_thread_ids, vec!["child-1".to_string()]);
        assert_eq!(call.model.as_deref(), Some("gpt-5.4"));
        let st = call.agents_states.get("child-1").unwrap();
        assert_eq!(st.status, "running");
        assert_eq!(st.message.as_deref(), Some("reading files"));
    }

    #[test]
    fn sub_agent_activity_item_decodes_fields() {
        let act: SubAgentActivityItem = serde_json::from_value(json!({
            "type": "subAgentActivity",
            "id": "act-1",
            "agentThreadId": "child-1",
            "agentPath": "root/child",
            "kind": "interacted"
        }))
        .unwrap();
        assert_eq!(act.id, "act-1");
        assert_eq!(act.agent_thread_id, "child-1");
        assert_eq!(act.agent_path.as_deref(), Some("root/child"));
        assert_eq!(act.kind, "interacted");
    }

    fn token_usage_params() -> serde_json::Value {
        json!({
            "threadId": "thr-1",
            "turnId": "turn-1",
            "tokenUsage": {
                "last": {
                    "totalTokens": 24_542,
                    "inputTokens": 23_863,
                    "cachedInputTokens": 21_144,
                    "cacheWriteInputTokens": 2_715,
                    "outputTokens": 679,
                    "reasoningOutputTokens": 512
                },
                "total": {
                    "totalTokens": 180_000,
                    "inputTokens": 170_000,
                    "cachedInputTokens": 150_000,
                    "cacheWriteInputTokens": 0,
                    "outputTokens": 10_000,
                    "reasoningOutputTokens": 4_000
                },
                "modelContextWindow": 272_000
            }
        })
    }

    #[test]
    fn thread_token_usage_decodes_full_payload() {
        let msg = NotificationMessage::from_raw("thread/tokenUsage/updated", token_usage_params());
        match msg {
            NotificationMessage::ThreadTokenUsageUpdated(p) => {
                assert_eq!(p.thread_id, "thr-1");
                assert_eq!(p.turn_id.as_deref(), Some("turn-1"));
                assert_eq!(p.token_usage.last.tokens(), 24_542);
                assert_eq!(p.token_usage.total.tokens(), 180_000);
                assert_eq!(p.token_usage.model_context_window, Some(272_000));
            }
            other => panic!("expected ThreadTokenUsageUpdated, got {other:?}"),
        }
    }

    #[test]
    fn thread_token_usage_tolerates_null_window_and_partial_breakdowns() {
        let msg = NotificationMessage::from_raw(
            "thread/tokenUsage/updated",
            json!({
                "threadId": "thr-1",
                "turnId": "turn-1",
                "tokenUsage": {
                    "last": {"totalTokens": 10},
                    "total": {"totalTokens": 10},
                    "modelContextWindow": null
                }
            }),
        );
        match msg {
            NotificationMessage::ThreadTokenUsageUpdated(p) => {
                assert!(p.token_usage.model_context_window.is_none());
                assert_eq!(p.token_usage.last.tokens(), 10);
            }
            other => panic!("expected ThreadTokenUsageUpdated, got {other:?}"),
        }
    }

    #[test]
    fn token_breakdown_falls_back_to_input_plus_output_without_a_stated_total() {
        let breakdown: TokenUsageBreakdown = serde_json::from_value(json!({
            "inputTokens": 1_000,
            "cachedInputTokens": 800,
            "cacheWriteInputTokens": 100,
            "outputTokens": 200,
            "reasoningOutputTokens": 150
        }))
        .unwrap();
        assert_eq!(breakdown.tokens(), 1_200);
    }

    #[test]
    fn malformed_token_usage_falls_through_to_unknown_not_a_panic() {
        let msg = NotificationMessage::from_raw(
            "thread/tokenUsage/updated",
            json!({"tokenUsage": "not-an-object"}),
        );
        assert!(matches!(msg, NotificationMessage::Unknown { .. }));
    }
    #[test]
    fn turn_plan_updated_decodes_structured_plan() {
        let message = NotificationMessage::from_raw(
            "turn/plan/updated",
            json!({
                "threadId": "thread-1",
                "turnId": "turn-1",
                "explanation": "Implement in phases",
                "plan": [
                    {"step": "Research", "status": "completed"},
                    {"step": "Build", "status": "inProgress"}
                ]
            }),
        );
        match message {
            NotificationMessage::TurnPlanUpdated(plan) => {
                assert_eq!(plan.thread_id, "thread-1");
                assert_eq!(plan.turn_id.as_deref(), Some("turn-1"));
                assert_eq!(plan.plan.len(), 2);
            }
            other => panic!("expected TurnPlanUpdated, got {other:?}"),
        }
    }

    #[test]
    fn thread_start_serializes_dynamic_function_tools() {
        let params = ThreadStartParams {
            dynamic_tools: Some(vec![DynamicToolSpec::Function {
                name: "codemux_mcp__demo__search".into(),
                description: "Search".into(),
                input_schema: json!({"type": "object"}),
                defer_loading: None,
            }]),
            experimental_raw_events: false,
            ..Default::default()
        };
        let value = serde_json::to_value(params).unwrap();
        assert_eq!(value["dynamicTools"][0]["type"], "function");
        assert_eq!(
            value["dynamicTools"][0]["name"],
            "codemux_mcp__demo__search"
        );
        assert_eq!(value["dynamicTools"][0]["inputSchema"]["type"], "object");
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSteerParams {
    pub thread_id: String,
    pub expected_turn_id: String,
    pub client_user_message_id: String,
    pub input: Vec<TurnInputItem>,
}
