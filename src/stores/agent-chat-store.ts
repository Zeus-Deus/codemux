import { create } from "zustand";

import {
  applyTimedReplayTail,
  parseTimedReplayPayloads,
  replayTimed,
  stampSearchSourceId,
} from "@/lib/agent-chat/hydrate";
import type { ReplayOptions } from "@/lib/agent-chat/hydrate";
import { adoptItemIds } from "@/lib/agent-chat/adopt-item-ids";
import { remapGoalSource } from "@/lib/agent-chat/goal";
import { isLazyToolResultStub } from "@/lib/agent-chat/lazy-tool-result";
import {
  applyEvent,
  appendUserMessage,
  createEmptyThreadState,
  markRequestPending,
  markRequestResolved,
  markRequestResponding,
  removeUserMessageByNonce,
} from "@/lib/agent-chat/reducer";
import { replaceTranscriptItem } from "@/lib/agent-chat/subagents";
import {
  installComposerDraftBackup,
  restoredComposerDraft,
} from "@/lib/agent-chat/composer-draft-backup";
import type {
  ChatThreadState,
  ChatViewItem,
  LiveChatEvent,
  ToolCallItem,
  UserMessageImage,
} from "@/lib/agent-chat/types";
import type { AgentChatMessageRow } from "@/tauri/commands";
import type { ApprovalDecision, ProviderRuntimeEvent } from "@/tauri/events";

/**
 * Default for new threads: launch in `bypassPermissions`
 * (Full access). Users who want stricter prompting pick it in the
 * footer picker; a mode change triggers a silent session restart.
 */
export const DEFAULT_THREAD_PERMISSION_MODE = "bypassPermissions";

export type ChatMode = "default" | "plan" | "ask" | "debug";

export type AttachmentKind =
  "file" | "folder" | "issue" | "pr" | "image" | "session";

export interface AttachmentMetadata {
  label: string;
  lineCount?: number;
  lineCountLowerBound?: boolean;
  bytes?: number;
  state?: "open" | "closed" | "merged" | "draft";
  fetchedAt?: number;
  isLoading?: boolean;
  error?: string;
  isTruncated?: boolean;
  expandFullDiff?: boolean;
  sourceProvider?: string;
  mentionToken?: string;
  sourceCwd?: string | null;
  sourceUpdatedAt?: string;
  messageCount?: number;
  includedMessageCount?: number;
  isContextTruncated?: boolean;
  handoffKind?: "summary" | "direct";
  summaryCached?: boolean;
  summaryError?: string | null;
  summarizerProvider?: string | null;
  summarizerModel?: string | null;
  summarizerEffort?: string | null;
  sourceRevision?: number;
  fullHistoryAvailable?: boolean;
}

export interface Attachment {
  id: string;
  kind: AttachmentKind;
  ref: string;
  metadata: AttachmentMetadata;
  resolvedContent?: string;
  resolvedImage?: {
    mime: string;
    bytes: Uint8Array<ArrayBuffer>;
  };
  stagedImage?: {
    path: string;
    mediaType: string;
  };
}

export interface ChatThreadSlice extends ChatThreadState {
  model: string | null;
  permissionMode: string;
  sessionLaunchMode: string | null;
  inputDraft: string;
  activeTurnId: string | null;
  resumeCursor: unknown | null;
  effort: string | null;
  contextWindow: string | null;
  serviceTier: string;
  mode: ChatMode;
  modePriorPermissionMode: string | null;
  hasDebugActivity: boolean;
  debugActivityResolved: boolean;
  stagedAttachments: Attachment[];
  lastPersistedEventId: number | null;
}

function emptySlice(threadId: string): ChatThreadSlice {
  return {
    ...createEmptyThreadState(),
    model: null,
    permissionMode: DEFAULT_THREAD_PERMISSION_MODE,
    sessionLaunchMode: null,
    inputDraft: restoredComposerDraft(threadId),
    activeTurnId: null,
    resumeCursor: null,
    effort: null,
    contextWindow: null,
    serviceTier: "default",
    mode: "default",
    modePriorPermissionMode: null,
    hasDebugActivity: false,
    debugActivityResolved: false,
    stagedAttachments: [],
    lastPersistedEventId: null,
  };
}

interface AgentChatStore {
  threads: Record<string, ChatThreadSlice>;

