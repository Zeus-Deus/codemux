import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";

export type { UnlistenFn };

export const onChatGptStatusChanged = (cb: () => void): Promise<UnlistenFn> =>
  listen("chatgpt-status-changed", () => cb());
import type {
  AgentChatProviderKind,
  AppStateSnapshot,
  AuthStatePayload,
  PresetStoreSnapshot,
  RevisionedDelta,
  RevisionHeartbeat,
  TerminalStatusPayload,
  ThemeColors,
  SettingsPersistence,
} from "./types";
import type { AutomationRunView } from "./commands";

export type EventCallback<T> = (payload: T) => void;

export const onAgentConnectorChanged = (cb: EventCallback<null>): Promise<UnlistenFn> =>
  listen<unknown>("agent-connector-changed", () => cb(null));

export type UsageResumeBlockedReason =
  | "disabled" | "unknown_reset" | "reset_passed" | "reset_too_far"
  | "attempts_exhausted" | "cancelled" | "dispatch_failed" | "storage_failed";

export const onCustomAcpChanged = (cb: () => void): Promise<UnlistenFn> =>
  listen<unknown>("custom_acp_changed", () => cb());
export const onCustomAcpCatalogChanged = (cb: EventCallback<{ thread_id: string; catalog: import("./custom-acp").AcpCatalog }>): Promise<UnlistenFn> =>
  listen<{ thread_id: string; catalog: import("./custom-acp").AcpCatalog }>("custom_acp_catalog_changed", e => cb(e.payload));

export const onAppStateChanged = (cb: EventCallback<AppStateSnapshot>): Promise<UnlistenFn> =>
  listen<AppStateSnapshot>("app-state-changed", (e) => cb(e.payload));

export const onAppStateDelta = (cb: EventCallback<RevisionedDelta>): Promise<UnlistenFn> =>
  listen<RevisionedDelta>("app-state-delta", (e) => cb(e.payload));

export const onAppStateRevision = (cb: EventCallback<RevisionHeartbeat>): Promise<UnlistenFn> =>
  listen<RevisionHeartbeat>("app-state-revision", (e) => cb(e.payload));

export interface ActiveWorkspacePersistFailure {
  generation: number;
  error: string;
}

/** The selection changed in memory but its ordered SQLite commit failed.
 *  This is intentionally a separate signal from app state: retry remains
 *  automatic on a later emit, while the current renderer can make the loss
 *  of restart durability visible instead of silently discarding it. */
export const onActiveWorkspacePersistFailed = (
  cb: EventCallback<ActiveWorkspacePersistFailure>,
): Promise<UnlistenFn> =>
  listen<ActiveWorkspacePersistFailure>(
    "active-workspace-persist-failed",
    (e) => cb(e.payload),
  );

export const onPresetsChanged = (cb: EventCallback<PresetStoreSnapshot>): Promise<UnlistenFn> =>
  listen<PresetStoreSnapshot>("presets-changed", (e) => cb(e.payload));

export const onThemeChanged = (cb: EventCallback<ThemeColors>): Promise<UnlistenFn> =>
  listen<ThemeColors>("theme-changed", (e) => cb(e.payload));

export const onTerminalStatus = (cb: EventCallback<TerminalStatusPayload>): Promise<UnlistenFn> =>
  listen<TerminalStatusPayload>("terminal-status", (e) => cb(e.payload));

export const onSerializeTerminalBuffers = (cb: EventCallback<null>): Promise<UnlistenFn> =>
  listen<null>("serialize-terminal-buffers", () => cb(null));

export const onAutomationFire = (cb: EventCallback<AutomationRunView>): Promise<UnlistenFn> =>
  listen<AutomationRunView>("automations://fire", (e) => cb(e.payload));

export const emitScrollbackSerializationComplete = () =>
  emit("scrollback-serialization-complete");

export interface WorkspaceSetupProgress {
  workspace_id: string;
  command: string;
  index: number;
  total: number;
}

export const onWorkspaceSetupProgress = (
  cb: EventCallback<WorkspaceSetupProgress>,
): Promise<UnlistenFn> =>
  listen<WorkspaceSetupProgress>("workspace-setup-progress", (e) => cb(e.payload));

export interface WorkspaceSetupComplete {
  workspace_id: string;
}

export const onWorkspaceSetupComplete = (
  cb: EventCallback<WorkspaceSetupComplete>,
): Promise<UnlistenFn> =>
  listen<WorkspaceSetupComplete>("workspace-setup-complete", (e) => cb(e.payload));

