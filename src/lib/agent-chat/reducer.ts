import { messageProvenance } from "./message-provenance";
import type {
  ApprovalDecision,
  CompletedItem,
  ContentDelta,
  ContextUsageSnapshot,
  ProviderRuntimeEvent,
  SubagentSnapshot,
  WorkflowSnapshot,
} from "@/tauri/events";

import { isDelegatedId, isDelegatedRow } from "./delegation";
import { toolResultStatus } from "./codex-tool-outcome";
import {
  runtimeNoticeFromWarning,
  isIdleCompactionWarning,
  signedOutProviderFromWarning,
} from "./runtime-notice";
import {
  appendTranscriptItem,
  hasRunningSubagents,
  interruptRunningSubagents,
  isMonitorTask,
  isRunning,
  mergeSnapshot,
  newSubagentView,
  replaceTranscriptItem,
  settleSubagentsForToolResult,
  transcriptIndex,
} from "./subagents";
import {
  emptyThreadState,
  type AssistantMessageItem,
  type ChatThreadState,
  type ChatViewItem,
  type PermissionRequestItem,
  type ProviderSwitchItem,
  type ReasoningItem,
  type RuntimeNoticeItem,
  type SubagentRunItem,
  type SubagentView,
  type ToolCallItem,
  type TurnEndedItem,
  type UserMessageImage,
  type UsageLimitItem,
  type UserMessageItem,
  type WorkflowPhaseView,
  type WorkflowRunItem,
} from "./types";
import { mergeWorkflowSnapshot, newWorkflowRunItem } from "./workflows";
import { editQueuedTurn, reorderQueuedTurns } from "./queue-edits";
import {
  applyGoalFromUserMessage,
  goalStateFromMessages,
  parseGoalCommand,
} from "./goal";

const QUEUED_SEQ_BASE = 1_000_000_000;

export type Clock = () => number;
const defaultClock: Clock = () => Date.now();

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

const MAX_MESSAGES_PER_THREAD = 5_000;
const TRIM_TARGET_MESSAGES = 4_000;

function maybeCapMessages(state: ChatThreadState): ChatThreadState {
  if (state.messages.length <= MAX_MESSAGES_PER_THREAD) return state;
  if (state.streaming) return state;
  if (state.pendingRequestIds.length > 0) return state;
  if (
    state.messages.some(
      (m) =>
        m.kind === "async_question" &&
        m.resolution.status !== "answered" &&
        m.resolution.status !== "dismissed",
    )
  )
    return state;
  const drop = state.messages.length - TRIM_TARGET_MESSAGES;
  return { ...state, messages: state.messages.slice(drop) };
}

const SPECIALIZED_TOOLS = new Set(["ExitPlanMode", "AskUserQuestion"]);

const SPECIALIZED_REQUEST_KINDS = new Set(["plan", "user-input"]);

const warnedVariants = new Set<string>();
function warnOnce(variant: string, payload: unknown) {
  if (warnedVariants.has(variant)) return;
  warnedVariants.add(variant);
  console.warn(`[agent-chat reducer] unhandled event variant: ${variant}`, payload);
}

function takeSeq(state: ChatThreadState): { seq: number; next: ChatThreadState } {
  return { seq: state.nextSeq, next: { ...state, nextSeq: state.nextSeq + 1 } };
}

function replaceItem(
  messages: ChatViewItem[],
  index: number,
  next: ChatViewItem,
): ChatViewItem[] {
  return replaceTranscriptItem(messages, index, next);
}

function appendItem(messages: ChatViewItem[], item: ChatViewItem): ChatViewItem[] {
  return appendTranscriptItem(messages, item);
}

function findTrailingAssistant(
  messages: ChatViewItem[],
  turnId: string,
): { index: number; item: AssistantMessageItem } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (
      item.kind === "async_question" ||
      (item.kind === "user_message" && item.inflight)
    )
      return null;
    if (item.kind !== "assistant_message") continue;
    if (item.turn_id && item.turn_id !== turnId) return null;
    return { index: i, item };
  }
  return null;
}

function findToolCallByUseId(
  messages: ChatViewItem[],
  toolUseId: string,
): { index: number; item: ToolCallItem } | null {
  if (!transcriptIndex(messages).toolUseIds.has(toolUseId)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind === "tool_call" && item.tool_use_id === toolUseId) {
      return { index: i, item };
    }
  }
  return null;
}

function findPermissionRequest(
  messages: ChatViewItem[],
  requestId: string,
): { index: number; item: PermissionRequestItem } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind === "permission_request" && item.request_id === requestId) {
      return { index: i, item };
    }
  }
  return null;
}

function findTrailingReasoning(
  messages: ChatViewItem[],
  turnId: string,
): { index: number; item: ReasoningItem } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind !== "reasoning") continue;
    if (item.turn_id && item.turn_id !== turnId) return null;
    return { index: i, item };
  }
  return null;
}

function sealTrailingReasoningList(
  messages: ChatViewItem[],
  now: Clock,
): ChatViewItem[] {
  const lastIndex = messages.length - 1;
  const tail = messages[lastIndex];
  if (!tail || tail.kind !== "reasoning" || !tail.streaming) return messages;
  const sealed: ReasoningItem = {
    ...tail,
    streaming: false,
    duration_ms:
      tail.started_at != null
        ? Math.max(0, now() - tail.started_at)
        : tail.duration_ms,
  };
  return replaceItem(messages, lastIndex, sealed);
}

function sealTrailingReasoning(
  state: ChatThreadState,
  now: Clock,
): ChatThreadState {
  const sealed = sealTrailingReasoningList(state.messages, now);
  if (sealed === state.messages) return state;
  return { ...state, messages: sealed };
}

interface ListCtx {
  messages: ChatViewItem[];
  nextSeq: number;
}

function takeSeqList(ctx: ListCtx): { seq: number; ctx: ListCtx } {
  return {
    seq: ctx.nextSeq,
    ctx: { messages: ctx.messages, nextSeq: ctx.nextSeq + 1 },
  };
}

function appendThinkingDelta(
  ctx: ListCtx,
  text: string,
  turnId: string,
  now: Clock,
): ListCtx {
  const lastIndex = ctx.messages.length - 1;
  const tail = ctx.messages[lastIndex];
  if (
    tail &&
    tail.kind === "reasoning" &&
    tail.streaming &&
    (!tail.turn_id || tail.turn_id === turnId)
  ) {
    const next: ReasoningItem = {
      ...tail,
      turn_id: turnId,
      text: tail.text + text,
      streaming: true,
    };
    return {
      messages: replaceItem(ctx.messages, lastIndex, next),
      nextSeq: ctx.nextSeq,
    };
  }
  const { seq, ctx: c2 } = takeSeqList(ctx);
  const newReasoning: ReasoningItem = {
    kind: "reasoning",
    id: nextId("reasoning"),
    seq,
    turn_id: turnId,
    text,
    streaming: true,
    started_at: now(),
  };
  return { messages: appendItem(c2.messages, newReasoning), nextSeq: c2.nextSeq };
}