  ensureThread: (threadId: string) => void;
  applyEvent: (threadId: string, event: ProviderRuntimeEvent) => void;
  applyEvents: (threadId: string, events: ProviderRuntimeEvent[]) => void;
  applyLiveEvents: (threadId: string, items: LiveChatEvent[]) => void;
  appendUserMessage: (
    threadId: string,
    text: string,
    clientNonce?: string,
    images?: UserMessageImage[],
  ) => void;
  removeUserMessageByNonce: (
    threadId: string,
    clientNonce: string,
    restoreInterrupted?: boolean,
  ) => void;
  markRequestResponding: (
    threadId: string,
    requestId: string,
    decision: ApprovalDecision,
  ) => void;
  /** Restore an in-flight request after a retryable response failure. */
  markRequestPending: (threadId: string, requestId: string) => void;
  markRequestResolved: (
    threadId: string,
    requestId: string,
    decision: ApprovalDecision,
  ) => void;
  setInputDraft: (threadId: string, draft: string) => void;
  setModel: (threadId: string, model: string | null) => void;
  setPermissionMode: (threadId: string, mode: string) => void;
  setSessionLaunchMode: (threadId: string, mode: string | null) => void;
  migrateThreadId: (oldThreadId: string, newThreadId: string) => void;
  hydrateThread: (
    threadId: string,
    rows: AgentChatMessageRow[],
    opts?: ReplayOptions,
  ) => void;
  hydrateThreadTail: (
    threadId: string,
    rows: AgentChatMessageRow[],
    opts?: ReplayOptions,
  ) => void;
  applyPayloadsTail: (
    threadId: string,
    rows: AgentChatMessageRow[],
    opts?: ReplayOptions,
  ) => void;
  invalidateThreadCursor: (threadId: string) => void;
  resolveLazyToolResult: (rowId: number, content: unknown) => void;
  evictColdThreads: (keep: string[]) => void;
  resetThread: (threadId: string) => void;
  setResumeCursor: (threadId: string, resumeCursor: unknown | null) => void;
  setEffort: (threadId: string, effort: string | null) => void;
  setContextWindow: (threadId: string, contextWindow: string | null) => void;
  setServiceTier: (threadId: string, serviceTier: string) => void;
  setMode: (threadId: string, mode: ChatMode) => void;
  setModePriorPermissionMode: (
    threadId: string,
    priorMode: string | null,
  ) => void;
  setHasDebugActivity: (threadId: string, value: boolean) => void;
  setDebugActivityResolved: (threadId: string, value: boolean) => void;
  addStagedAttachment: (threadId: string, attachment: Attachment) => void;
  updateStagedAttachment: (
    threadId: string,
    id: string,
    patch: Partial<Attachment>,
  ) => void;
  removeStagedAttachment: (threadId: string, id: string) => void;
  clearStagedAttachments: (threadId: string) => void;
}

function updateSlice(
  state: AgentChatStore,
  threadId: string,
  update: (slice: ChatThreadSlice) => ChatThreadSlice,
): Partial<AgentChatStore> {
  const existing = state.threads[threadId] ?? emptySlice(threadId);
  const next = update(existing);
  if (next === existing) return {};
  touchThread(threadId);
  return { threads: { ...state.threads, [threadId]: next } };
}

function replayIntoSlice(
  existing: ChatThreadSlice | undefined,
  threadId: string,
  rows: AgentChatMessageRow[],
  opts: ReplayOptions | undefined,
  cursor: { cursor: number | null },
): ChatThreadSlice {
  const replayed = replayTimed(parseTimedReplayPayloads(rows), opts);
  const base = existing ?? emptySlice(threadId);
  const messages =
    base.messages.length > 0 && replayed.messages.length > 0
      ? adoptItemIds(base.messages, replayed.messages)
      : replayed.messages;
  touchThread(threadId);
  return {
    ...base,
    ...replayed,
    messages,
    compacting: replayed.streaming && base.compacting,
    goal: remapGoalSource(replayed.goal, replayed.messages, messages),
    activeTurnId: null,
    lastPersistedEventId: cursor.cursor,
  };
}

export const WARM_SLICE_BUDGET_UNITS = 128 * 1024 * 1024;

const lastTouchedAt = new Map<string, number>();
const itemWeights = new WeakMap<object, number>();

function touchThread(threadId: string): void {
  lastTouchedAt.set(threadId, Date.now());
}

const mountedThreads = new Map<string, number>();

