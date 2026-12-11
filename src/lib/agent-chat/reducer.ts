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

/**
 * Seq offset for QUEUED user messages so they always sort to the very
 * bottom of the transcript (below the streaming assistant turn they're
 * parked behind), regardless of how many items stream in after they were
 * enqueued. The 5,000-item cap keeps real seqs far below this; among
 * themselves queued items keep FIFO order via the monotonic `nextSeq`
 * they add on top. Cleared (re-seq'd to a normal tail seq) when a queued
 * turn dispatches.
 */
const QUEUED_SEQ_BASE = 1_000_000_000;

/**
 * Wall-clock source for reasoning-block timing. Injectable so tests can
 * pin `started_at` / `duration_ms` deterministically; production uses
 * `Date.now`. Threaded through `applyEvent` / `appendUserMessage` rather
 * than read from a module global so the reducer stays a pure function of
 * (state, event, clock).
 */
export type Clock = () => number;
const defaultClock: Clock = () => Date.now();

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

/**
 * Hard cap on retained transcript items per thread. The reducer keeps every
 * message in memory so streaming deltas can mutate the trailing assistant
 * row in place; nothing prunes it. Long-running threads (10k+ items) push
 * the spread cost on every event and the React fan-out into territory
 * that visibly stalls the main thread. The cap only fires when the thread
 * is between turns and has no pending approvals — dropping head items
 * mid-turn would orphan `tool_use_id` / `request_id` correlation lookups
 * (`findToolCallByUseId`, `findPermissionRequest`) that scan the full array.
 */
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

/** Tools whose UI is owned by a dedicated specialized renderer
 *  (`PlanProposalBlock` inline, `ComposerPendingInputPanel` attached
 *  to the composer) driven by the `permission_request` row. We
 *  deliberately skip creating a `ToolCallItem` for these so Stage 1's
 *  tool_use_id merge path doesn't swallow the request into a generic
 *  ToolCallCard and shadow the specialized renderer. */
const SPECIALIZED_TOOLS = new Set(["ExitPlanMode", "AskUserQuestion"]);

/** Request kinds that render via a specialized block rather than the
 *  generic approval footer. Used by the `tool_result` placeholder
 *  guard so a ghost "(pending)" tool card never materialises for a
 *  specialized tool even if the SDK starts emitting tool_result for
 *  them in a future version. */
const SPECIALIZED_REQUEST_KINDS = new Set(["plan", "user-input"]);

const warnedVariants = new Set<string>();
function warnOnce(variant: string, payload: unknown) {
  if (warnedVariants.has(variant)) return;
  warnedVariants.add(variant);
  console.warn(`[agent-chat reducer] unhandled event variant: ${variant}`, payload);
}

/**
 * Consume the thread's `nextSeq` for a newly-created item. Returns the
 * seq to assign and a state clone with `nextSeq` bumped.
 *
 * Only call this when APPENDING a new item. Items that are MUTATED in
 * place (delta text append, tool_result attach, permission_request
 * resolve) must preserve their original seq.
 */
function takeSeq(state: ChatThreadState): { seq: number; next: ChatThreadState } {
  return { seq: state.nextSeq, next: { ...state, nextSeq: state.nextSeq + 1 } };
}

/** Copy-on-write single-row replace. Routed through the transcript index
 *  primitive so the O(1) "does any row match?" lookups (`findToolCallByUseId`
 *  on a fresh tool_use, subagent settlement on a tool_result, workflow
 *  lookups on a thread with none) stay exact across every edit. */
function replaceItem(
  messages: ChatViewItem[],
  index: number,
  next: ChatViewItem,
): ChatViewItem[] {
  return replaceTranscriptItem(messages, index, next);
}

/** Copy-on-write append — the index-carrying twin of `replaceItem`. Every
 *  append in this module goes through here (never a bare spread) so the
 *  index rides along the whole replay instead of being rebuilt. */
function appendItem(messages: ChatViewItem[], item: ChatViewItem): ChatViewItem[] {
  return appendTranscriptItem(messages, item);
}

function findTrailingAssistant(
  messages: ChatViewItem[],
  turnId: string,
): { index: number; item: AssistantMessageItem } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    // Native async questions and their replies are chronological boundaries.
    // A later completed message must not overwrite prose before either one.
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
  // A tool_use that has never been seen (the ordinary case for every new
  // call) used to walk the entire transcript to learn that. The index
  // says so in O(1); a hit still scans from the tail, where the match
  // almost always is (its tool_result lands a few rows later).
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

/**
 * Locate the trailing reasoning item for `turnId`, mirroring
 * `findTrailingAssistant`. Scans back skipping non-reasoning rows; bails
 * once it crosses into a different turn so a prior turn's block is never
 * mistaken for the active one.
 */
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