export interface WorkspaceSetupFailed {
  workspace_id: string;
  command: string;
  stdout: string;
  stderr: string;
  exit_code: number | null;
}

export const onWorkspaceSetupFailed = (
  cb: EventCallback<WorkspaceSetupFailed>,
): Promise<UnlistenFn> =>
  listen<WorkspaceSetupFailed>("workspace-setup-failed", (e) => cb(e.payload));

export interface WorktreeIncludesApplied {
  workspace_id: string;
  source: "file" | "setting" | "defaults";
  copied: string[];
    skipped_nested?: string[];
}

export const onWorktreeIncludesApplied = (
  cb: EventCallback<WorktreeIncludesApplied>,
): Promise<UnlistenFn> =>
  listen<WorktreeIncludesApplied>("worktree-includes-applied", (e) => cb(e.payload));

// ── git clone progress ──
//
// Mirror of src-tauri/src/commands/git.rs:GitCloneProgress. Emitted on
// each parsed `git clone --progress` update (throttled to phase/percent
// changes). Filter on `targetDir` to match your own in-flight clone.
export interface GitCloneProgress {
  targetDir: string;
  phase: string;
  percent: number | null;
  detail: string;
}

export const GIT_CLONE_PROGRESS_EVENT = "git-clone-progress";

export const onGitCloneProgress = (
  cb: EventCallback<GitCloneProgress>,
): Promise<UnlistenFn> =>
  listen<GitCloneProgress>(GIT_CLONE_PROGRESS_EVENT, (e) => cb(e.payload));

export const onSettingsSynced = (
  cb: EventCallback<SettingsPersistence>,
): Promise<UnlistenFn> =>
  listen<SettingsPersistence>("settings-synced", (e) => cb(e.payload));

export const onAuthStateChanged = (
  cb: EventCallback<AuthStatePayload>,
): Promise<UnlistenFn> =>
  listen<AuthStatePayload>("auth-state-changed", (e) => cb(e.payload));

export const onAuthStorageErrorCleared = (
  cb: EventCallback<string>,
): Promise<UnlistenFn> =>
  listen<string>("auth-storage-error-cleared", (e) => cb(e.payload));

export interface SyncStateChangedPayload {
  syncAvailable: boolean;
  authMethod: "email" | "github" | null;
}

export const onSyncStateChanged = (
  cb: EventCallback<SyncStateChangedPayload>,
): Promise<UnlistenFn> =>
  listen<SyncStateChangedPayload>("sync-state-changed", (e) => cb(e.payload));

export type ApprovalDecision =
  | { decision: "provider_option"; option_id: string }
  | {
      decision: "allow";
      updated_input?: unknown;
      updated_permissions?: unknown[];
    }
  | { decision: "allow_for_session" }
  | { decision: "deny"; message: string }
  | { decision: "cancel" };

export type SessionStatus =
  | { status: "starting" }
  | { status: "ready" }
  | { status: "running"; active_turn: string }
  | { status: "waiting_approval"; request_id: string }
  | { status: "error"; message: string }
  | { status: "closed" };

export type ContentDelta =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool_input"; tool_name: string; partial_json: string };

export interface RetainedReplyImage {
  source: string;
  path: string;
}

export type CompletedItem =
  | {
      kind: "assistant_text";
      text: string;
      retained_images?: RetainedReplyImage[];
    }
  | { kind: "assistant_thinking"; text: string }
  | { kind: "tool_use"; tool_name: string; input: unknown; tool_use_id: string }
  | {
      kind: "tool_result";
      tool_use_id: string;
      content: unknown;
      is_error: boolean;
    };

export type SubagentStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export type SubagentTaskKind = "agent" | "monitor";

export interface SubagentSnapshot {
  task_id?: string | null;
  subagent_id: string;
  parent_item_id?: string | null;
  parent_subagent_id?: string | null;
  name?: string | null;
  agent_type?: string | null;
  description?: string | null;
  task_kind?: SubagentTaskKind | null;
  model?: string | null;
  effort?: string | null;
  metadata_only?: boolean;
  status: SubagentStatus;
  activity?: string | null;
  result_text?: string | null;
  tool_use_count?: number | null;
  total_tokens?: number | null;
  cost_usd?: number | null;
  duration_ms?: number | null;
  provider_ref?: string | null;
  workflow_id?: string | null;
  phase?: string | null;
  background_task?: boolean | null;
}

export type WorkflowRunWireStatus =
  | "pending_approval"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export interface WorkflowPhaseSnapshot {
  title: string;
  detail?: string | null;
}