function appendTextDelta(
  ctx: ListCtx,
  text: string,
  turnId: string,
  now: Clock,
): ListCtx {
  const messages = sealTrailingReasoningList(ctx.messages, now);
  const tail = messages[messages.length - 1];
  if (
    tail &&
    tail.kind === "assistant_message" &&
    tail.streaming &&
    (!tail.turn_id || tail.turn_id === turnId)
  ) {
    if (text.length === 0) return ctx;
    const next: AssistantMessageItem = {
      ...tail,
      turn_id: turnId,
      text: tail.text + text,
      streaming: true,
    };
    return {
      messages: replaceItem(messages, messages.length - 1, next),
      nextSeq: ctx.nextSeq,
    };
  }
  if (text.trim().length === 0) return ctx;
  const { seq, ctx: c2 } = takeSeqList({ messages, nextSeq: ctx.nextSeq });
  const newAssistant: AssistantMessageItem = {
    kind: "assistant_message",
    id: nextId("assistant"),
    seq,
    turn_id: turnId,
    text,
    streaming: true,
    created_at: now(),
  };
  return { messages: appendItem(c2.messages, newAssistant), nextSeq: c2.nextSeq };
}

function applyContentDeltaToList(
  ctx: ListCtx,
  delta: ContentDelta,
  turnId: string,
  now: Clock,
): ListCtx {
  if (delta.kind === "thinking") {
    return appendThinkingDelta(ctx, delta.text, turnId, now);
  }
  if (delta.kind === "text") {
    return appendTextDelta(ctx, delta.text, turnId, now);
  }
  return ctx;
}

function applyCompletedItemToList(
  ctx: ListCtx,
  item: CompletedItem,
  turnId: string,
  now: Clock,
): ListCtx {
  switch (item.kind) {
    case "assistant_text": {
      const messages = sealTrailingReasoningList(ctx.messages, now);
      const existing = findTrailingAssistant(messages, turnId);
      if (existing && existing.item.streaming) {
        const next: AssistantMessageItem = {
          ...existing.item,
          turn_id: turnId,
          text: item.text,
          streaming: false,
          ...(item.retained_images?.length
            ? { retained_images: item.retained_images }
            : {}),
        };
        return {
          messages: replaceItem(messages, existing.index, next),
          nextSeq: ctx.nextSeq,
        };
      }
      if (item.text.length === 0) {
        return { messages, nextSeq: ctx.nextSeq };
      }
      const { seq, ctx: c2 } = takeSeqList({ messages, nextSeq: ctx.nextSeq });
      const newAssistant: AssistantMessageItem = {
        kind: "assistant_message",
        id: nextId("assistant"),
        seq,
        turn_id: turnId,
        text: item.text,
        streaming: false,
        created_at: now(),
        ...(item.retained_images?.length
          ? { retained_images: item.retained_images }
          : {}),
      };
      return { messages: appendItem(c2.messages, newAssistant), nextSeq: c2.nextSeq };
    }
    case "assistant_thinking": {
      const found = findTrailingReasoning(ctx.messages, turnId);
      if (found && found.item.streaming) {
        const finalized: ReasoningItem = {
          ...found.item,
          turn_id: turnId,
          text: item.text,
          streaming: false,
          duration_ms:
            found.item.started_at != null
              ? Math.max(0, now() - found.item.started_at)
              : found.item.duration_ms,
        };
        return {
          messages: replaceItem(ctx.messages, found.index, finalized),
          nextSeq: ctx.nextSeq,
        };
      }
      const { seq, ctx: c2 } = takeSeqList(ctx);
      const newReasoning: ReasoningItem = {
        kind: "reasoning",
        id: nextId("reasoning"),
        seq,
        turn_id: turnId,
        text: item.text,
        streaming: false,
      };
      return { messages: appendItem(c2.messages, newReasoning), nextSeq: c2.nextSeq };
    }
    case "tool_use": {
      const messages = sealTrailingReasoningList(ctx.messages, now);
      if (SPECIALIZED_TOOLS.has(item.tool_name)) {
        return { messages, nextSeq: ctx.nextSeq };
      }
      const found = findToolCallByUseId(messages, item.tool_use_id);
      if (found) {
        const next: ToolCallItem = {
          ...found.item,
          turn_id: turnId,
          tool_name: item.tool_name,
          input: item.input,
          started_at: found.item.started_at ?? now(),
        };
        return {
          messages: replaceItem(messages, found.index, next),
          nextSeq: ctx.nextSeq,
        };
      }
      const { seq, ctx: c2 } = takeSeqList({ messages, nextSeq: ctx.nextSeq });
      const priorRequest =
        transcriptIndex(c2.messages).permissionRequestCount > 0
          ? c2.messages.find(
              (m): m is PermissionRequestItem =>
                m.kind === "permission_request" &&
                m.tool_use_id === item.tool_use_id,
            )
          : undefined;
      const newToolCall: ToolCallItem = {
        kind: "tool_call",
        id: nextId("tool"),
        seq,
        turn_id: turnId,
        tool_use_id: item.tool_use_id,
        tool_name: item.tool_name,
        input: item.input,
        status: "running",
        result_content: null,
        approval_request_id: priorRequest?.request_id ?? null,
        started_at: now(),
      };
      return { messages: appendItem(c2.messages, newToolCall), nextSeq: c2.nextSeq };
    }
    case "tool_result": {
      const messages = sealTrailingReasoningList(ctx.messages, now);
      const found = findToolCallByUseId(messages, item.tool_use_id);
      if (found) {
        const next: ToolCallItem = {
          ...found.item,
          status: toolResultStatus(item),
          result_content: item.content,
          completed_at: now(),
        };
        return {
          messages: replaceItem(messages, found.index, next),
          nextSeq: ctx.nextSeq,
        };
      }
      const specializedPending =
        transcriptIndex(messages).permissionRequestCount > 0
          ? messages.find(
              (m): m is PermissionRequestItem =>
                m.kind === "permission_request" &&
                m.tool_use_id === item.tool_use_id &&
                SPECIALIZED_REQUEST_KINDS.has(m.request_kind),
            )
          : undefined;
      if (specializedPending) {
        return { messages, nextSeq: ctx.nextSeq };
      }
      const { seq, ctx: c2 } = takeSeqList({ messages, nextSeq: ctx.nextSeq });
      const placeholder: ToolCallItem = {
        kind: "tool_call",
        id: nextId("tool"),
        seq,
        turn_id: turnId,
        tool_use_id: item.tool_use_id,
        tool_name: "(pending)",
        input: null,
        status: toolResultStatus(item),
        result_content: item.content,
        approval_request_id: null,
        completed_at: now(),
      };
      return { messages: appendItem(c2.messages, placeholder), nextSeq: c2.nextSeq };
    }
    default: {
      warnOnce(
        `item_completed/${(item as { kind: string }).kind}`,
        item,
      );
      return ctx;
    }
  }
}

