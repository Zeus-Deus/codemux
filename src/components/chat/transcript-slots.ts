import { subagentDepth, subagentLocations } from "@/lib/agent-chat/subagents";
import { isWorkspaceLaunchCall } from "@/lib/agent-chat/workspace-launch";
import {
  isDelegatedRun,
  isDelegateToolCall,
  linkDelegations,
} from "@/lib/agent-chat/delegation";
import type {
  ChatViewItem,
  ReasoningItem,
  SubagentRunItem,
  SubagentView,
  ToolCallItem,
  TurnEndedItem,
  UserMessageItem,
  WorkflowRunItem,
} from "@/lib/agent-chat/types";
import { isAppReceipt } from "@/lib/agent-chat/types";
import {
  isSuggestToolCall as isSuggestToolCallGuard,
  linkSuggestedTasks,
  viewsForCall,
} from "@/lib/agent-chat/follow-ups";

function isSuggestToolCall(item: ChatViewItem): boolean {
  return isSuggestToolCallGuard(item);
}
import { isInlineHtmlRender } from "@/lib/agent-chat/html-render";
import { pluginCardFromToolItem } from "@/components/plugins/cards";
import { hasToolResultImages } from "@/lib/agent-chat/tool-result-images";

import { isTaskSummaryTool } from "./TaskSummaryCard";
import {
  summarizeTurnChanges,
  turnChangesEqual,
  type TurnChangeSummary,
} from "./turn-changes";

export type ActivityStep = ReasoningItem | ToolCallItem;

export type WorkEntry = ActivityStep | SubagentRunItem;

export interface TurnFoldBody {
  kind: "turn_fold";
  turnId: string;
  label: string;
  expanded: boolean;
  pinnedBy: readonly string[];
  hiddenCount: number;
  failedCount: number;
  changes?: TurnChangeSummary;
  liveSince?: number | null;
}

export interface DelegationEntry {
  key: string;
  call: ToolCallItem | null;
  view: SubagentView | null;
}

export type SlotBody =
  | {
      kind: "item";
      item: ChatViewItem;
      commentary?: boolean;
      turnLive?: boolean;
    }
  | {
      kind: "activity";
      items: WorkEntry[];
      working: boolean;
      turnLive: boolean;
    }
  | { kind: "delegation"; entries: DelegationEntry[] }
  | {
      kind: "suggested_tasks";
      call: ToolCallItem;
      views: ReadonlyArray<SubagentView | null>;
    }
  | TurnFoldBody;

export interface TranscriptSlot {
  key: string;
  messageId: string;
  scrollAnchor: boolean;
  side: "user" | "assistant";
  /** Kept for renderer compatibility; the refined timeline no longer draws
   *  an avatar rail for prose or mechanical work. */
  showAvatar: boolean;
  turnStart: boolean;
  body: SlotBody;
}

type PresentationEntry =
  | { kind: "item"; item: ChatViewItem; revealed?: boolean; turnLive?: boolean }
  | { kind: "turn_fold"; body: TurnFoldBody };

interface TurnSegment {
  user: UserMessageItem | null;
  items: ChatViewItem[];
}

function isQuietObservationalTool(step: ActivityStep): boolean {
  return (
    step.kind === "tool_call" &&
    step.status === "done" &&
    step.approval_request_id == null &&
    (step.tool_name === "Read" ||
      step.tool_name === "Grep" ||
      step.tool_name === "Glob") &&
    !hasToolResultImages(step.result_content)
  );
}

function isGroupableTool(item: ChatViewItem): item is ToolCallItem {
  return (
    item.kind === "tool_call" &&
    item.approval_request_id == null &&
    !isTaskSummaryTool(item) &&
    !isInlineHtmlRender(item) &&
    pluginCardFromToolItem(item) === undefined &&
    !isDelegateToolCall(item) &&
    !isSuggestToolCall(item) &&
    !isWorkspaceLaunchCall(item)
  );
}

function isActivityStep(item: ChatViewItem): item is ActivityStep {
  return item.kind === "reasoning" || isGroupableTool(item);
}

function isWorkEntry(item: ChatViewItem): item is WorkEntry {
  return (
    (item.kind === "subagent_run" && !isDelegatedRun(item)) ||
    isActivityStep(item)
  );
}