export interface WorkflowSnapshot {
  workflow_id: string;
  status: string;
  name?: string | null;
  description?: string | null;
  script?: string | null;
  phases?: WorkflowPhaseSnapshot[] | null;
  result_text?: string | null;
  total_tokens?: number | null;
  agent_count?: number | null;
  duration_ms?: number | null;
}

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskSnapshotItem {
  task_id: string;
  title: string;
  status: TaskStatus;
  detail?: string | null;
  blocked_by: string[];
}

export interface TasksSnapshot {
  explanation?: string | null;
  tasks: TaskSnapshotItem[];
}

export type TurnStatus =
  | { kind: "success" }
  | { kind: "error"; subtype: string; message: string }
  | { kind: "max_turns" }
  | { kind: "max_budget" };

export interface TurnUsage {
  total_cost_usd: number | null;
  duration_ms: number;
  num_turns: number;
}

/** A point-in-time reading of a thread's context-window occupancy.
 *  Mirrors the Rust `ContextUsageSnapshot`.
 *
 *  `used_tokens` is the live occupancy of the model's context window
 *  (bounded — the number the meter visualizes); `total_processed_tokens`
 *  is the provider's monotonic lifetime sum including everything
 *  compaction discarded (unbounded, text-only). After a compaction the
 *  former drops while the latter keeps climbing. Optional fields are
 *  `#[serde(default)]` on the Rust side — absent means unknown, and the
 *  UI degrades (no bar/percent without `max_tokens`) rather than
 *  guessing a denominator. */
export interface ContextUsageSnapshot {
  provider?: AgentChatProviderKind | null;
  used_tokens: number;
  total_processed_tokens?: number | null;
  max_tokens?: number | null;
  last_used_tokens?: number | null;
  compacts_automatically?: boolean | null;
}

export interface UserQuestionSet {
  id: string;
  target: string;
  source_item_id: string;
  source_turn_id: string;
  text: string;
  questions: Array<{ title: string; options: string[] }>;
  subagent_id?: string | null;
}
export type QuestionDelivery = {
  kind: "inflight" | "new_turn";
  turn_id: string;
};
export type QuestionResolution =
  | { status: "pending" | "dismissed" }
  | { status: "submitting"; submission_id: string; answers: string[] }
  | {
      status: "answered";
      submission_id: string;
      answers: string[];
      delivery: QuestionDelivery;
    }
  | {
      status: "failed" | "unknown";
      submission_id: string;
      answers: string[];
      message: string;
    };

export interface MessageNotification {
  tasks?: { provider: string; title: string }[];
  source: {
    kind: "delegated_task" | "remote_task" | "subagent" | "automation" | "system";
    task_ids: string[];
    child_thread_id?: string;
  };
  outcome: "completed" | "failed" | "cancelled" | "updated" | "unknown";
  summary: string;
}

export interface MessageProvenance {
  message_id?: string;
  created_by?: "user" | "agent" | "system";
  creation_source?: "unknown" | "desktop" | "web" | "phone" | "mcp" | "provider" | "codemux";
  sender_thread_id?: string;
  sender_title?: string;
  input_intent?: "turn_start" | "queued_turn" | "steer" | "promoted_queued_to_steer";
  notification?: MessageNotification;
  automation_id?: string;
  automation_run_id?: string;
  delivery_id?: string;
}