/**
 * Seal the trailing reasoning block when it is still streaming. Called
 * before appending any NON-thinking item so a reasoning block that was
 * interrupted (a tool call, assistant text, approval, new turn, or user
 * message landing after it) flips out of its "Thinking…" state instead of
 * shimmering forever. No-op — returns the same reference — when the tail
 * is not a streaming reasoning item, so it is cheap to call unconditionally
 * at boundary sites. Computes `duration_ms` from `started_at` when known.
 */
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

// ---------------------------------------------------------------------------
// Shared item-construction helpers
//
// These operate on a bare `(messages, nextSeq)` context so the main
// transcript AND a subagent's sub-transcript build items through the exact
// same tail-merge / sealing discipline (locked decision: the drill-in
// reuses every existing renderer, so its items must be built identically).
// Thread-level side effects (streaming flag, pendingRequestIds) stay in the
// event handlers that call these.
// ---------------------------------------------------------------------------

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

/** Append a thinking delta with the reasoning tail-merge rule. */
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

/** Append a text delta: seal any trailing reasoning, then tail-merge into
 *  the streaming assistant message (or start a fresh one). */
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
    // Merging an empty delta into the existing streaming tail changes
    // nothing — keep the ctx reference-stable rather than cloning the row
    // (tail is the assistant, so no reasoning was sealed above).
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
  // No streaming assistant tail to merge into. Providers (notably the
  // partial-message stream) routinely open a fresh text content block with
  // an empty first delta. Materializing an assistant_message for it would
  // render a near-blank row AND, being a non-step item, settle the live
  // Activity run mid-turn — so the transcript reads finished-but-empty while
  // the turn is still working. Drop the empty / whitespace-only delta; a
  // later non-empty delta creates the row. The guard is deterministic, so a
  // hydrate/replay of the same event sequence produces the identical item
  // count as live streaming.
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

/** Apply a `content_delta` (text / thinking; tool_input is a no-op) to a
 *  message list. Returns the same ctx reference-equal messages when
 *  nothing rendered. */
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

/** Apply a completed item to a message list with the same discipline the
 *  main transcript uses (seal reasoning at non-thinking boundaries,
 *  tail-merge streaming assistant/reasoning, attach tool results). */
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
      // No streaming assistant to seal. A completion whose text is empty
      // (a turn whose only text block was empty — Layer 1 dropped its
      // deltas) must not materialize a blank settled row: there is nothing
      // to render and nothing to seal. Return the (reasoning-sealed)
      // messages so the turn still settles cleanly.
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
          // Result-first ordering already stamped `completed_at`; only
          // fill `started_at` if this is genuinely the first time we
          // observe the use landing.
          started_at: found.item.started_at ?? now(),
        };
        return {
          messages: replaceItem(messages, found.index, next),
          nextSeq: ctx.nextSeq,
        };
      }
      const { seq, ctx: c2 } = takeSeqList({ messages, nextSeq: ctx.nextSeq });
      // Only worth a scan when an approval row exists at all — on a thread
      // that auto-approves everything this was a full walk per tool call.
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

/**
 * Locate a subagent view by id, or create it. New subagents join the
 * trailing `subagent_run` card when it is the transcript tail (one card
 * per contiguous spawn group per turn); otherwise a fresh card is opened.
 * Returns the (possibly new) messages array plus the card / sub indices.
 *
 * Cross-provider delegations and native subagents never share a card: a
 * delegation renders as its own transcript card while native runs fold
 * into the work log, so a card is always all one or all the other.
 */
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

  // A new subagent — seal any trailing reasoning, then join the tail card
  // or open a new one.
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

/** Write a mutated subagent view back into its card. */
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

// ---------------------------------------------------------------------------
// Workflow routing
//
// A `Workflow` tool run gets its own top-level `WorkflowRunItem` (not a
// card of many — one per launch) and every subagent it spawns is routed
// into that item's phases instead of the generic `subagent_run` card.
// Attribution rides on `SubagentSnapshot.workflow_id` / `.phase`, set
// server-side (translate.rs) only while a workflow is active, so a
// subagent spawned outside a workflow is byte-identical to pre-workflow
// behavior — it never reaches this code path.
// ---------------------------------------------------------------------------

/** Whether the transcript holds any `workflow_run` row at all. Most
 *  threads never launch a workflow, yet every parent tool_result and every
 *  approval used to walk the whole transcript to discover that. */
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

/** Locate a subagent living inside any workflow's phases (searched
 *  separately from `subagent_run` cards since the two containers have
 *  different shapes). */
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