function isDelegationItem(item: ChatViewItem): boolean {
  return (
    (item.kind === "subagent_run" && isDelegatedRun(item)) ||
    isDelegateToolCall(item)
  );
}

function splitTurns(messages: ChatViewItem[]): TurnSegment[] {
  const segments: TurnSegment[] = [];
  let current: TurnSegment | null = null;
  for (const item of messages) {
    if (item.kind === "user_message" && !item.inflight) {
      if (current) segments.push(current);
      current = { user: item, items: [item] };
      continue;
    }
    if (!current) current = { user: null, items: [] };
    current.items.push(item);
  }
  if (current) segments.push(current);
  return segments;
}

function lastTurnEnd(segment: TurnSegment): TurnEndedItem | null {
  for (let i = segment.items.length - 1; i >= 0; i--) {
    const item = segment.items[i];
    if (item.kind === "turn_ended" && !item.interim) return item;
  }
  return null;
}

function silentTurnEnd(item: TurnEndedItem): boolean {
  return item.status.kind !== "error" || item.usageLimited === true || item.contextRecovered === true;
}

function terminalAssistantId(segment: TurnSegment): string | null {
  for (let i = segment.items.length - 1; i >= 0; i--) {
    const item = segment.items[i];
    if (item.kind === "assistant_message" && item.text.trim()) return item.id;
  }
  return null;
}

function subagentRunSettled(item: SubagentRunItem): boolean {
  return item.subagents.every(
    (subagent) =>
      subagent.status !== "running" &&
      subagent.status !== "pending",
  );
}

function workflowSettled(item: WorkflowRunItem): boolean {
  return (
    item.status === "completed" ||
    item.status === "failed" ||
    item.status === "stopped"
  );
}

function isFoldableSettledItem(
  item: ChatViewItem,
  terminalId: string | null,
  pendingRequestIds: ReadonlySet<string>,
): boolean {
  if (
    isDelegationItem(item) ||
    isSuggestToolCall(item) ||
    (item.kind === "tool_call" && isWorkspaceLaunchCall(item))
  )
    return false;
  switch (item.kind) {
    case "assistant_message":
      return item.id !== terminalId;
    case "reasoning":
      return true;
    case "tool_call":
      return !(
        (item.approval_request_id && pendingRequestIds.has(item.approval_request_id)) ||
        isInlineHtmlRender(item) ||
        pluginCardFromToolItem(item) !== undefined
      );
    case "subagent_run":
      return subagentRunSettled(item);
    case "workflow_run":
      return workflowSettled(item) &&
        !(item.approvalRequestId && pendingRequestIds.has(item.approvalRequestId));
    default:
      return false;
  }
}

function itemFailed(item: ChatViewItem): boolean {
  if (item.kind === "tool_call") return item.status === "error";
  if (item.kind === "workflow_run") return item.status === "failed";
  if (item.kind === "subagent_run") {
    return item.subagents.some((subagent) => subagent.status === "failed");
  }
  return false;
}

export function formatWorkedDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function foldLabel(user: UserMessageItem | null, ended: TurnEndedItem): string {
  const startedAt = user?.created_at;
  const completedAt = ended.completed_at;
  const duration =
    startedAt != null && completedAt != null && completedAt >= startedAt
      ? formatWorkedDuration(completedAt - startedAt)
      : null;
  const stopped =
    ended.status.kind === "error" && ended.status.subtype === "interrupted";
  if (stopped) return duration ? `You stopped after ${duration}` : "You stopped this response";
  return duration ? `Worked for ${duration}` : "Worked";
}

function liveTurnHeader(user: UserMessageItem): TurnFoldBody {
  return {
    kind: "turn_fold",
    turnId: `live:${user.id}`,
    label: "Working",
    expanded: false,
    pinnedBy: [],
    hiddenCount: 0,
    failedCount: 0,
    liveSince: user.created_at ?? null,
  };
}

function turnIdFor(segment: TurnSegment, ended: TurnEndedItem): string {
  if (ended.turn_id) return ended.turn_id;
  for (const item of segment.items) {
    if ("turn_id" in item && item.turn_id) return item.turn_id;
  }
  return `turn-at-${segment.user?.seq ?? segment.items[0]?.seq ?? 0}`;
}