export type ProviderRuntimeEvent =
  | {
      type: "context_compaction_changed";
      thread_id: string;
      active: boolean;
    }
  | { type: "questions_asked"; thread_id: string; question: UserQuestionSet }
  | {
      type: "question_resolved";
      thread_id: string;
      question_id: string;
      resolution: QuestionResolution;
    }
  | {
      type: "session_configured";
      thread_id: string;
      provider_session_id: string;
    }
  | {
      type: "content_delta";
      thread_id: string;
      turn_id: string;
      delta: ContentDelta;
      subagent_id?: string | null;
    }
  | {
      type: "item_completed";
      thread_id: string;
      turn_id: string;
      item: CompletedItem;
      subagent_id?: string | null;
    }
  | {
      type: "subagent_updated";
      thread_id: string;
      subagent: SubagentSnapshot;
    }
  | {
      type: "workflow_updated";
      thread_id: string;
      workflow: WorkflowSnapshot;
    }
  | {
      type: "context_usage_updated";
      thread_id: string;
      usage: ContextUsageSnapshot;
    }
  | {
      type: "usage_recorded";
      thread_id: string;
      provider: AgentChatProviderKind;
      model: string | null;
      subagent: boolean;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      cost_usd: number | null;
      cache_write_ttl?: "1h" | "5m";
    }
  | {
      type: "plan_usage_updated";
      thread_id: string;
      provider: AgentChatProviderKind;
      windows: unknown[];
      plan_label?: string;
      auth_mode?: string;
    }
  | {
      type: "tasks_updated";
      thread_id: string;
      tasks: TasksSnapshot;
    }
  | {
      type: "turn_completed";
      thread_id: string;
      turn_id: string;
      status: TurnStatus;
      usage: TurnUsage | null;
    }
  | {
      type: "request_opened";
      thread_id: string;
      turn_id: string;
      request_id: string;
      request_kind: string;
      payload: unknown;
      tool_use_id: string | null;
      subagent_id?: string | null;
    }
  | {
      type: "request_resolved";
      thread_id: string;
      request_id: string;
      decision: ApprovalDecision;
    }
  | {
      type: "request_response_failed";
      thread_id: string;
      request_id: string;
      reason: "stale_provider_callback";
      message: string;
    }
  | {
      type: "session_state_changed";
      thread_id: string;
      status: SessionStatus;
    }
  | {
      type: "runtime_warning";
      thread_id: string | null;
      message: string;
      original_payload: unknown | null;
    }
  | {
      type: "resume_cursor_updated";
      thread_id: string;
      resume_cursor: unknown;
    }
  | (MessageProvenance & {
      type: "user_message";
      steered_turn_id?: string;
      thread_id: string;
      text: string;
      images?: Array<{ path: string; media_type?: string }>;
      client_nonce?: string;
    })
  // Follow-up queueing (mirrors `ProviderRuntimeEvent` in
  // src-tauri/src/agent_provider/events.rs). A send that arrives while a
  // turn is in flight is queued instead of rejected.
  | (MessageProvenance & {
      type: "turn_queued";
      thread_id: string;
      queued_id: string;
      client_nonce: string | null;
      text: string;
    })
  | {
      type: "queued_turn_dispatched";
      steered?: boolean;
      thread_id: string;
      queued_id: string;
      turn_id: string;
      text: string;
    }
  | {
      type: "queued_turn_cancelled" | "queued_turn_disposed";
      thread_id: string;
      queued_id: string;
    }
  | {
      type: "queued_turn_edited";
      thread_id: string;
      queued_id: string;
      text: string;
    }
  | {
      type: "queued_turns_reordered";
      thread_id: string;
      queued_ids: string[];
    }
  // Stall watchdog (mirrors `ProviderRuntimeEvent::RunStalled` in
  // src-tauri/src/agent_provider/events.rs). Emitted when a mid-turn
  // thread has produced no runtime events past the stall threshold.
  // Advisory only — transient, never persisted, and cleared by the
  // reducer on the next real activity.
  | {
      type: "run_stalled";
      thread_id: string;
      silent_for_secs: number;
    }
  | { type: "subagents_timed_out"; thread_id: string }
  // Subscription usage limit (mirrors `ProviderRuntimeEvent::UsageLimitReached`
  // in src-tauri/src/agent_provider/events.rs). The provider stopped the run
  // because the user's plan limit is exhausted. Persisted, so hydrate replays
  // it. Fields the backend omits are read as `null`.
  | {
      type: "usage_limit_reached";
      thread_id: string;
      provider: AgentChatProviderKind;
      resets_at_ms?: number | null;
      auto_resume_at_ms?: number | null;
      auto_resume_blocked_reason?: UsageResumeBlockedReason | null;
      window?: string | null;
    }
  | {
      type: "usage_resume_cancelled";
      thread_id: string;
      reason?: UsageResumeBlockedReason | null;
    }
  | {
      type: "context_handoff";
      thread_id: string;
      failed_turn: string;
    }
  | {
      type: "provider_switched";
      thread_id: string;
      from_provider: AgentChatProviderKind;
      from_model?: string | null;
      to_provider: AgentChatProviderKind;
      to_model?: string | null;
      handoff_kind: string;
      truncated?: boolean;
      copied_history?: boolean;
    };

export interface AgentChatEventPayload {
  thread_id: string;
  event: ProviderRuntimeEvent;
  persisted_id?: number | null;
  retained_images?: RetainedReplyImage[];
}

export function withRetainedImages(
  payload: AgentChatEventPayload,
): ProviderRuntimeEvent {
  const { event, retained_images } = payload;
  if (
    !retained_images?.length ||
    event.type !== "item_completed" ||
    event.item.kind !== "assistant_text"
  ) {
    return event;
  }
  return { ...event, item: { ...event.item, retained_images } };
}

