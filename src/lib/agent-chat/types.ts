import type {
  MessageProvenance,
  QuestionResolution,
  RetainedReplyImage,
  UserQuestionSet,
} from "@/tauri/events";
import type { AgentChatProviderKind } from "@/tauri/types";
import type { GoalSnapshot } from "./goal";
import type { LocalTask } from "@/lib/delegation";
import type {
  ApprovalDecision,
  ContextUsageSnapshot,
  ProviderRuntimeEvent,
  SubagentStatus,
  SubagentTaskKind,
  TasksSnapshot,
  TurnStatus,
  UsageResumeBlockedReason,
} from "@/tauri/events";

export type { SubagentStatus, SubagentTaskKind };

export type SubagentViewStatus = SubagentStatus | "interrupted";

export type ChatItemId = string;

/**
 * One image attached to a user turn, in the shape the right-aligned
 * bubble renders as a thumbnail (and opens in a lightbox).
 *
 * `src` is one of two forms, distinguished only by how the item was
 * created — the renderer never has to know which:
 *   - A `data:` URL, built optimistically at send time from the staged
 *     image bytes (`resolvedImage.bytes` + `.mime`). At that point the
 *     image lives only in memory, so a self-contained data URL is the
 *     only thing that can render before any round-trip.
 *   - An absolute filesystem path, read back at hydrate from the
 *     persisted `user_message` envelope's `images[].path` (the backend
 *     wrote the bytes to disk when the turn was sent).
 *
 * The renderer routes `src` through `resolveAssetSrc` (src/lib/
 * asset-url.ts): data URLs pass through untouched, absolute paths go
 * through Tauri's asset protocol (`convertFileSrc`). That keeps the
 * bubble oblivious to the fresh-vs-hydrated distinction.
 */
export interface UserMessageImage {
  src: string;
  mediaType?: string;
}

export interface UserMessageItem extends MessageProvenance {
  inflight?: boolean;
  in_reply_to?: string;
  turn_id?: string;
  kind: "user_message";
  id: ChatItemId;
  seq: number;
  text: string;
  created_at?: number;
  queued?: {
    queuedId: string;
    saved?: boolean;
  };
  clientNonce?: string;
  images?: UserMessageImage[];
  source_event_id?: number;
}

export interface AssistantMessageItem {
  kind: "assistant_message";
  id: ChatItemId;
  seq: number;
  turn_id: string | null;
  text: string;
  streaming: boolean;
  created_at?: number;
  source_event_id?: number;
  retained_images?: RetainedReplyImage[];
}

export interface ReasoningItem {
  kind: "reasoning";
  id: ChatItemId;
  seq: number;
  turn_id: string | null;
  text: string;
  streaming: boolean;
  started_at?: number;
  duration_ms?: number;
}

export interface ToolCallItem {
  kind: "tool_call";
  id: ChatItemId;
  seq: number;
  turn_id?: string | null;
  tool_use_id: string;
  tool_name: string;
  input: unknown;
  status: "running" | "done" | "error" | "unconfirmed";
  result_content: unknown | null;
  /** When a permission request is tied to this tool call via
   *  `tool_use_id`, the reducer stores the request's id here so the
   *  renderer can look up the pending `PermissionRequestItem` and
   *  show an inline approval footer on the tool-call card. `null` in
   *  bypassPermissions mode or before the approval event lands. */
  approval_request_id: string | null;
  started_at?: number;
  completed_at?: number;
  approved_at?: number;
}

export interface PermissionRequestItem {
  kind: "permission_request";
  id: ChatItemId;
  seq: number;
  request_id: string;
  turn_id: string | null;
  request_kind: string;
  payload: unknown;
  tool_use_id: string | null;
  subagent_id?: string | null;
  resolution:
    | { state: "pending" }
    | { state: "responding"; decision: ApprovalDecision }
    | { state: "resolved"; decision: ApprovalDecision }
    | {
        state: "failed";
        reason: "stale_provider_callback";
        message: string;
      };
}

export interface TurnEndedItem {
  kind: "turn_ended";
  id: ChatItemId;
  seq: number;
  turn_id: string;
  status: TurnStatus;
  completed_at?: number;
  contextRecovered?: boolean;
  /** True when the provider's main loop merely *yielded* here — it
   *  reported a successful completion while delegated work was still
   *  running, or parent output resumed afterwards without a new prompt
   *  (Claude Code re-invokes the model on background task notifications
   *  inside the same session). An interim boundary is not the turn's end:
   *  the transcript keeps the turn live across it and folds only at the
   *  final, non-interim marker. */
  interim?: boolean;
  usageLimited?: boolean;
}