/** Phase key a subagent attributes to: its own `phase` hint, else the
 *  workflow's last planned phase title, else a catch-all "Run" bucket. */
function workflowPhaseKeyFor(item: WorkflowRunItem, hint: string | null | undefined): string {
  if (hint) return hint;
  const last = item.plannedPhases[item.plannedPhases.length - 1];
  return last?.title ?? "Run";
}

/** Write a mutated subagent view back into its workflow phase. */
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
    // The clock is what stamps `finishedAt` when this snapshot settles the
    // row, so the pane can freeze its elapsed instead of counting forever.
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

/** Stop every workflow still `running`/`pending_approval` — used when
 *  the thread's turn dies with no other terminal signal coming for it.
 *  Returns the SAME array reference when no workflow changed, so callers
 *  can cheaply detect a no-op (issue #153: the session-close settle path
 *  keys off reference identity to avoid a needless state churn). */
function stopRunningWorkflows(messages: ChatViewItem[]): ChatViewItem[] {
  // Runs on every user turn (live and replayed) — an O(1) exit for the
  // workflow-free thread keeps a long replay from mapping the transcript
  // once per turn.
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

/** Settle a workflow whose spawning `Workflow` tool_use just produced a
 *  parent-scoped `tool_result` (the raw spawn result leaked through
 *  because the adapter's demux lost track — issue #153): flip the run to
 *  `completed`/`failed` and settle its still-running phase agents
 *  (`completed` on success; view-only `interrupted` on error) with
 *  `statusAssumed` so a later real snapshot can revive/confirm them.
 *  Same-ref when there is no matching in-flight workflow. */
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

/** Store the latest context-window occupancy snapshot for the thread.
 *
 *  Latest snapshot wins wholesale — the provider re-reports the full
 *  reading every time, so there is nothing to accumulate. Two
 *  exceptions:
 *
 *  - Malformed readings are dropped. A non-finite or negative
 *    `used_tokens` would blank/NaN the meter, so we keep the previous
 *    (still-plausible) snapshot instead.
 *  - `total_processed_tokens` is a monotonic lifetime counter, but only
 *    travels on snapshots where it exceeds `used_tokens`. A later
 *    snapshot that omits it (or reports a smaller value) must not make
 *    the "Total processed" row shrink or vanish, so the larger known
 *    value is merged forward within the same provider. A switch starts a
 *    new accounting scope even when the Codemux thread ID stays the same.
 */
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

/** Merge a `workflow_updated` snapshot into its item (non-null fields
 *  win, status stays monotonic), creating the item on first sight. */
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

/** Route a `subagent_id`-tagged content/item event into its subagent's
 *  sub-transcript using the shared item-builders. Checks workflow phases
 *  first (a workflow-attributed subagent's own snapshot always lands
 *  before its content), falling back to the generic `subagent_run` card
 *  path unchanged. */
/** Bound on one subagent's retained transcript. The head item (the brief
 *  the child was started with) is always kept so its view still explains
 *  the work; older middle items are dropped in batches. */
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
    // Nothing changed inside the sub-transcript; still commit any new
    // card that `locateOrCreate` may have appended.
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

/** Best-effort current turn id from the trailing turn-bearing item, so a
 *  freshly-opened card records which turn spawned it. */
/** Delegated agent work still running in the CURRENT prompt's segment — a
 *  real launch that is running or pending, spawned after the last
 *  dispatched user message. Earlier segments are deliberately out of
 *  scope: a stale `running` row leaked by an old turn (sidecar restart /
 *  resume, an unresolvable task notification) must not pin every later
 *  completion as interim. Background shell jobs and watch loops are
 *  excluded on purpose: either can outlive the turn indefinitely without a
 *  terminal snapshot, so holding the turn open on them would pin the thread
 *  at "working" forever (the issue-#153 shape). Mirrors the backend's
 *  pane-status rule so the sidebar and the thread settle together. */
function hasLiveDelegatedWork(messages: ChatViewItem[]): boolean {
  // Nothing running anywhere means nothing running in this segment.
  if (!hasRunningSubagents(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.kind === "user_message") {
      if (!item.queued && !item.inflight) return false;
      continue;
    }
    if (item.kind !== "subagent_run") continue;
    for (const sub of item.subagents) {
      // A cross-provider delegation reports back in a later turn of its
      // own, so the parent's turn settles normally around it.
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

/** Index of the `turn_ended` marker that is the current prompt's most
 *  recent boundary, or -1 when the trailing rendered row is something
 *  else. The walk skips subagent snapshots (the task notifications that
 *  wake the model) and queued bubbles, and stops at the first rendered
 *  row, so it stays O(1) per event. */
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

/** Mark tool calls still `running` as `unconfirmed` when `cutOff` says
 *  no result will come for them. Scans back only to the last turn end,
 *  since anything before it was settled already, unless `wholeTranscript`
 *  is set. Same-ref when nothing changed. */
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

/** Settle tool calls of other turns once parent output for `turnId`
 *  arrives: a turn's calls never outlive it, so one left running belongs
 *  to a run that died (a quit or crash cut it off). */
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

/** Parent-scoped output just landed. If the most recent boundary of the
 *  current prompt is a successful `turn_ended` with no output after it, the
 *  provider had only yielded to wait on background work and has now resumed
 *  the SAME turn — flag that boundary `interim` (unless `reopen` is false)
 *  so the transcript stops presenting the turn as finished. Output already past the marker means it
 *  was reopened when that output arrived. `interim` reports whether the
 *  trailing boundary is interim after the call (newly or already), so
 *  callers can flip `streaming` back on even when nothing changed — a cold
 *  hydrate during the wait lands with `streaming: false`. */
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

/** The wait is over with no further completion coming for it (a new
 *  prompt dispatched, or the session went `ready`): an interim trailing
 *  boundary was the turn's real end in hindsight, so drop the flag and let
 *  the turn fold. Returns the SAME array when there is nothing to settle. */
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

/** Merge a `subagent_updated` snapshot into its view (non-null fields win,
 *  status stays monotonic), creating the card / view when first seen.
 *  Snapshots carrying `workflow_id` (stamped server-side only while a
 *  workflow is active) route into that workflow's phases instead. */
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
  // Same clock the row was born on: a terminal snapshot stamps `finishedAt`
  // so the elapsed readout freezes at the settle instead of ticking on.
  const nextView = mergeSnapshot(sub, snap, now());
  return {
    ...state,
    nextSeq: loc.nextSeq,
    messages: replaceSubagent(loc.messages, loc.cardIndex, loc.subIndex, nextView),
  };
}

/** Whether a bubble carrying this correlation token is already on screen.
 *  The dedup key for every path that can deliver the same user turn twice:
 *  an optimistic append racing its own persisted row, a live fan-out
 *  racing a cursor tail read, or a `turn_queued` bubble meeting the
 *  envelope written when the turn dispatched. */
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
  // A new user turn while nothing is streaming is a fresh boundary —
  // mirror the backend `SubagentTracker::clear_thread` on send (issue
  // #153): interrupt any leftover running subagents and stop any leftover
  // running workflow from a PRIOR turn so they don't spin under the new
  // turn. When STREAMING (this is a queued follow-up parked behind an
  // active turn) leave them alone — that turn is still live. The exception
  // is an interim hold: the provider has no active turn (it yielded on
  // background work), so the backend dispatches this prompt immediately —
  // the prior turn is settled in hindsight, its boundary loses `interim`
  // so it can fold, and its leftover rows are cleaned up too. On hydrate
  // replay this also runs for each persisted user_message and self-
  // corrects: a later replayed `running` snapshot revives, a later
  // terminal snapshot wins by rank.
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
    // Only stamp `images` when there actually are some, so a text-only
    // turn's item stays byte-identical to the pre-images shape (keeps
    // existing snapshot-style assertions honest).
    ...(images && images.length > 0 ? { images } : {}),
  };
  // Sending a new turn (including the one-click "Continue run") clears the
  // interrupted flag: the optimistic bubble is the user resuming the run.
  const appended: ChatThreadState = {
    ...next,
    interrupted: false,
    // Any new user turn is the answer to a usage-limit stop (a manual
    // resume, the automatic one, or simply moving on), so the standing
    // limit and its composer row go with it.
    usageLimit: null,
    // A user turn with no completion after it is the definition of an
    // unsettled tail. Set optimistically for the same reason the bubble is:
    // a remount before the turn's first output must not read the thread as
    // settled. The persisted `user_message` row folds through here too and
    // is deduped by nonce, so live and replay agree.
    turnUnsettled: true,
    messages: appendItem(next.messages, item),
  };
  // A `/goal` turn records the goal here, on the one path shared by the
  // optimistic send, the live fan-out and hydrate replay.
  return applyGoalFromUserMessage(appended, item, now());
}

/**
 * Local-only action: append a user turn the composer just submitted.
 * Providers do not echo user messages back in the event stream, so the
 * UI inserts them optimistically. `clientNonce` (when provided) lets a
 * later `turn_queued` event reconcile this exact bubble instead of
 * duplicating it, and lets an error path roll it back
 * (`removeUserMessageByNonce`).
 *
 * `images` (when present) attaches the turn's paste/drop/picker images
 * to the bubble so they render alongside the text — `data:` URLs on an
 * optimistic send, absolute filesystem paths on a hydrate replay.
 */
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

/**
 * Local-only action: roll back an optimistic user bubble by its client
 * nonce. Used when the send RPC fails outright so no orphan bubble is
 * left behind (fixes the pre-queue orphan bug). No-op when not found.
 *
 * `restoreInterrupted` re-arms the `interrupted` flag when the rolled-back
 * send was a resume attempt on an interrupted thread: `appendUserMessage`
 * optimistically clears `interrupted` (the bubble is the user resuming), so a
 * failed send must put it back or the "Run interrupted" divider + Continue
 * chip vanish with no recovery affordance after a single failed click. The
 * caller passes the pre-append `interrupted` value so a send on a
 * never-interrupted thread never spuriously grows the affordance.
 */
export function removeUserMessageByNonce(
  state: ChatThreadState,
  clientNonce: string,
  restoreInterrupted = false,
): ChatThreadState {
  const idx = state.messages.findIndex(
    (m) => m.kind === "user_message" && m.clientNonce === clientNonce,
  );
  if (idx < 0) {
    // Bubble already gone (or never appended): still honor an interrupted
    // restore so a failed resume keeps its affordance.
    return restoreInterrupted && !state.interrupted
      ? { ...state, interrupted: true }
      : state;
  }
  const messages = state.messages.filter((_, i) => i !== idx);
  // A rolled-back `/goal <text>` or `/goal clear` never reached the provider,
  // so rebuild the goal from the turns that did.
  const removed = state.messages[idx] as UserMessageItem;
  const command = parseGoalCommand(removed.text);
  const goalFields =
    command && command.kind !== "control"
      ? goalStateFromMessages(messages)
      : null;
  const next = { ...state, ...goalFields, messages };
  return restoreInterrupted ? { ...next, interrupted: true } : next;
}

/** Find a queued user bubble by its backend queued id. */
function findQueuedUserMessage(
  messages: ChatViewItem[],
  queuedId: string,
): number {
  return messages.findIndex(
    (m) => m.kind === "user_message" && m.queued?.queuedId === queuedId,
  );
}

/** Promote a queued bubble into the normal transcript at dispatch time.
 *
 * The live `queued_turn_dispatched` event is not durable, but the
 * `user_message` envelope written at the same boundary is. Both paths use
 * this helper so a pane that missed the live event can still reconcile its
 * warm queued bubble when it replays the persisted envelope. */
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
    // Queue wait is not agent work. Start the visible duration at the
    // moment the follow-up actually becomes the active provider turn.
    created_at: now(),
  };
  const dispatched: ChatThreadState = {
    ...next,
    // A dispatched follow-up means a live turn is starting — clear any
    // interrupted flag so the Continue chip / divider drop.
    interrupted: false,
    // A dispatched turn answers a usage-limit stop like a direct send.
    usageLimit: null,
    // ...and it is an unsettled tail until that turn completes, exactly
    // like a directly-sent one. `appendUserMessageLocal` sets this for the
    // ordinary path but a queued turn never goes through it: its persisted
    // `user_message` envelope (written at dispatch, carrying the nonce)
    // reconciles here instead, as does the live `queued_turn_dispatched`.
    // Leaving it false made the live slice disagree with a scan of the same
    // persisted rows — and since the dispatch row advances the store cursor
    // it never comes back in a tail, so that wrong value seeds
    // `previousUnsettled` for the whole turn and a warm merge over a
    // genuinely unsettled queued turn shows neither divider nor Continue
    // chip.
    turnUnsettled: true,
    messages: replaceItem(next.messages, index, promoted),
  };
  // A queued `/goal` counts once it actually dispatches. Idempotent on the
  // item id, so a bubble whose send already recorded it adds nothing.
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