function pendingRequestIds(messages: ChatViewItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of messages) {
    if (
      item.kind === "permission_request" &&
      (item.resolution.state === "pending" || item.resolution.state === "responding")
    ) {
      ids.add(item.request_id);
    }
  }
  return ids;
}

function activeTurnIndex(segments: TurnSegment[], streaming: boolean): number {
  if (!streaming) return -1;
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    if (segment.user?.queued) continue;
    if (!lastTurnEnd(segment)) return i;
  }
  return -1;
}

function buildPresentationEntries(
  messages: ChatViewItem[],
  streaming: boolean,
  expandedTurnIds: ReadonlySet<string>,
): {
  entries: PresentationEntry[];
  workingEntryId: string | null;
  commentaryIds: Set<string>;
} {
  const segments = splitTurns(messages);
  const activeIndex = activeTurnIndex(segments, streaming);
  const pendingIds = pendingRequestIds(messages);
  const entries: PresentationEntry[] = [];
  const commentaryIds = new Set<string>();
  let workingEntryId: string | null = null;

  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    const segment = segments[segmentIndex];
    const ended = lastTurnEnd(segment);
    const terminalId = terminalAssistantId(segment);

    for (const item of segment.items) {
      if (
        item.kind === "assistant_message" &&
        (segmentIndex === activeIndex || item.id !== terminalId)
      ) {
        commentaryIds.add(item.id);
      }
    }

    if (segmentIndex === activeIndex) {
      for (let i = segment.items.length - 1; i >= 0; i--) {
        const item = segment.items[i];
        if (item.kind === "turn_ended" || isAppReceipt(item)) continue;
        if (isWorkEntry(item)) workingEntryId = item.id;
        break;
      }
    }

    if (!ended || !segment.user) {
      const turnLive = segmentIndex === activeIndex;
      for (const item of segment.items) {
        if (item.kind === "turn_ended" && silentTurnEnd(item)) continue;
        entries.push({ kind: "item", item, turnLive });
        if (turnLive && item === segment.user) {
          entries.push({ kind: "turn_fold", body: liveTurnHeader(segment.user) });
        }
      }
      continue;
    }

    const hidden = segment.items.filter((item) =>
      isFoldableSettledItem(item, terminalId, pendingIds),
    );
    const hiddenIds = new Set(hidden.map((item) => item.id));
    const turnId = turnIdFor(segment, ended);
    const pinnedBy = segment.items
      .filter((item) => (isWorkEntry(item) || item.kind === "workflow_run") && expandedTurnIds.has(item.id))
      .map((item) => item.id);
    const expanded = expandedTurnIds.has(turnId) || pinnedBy.length > 0;
    const body: TurnFoldBody = {
      kind: "turn_fold",
      turnId,
      label: foldLabel(segment.user, ended),
      expanded,
      pinnedBy,
      hiddenCount: hidden.length,
      failedCount: hidden.filter(itemFailed).length,
    };
    const changes = summarizeTurnChanges(segment.items);
    if (changes) body.changes = changes;

    for (const item of segment.items) {
      if (item.kind === "turn_ended" && silentTurnEnd(item)) continue;
      if (hiddenIds.has(item.id) && !expanded) continue;
      entries.push({ kind: "item", item, revealed: hiddenIds.has(item.id) });
      if (item === segment.user) entries.push({ kind: "turn_fold", body });
    }
  }

  return { entries, workingEntryId, commentaryIds };
}

const filteredSubagentRuns = new WeakMap<SubagentRunItem, SubagentRunItem>();