function locateOrCreateSubagent(
  state: ChatThreadState,
  subagentId: string,
  turnId: string | null,
  now: Clock,
): {
  messages: ChatViewItem[];
  nextSeq: number;
  cardIndex: number;
  subIndex: number;
} {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const card = state.messages[i];
    if (card.kind !== "subagent_run") continue;
    const subIndex = card.subagents.findIndex((s) => s.id === subagentId);
    if (subIndex >= 0) {
      return {
        messages: state.messages,
        nextSeq: state.nextSeq,
        cardIndex: i,
        subIndex,
      };
    }
  }

  const sealed = sealTrailingReasoningList(state.messages, now);
  const tailIndex = sealed.length - 1;
  const tail = sealed[tailIndex];
  const view = newSubagentView(subagentId, now());
  const delegated = isDelegatedId(subagentId);
  if (
    tail &&
    tail.kind === "subagent_run" &&
    tail.subagents.every((sub) => isDelegatedRow(sub) === delegated)
  ) {
    const nextCard: SubagentRunItem = {
      ...tail,
      subagents: [...tail.subagents, view],
    };
    return {
      messages: replaceItem(sealed, tailIndex, nextCard),
      nextSeq: state.nextSeq,
      cardIndex: tailIndex,
      subIndex: nextCard.subagents.length - 1,
    };
  }
  const newCard: SubagentRunItem = {
    kind: "subagent_run",
    id: nextId("subrun"),
    seq: state.nextSeq,
    turn_id: turnId,
    subagents: [view],
  };
  return {
    messages: appendItem(sealed, newCard),
    nextSeq: state.nextSeq + 1,
    cardIndex: sealed.length,
    subIndex: 0,
  };
}

function replaceSubagent(
  messages: ChatViewItem[],
  cardIndex: number,
  subIndex: number,
  nextView: SubagentView,
): ChatViewItem[] {
  const card = messages[cardIndex];
  if (card.kind !== "subagent_run") return messages;
  const subs = card.subagents.slice();
  subs[subIndex] = nextView;
  return replaceItem(messages, cardIndex, { ...card, subagents: subs });
}

function hasWorkflows(messages: ChatViewItem[]): boolean {
  return transcriptIndex(messages).workflowCount > 0;
}

function findWorkflow(
  messages: ChatViewItem[],
  workflowId: string,
): { index: number; item: WorkflowRunItem } | null {
  if (!hasWorkflows(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind === "workflow_run" && item.workflowId === workflowId) {
      return { index: i, item };
    }
  }
  return null;
}

function findWorkflowByApprovalRequestId(
  messages: ChatViewItem[],
  requestId: string,
): { index: number; item: WorkflowRunItem } | null {
  if (!hasWorkflows(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind === "workflow_run" && item.approvalRequestId === requestId) {
      return { index: i, item };
    }
  }
  return null;
}

function findSubagentInWorkflows(
  messages: ChatViewItem[],
  subagentId: string,
): { itemIndex: number; phaseIndex: number; subIndex: number } | null {
  if (!hasWorkflows(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind !== "workflow_run") continue;
    for (let p = 0; p < item.phases.length; p++) {
      const subIndex = item.phases[p].agents.findIndex((a) => a.id === subagentId);
      if (subIndex >= 0) return { itemIndex: i, phaseIndex: p, subIndex };
    }
  }
  return null;
}

function workflowPhaseKeyFor(item: WorkflowRunItem, hint: string | null | undefined): string {
  if (hint) return hint;
  const last = item.plannedPhases[item.plannedPhases.length - 1];
  return last?.title ?? "Run";
}

function replaceWorkflowSubagent(
  messages: ChatViewItem[],
  itemIndex: number,
  phaseIndex: number,
  subIndex: number,
  nextView: SubagentView,
): ChatViewItem[] {
  const item = messages[itemIndex];
  if (item.kind !== "workflow_run") return messages;
  const phase = item.phases[phaseIndex];
  const agents = phase.agents.slice();
  agents[subIndex] = nextView;
  const phases = item.phases.slice();
  phases[phaseIndex] = { ...phase, agents };
  return replaceItem(messages, itemIndex, { ...item, phases });
}

/** Merge a workflow-attributed `subagent_updated` snapshot into the
 *  matching `WorkflowRunItem`'s phases, creating both the phase bucket
 *  and the subagent view on first sight. Falls back to the generic
 *  `subagent_run` routing when the workflow item hasn't landed yet (an
 *  out-of-order snapshot) so the update is never dropped. */
function applyWorkflowSubagentUpdated(
  state: ChatThreadState,
  snap: SubagentSnapshot,
  now: Clock,
): ChatThreadState {
  const existing = findSubagentInWorkflows(state.messages, snap.subagent_id);
  if (existing) {
    const item = state.messages[existing.itemIndex];
    if (item.kind !== "workflow_run") return state;
    const sub = item.phases[existing.phaseIndex].agents[existing.subIndex];
    const nextView = mergeSnapshot(sub, snap, now());
    return {
      ...state,
      messages: replaceWorkflowSubagent(
        state.messages,
        existing.itemIndex,
        existing.phaseIndex,
        existing.subIndex,
        nextView,
      ),
    };
  }
  const found = snap.workflow_id ? findWorkflow(state.messages, snap.workflow_id) : null;
  if (!found) return applyGenericSubagentUpdated(state, snap, now);
  const phaseKey = workflowPhaseKeyFor(found.item, snap.phase);
  const view = mergeSnapshot(
    newSubagentView(snap.subagent_id, now()),
    snap,
    now(),
  );
  const phaseIndex = found.item.phases.findIndex((p) => p.title === phaseKey);
  const phases =
    phaseIndex >= 0
      ? found.item.phases.map((p, i) =>
          i === phaseIndex ? { ...p, agents: [...p.agents, view] } : p,
        )
      : [...found.item.phases, { title: phaseKey, detail: null, agents: [view] }];
  return {
    ...state,
    messages: replaceItem(state.messages, found.index, { ...found.item, phases }),
  };
}

function stopRunningWorkflows(messages: ChatViewItem[]): ChatViewItem[] {
  if (!hasWorkflows(messages)) return messages;
  let next = messages;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.kind !== "workflow_run") continue;
    if (m.status !== "running" && m.status !== "pending_approval") continue;
    next = replaceItem(next, i, { ...m, status: "stopped" });
  }
  return next;
}

function settleWorkflowForToolResult(
  messages: ChatViewItem[],
  toolUseId: string,
  isError: boolean,
): ChatViewItem[] {
  const found = findWorkflow(messages, toolUseId);
  if (!found) return messages;
  if (
    found.item.status !== "running" &&
    found.item.status !== "pending_approval"
  ) {
    return messages;
  }
  const agentTarget: SubagentView["status"] = isError
    ? "interrupted"
    : "completed";
  const phases: WorkflowPhaseView[] = found.item.phases.map((p) => {
    let phaseChanged = false;
    const agents: SubagentView[] = p.agents.map((a) => {
      if (a.status === "running" || a.status === "pending") {
        phaseChanged = true;
        return { ...a, status: agentTarget, statusAssumed: true };
      }
      return a;
    });
    return phaseChanged ? { ...p, agents } : p;
  });
  const nextItem: WorkflowRunItem = {
    ...found.item,
    status: isError ? "failed" : "completed",
    phases,
  };
  return replaceItem(messages, found.index, nextItem);
}