export const onAgentChatReplyImagesKept = (
  cb: EventCallback<string[]>,
): Promise<UnlistenFn> =>
  listen<string[]>("agent_chat_reply_images_kept", (e) => cb(e.payload));

export const onAgentChatGlobalEvent = (
  cb: EventCallback<AgentChatEventPayload>,
): Promise<UnlistenFn> =>
  listen<AgentChatEventPayload>("agent_chat_event", (e) => cb(e.payload));

export interface AgentChatTurnCheckpointPayload {
  thread_id: string;
  checkpoint: import("./commands").AgentChatTurnCheckpointRecord;
  oldest_turn_index: number;
}

export interface AgentChatTurnCheckpointRevertedPayload {
  thread_id: string;
  turn_index: number;
  transcript_cutoff_id: number;
  remaining_checkpoints: import("./commands").AgentChatTurnCheckpointRecord[];
}

export const onAgentChatTurnCheckpoint = (
  cb: EventCallback<AgentChatTurnCheckpointPayload>,
): Promise<UnlistenFn> =>
  listen<AgentChatTurnCheckpointPayload>("agent_chat_turn_checkpoint", (e) =>
    cb(e.payload),
  );

export const onAgentChatTurnCheckpointReverted = (
  cb: EventCallback<AgentChatTurnCheckpointRevertedPayload>,
): Promise<UnlistenFn> =>
  listen<AgentChatTurnCheckpointRevertedPayload>(
    "agent_chat_turn_checkpoint_reverted",
    (e) => cb(e.payload),
  );

export const onAgentChatTurnCheckpointsInvalidated = (
  cb: EventCallback<string>,
): Promise<UnlistenFn> =>
  listen<string>("agent_chat_turn_checkpoints_invalidated", (e) =>
    cb(e.payload),
  );

export type TunnelStatus =
  | { kind: "pending" }
  | { kind: "connected"; ssh_pid: number }
  | { kind: "reconnecting"; attempt: number; delay_ms: number }
  | { kind: "circuit_open"; recent_failures: number };

export interface TunnelStatusPayload {
  workspace_id: string;
  status: TunnelStatus;
}

export const onTunnelStatusChanged = (
  cb: EventCallback<TunnelStatusPayload>,
): Promise<UnlistenFn> =>
  listen<TunnelStatusPayload>("tunnel-status-changed", (e) => cb(e.payload));

export const onFollowUpChanged = (
  cb: EventCallback<{ parent_thread_id: string }>,
): Promise<UnlistenFn> =>
  listen<{ parent_thread_id: string }>("follow-up-changed", (e) => cb(e.payload));

export interface PrWatchChangedPayload {
  thread_id: string;
  watch: import("./types").PrWatchStatus | null;
}

export interface AgentChatSessionsMergedPayload {
  survivor: string;
  merged: string[];
}

export const onAgentChatSessionsMerged = (
  cb: EventCallback<AgentChatSessionsMergedPayload>,
): Promise<UnlistenFn> =>
  listen<AgentChatSessionsMergedPayload>("agent-chat-sessions-merged", (e) => cb(e.payload));

export const onPrWatchChanged = (
  cb: EventCallback<PrWatchChangedPayload>,
): Promise<UnlistenFn> =>
  listen<PrWatchChangedPayload>("pr-watch-changed", (e) => cb(e.payload));

export interface SecretRequestsChangedPayload {
  thread_id: string;
  requests: import("./types").SecretRequest[];
}

export const onSecretRequestsChanged = (
  cb: EventCallback<SecretRequestsChangedPayload>,
): Promise<UnlistenFn> =>
  listen<SecretRequestsChangedPayload>("secret-requests-changed", (e) => cb(e.payload));
export interface WorktreeCleanupEvent {
  removed: import("./commands").StaleWorktree[];
  available: import("./commands").StaleWorktree[];
}

export const onWorktreeCleanup = (
  cb: EventCallback<WorktreeCleanupEvent>,
): Promise<UnlistenFn> =>
  listen<WorktreeCleanupEvent>("worktree-cleanup", (e) => cb(e.payload));

export const onAgentChatQueuedTurnsChanged = (
  cb: EventCallback<string>,
): Promise<UnlistenFn> =>
  listen<string>("agent-chat-queued-turns-changed", (e) => cb(e.payload));

export const onAgentChatDeliveryChanged = (cb: EventCallback<string>): Promise<UnlistenFn> =>
  listen<string>("agent_chat_delivery_changed", (e) => cb(e.payload));