export function buildTranscriptSlots(
  messages: ChatViewItem[],
  streaming = false,
  expandedTurnIds: ReadonlySet<string> = new Set(),
): TranscriptSlot[] {
  const mergedRequestIds = new Set<string>();
  for (const item of messages) {
    if (
      item.kind === "tool_call" &&
      item.approval_request_id &&
      !isDelegationItem(item) &&
      !isSuggestToolCall(item)
    ) {
      mergedRequestIds.add(item.approval_request_id);
    }
    if (item.kind === "workflow_run" && item.approvalRequestId) {
      mergedRequestIds.add(item.approvalRequestId);
    }
  }

  let rootMessages = messages;
  for (const [index, item] of messages.entries()) {
    if (item.kind !== "subagent_run" || !item.subagents.some((view) => view.parentSubagentId)) continue;
    const locations = subagentLocations(messages);
    const subagents = item.subagents.filter((view) => !subagentDepth(view, locations));
    if (subagents.length === item.subagents.length) continue;
    if (rootMessages === messages) rootMessages = messages.slice();
    const cached = filteredSubagentRuns.get(item);
    if (cached?.subagents.length === subagents.length &&
        cached.subagents.every((view, i) => view === subagents[i])) {
      rootMessages[index] = cached;
    } else {
      const filtered = { ...item, subagents };
      filteredSubagentRuns.set(item, filtered);
      rootMessages[index] = filtered;
    }
  }
  if (rootMessages !== messages) {
    rootMessages = rootMessages.filter((item) => item.kind !== "subagent_run" || item.subagents.length > 0);
  }
  const { entries, workingEntryId, commentaryIds } = buildPresentationEntries(
    rootMessages,
    streaming,
    expandedTurnIds,
  );
  const links = linkDelegations(messages);
  const suggested = linkSuggestedTasks(messages);
  const bodies: SlotBody[] = [];
  let delegations: DelegationEntry[] = [];
  const flushDelegations = () => {
    if (delegations.length === 0) return;
    bodies.push({ kind: "delegation", entries: delegations });
    delegations = [];
  };
  let run: WorkEntry[] = [];
  let runRevealed = false;
  let runReceipts: SlotBody[] = [];
  const flushReceipts = () => {
    bodies.push(...runReceipts);
    runReceipts = [];
  };
  let runTurnLive = false;
  const flush = () => {
    if (run.length === 0) return;
    const working =
      workingEntryId != null && run.some((entry) => entry.id === workingEntryId);
    const only = run.length === 1 ? run[0] : null;
    if (
      !working &&
      !runRevealed &&
      only != null &&
      only.kind !== "subagent_run" &&
      isQuietObservationalTool(only)
    ) {
      run = [];
      runRevealed = false;
      flushReceipts();
      runTurnLive = false;
      return;
    }
    const hasWork = run.some(
      (entry) => entry.kind === "tool_call" || entry.kind === "subagent_run",
    );
    if (hasWork) {
      bodies.push({
        kind: "activity",
        items: run,
        working,
        turnLive: runTurnLive,
      });
    } else {
      for (const entry of run) bodies.push({ kind: "item", item: entry });
    }
    run = [];
    runRevealed = false;
    flushReceipts();
    runTurnLive = false;
  };

  for (const entry of entries) {
    if (entry.kind === "turn_fold") {
      flush();
      flushDelegations();
      bodies.push(entry.body);
      continue;
    }
    const { item } = entry;
    if (
      item.kind === "permission_request" &&
      mergedRequestIds.has(item.request_id)
    ) {
      continue;
    }
    if (isDelegationItem(item)) {
      if (item.kind === "tool_call") {
        flush();
        delegations.push({
          key: item.id,
          call: item,
          view: links.viewByCallId.get(item.id) ?? null,
        });
      } else if (item.kind === "subagent_run") {
        const orphans = item.subagents.filter(
          (view) => !links.claimed.has(view.id) && !suggested.claimed.has(view.id),
        );
        if (orphans.length === 0) continue;
        flush();
        for (const view of orphans) {
          delegations.push({ key: view.id, call: null, view });
        }
      }
      continue;
    }
    if (isSuggestToolCall(item)) {
      flush();
      flushDelegations();
      const call = item as ToolCallItem;
      bodies.push({
        kind: "suggested_tasks",
        call,
        views: viewsForCall(call, suggested.viewByKey),
      });
      continue;
    }
    if (isWorkEntry(item)) {
      flushDelegations();
      run.push(item);
      if (entry.revealed) runRevealed = true;
      if (entry.turnLive) runTurnLive = true;
      continue;
    }
    if (isAppReceipt(item) && run.length > 0) {
      runReceipts.push({ kind: "item", item });
      continue;
    }
    flush();
    flushDelegations();
    bodies.push({
      kind: "item",
      item,
      commentary: commentaryIds.has(item.id),
      ...(entry.turnLive ? { turnLive: true } : {}),
    });
  }
  flush();
  flushDelegations();

  const slots: TranscriptSlot[] = [];
  let prevSide: "user" | "assistant" | null = null;
  for (const body of bodies) {
    const isUser = body.kind === "item" && body.item.kind === "user_message";
    const side: "user" | "assistant" = isUser ? "user" : "assistant";
    const turnStart = side === "user" || prevSide === "user" || prevSide === null;
    const { key, messageId, scrollAnchor } = slotIdentity(body);
    slots.push({
      key,
      messageId,
      scrollAnchor,
      side,
      showAvatar: false,
      turnStart,
      body,
    });
    prevSide = side;
  }
  return slots;
}