function applyContextUsage(
  state: ChatThreadState,
  usage: ContextUsageSnapshot,
): ChatThreadState {
  const used = usage.used_tokens;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) {
    return state;
  }
  const previous = state.contextUsage;
  const prevTotal = (previous?.provider ?? null) === (usage.provider ?? null)
    ? finiteOrNull(previous?.total_processed_tokens)
    : null;
  const nextTotal = finiteOrNull(usage.total_processed_tokens);
  const total =
    prevTotal !== null && (nextTotal === null || nextTotal < prevTotal)
      ? prevTotal
      : nextTotal;
  return {
    ...state,
    contextUsage: { ...usage, total_processed_tokens: total },
  };
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function applyWorkflowUpdated(
  state: ChatThreadState,
  snap: WorkflowSnapshot,
  now: Clock,
): ChatThreadState {
  const sealed = sealTrailingReasoning(state, now);
  const found = findWorkflow(sealed.messages, snap.workflow_id);
  if (found) {
    const next = mergeWorkflowSnapshot(found.item, snap);
    return { ...sealed, messages: replaceItem(sealed.messages, found.index, next) };
  }
  const { seq, next: seqBumped } = takeSeq(sealed);
  const item = newWorkflowRunItem(nextId("workflow"), seq, now(), snap);
  return {
    ...seqBumped,
    messages: appendItem(seqBumped.messages, {
      ...item,
      turn_id: trailingTurnId(seqBumped.messages),
    }),
  };
}

const MAX_SUBAGENT_ITEMS = 2_000;
const TRIM_TARGET_SUBAGENT_ITEMS = 1_600;

function capSubagentItems(items: ChatViewItem[]): ChatViewItem[] {
  if (items.length <= MAX_SUBAGENT_ITEMS) return items;
  return [items[0], ...items.slice(items.length - (TRIM_TARGET_SUBAGENT_ITEMS - 1))];
}

function routeSubagentItem(
  state: ChatThreadState,
  subagentId: string,
  turnId: string,
  build: (ctx: ListCtx) => ListCtx,
  now: Clock,
): ChatThreadState {
  const wfLoc = findSubagentInWorkflows(state.messages, subagentId);
  if (wfLoc) {
    const item = state.messages[wfLoc.itemIndex];
    if (item.kind !== "workflow_run") return state;
    const sub = item.phases[wfLoc.phaseIndex].agents[wfLoc.subIndex];
    const ctx = build({ messages: sub.items, nextSeq: state.nextSeq });
    if (ctx.messages === sub.items && ctx.nextSeq === state.nextSeq) return state;
    const nextView: SubagentView = { ...sub, items: capSubagentItems(ctx.messages) };
    return {
      ...state,
      nextSeq: ctx.nextSeq,
      messages: replaceWorkflowSubagent(
        state.messages,
        wfLoc.itemIndex,
        wfLoc.phaseIndex,
        wfLoc.subIndex,
        nextView,
      ),
    };
  }
  const loc = locateOrCreateSubagent(state, subagentId, turnId, now);
  const card = loc.messages[loc.cardIndex];
  if (card.kind !== "subagent_run") return state;
  const sub = card.subagents[loc.subIndex];
  const ctx = build({ messages: sub.items, nextSeq: loc.nextSeq });
  if (ctx.messages === sub.items && ctx.nextSeq === loc.nextSeq) {
    if (loc.messages === state.messages) return state;
    return { ...state, messages: loc.messages, nextSeq: loc.nextSeq };
  }
  const nextView: SubagentView = {
    ...sub,
    items: capSubagentItems(ctx.messages),
  };
  return {
    ...state,
    nextSeq: ctx.nextSeq,
    messages: replaceSubagent(loc.messages, loc.cardIndex, loc.subIndex, nextView),
  };
}

function hasLiveDelegatedWork(messages: ChatViewItem[]): boolean {
  if (!hasRunningSubagents(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind === "user_message") {
      if (!item.queued && !item.inflight) return false;
      continue;
    }
    if (item.kind !== "subagent_run") continue;
    for (const sub of item.subagents) {
      if (
        isRunning(sub) &&
        !sub.backgroundTask &&
        !isMonitorTask(sub) &&
        !isDelegatedRow(sub)
      ) {
        return true;
      }
    }
  }
  return false;
}

function trailingTurnEndIndex(messages: ChatViewItem[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind === "subagent_run") continue;
    if (item.kind === "user_message" && (item.queued || item.inflight))
      continue;
    return item.kind === "turn_ended" ? i : -1;
  }
  return -1;
}

function settleRunningToolCalls(
  messages: ChatViewItem[],
  cutOff: (call: ToolCallItem) => boolean,
  now: Clock,
  wholeTranscript = false,
): ChatViewItem[] {
  let next = messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === "turn_ended" && !wholeTranscript) break;
    if (m.kind === "tool_call" && m.status === "running" && cutOff(m)) {
      next = replaceItem(next, i, { ...m, status: "unconfirmed", completed_at: now() });
    }
  }
  return next;
}

function settleCutOffToolCalls(
  messages: ChatViewItem[],
  turnId: string | null | undefined,
  now: Clock,
): ChatViewItem[] {
  if (!turnId) return messages;
  return settleRunningToolCalls(
    messages,
    (call) => !!call.turn_id && call.turn_id !== turnId,
    now,
  );
}

function reopenInterimTurnEnd(
  messages: ChatViewItem[],
  reopen = true,
): {
  messages: ChatViewItem[];
  interim: boolean;
} {
  const i = trailingTurnEndIndex(messages);
  if (i < 0) return { messages, interim: false };
  const item = messages[i] as TurnEndedItem;
  if (item.interim) return { messages, interim: true };
  if (item.status.kind !== "success" || !reopen) return { messages, interim: false };
  return {
    messages: replaceItem(messages, i, { ...item, interim: true }),
    interim: true,
  };
}

function settleInterimTurnEnd(messages: ChatViewItem[]): ChatViewItem[] {
  const i = trailingTurnEndIndex(messages);
  if (i < 0) return messages;
  const item = messages[i];
  if (item.kind !== "turn_ended" || !item.interim) return messages;
  const { interim: _dropped, ...rest } = item;
  return replaceItem(messages, i, rest);
}

function trailingTurnId(messages: ChatViewItem[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if ("turn_id" in m && m.turn_id) return m.turn_id;
  }
  return null;
}

function applySubagentUpdated(
  state: ChatThreadState,
  snap: SubagentSnapshot,
  now: Clock,
): ChatThreadState {
  return applyWorkflowSubagentUpdated(state, snap, now);
}

function applyGenericSubagentUpdated(
  state: ChatThreadState,
  snap: SubagentSnapshot,
  now: Clock,
): ChatThreadState {
  const turnId = trailingTurnId(state.messages);
  const loc = locateOrCreateSubagent(state, snap.subagent_id, turnId, now);
  const card = loc.messages[loc.cardIndex];
  if (card.kind !== "subagent_run") return state;
  const sub = card.subagents[loc.subIndex];
  const nextView = mergeSnapshot(sub, snap, now());
  return {
    ...state,
    nextSeq: loc.nextSeq,
    messages: replaceSubagent(loc.messages, loc.cardIndex, loc.subIndex, nextView),
  };
}