export function registerMountedThread(threadId: string): () => void {
  mountedThreads.set(threadId, (mountedThreads.get(threadId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (mountedThreads.get(threadId) ?? 1) - 1;
    if (next <= 0) mountedThreads.delete(threadId);
    else mountedThreads.set(threadId, next);
  };
}

export function isThreadMounted(threadId: string): boolean {
  return mountedThreads.has(threadId);
}

function estimateItemWeight(item: ChatViewItem): number {
  const cached = itemWeights.get(item);
  if (cached !== undefined) return cached;
  const weight = estimateValueWeight(item, 0);
  itemWeights.set(item, weight);
  return weight;
}

function estimateValueWeight(value: unknown, depth: number): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (typeof value !== "object") return 8;
  if (depth >= 6) return 64;
  if (Array.isArray(value)) {
    let weight = 16;
    for (const entry of value) weight += estimateValueWeight(entry, depth + 1);
    return weight;
  }
  let weight = 32;
  for (const [key, entry] of Object.entries(value)) {
    weight += key.length + estimateValueWeight(entry, depth + 1);
  }
  return weight;
}

function estimateSliceWeight(slice: ChatThreadSlice): number {
  let weight = slice.inputDraft.length;
  for (const item of slice.messages) weight += estimateItemWeight(item);
  return weight;
}

function isSliceBusy(slice: ChatThreadSlice): boolean {
  return (
    slice.streaming ||
    slice.activeTurnId !== null ||
    slice.pendingRequestIds.length > 0 ||
    slice.inputDraft.trim().length > 0 ||
    slice.stagedAttachments.length > 0
  );
}

const queuedEditDraftOwners = new Map<string, (queuedId: string, text: string) => void>();

export function setQueuedEditDraftOwner(
  threadId: string,
  owner: ((queuedId: string, text: string) => void) | null,
): void {
  if (owner) queuedEditDraftOwners.set(threadId, owner);
  else queuedEditDraftOwners.delete(threadId);
}

function draftAfterQueuedCancel(
  slice: ChatThreadSlice,
  threadId: string,
  queuedId: string,
): string {
  const queued = slice.messages.find(
    (m) => m.kind === "user_message" && m.queued?.queuedId === queuedId,
  );
  const text = queued?.kind === "user_message" ? queued.text : "";
  if (!text.trim()) return slice.inputDraft;
  const owner = queuedEditDraftOwners.get(threadId);
  if (owner) {
    owner(queuedId, text);
    return slice.inputDraft;
  }
  return slice.inputDraft.trim().length > 0
    ? `${slice.inputDraft}\n${text}`
    : text;
}

function reduceThreadEvent(
  slice: ChatThreadSlice,
  event: ProviderRuntimeEvent,
): ChatThreadSlice {
  const applied = applyEvent(slice, event);
  let activeTurnId = slice.activeTurnId;
  let resumeCursor = slice.resumeCursor;
  let inputDraft = slice.inputDraft;
  if (event.type === "queued_turn_cancelled") {
    inputDraft = draftAfterQueuedCancel(slice, event.thread_id, event.queued_id);
  } else if (event.type === "session_state_changed") {
    if (event.status.status === "running") {
      activeTurnId = event.status.active_turn;
    } else if (
      event.status.status === "ready" ||
      event.status.status === "closed" ||
      event.status.status === "error"
    ) {
      activeTurnId = null;
    }
  } else if (event.type === "turn_completed") {
    activeTurnId = null;
  } else if (event.type === "content_delta") {
    activeTurnId = event.turn_id;
  } else if (event.type === "resume_cursor_updated") {
    resumeCursor = event.resume_cursor;
  }
  if (
    applied === (slice as ChatThreadState) &&
    activeTurnId === slice.activeTurnId &&
    resumeCursor === slice.resumeCursor &&
    inputDraft === slice.inputDraft
  ) {
    return slice;
  }
  return { ...slice, ...applied, activeTurnId, resumeCursor, inputDraft };
}

export const useAgentChatStore = create<AgentChatStore>((set) => ({
  threads: {},

  ensureThread: (threadId) =>
    set((state) =>
      state.threads[threadId]
        ? {}
        : { threads: { ...state.threads, [threadId]: emptySlice(threadId) } },
    ),

  applyEvent: (threadId, event) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => reduceThreadEvent(slice, event)),
    ),

  applyEvents: (threadId, events) =>
    set((state) => {
      if (events.length === 0) return {};
      return updateSlice(state, threadId, (slice) => {
        let next = slice;
        for (const event of events) next = reduceThreadEvent(next, event);
        return next;
      });
    }),

  applyLiveEvents: (threadId, items) =>
    set((state) => {
      if (items.length === 0) return {};
      return updateSlice(state, threadId, (slice) => {
        let next = slice;
        let cursor = slice.lastPersistedEventId;
        for (const { event, persistedId } of items) {
          if (persistedId != null && cursor != null && persistedId <= cursor) {
            continue;
          }
          const before = next;
          next = reduceThreadEvent(next, event);
          if (persistedId != null) {
            next = stampSearchSourceId(before, next, event, persistedId);
          }
          if (persistedId != null && cursor != null && persistedId > cursor) {
            cursor = persistedId;
          }
        }
        if (cursor === slice.lastPersistedEventId) return next;
        return { ...next, lastPersistedEventId: cursor };
      });
    }),

  appendUserMessage: (threadId, text, clientNonce, images) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => ({
        ...slice,
        ...appendUserMessage(slice, text, undefined, clientNonce, images),
        inputDraft: "",
      })),
    ),

  removeUserMessageByNonce: (threadId, clientNonce, restoreInterrupted) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => ({
        ...slice,
        ...removeUserMessageByNonce(slice, clientNonce, restoreInterrupted),
      })),
    ),

  markRequestResponding: (threadId, requestId, decision) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => ({
        ...slice,
        ...markRequestResponding(slice, requestId, decision),
      })),
    ),

  markRequestPending: (threadId, requestId) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => ({
        ...slice,
        ...markRequestPending(slice, requestId),
      })),
    ),

  markRequestResolved: (threadId, requestId, decision) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => ({
        ...slice,
        ...markRequestResolved(slice, requestId, decision),
      })),
    ),

  setInputDraft: (threadId, draft) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.inputDraft === draft ? slice : { ...slice, inputDraft: draft },
      ),
    ),

  setModel: (threadId, model) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.model === model ? slice : { ...slice, model },
      ),
    ),

  setPermissionMode: (threadId, mode) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.permissionMode === mode
          ? slice
          : { ...slice, permissionMode: mode },
      ),
    ),

  setSessionLaunchMode: (threadId, mode) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.sessionLaunchMode === mode
          ? slice
          : { ...slice, sessionLaunchMode: mode },
      ),
    ),

  migrateThreadId: (oldThreadId, newThreadId) =>
    set((state) => {
      if (oldThreadId === newThreadId) return {};
      const existing = state.threads[oldThreadId];
      if (!existing) return {};
      const migrated: ChatThreadSlice = {
        ...existing,
        streaming: false,
        compacting: false,
        activeTurnId: null,
        pendingRequestIds: [],
        lastPersistedEventId: null,
      };
      const nextThreads: Record<string, ChatThreadSlice> = {};
      for (const [key, value] of Object.entries(state.threads)) {
        if (key === oldThreadId) continue;
        nextThreads[key] = value;
      }
      nextThreads[newThreadId] = migrated;
      return { threads: nextThreads };
    }),

  hydrateThread: (threadId, rows, opts) =>
    set((state) => ({
      threads: {
        ...state.threads,
        [threadId]: replayIntoSlice(state.threads[threadId], threadId, rows, opts, {
          cursor: rows.length > 0 ? rows[rows.length - 1].id : 0,
        }),
      },
    })),

  hydrateThreadTail: (threadId, rows, opts) =>
    set((state) => ({
      threads: {
        ...state.threads,
        [threadId]: replayIntoSlice(state.threads[threadId], threadId, rows, opts, {
          cursor: null,
        }),
      },
    })),

  applyPayloadsTail: (threadId, rows, opts) =>
    set((state) => {
      if (rows.length === 0) return {};
      return updateSlice(state, threadId, (slice) => {
        // Two hydrates can overlap (remount inside the IPC window) and
        // read the same tail from the same cursor. The cursor invariant —
        // every row at or below it is already represented — makes that
        // decidable per row, so a re-applied tail folds nothing twice.
        const cursor = slice.lastPersistedEventId;
        const fresh =
          cursor == null ? rows : rows.filter((row) => row.id > cursor);
        if (fresh.length === 0) return slice;
        const timed = parseTimedReplayPayloads(fresh);
        const merged = applyTimedReplayTail(slice, timed, {
            ...opts,
            previousUnsettled: slice.turnUnsettled,
        });
        return {
          ...slice,
          ...merged,
          lastPersistedEventId: fresh[fresh.length - 1].id,
        };
      });
    }),

  invalidateThreadCursor: (threadId) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.lastPersistedEventId === null
          ? slice
          : { ...slice, lastPersistedEventId: null },
      ),
    ),

  resolveLazyToolResult: (rowId, content) =>
    set((state) => {
      for (const [threadId, slice] of Object.entries(state.threads)) {
        const index = slice.messages.findIndex(
          (item) =>
            item.kind === "tool_call" &&
            isLazyToolResultStub(item.result_content) &&
            item.result_content.__codemux_lazy_tool_result.row_id === rowId,
        );
        if (index < 0) continue;
        const item = slice.messages[index] as ToolCallItem;
        const messages = replaceTranscriptItem(slice.messages, index, {
          ...item,
          result_content: content,
        });
        return {
          threads: {
            ...state.threads,
            [threadId]: { ...slice, messages },
          },
        };
      }
      return {};
    }),

  evictColdThreads: (keep) =>
    set((state) => {
      const entries = Object.entries(state.threads);
      if (entries.length === 0) return {};
      let total = 0;
      const weights = new Map<string, number>();
      for (const [threadId, slice] of entries) {
        const weight = estimateSliceWeight(slice);
        weights.set(threadId, weight);
        total += weight;
      }
      if (total <= WARM_SLICE_BUDGET_UNITS) return {};
      const protectedIds = new Set(keep);
      const candidates = entries
        .filter(
          ([threadId, slice]) =>
            !protectedIds.has(threadId) &&
            !isThreadMounted(threadId) &&
            !isSliceBusy(slice),
        )
        .sort(
          (a, b) =>
            (lastTouchedAt.get(a[0]) ?? 0) - (lastTouchedAt.get(b[0]) ?? 0),
        );
      const evicted = new Set<string>();
      for (const [threadId] of candidates) {
        if (total <= WARM_SLICE_BUDGET_UNITS) break;
        evicted.add(threadId);
        lastTouchedAt.delete(threadId);
        total -= weights.get(threadId) ?? 0;
      }
      if (evicted.size === 0) return {};
      const threads: Record<string, ChatThreadSlice> = {};
      for (const [threadId, slice] of entries) {
        if (!evicted.has(threadId)) threads[threadId] = slice;
      }
      return { threads };
    }),

  resetThread: (threadId) =>
    set((state) => {
      if (!state.threads[threadId]) return {};
      const rest: Record<string, ChatThreadSlice> = {};
      for (const [key, value] of Object.entries(state.threads)) {
        if (key !== threadId) rest[key] = value;
      }
      return { threads: rest };
    }),

  setResumeCursor: (threadId, resumeCursor) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.resumeCursor === resumeCursor
          ? slice
          : { ...slice, resumeCursor },
      ),
    ),

  setEffort: (threadId, effort) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.effort === effort ? slice : { ...slice, effort },
      ),
    ),

  setContextWindow: (threadId, contextWindow) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.contextWindow === contextWindow
          ? slice
          : { ...slice, contextWindow },
      ),
    ),

  setServiceTier: (threadId, serviceTier) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.serviceTier === serviceTier ? slice : { ...slice, serviceTier },
      ),
    ),

  setMode: (threadId, mode) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.mode === mode ? slice : { ...slice, mode },
      ),
    ),

  setModePriorPermissionMode: (threadId, priorMode) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.modePriorPermissionMode === priorMode
          ? slice
          : { ...slice, modePriorPermissionMode: priorMode },
      ),
    ),

  setHasDebugActivity: (threadId, value) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.hasDebugActivity === value
          ? slice
          : { ...slice, hasDebugActivity: value },
      ),
    ),

  setDebugActivityResolved: (threadId, value) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.debugActivityResolved === value
          ? slice
          : { ...slice, debugActivityResolved: value },
      ),
    ),

  addStagedAttachment: (threadId, attachment) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => ({
        ...slice,
        stagedAttachments: [...slice.stagedAttachments, attachment],
      })),
    ),

  updateStagedAttachment: (threadId, id, patch) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => {
        const idx = slice.stagedAttachments.findIndex((a) => a.id === id);
        if (idx < 0) return slice;
        const existing = slice.stagedAttachments[idx];
        const next: Attachment = {
          ...existing,
          ...patch,
          metadata: { ...existing.metadata, ...(patch.metadata ?? {}) },
        };
        const nextList = [...slice.stagedAttachments];
        nextList[idx] = next;
        return { ...slice, stagedAttachments: nextList };
      }),
    ),

  removeStagedAttachment: (threadId, id) =>
    set((state) =>
      updateSlice(state, threadId, (slice) => {
        const next = slice.stagedAttachments.filter((a) => a.id !== id);
        if (next.length === slice.stagedAttachments.length) return slice;
        return { ...slice, stagedAttachments: next };
      }),
    ),

  clearStagedAttachments: (threadId) =>
    set((state) =>
      updateSlice(state, threadId, (slice) =>
        slice.stagedAttachments.length === 0
          ? slice
          : { ...slice, stagedAttachments: [] },
      ),
    ),

}));

installComposerDraftBackup(useAgentChatStore);

export const selectThread =
  (threadId: string | null) =>
  (state: AgentChatStore): ChatThreadSlice | null =>
    threadId == null ? null : (state.threads[threadId] ?? null);