export function reuseTranscriptSlots(
  prev: TranscriptSlot[],
  next: TranscriptSlot[],
): TranscriptSlot[] {
  const prevByKey = new Map(prev.map((slot) => [slot.key, slot]));
  let allReused = prev.length === next.length;
  const result = next.map((nextSlot, index) => {
    const prevSlot = prevByKey.get(nextSlot.key);
    if (prevSlot && slotsEquivalent(prevSlot, nextSlot)) {
      if (prevSlot !== prev[index]) allReused = false;
      return prevSlot;
    }
    allReused = false;
    return nextSlot;
  });
  return allReused ? prev : result;
}

function slotsEquivalent(a: TranscriptSlot, b: TranscriptSlot): boolean {
  return (
    a.key === b.key &&
    a.messageId === b.messageId &&
    a.scrollAnchor === b.scrollAnchor &&
    a.side === b.side &&
    a.showAvatar === b.showAvatar &&
    a.turnStart === b.turnStart &&
    bodiesEquivalent(a.body, b.body)
  );
}

function bodiesEquivalent(a: SlotBody, b: SlotBody): boolean {
  if (a.kind === "item" && b.kind === "item") {
    return (
      a.item === b.item &&
      a.commentary === b.commentary &&
      a.turnLive === b.turnLive
    );
  }
  if (a.kind === "turn_fold" && b.kind === "turn_fold") {
    return (
      a.turnId === b.turnId &&
      a.label === b.label &&
      a.expanded === b.expanded &&
      a.pinnedBy.length === b.pinnedBy.length &&
      a.pinnedBy.every((id, index) => id === b.pinnedBy[index]) &&
      a.hiddenCount === b.hiddenCount &&
      a.failedCount === b.failedCount &&
      a.liveSince === b.liveSince &&
      turnChangesEqual(a.changes, b.changes)
    );
  }
  if (a.kind === "activity" && b.kind === "activity") {
    return (
      a.working === b.working &&
      a.turnLive === b.turnLive &&
      a.items.length === b.items.length &&
      a.items.every((item, index) => item === b.items[index])
    );
  }
  if (a.kind === "suggested_tasks" && b.kind === "suggested_tasks") {
    return (
      a.call === b.call &&
      a.views.length === b.views.length &&
      a.views.every((view, index) => view === b.views[index])
    );
  }
  if (a.kind === "delegation" && b.kind === "delegation") {
    return (
      a.entries.length === b.entries.length &&
      a.entries.every((entry, index) => {
        const other = b.entries[index];
        return (
          entry.key === other.key &&
          entry.call === other.call &&
          entry.view === other.view
        );
      })
    );
  }
  return false;
}

function slotIdentity(body: SlotBody): {
  key: string;
  messageId: string;
  scrollAnchor: boolean;
} {
  if (body.kind === "activity") {
    const id = `run:${body.items[0].id}`;
    return { key: id, messageId: id, scrollAnchor: false };
  }
  if (body.kind === "turn_fold") {
    const id = `turn-fold:${body.turnId}`;
    return { key: id, messageId: id, scrollAnchor: false };
  }
  if (body.kind === "suggested_tasks") {
    const id = `suggested:${body.call.id}`;
    return { key: id, messageId: id, scrollAnchor: false };
  }
  if (body.kind === "delegation") {
    const id = `delegation:${body.entries[0].key}`;
    return { key: id, messageId: id, scrollAnchor: false };
  }
  return {
    key: body.item.id,
    messageId: body.item.id,
    scrollAnchor: body.item.kind === "user_message" && !body.item.inflight,
  };
}