export function hasUserMessageNonce(
  state: ChatThreadState,
  nonce: string,
): boolean {
  return state.messages.some(
    (m) => m.kind === "user_message" && m.clientNonce === nonce,
  );
}

function appendUserMessageLocal(
  state: ChatThreadState,
  text: string,
  now: Clock,
  clientNonce?: string,
  images?: UserMessageImage[],
  provenance?: import("@/tauri/events").MessageProvenance,
): ChatThreadState {
  let sealed = sealTrailingReasoning(state, now);
  const afterHold = settleInterimTurnEnd(sealed.messages);
  if (!state.streaming || afterHold !== sealed.messages) {
    const settled = interruptRunningSubagents(
      stopRunningWorkflows(afterHold),
      now(),
    );
    if (settled !== sealed.messages) sealed = { ...sealed, messages: settled };
  }
  const { seq, next } = takeSeq(sealed);
  const item: UserMessageItem = {
    ...provenance,
    kind: "user_message",
    id: nextId("user"),
    seq,
    text,
    created_at: now(),
    ...(clientNonce ? { clientNonce } : {}),
    ...(images && images.length > 0 ? { images } : {}),
  };
  const appended: ChatThreadState = {
    ...next,
    interrupted: false,
    usageLimit: null,
    // A user turn with no completion after it is the definition of an
    // unsettled tail. Set optimistically for the same reason the bubble is:
    // a remount before the turn's first output must not read the thread as
    // settled. The persisted `user_message` row folds through here too and
    // is deduped by nonce, so live and replay agree.
    turnUnsettled: true,
    messages: appendItem(next.messages, item),
  };
  return applyGoalFromUserMessage(appended, item, now());
}

export function appendUserMessage(
  state: ChatThreadState,
  text: string,
  now: Clock = defaultClock,
  clientNonce?: string,
  images?: UserMessageImage[],
): ChatThreadState {
  return maybeCapMessages(
    appendUserMessageLocal(state, text, now, clientNonce, images),
  );
}

export function removeUserMessageByNonce(
  state: ChatThreadState,
  clientNonce: string,
  restoreInterrupted = false,
): ChatThreadState {
  const idx = state.messages.findIndex(
    (m) => m.kind === "user_message" && m.clientNonce === clientNonce,
  );
  if (idx < 0) {
    return restoreInterrupted && !state.interrupted
      ? { ...state, interrupted: true }
      : state;
  }
  const messages = state.messages.filter((_, i) => i !== idx);
  const removed = state.messages[idx] as UserMessageItem;
  const command = parseGoalCommand(removed.text);
  const goalFields =
    command && command.kind !== "control"
      ? goalStateFromMessages(messages)
      : null;
  const next = { ...state, ...goalFields, messages };
  return restoreInterrupted ? { ...next, interrupted: true } : next;
}

function findQueuedUserMessage(
  messages: ChatViewItem[],
  queuedId: string,
): number {
  return messages.findIndex(
    (m) => m.kind === "user_message" && m.queued?.queuedId === queuedId,
  );
}

function promoteQueuedUserMessage(
  state: ChatThreadState,
  index: number,
  now: Clock,
): ChatThreadState {
  const existing = state.messages[index];
  if (existing?.kind !== "user_message" || !existing.queued) return state;
  const { seq, next } = takeSeq(state);
  const { queued: _dropped, ...rest } = existing;
  const promoted: UserMessageItem = {
    ...rest,
    seq,
    created_at: now(),
  };
  const dispatched: ChatThreadState = {
    ...next,
    interrupted: false,
    usageLimit: null,
    turnUnsettled: true,
    messages: replaceItem(next.messages, index, promoted),
  };
  return applyGoalFromUserMessage(dispatched, promoted, now());
}

/**
 * Local-only action: mark a permission request as "responding" so the
 * UI can render a pending state while the Tauri invoke is in flight.
 */
export function markRequestResponding(
  state: ChatThreadState,
  requestId: string,
  decision: ApprovalDecision,
): ChatThreadState {
  const found = findPermissionRequest(state.messages, requestId);
  if (!found) return state;
  return {
    ...state,
    messages: replaceItem(state.messages, found.index, {
      ...found.item,
      resolution: { state: "responding", decision },
    }),
  };
}

export function markRequestPending(
  state: ChatThreadState,
  requestId: string,
): ChatThreadState {
  const found = findPermissionRequest(state.messages, requestId);
  if (!found || found.item.resolution.state !== "responding") return state;
  return {
    ...state,
    messages: replaceItem(state.messages, found.index, {
      ...found.item,
      resolution: { state: "pending" },
    }),
  };
}

export function markRequestResolved(
  state: ChatThreadState,
  requestId: string,
  decision: ApprovalDecision,
): ChatThreadState {
  const found = findPermissionRequest(state.messages, requestId);
  if (!found) return state;
  return {
    ...state,
    messages: replaceItem(state.messages, found.index, {
      ...found.item,
      resolution: { state: "resolved", decision },
    }),
    pendingRequestIds: state.pendingRequestIds.filter((id) => id !== requestId),
  };
}

export function applyEvent(
  state: ChatThreadState,
  event: ProviderRuntimeEvent,
  now: Clock = defaultClock,
): ChatThreadState {
  return maybeCapMessages(applyEventInner(state, event, now));
}