export interface SubagentView {
  taskId?: string;
  id: string;
  name?: string;
  agentType?: string;
  description?: string;
  taskKind?: SubagentTaskKind;
  model?: string;
  effort?: string;
  status: SubagentViewStatus;
  parentItemId?: string;
  parentSubagentId?: string;
  statusAssumed?: boolean;
  backgroundTask?: boolean;
  activity?: string;
  resultText?: string;
  toolUseCount?: number;
  totalTokens?: number;
  costUsd?: number;
  durationMs?: number;
  startedAt?: number;
  finishedAt?: number;
  items: ChatViewItem[];
  toneIndex: number;
}

export interface SubagentRunItem {
  kind: "subagent_run";
  id: ChatItemId;
  seq: number;
  turn_id: string | null;
  subagents: SubagentView[];
}

export type WorkflowRunStatus =
  | "pending_approval"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export interface WorkflowPhaseView {
  title: string;
  detail: string | null;
  agents: SubagentView[];
}

export interface WorkflowRunItem {
  kind: "workflow_run";
  id: ChatItemId;
  seq: number;
  turn_id?: string | null;
  workflowId: string;
  status: WorkflowRunStatus;
  name: string | null;
  description: string | null;
  script: string | null;
  plannedPhases: { title: string; detail: string | null }[];
  phases: WorkflowPhaseView[];
  resultText: string | null;
  totalTokens: number | null;
  agentCount: number | null;
  startedAt: number;
  durationMs: number | null;
  approvalRequestId: string | null;
}

export interface RuntimeNoticeItem {
  kind: "runtime_notice";
  id: ChatItemId;
  seq: number;
  message: string;
  severity?: "info" | "warning" | "error";
  signIn?: AgentChatProviderKind;
}

export interface UsageLimitItem {
  kind: "usage_limit";
  id: ChatItemId;
  seq: number;
  resetsAtMs: number | null;
  window: string | null;
}

export interface ProviderSwitchItem {
  kind: "provider_switch";
  id: ChatItemId;
  seq: number;
  fromProvider: AgentChatProviderKind;
  fromModel: string | null;
  toProvider: AgentChatProviderKind;
  toModel: string | null;
  handoffKind: string;
  truncated: boolean;
  copiedHistory?: boolean;
}

export interface UsageLimitState {
  provider: AgentChatProviderKind;
  resetsAtMs: number | null;
  autoResumeAtMs: number | null;
  autoResumeBlockedReason?: UsageResumeBlockedReason | null;
  window: string | null;
  at: number;
}

export interface AsyncQuestionItem {
  source_event_id?: number;
  kind: "async_question";
  id: string;
  seq: number;
  question: UserQuestionSet;
  resolution: QuestionResolution;
}

export interface RemoteTaskItem {
  kind: "remote_task";
  id: ChatItemId;
  seq: number;
  task: LocalTask;
}

export interface ChatWorkflowItem {
  kind: "chat_workflow";
  id: ChatItemId;
  seq: number;
  runId: string;
  workspaceId: string;
  threadId: string;
}

export function isAppReceipt(item: ChatViewItem): item is RemoteTaskItem | ChatWorkflowItem {
  return item.kind === "remote_task" || item.kind === "chat_workflow";
}

export type ChatViewItem =
  | RemoteTaskItem
  | ChatWorkflowItem
  | AsyncQuestionItem
  | UserMessageItem
  | AssistantMessageItem
  | ReasoningItem
  | ToolCallItem
  | PermissionRequestItem
  | TurnEndedItem
  | SubagentRunItem
  | WorkflowRunItem
  | RuntimeNoticeItem
  | UsageLimitItem
  | ProviderSwitchItem
  | { kind: "context_handoff"; id: ChatItemId; seq: number; failedTurn: string };

export interface LiveChatEvent {
  event: ProviderRuntimeEvent;
  persistedId: number | null;
}

export interface ChatThreadState {
  messages: ChatViewItem[];
  tasks: TasksSnapshot | null;
  tasksUpdatedAt: number | null;
  compacting: boolean;
  streaming: boolean;
  pendingRequestIds: string[];
  nextSeq: number;
  stalled: { silentForSecs: number } | null;
  interrupted: boolean;
  turnUnsettled: boolean;
  contextUsage: ContextUsageSnapshot | null;
  goal: GoalSnapshot | null;
  goalHistory: GoalSnapshot[];
  usageLimit: UsageLimitState | null;
}

export function emptyThreadState(): ChatThreadState {
  return {
    messages: [],
    tasks: null,
    tasksUpdatedAt: null,
    compacting: false,
    streaming: false,
    pendingRequestIds: [],
    nextSeq: 0,
    stalled: null,
    interrupted: false,
    turnUnsettled: false,
    contextUsage: null,
    goal: null,
    goalHistory: [],
    usageLimit: null,
  };
}