/** Restore a locally-responding request after a retryable IPC/provider
 * failure. Terminal `resolved`/`failed` requests are intentionally left
 * untouched so a late promise rejection can never resurrect them. */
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

/**
 * Local-only action: mark a permission request as resolved. Used for
 * synthetic decisions where there is no round-trip through the sidecar
 * (e.g. plan accept/reject — the sidecar has already denied + interrupted
 * the ExitPlanMode tool use, so no `request-resolved` notification ever
 * fires). Without this, the plan card stays in `pending` forever and
 * pins the transcript tail in a "user must act" state.
 */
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
  // The stall notice is transient: ANY real event other than a fresh
  // `run_stalled` means the thread is no longer silent, so clear it up
  // front. Rebinding here (rather than clearing per-case) means switch
  // arms that return `state` untouched still carry the cleared flag.
  if (event.type !== "run_stalled" && state.stalled !== null) {
    state = { ...state, stalled: null };
  }
  // A terminal event clears this even if the provider omitted its end signal.
  // Child output and metadata do not end the parent's compaction.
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
      // A late command result cannot overwrite an already accepted answer.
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
        // A fast follow-up can finish before its RPC acknowledgement arrives.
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
      // The one place a user turn enters the transcript from outside the
      // composer. Two callers, deliberately sharing this case:
      //   - hydrate replay, folding a persisted `user_message` row;
      //   - the live stream, folding the backend's fan-out of that same
      //     row to every client attached to the thread.
      // Sharing matters because they are the same bytes: a client can
      // receive a turn live and then read the identical row in a tail,
      // and only one bubble may result.
      //
      // `client_nonce` is that guard. It is on the optimistic bubble the
      // sender appended, on the greyed bubble `turn_queued` reconstructs,
      // and on this envelope — so whoever already has the turn on screen
      // skips it, and whoever does not inserts it in row order.
      if (event.message_id || event.client_nonce) {
        const existingIdx = state.messages.findIndex(
          (m) =>
            m.kind === "user_message" &&
            ((!!event.message_id && m.message_id === event.message_id) ||
             (!!event.client_nonce && m.clientNonce === event.client_nonce)),
        );
        if (existingIdx >= 0) {
          // A queued turn's user-message envelope is only persisted when
          // that turn dispatches. Therefore a matching durable row is also
          // an authoritative dispatch signal when the pane missed the
          // live-only `queued_turn_dispatched` event while detached.
          const next = promoteQueuedUserMessage(state, existingIdx, now);
          const existing = next.messages[existingIdx] as UserMessageItem;
          return { ...next, messages: replaceItem(next.messages, existingIdx, { ...existing, ...messageProvenance(event), text: event.text }) };
        }
      }
      // Persisted `images` carry absolute paths; the bubble's display
      // shape wants them under `src`, which `resolveAssetSrc` routes
      // through the asset protocol at render time.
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
      // Nothing to render in the transcript yet; the composer/footer
      // read session config via separate commands.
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
        // A fresh turn started — clear any stale interrupted flag so the
        // "Run interrupted" divider / Continue chip drop immediately.
        if (state.streaming && !state.interrupted) return state;
        return { ...state, streaming: true, interrupted: false };
      }
      if (status.status === "ready") {
        // Idle with nothing more coming: an interim trailing boundary was
        // the turn's real end (a Stop during a background wait, or a
        // provider that reports `ready` after its completion), so let it
        // fold. Settle even when `streaming` is already false.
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
        // Session teardown is a hard boundary with no further terminal
        // signal coming for anything still in flight (issue #153): stop
        // running workflows and interrupt running/pending subagents so a
        // persisted transcript never resurrects a perpetual spinner.
        // Settle even when `streaming` is already false (the running flag
        // is cleared independently of subagent lifetimes).
        const settled = interruptRunningSubagents(
          stopRunningWorkflows(state.messages),
          now(),
        );
        // Belt-and-braces: a death path that couldn't recover the turn id
        // still surfaces as an error while streaming. Mark the thread
        // interrupted so the Continue affordance appears even without a
        // `child_exited` `turn_completed`. Closed is a clean stop and
        // never sets it.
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
      // Subagent-tagged deltas stream into that subagent's own
      // sub-transcript (built with the shared item-builders), never the
      // parent flow. The parent streaming flag is owned by
      // session_state_changed, so it isn't touched here.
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
        // tool_input deltas are not rendered in the transcript, but they
        // are still parent output: a resume that opens with a tool call
        // must reopen a yielded boundary and flip the turn live again.
        const reopened = reopenInterimTurnEnd(state.messages);
        if (!reopened.interim) return state;
        if (reopened.messages === state.messages && state.streaming) {
          return state;
        }
        return { ...state, streaming: true, messages: reopened.messages };
      }
      // text / thinking deltas render into the parent transcript through
      // the shared builder (seal-on-boundary + tail-merge discipline);
      // both mark the turn as streaming.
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
        // Live output means the run recovered — drop any interrupted flag.
        interrupted: false,
        messages: ctx.messages,
        nextSeq: ctx.nextSeq,
      };
    }

    case "item_completed": {
      const item = event.item;
      // Subagent-tagged items reuse CompletedItem unchanged and route into
      // that subagent's sub-transcript, so the drill-in renders through
      // every existing renderer (locked decision 1).
      if (event.subagent_id) {
        return routeSubagentItem(
          state,
          event.subagent_id,
          event.turn_id,
          (ctx) => applyCompletedItemToList(ctx, item, event.turn_id, now),
          now,
        );
      }
      // Parent output after a successful boundary means the provider had
      // only yielded to wait on background work: the turn is live again.
      // Except a result for a call already on record: it can be a stopped
      // call's process reporting late. It updates that row in place, so the
      // boundary stays trailing and real output after it still reopens.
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
      // Output for this turn means any call another turn left running was
      // cut off (the app or session died under it): no result will come.
      // A late result is not such output, for the same reason as above.
      let messages =
        item.kind === "tool_result"
          ? ctx.messages
          : settleCutOffToolCalls(ctx.messages, event.turn_id, now);
      // A parent-scoped `tool_result` for a spawning tool settles any
      // subagent the adapter's demux lost track of (issue #153): normally
      // the Claude adapter suppresses the spawn tool_result and emits a
      // terminal snapshot, but on a sidecar restart/resume the raw
      // parent-scoped result leaks through and no terminal snapshot ever
      // arrives — leaving the row stuck "running" forever. Derive the
      // settlement here (revivable by a later real `running` snapshot for
      // Claude background tasks).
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
      // A reopened (or still-interim) turn is streaming again even before
      // the next delta — including after a cold hydrate during the wait.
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
      // A completed turn is a hard boundary — seal any trailing streaming
      // reasoning block alongside the assistant message.
      state = sealTrailingReasoning(state, now);
      // Seal any still-streaming assistant message for this turn.
      let messages = state.messages;
      // Official Hermes can omit foreground completion events. A completed turn
      // ends the spinner but does not prove that any individual tool succeeded.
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
      // Retain one invisible lifecycle boundary for EVERY completion. The
      // timeline uses it to settle the whole turn and derive an honest
      // "Worked for …" duration; successful markers remain visually silent.
      // Error markers still render their existing in-flow failure line.
      if (event.status.kind === "error") {
        // A workflow still running/pending-approval when its turn dies
        // has no other terminal signal coming (the sidecar tears the
        // session down) — stop it here so it doesn't spin forever.
        messages = interruptRunningSubagents(stopRunningWorkflows(messages), now(), false);
        // Its running tool calls end with it (a Stop, a crash, a failure),
        // and the provider may never report their result, so settle them
        // rather than leave a spinner. A late result still overwrites the
        // row. A known turn's calls are found past any boundary another
        // turn's completion left after them; an empty turn id (a Stop that
        // raced the turn's own end) means the current turn.
        const endedTurn = event.turn_id;
        messages = endedTurn
          ? settleRunningToolCalls(messages, (call) => call.turn_id === endedTurn, now, true)
          : settleRunningToolCalls(messages, () => true, now);
        // A synthetic child-exit completion (provider watchdog) marks the
        // run as interrupted so the transcript shows the "Run interrupted"
        // divider and the composer offers a Continue chip. A user-initiated
        // stop lands here too but with subtype "interrupted", NOT
        // "child_exited", so it never nags with the Continue affordance.
        const interrupted =
          event.status.subtype === "child_exited" ? true : state.interrupted;
        // The error closing a run stopped by a usage limit is already on
        // record as the `usage_limit` row; keep the boundary silent.
        const usageLimited = state.usageLimit !== null;
        const { seq, next: seqBumped } = takeSeq({ ...state, messages });
        return {
          ...seqBumped,
          streaming: false,
          interrupted,
          // A terminal event settles the tail even when it failed — the run
          // recorded an ending, which is all `lastTurnUnsettled` asks. The
          // `interrupted` flag above carries the "it died" meaning.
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
      // A clean (non-error) completion clears any lingering `interrupted`
      // flag. The stdout-reader / exit-watchdog race can persist BOTH a
      // synthetic `child_exited` completion and the real success completion
      // for the same turn; the success is the later of the two (the watchdog
      // only synthesizes while `active_turn` is still set, which the result
      // message clears), so clearing here — live AND on hydrate replay — keeps
      // a genuinely-finished run from being mislabelled "Run interrupted".
      //
      // A success reported while delegated agent work is still running is
      // the provider's main loop *yielding*, not the turn ending — Claude
      // Code emits a `result` whenever it has nothing left to do but wait
      // on a background task, then resumes the same session when the task
      // notification lands. Keep the turn live and record the boundary as
      // interim; the final settle arrives with the next non-interim
      // completion, a session `ready` (Stop during the wait, or a provider
      // that reports ready after completing), or the next prompt. Only
      // work spawned in the current prompt's segment counts, and background
      // shell jobs and watch loops deliberately do NOT hold the turn open
      // (see `hasLiveDelegatedWork`); if the model resumes after one of
      // those the boundary is reopened in hindsight by the first parent
      // output.
      const interim = event.status.kind === "success" && hasLiveDelegatedWork(messages);
      // A successful turn can end while a workflow runs in the background.
      // A turn that hits its limit settles the workflow along with its agents.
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
        // Settled even when the boundary is `interim`: a `turn_completed`
        // row IS persisted, so a later hydrate scanning history finds it and
        // must reach the same answer this live fold does.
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
      // An approval prompt is a non-thinking boundary — seal any trailing
      // streaming reasoning block before the request row lands.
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
        // A subagent's approval bubbles into the parent flow (locked
        // decision 4) tagged with its demux key so the UI can label it
        // "from subagent X" and the drill-in can mirror it.
        subagent_id: event.subagent_id ?? null,
        resolution: { state: "pending" },
      };
      // When the request is tied to an in-flight tool_use, link the
      // two so the renderer can show an inline approval footer on the
      // ToolCallCard. Falls through without mutation when no match
      // exists (plan/user-input standalone requests, or a tool_use
      // that hasn't landed yet — the latter is unexpected in Claude's
      // ordering but handled defensively by keeping the standalone
      // row until tool_use arrives, at which point we stamp it).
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
        // A `Workflow` tool call gated on approval: link the request and
        // flip the run card to `pending_approval` so the UI can render
        // the gate inline instead of (or alongside) the standalone
        // permission row.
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
        // The gated call only starts executing now; stamp it so its timer
        // does not include the time the request waited for an answer. A
        // re-delivered resolution (a second window) keeps the first stamp.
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
      // A workflow gated on this request resumes (`running`) on allow,
      // or is considered abandoned (`stopped`) on deny/cancel — the
      // sidecar never restarts a denied Workflow tool call.
      const wfMatch = findWorkflowByApprovalRequestId(messages, event.request_id);
      if (wfMatch) {
        const decision = event.decision.decision;
        const nextStatus = decision === "allow" || decision === "allow_for_session"
          ? "running"
          : "stopped";
        // Keep `approvalRequestId` linked after resolution: the workflow
        // card owns this request's row for good (transcript-slots keeps
        // suppressing the standalone resolved block — otherwise a stray
        // "Allowed" line would reappear under the card). The approval UI
        // itself only renders while status === "pending_approval".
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

      // A request-linked tool/workflow cannot receive a later result once
      // its provider callback is gone. Settle those visual owners too so a
      // stale approval never leaves a spinner or pending workflow card.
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
      // Most runtime warnings carry SDK-lifecycle debug strings meant for
      // devtools, not the transcript. The classifier promotes only the
      // user-facing ones (provider rate-limit rejection, enumerated
      // assistant errors) to an inline notice; the rest stay console-only.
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
      // A notice is a non-thinking boundary — seal any trailing reasoning
      // before it lands.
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
      // Disarming nothing changes nothing, but a failed dispatch is news even
      // when no resume was armed (a manual Resume on an unscheduled limit).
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
        // The new provider can report its startup reading before the switch
        // divider. Keep that reading and clear any reading from the old run.
        contextUsage: next.contextUsage?.provider === event.to_provider
          ? next.contextUsage
          : null,
        messages: appendItem(next.messages, item),
      };
    }

    case "resume_cursor_updated": {
      // Transcript-level no-op: the store slice tracks resume_cursor
      // outside of ChatThreadState so the reducer stays pure.
      return state;
    }

    case "turn_queued": {
      // A follow-up send parked behind the active turn. Prefer to
      // reconcile with the optimistic bubble the composer already
      // appended (matched on client_nonce) so we don't duplicate it;
      // re-seq it into the QUEUED band so it pins to the bottom below
      // the streaming turn.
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
      // No optimistic bubble (e.g. a remounted pane that never saw the
      // send) — reconstruct the greyed item straight from the event.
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
      // The queued turn is now the active turn — promote its bubble to a
      // normal user message and re-seq it to the tail so it renders at
      // its real dispatch position (after everything the prior turn
      // produced), not where it was typed.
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
      // The queued turn was cancelled (by the user, or by session
      // close/error) — remove its greyed bubble.
      const idx = findQueuedUserMessage(state.messages, event.queued_id);
      if (idx < 0) return state;
      return { ...state, messages: state.messages.filter((_, i) => i !== idx) };
    }

    case "queued_turn_edited":
      return editQueuedTurn(state, event);

    case "queued_turns_reordered":
      return reorderQueuedTurns(state, event);

    // Legacy usage events are discarded by `forward_event` before fan-out,
    // so one should never reach here. Ignored
    // explicitly rather than falling through to `default`, which would
    // log it as an unknown variant if the interception ever regressed.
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

// Test helper — resets the monotonic id counter so tests get stable ids.
export function __resetReducerIdCounterForTests() {
  idCounter = 0;
  warnedVariants.clear();
}