function applyEventInner(
  state: ChatThreadState,
  event: ProviderRuntimeEvent,
  now: Clock,
): ChatThreadState {
  if (event.type !== "run_stalled" && state.stalled !== null) {
    state = { ...state, stalled: null };
  }
  if (
    state.compacting &&
    (event.type === "turn_completed" ||
      (event.type === "session_state_changed" && event.status.status !== "running"))
  ) {
    state = { ...state, compacting: false };
  }
  switch (event.type) {
    case "context_compaction_changed":
      return state.compacting === event.active
        ? state
        : { ...state, compacting: event.active };
    case "questions_asked": {
      if (
        state.messages.some(
          (m) =>
            m.kind === "async_question" && m.question.id === event.question.id,
        )
      )
        return state;
      const { seq, next } = takeSeq(state);
      return {
        ...next,
        messages: [
          ...next.messages,
          {
            kind: "async_question",
            id: event.question.id,
            seq,
            question: event.question,
            resolution: { status: "pending" },
          },
        ],
      };
    }
    case "question_resolved": {
      const index = state.messages.findIndex(
        (m) =>
          m.kind === "async_question" && m.question.id === event.question_id,
      );
      const question = state.messages[index];
      if (question?.kind !== "async_question") return state;
      if (question.resolution.status === "answered") return state;
      let next = {
        ...state,
        messages: replaceItem(state.messages, index, {
          ...question,
          resolution: event.resolution,
        }),
      };
      if (event.resolution.status !== "answered") return next;
      const resolution = event.resolution;
      if (hasUserMessageNonce(next, resolution.submission_id)) return next;
      const text = question.question.questions
        .map((q, i) => `${q.title}\n${resolution.answers[i] ?? ""}`)
        .join("\n\n");
      const inflight = resolution.delivery.kind === "inflight";
      if (!inflight) {
        next = appendUserMessageLocal(
          next,
          text,
          now,
          resolution.submission_id,
        );
        if (
          next.messages.some(
            (m) =>
              m.kind === "turn_ended" &&
              m.turn_id === resolution.delivery.turn_id &&
              !m.interim,
          )
        )
          next = { ...next, turnUnsettled: false };
        const last = next.messages[next.messages.length - 1];
        if (last?.kind === "user_message")
          next.messages = replaceItem(next.messages, next.messages.length - 1, {
            ...last,
            in_reply_to: event.question_id,
            turn_id: resolution.delivery.turn_id,
          });
        return next;
      }
      const { seq, next: bumped } = takeSeq(next);
      return {
        ...bumped,
        messages: [
          ...bumped.messages,
          {
            kind: "user_message",
            id: nextId("user"),
            seq,
            text,
            inflight: true,
            in_reply_to: event.question_id,
            turn_id: resolution.delivery.turn_id,
            clientNonce: resolution.submission_id,
            created_at: now(),
          },
        ],
      };
    }
    case "run_stalled": {
      const next = { silentForSecs: event.silent_for_secs };
      if (state.stalled && state.stalled.silentForSecs === next.silentForSecs) {
        return state;
      }
      return { ...state, stalled: next };
    }

    case "user_message": {
      if (event.steered_turn_id) {
        const index = state.messages.findIndex((item) =>
          item.kind === "user_message" && ((!!event.message_id && item.message_id === event.message_id) ||
          (!!event.client_nonce && item.clientNonce === event.client_nonce)),
        );
        const existing = state.messages[index];
        const previous = existing?.kind === "user_message" ? existing : undefined;
        const needsSequence = !previous || !!previous.queued;
        const item: UserMessageItem = {
          ...previous,
          ...messageProvenance(event),
          kind: "user_message",
          id: previous?.id ?? nextId("user"),
          seq: needsSequence ? state.nextSeq : previous.seq,
          text: event.text,
          clientNonce: event.client_nonce,
          created_at: previous?.created_at ?? now(),
          queued: undefined,
          inflight: true,
          turn_id: event.steered_turn_id,
          images: event.images?.map((image) => ({
            src: image.path, mediaType: image.media_type,
          })) ?? previous?.images,
        };
        return {
          ...state,
          nextSeq: needsSequence ? state.nextSeq + 1 : state.nextSeq,
          messages: index >= 0
            ? replaceItem(state.messages, index, item)
            : appendItem(state.messages, item),
        };
      }
      if (event.message_id || event.client_nonce) {
        const existingIdx = state.messages.findIndex(
          (m) =>
            m.kind === "user_message" &&
            ((!!event.message_id && m.message_id === event.message_id) ||
             (!!event.client_nonce && m.clientNonce === event.client_nonce)),
        );
        if (existingIdx >= 0) {
          const next = promoteQueuedUserMessage(state, existingIdx, now);
          const existing = next.messages[existingIdx] as UserMessageItem;
          return { ...next, messages: replaceItem(next.messages, existingIdx, { ...existing, ...messageProvenance(event), text: event.text }) };
        }
      }
      const images: UserMessageImage[] | undefined = event.images?.map(
        (image) => ({ src: image.path, mediaType: image.media_type }),
      );
      return appendUserMessageLocal(
        state,
        event.text,
        now,
        event.client_nonce,
        images,
        messageProvenance(event),
      );
    }

    case "session_configured": {
      return state;
    }

    case "subagents_timed_out": {
      const settled = settleInterimTurnEnd(state.messages);
      if (settled === state.messages) return state;
      return {
        ...state,
        streaming: false,
        messages: interruptRunningSubagents(settled, now(), false),
      };
    }

    case "session_state_changed": {
      const status = event.status;
      if (status.status === "running") {
        if (state.streaming && !state.interrupted) return state;
        return { ...state, streaming: true, interrupted: false };
      }
      if (status.status === "ready") {
        const settled = settleInterimTurnEnd(state.messages);
        if (!state.streaming && settled === state.messages) return state;
        return {
          ...state,
          streaming: false,
          messages: settled !== state.messages
            ? interruptRunningSubagents(settled, now(), false)
            : settled,
        };
      }
      if (status.status === "closed" || status.status === "error") {
        const settled = interruptRunningSubagents(
          stopRunningWorkflows(state.messages),
          now(),
        );
        const interrupted =
          status.status === "error" && state.streaming ? true : state.interrupted;
        // A session ERROR carries the cause of death ("claude-agent
        // sidecar exited unexpectedly", "opencode server unreachable").
        // That message used to be discarded here, leaving the user with
        // a bare "Run interrupted" and no explanation — surface it as an
        // inline error notice instead. The backend persists this event
        // (see `should_persist_event`), so hydrate replays the cause
        // after a restart too. Skip only when the immediately preceding
        // notice is the identical message (a session that errors twice
        // in a row without intervening activity adds nothing new).
        if (status.status === "error" && status.message) {
          const message = `Session error: ${status.message}`;
          const last = settled[settled.length - 1];
          if (
            !(
              last &&
              last.kind === "runtime_notice" &&
              last.message === message
            )
          ) {
            const sealed = sealTrailingReasoning(
              { ...state, messages: settled },
              now,
            );
            const { seq, next } = takeSeq(sealed);
            const item: RuntimeNoticeItem = {
              kind: "runtime_notice",
              id: nextId("notice"),
              seq,
              message,
              severity: "error",
            };
            return {
              ...next,
              streaming: false,
              interrupted,
              messages: appendItem(next.messages, item),
            };
          }
        }
        if (
          settled === state.messages &&
          !state.streaming &&
          interrupted === state.interrupted
        ) {
          return state;
        }
        return { ...state, streaming: false, interrupted, messages: settled };
      }
      return state;
    }

    case "content_delta": {
      const delta = event.delta;
      if (event.subagent_id) {
        return routeSubagentItem(
          state,
          event.subagent_id,
          event.turn_id,
          (ctx) => applyContentDeltaToList(ctx, delta, event.turn_id, now),
          now,
        );
      }
      if (delta.kind === "tool_input") {
        const reopened = reopenInterimTurnEnd(state.messages);
        if (!reopened.interim) return state;
        if (reopened.messages === state.messages && state.streaming) {
          return state;
        }
        return { ...state, streaming: true, messages: reopened.messages };
      }
      const ctx = applyContentDeltaToList(
        {
          messages: reopenInterimTurnEnd(state.messages).messages,
          nextSeq: state.nextSeq,
        },
        delta,
        event.turn_id,
        now,
      );
      return {
        ...state,
        streaming: true,
        interrupted: false,
        messages: ctx.messages,
        nextSeq: ctx.nextSeq,
      };
    }

    case "item_completed": {
      const item = event.item;
      if (event.subagent_id) {
        return routeSubagentItem(
          state,
          event.subagent_id,
          event.turn_id,
          (ctx) => applyCompletedItemToList(ctx, item, event.turn_id, now),
          now,
        );
      }
      const lateResult =
        item.kind === "tool_result" &&
        transcriptIndex(state.messages).toolUseIds.has(item.tool_use_id);
      const reopened = reopenInterimTurnEnd(state.messages, !lateResult);
      const ctx = applyCompletedItemToList(
        { messages: reopened.messages, nextSeq: state.nextSeq },
        item,
        event.turn_id,
        now,
      );
      let messages =
        item.kind === "tool_result"
          ? ctx.messages
          : settleCutOffToolCalls(ctx.messages, event.turn_id, now);
      if (item.kind === "tool_result") {
        const status = toolResultStatus(item);
        if (status !== "unconfirmed") {
          messages = settleSubagentsForToolResult(
            messages,
            item.tool_use_id,
            status === "error",
            now(),
          );
          messages = settleWorkflowForToolResult(
            messages,
            item.tool_use_id,
            status === "error",
          );
        }
      }
      const streaming = reopened.interim || state.streaming;
      if (
        messages === state.messages &&
        ctx.nextSeq === state.nextSeq &&
        streaming === state.streaming
      ) {
        return state;
      }
      return {
        ...state,
        streaming,
        messages,
        nextSeq: ctx.nextSeq,
      };
    }

    case "subagent_updated": {
      return applySubagentUpdated(state, event.subagent, now);
    }

    case "workflow_updated": {
      return applyWorkflowUpdated(state, event.workflow, now);
    }

    case "context_usage_updated": {
      return applyContextUsage(state, event.usage);
    }

    case "tasks_updated": {
      return { ...state, tasks: event.tasks, tasksUpdatedAt: now() };
    }

    case "turn_completed": {
      state = sealTrailingReasoning(state, now);
      let messages = state.messages;
      for (let i = 0; i < messages.length; i++) {
        const item = messages[i];
        if (item.kind === "tool_call" && item.turn_id === event.turn_id && item.status === "running"
          && item.input && typeof item.input === "object" && "hermesAcp" in item.input) {
          messages = replaceItem(messages, i, { ...item, status: "unconfirmed", completed_at: now() });
        }
      }
      const existing = findTrailingAssistant(messages, event.turn_id);
      if (existing && existing.item.streaming) {
        const sealed: AssistantMessageItem = {
          ...existing.item,
          streaming: false,
        };
        messages = replaceItem(messages, existing.index, sealed);
      }
      if (event.status.kind === "error") {
        messages = interruptRunningSubagents(stopRunningWorkflows(messages), now(), false);
        const endedTurn = event.turn_id;
        messages = endedTurn
          ? settleRunningToolCalls(messages, (call) => call.turn_id === endedTurn, now, true)
          : settleRunningToolCalls(messages, () => true, now);
        const interrupted =
          event.status.subtype === "child_exited" ? true : state.interrupted;
        const usageLimited = state.usageLimit !== null;
        const { seq, next: seqBumped } = takeSeq({ ...state, messages });
        return {
          ...seqBumped,
          streaming: false,
          interrupted,
          turnUnsettled: false,
          messages: appendItem(seqBumped.messages, {
            kind: "turn_ended",
            id: nextId("turn-end"),
            seq,
            turn_id: event.turn_id,
            status: event.status,
            completed_at: now(),
            ...(usageLimited ? { usageLimited: true } : {}),
          }),
        };
      }
      const interim = event.status.kind === "success" && hasLiveDelegatedWork(messages);
      if (!interim) {
        const hitLimit = event.status.kind !== "success";
        messages = interruptRunningSubagents(
          hitLimit ? stopRunningWorkflows(messages) : messages, now(), false, hitLimit,
        );
      }
      const { seq, next: seqBumped } = takeSeq({ ...state, messages });
      return {
        ...seqBumped,
        streaming: interim,
        interrupted: false,
        turnUnsettled: false,
        messages: appendItem(seqBumped.messages, {
          kind: "turn_ended",
          id: nextId("turn-end"),
          seq,
          turn_id: event.turn_id,
          status: event.status,
          completed_at: now(),
          ...(interim ? { interim: true } : {}),
        }),
      };
    }

    case "request_opened": {
      state = sealTrailingReasoning(state, now);
      const existing = findPermissionRequest(state.messages, event.request_id);
      if (existing) return state;
      const { seq, next: seqBumped } = takeSeq(state);
      const item: PermissionRequestItem = {
        kind: "permission_request",
        id: nextId("req"),
        seq,
        request_id: event.request_id,
        turn_id: event.turn_id,
        request_kind: event.request_kind,
        payload: event.payload,
        tool_use_id: event.tool_use_id,
        subagent_id: event.subagent_id ?? null,
        resolution: { state: "pending" },
      };
      let messages: ChatViewItem[] = appendItem(seqBumped.messages, item);
      if (event.tool_use_id) {
        const toolMatch = findToolCallByUseId(messages, event.tool_use_id);
        if (toolMatch) {
          const patched: ToolCallItem = {
            ...toolMatch.item,
            approval_request_id: event.request_id,
          };
          messages = replaceItem(messages, toolMatch.index, patched);
        }
        const wfMatch = findWorkflow(messages, event.tool_use_id);
        if (wfMatch) {
          const patchedWf: WorkflowRunItem = {
            ...wfMatch.item,
            approvalRequestId: event.request_id,
            status: "pending_approval",
          };
          messages = replaceItem(messages, wfMatch.index, patchedWf);
        }
      }
      return {
        ...seqBumped,
        messages,
        pendingRequestIds: seqBumped.pendingRequestIds.includes(event.request_id)
          ? seqBumped.pendingRequestIds
          : [...seqBumped.pendingRequestIds, event.request_id],
      };
    }

    case "request_resolved": {
      const found = findPermissionRequest(state.messages, event.request_id);
      let messages = state.messages;
      if (found) {
        const next: PermissionRequestItem = {
          ...found.item,
          resolution: { state: "resolved", decision: event.decision },
        };
        messages = replaceItem(messages, found.index, next);
        const toolMatch =
          found.item.resolution.state !== "resolved" && found.item.tool_use_id
          ? findToolCallByUseId(messages, found.item.tool_use_id)
          : null;
        if (toolMatch && toolMatch.item.status === "running") {
          messages = replaceItem(messages, toolMatch.index, {
            ...toolMatch.item,
            approved_at: now(),
          });
        }
      }
      const wfMatch = findWorkflowByApprovalRequestId(messages, event.request_id);
      if (wfMatch) {
        const decision = event.decision.decision;
        const nextStatus = decision === "allow" || decision === "allow_for_session"
          ? "running"
          : "stopped";
        const patchedWf: WorkflowRunItem = {
          ...wfMatch.item,
          status: nextStatus,
        };
        messages = replaceItem(messages, wfMatch.index, patchedWf);
      }
      if (!found && !wfMatch) return state;
      return {
        ...state,
        messages,
        pendingRequestIds: state.pendingRequestIds.filter(
          (id) => id !== event.request_id,
        ),
      };
    }

    case "request_response_failed": {
      const found = findPermissionRequest(state.messages, event.request_id);
      const settled: ChatThreadState = {
        ...state,
        pendingRequestIds: state.pendingRequestIds.filter(
          (id) => id !== event.request_id,
        ),
      };
      if (!found) return settled;

      // A request that already reached the terminal `resolved` state keeps
      // it. Providers conflate "unknown request" with "already answered"
      // (Codex drops the pending entry the moment it is answered), so a
      // duplicate respond — same thread open in two windows, or a retry
      // after a slow first call — reports a failure for a request the user
      // successfully answered. Overwriting would durably (this event is
      // persisted and replayed) flip an answered approval to "expired", and
      // would un-resume a workflow that `request_resolved` already set
      // running. Same reasoning as `markRequestPending`.
      if (found.item.resolution.state === "resolved") return settled;

      let messages = replaceItem(state.messages, found.index, {
        ...found.item,
        resolution: {
          state: "failed",
          reason: event.reason,
          message: event.message,
        },
      });

      if (found.item.tool_use_id) {
        const toolMatch = findToolCallByUseId(
          messages,
          found.item.tool_use_id,
        );
        if (toolMatch && toolMatch.item.status === "running") {
          messages = replaceItem(messages, toolMatch.index, {
            ...toolMatch.item,
            status: "error",
            completed_at: now(),
          });
        }
      }
      const wfMatch = findWorkflowByApprovalRequestId(
        messages,
        event.request_id,
      );
      if (wfMatch) {
        messages = replaceItem(messages, wfMatch.index, {
          ...wfMatch.item,
          status: "stopped",
        });
      }

      return {
        ...state,
        messages,
        pendingRequestIds: state.pendingRequestIds.filter(
          (id) => id !== event.request_id,
        ),
      };
    }

    case "runtime_warning": {
      const notice = runtimeNoticeFromWarning(
        event.message,
        event.original_payload,
      );
      if (notice == null) {
        console.warn(
          "[agent-chat]",
          event.message,
          event.original_payload ?? event,
        );
        return state;
      }
      const sealed = sealTrailingReasoning(state, now);
      const { seq, next } = takeSeq(sealed);
      const signIn = signedOutProviderFromWarning(event.message);
      const item: RuntimeNoticeItem = {
        kind: "runtime_notice",
        id: nextId("notice"),
        seq,
        message: notice,
        ...(signIn ? { signIn } : {}),
        ...(isIdleCompactionWarning(event.message) ? { severity: "info" as const } : {}),
      };
      return { ...next, messages: appendItem(next.messages, item) };
    }

    case "usage_limit_reached": {
      const resetsAtMs = event.resets_at_ms ?? null;
      const window = event.window ?? null;
      const sealed = sealTrailingReasoning(state, now);
      const { seq, next } = takeSeq(sealed);
      const item: UsageLimitItem = {
        kind: "usage_limit",
        id: nextId("usage-limit"),
        seq,
        resetsAtMs,
        window,
      };
      return {
        ...next,
        usageLimit: {
          provider: event.provider,
          resetsAtMs,
          autoResumeAtMs: event.auto_resume_at_ms ?? null,
          autoResumeBlockedReason: event.auto_resume_blocked_reason ?? null,
          window,
          at: now(),
        },
        messages: appendItem(next.messages, item),
      };
    }

    case "usage_resume_cancelled": {
      const reason = event.reason ?? "cancelled";
      if (
        !state.usageLimit ||
        (state.usageLimit.autoResumeAtMs === null && reason !== "dispatch_failed")
      ) {
        return state;
      }
      return {
        ...state,
        usageLimit: {
          ...state.usageLimit,
          autoResumeAtMs: null,
          autoResumeBlockedReason: reason,
        },
      };
    }

    case "context_handoff": {
      const sealed = sealTrailingReasoning(state, now);
      const { seq, next } = takeSeq(sealed);
      const messages = next.messages.map((item) =>
        item.kind === "turn_ended" && item.turn_id === event.failed_turn
          ? { ...item, contextRecovered: true }
          : item,
      );
      return {
        ...next,
        compacting: false,
        contextUsage: null,
        messages: appendItem(messages, {
          kind: "context_handoff",
          id: nextId("context-handoff"),
          failedTurn: event.failed_turn,
          seq,
        }),
      };
    }

    case "provider_switched": {
      const sealed = sealTrailingReasoning(state, now);
      const { seq, next } = takeSeq(sealed);
      const item: ProviderSwitchItem = {
        kind: "provider_switch",
        id: nextId("provider-switch"),
        seq,
        fromProvider: event.from_provider,
        fromModel: event.from_model ?? null,
        toProvider: event.to_provider,
        toModel: event.to_model ?? null,
        handoffKind: event.handoff_kind,
        truncated: event.truncated ?? false,
        ...(event.copied_history && { copiedHistory: true }),
      };
      return {
        ...next,
        contextUsage: next.contextUsage?.provider === event.to_provider
          ? next.contextUsage
          : null,
        messages: appendItem(next.messages, item),
      };
    }

    case "resume_cursor_updated": {
      return state;
    }

    case "turn_queued": {
      const nonce = event.client_nonce;
      const existingIdx = state.messages.findIndex(
        (m) => m.kind === "user_message" && ((!!event.message_id && m.message_id === event.message_id) || (!!nonce && m.clientNonce === nonce)),
      );
      if (existingIdx >= 0) {
        const existing = state.messages[existingIdx] as UserMessageItem;
        const { seq, next } = takeSeq(state);
        const updated: UserMessageItem = {
          ...existing,
          ...messageProvenance(event),
          input_intent: event.input_intent ?? "queued_turn",
          queued: { queuedId: event.queued_id },
          seq: QUEUED_SEQ_BASE + seq,
        };
        return { ...next, messages: replaceItem(next.messages, existingIdx, updated) };
      }
      const { seq, next } = takeSeq(state);
      const item: UserMessageItem = {
        kind: "user_message",
        ...messageProvenance(event),
        input_intent: event.input_intent ?? "queued_turn",
        id: nextId("queued"),
        seq: QUEUED_SEQ_BASE + seq,
        text: event.text,
        created_at: now(),
        queued: { queuedId: event.queued_id },
        ...(nonce != null ? { clientNonce: nonce } : {}),
      };
      return { ...next, messages: appendItem(next.messages, item) };
    }

    case "queued_turn_dispatched": {
      const idx = findQueuedUserMessage(state.messages, event.queued_id);
      if (idx < 0) return state;
      if (!event.steered) return promoteQueuedUserMessage(state, idx, now);
      const existing = state.messages[idx] as UserMessageItem;
      const { queued: _queued, ...rest } = existing;
      return {
        ...state,
        nextSeq: state.nextSeq + 1,
        messages: replaceItem(state.messages, idx, {
          ...rest,
          input_intent: "promoted_queued_to_steer",
          seq: state.nextSeq,
          created_at: now(),
          inflight: true,
          turn_id: event.turn_id,
        }),
      };
    }

    case "queued_turn_disposed":
    case "queued_turn_cancelled": {
      const idx = findQueuedUserMessage(state.messages, event.queued_id);
      if (idx < 0) return state;
      return { ...state, messages: state.messages.filter((_, i) => i !== idx) };
    }

    case "queued_turn_edited":
      return editQueuedTurn(state, event);

    case "queued_turns_reordered":
      return reorderQueuedTurns(state, event);

    case "usage_recorded":
      return state;

    default: {
      warnOnce((event as { type: string }).type ?? "unknown", event);
      return state;
    }
  }
}

export function createEmptyThreadState(): ChatThreadState {
  return emptyThreadState();
}

export function __resetReducerIdCounterForTests() {
  idCounter = 0;
  warnedVariants.clear();
}
