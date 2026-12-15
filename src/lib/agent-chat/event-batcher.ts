import { useAgentChatStore } from "@/stores/agent-chat-store";
import type { ProviderRuntimeEvent } from "@/tauri/events";

import type { LiveChatEvent } from "./types";

export const HIDDEN_FLUSH_INTERVAL_MS = 32;

type Schedule = (run: () => void) => () => void;

export type AgentChatHoldToken = symbol;

export type HeldEventFilter = (events: LiveChatEvent[]) => LiveChatEvent[];

export interface AgentChatEventBatcherOptions {
  apply: (threadId: string, events: LiveChatEvent[]) => void;
  scheduleFrame?: Schedule;
  scheduleHiddenTimer?: Schedule;
  isHidden?: () => boolean;
  observeVisibility?: (onChange: () => void) => () => void;
}

export interface AgentChatEventBatcher {
  enqueue: (
    threadId: string,
    event: ProviderRuntimeEvent,
    persistedId?: number | null,
  ) => void;
  flush: (threadId: string) => void;
  flushAll: () => void;
  hold: (threadId: string) => AgentChatHoldToken;
  release: (
    threadId: string,
    token: AgentChatHoldToken,
    filter?: HeldEventFilter,
  ) => void;
  drop: (threadId: string, token: AgentChatHoldToken) => void;
  isHeld: (threadId: string) => boolean;
  pending: (threadId: string) => number;
  dispose: () => void;
}

export function createAgentChatEventBatcher(
  options: AgentChatEventBatcherOptions,
): AgentChatEventBatcher {
  const apply = options.apply;
  const isHidden = options.isHidden ?? defaultIsHidden;
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
  const scheduleHiddenTimer =
    options.scheduleHiddenTimer ?? defaultScheduleHiddenTimer;
  const observeVisibility = options.observeVisibility ?? defaultObserveVisibility;

  const queues = new Map<string, LiveChatEvent[]>();
  const held = new Map<string, AgentChatHoldToken>();
  let cancelScheduled: (() => void) | null = null;

  const unschedule = () => {
    if (!cancelScheduled) return;
    cancelScheduled();
    cancelScheduled = null;
  };

  const schedule = () => {
    if (cancelScheduled) return;
    const run = () => {
      cancelScheduled = null;
      flushAll();
    };
    cancelScheduled = isHidden()
      ? scheduleHiddenTimer(run)
      : scheduleFrame(run);
  };

  const hasDrainableQueue = (): boolean => {
    for (const threadId of queues.keys()) {
      if (!held.has(threadId)) return true;
    }
    return false;
  };

  const scheduleIfDrainable = () => {
    if (hasDrainableQueue()) schedule();
  };

  const flush = (threadId: string, filter?: HeldEventFilter) => {
    if (held.has(threadId)) return;
    const queued = queues.get(threadId);
    if (!queued || queued.length === 0) return;
    queues.delete(threadId);
    if (queues.size === 0) unschedule();
    const events = filter ? filter(queued) : queued;
    if (events.length === 0) return;
    apply(threadId, events);
  };

  const flushAll = () => {
    if (queues.size === 0) {
      unschedule();
      return;
    }
    const drained: Array<[string, LiveChatEvent[]]> = [];
    for (const [threadId, events] of queues) {
      if (held.has(threadId)) continue;
      drained.push([threadId, events]);
      queues.delete(threadId);
    }
    unschedule();
    for (const [threadId, events] of drained) apply(threadId, events);
    scheduleIfDrainable();
  };

  const enqueue = (
    threadId: string,
    event: ProviderRuntimeEvent,
    persistedId: number | null = null,
  ) => {
    const item: LiveChatEvent = { event, persistedId };
    const queued = queues.get(threadId);
    if (queued) queued.push(item);
    else queues.set(threadId, [item]);
    if (held.has(threadId)) return;
    if (event.type === "content_delta") schedule();
    else flush(threadId);
  };

  const hold = (threadId: string): AgentChatHoldToken => {
    const token: AgentChatHoldToken = Symbol("agent-chat-hold");
    held.set(threadId, token);
    return token;
  };

  const release = (
    threadId: string,
    token: AgentChatHoldToken,
    filter?: HeldEventFilter,
  ) => {
    if (held.get(threadId) !== token) return;
    held.delete(threadId);
    flush(threadId, filter);
    scheduleIfDrainable();
  };

  const drop = (threadId: string, token: AgentChatHoldToken) => {
    if (held.get(threadId) !== token) return;
    held.delete(threadId);
    queues.delete(threadId);
    if (queues.size === 0) unschedule();
    else scheduleIfDrainable();
  };

  const stopObserving = observeVisibility(() => {
    unschedule();
    flushAll();
  });

  return {
    enqueue,
    flush,
    flushAll,
    hold,
    release,
    drop,
    isHeld: (threadId) => held.has(threadId),
    pending: (threadId) => queues.get(threadId)?.length ?? 0,
    dispose: () => {
      stopObserving();
      unschedule();
      queues.clear();
      held.clear();
    },
  };
}

function defaultIsHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

function defaultScheduleFrame(run: () => void): () => void {
  if (typeof requestAnimationFrame !== "function") {
    return defaultScheduleHiddenTimer(run);
  }
  const handle = requestAnimationFrame(() => run());
  return () => cancelAnimationFrame(handle);
}

function defaultScheduleHiddenTimer(run: () => void): () => void {
  const handle = setTimeout(run, HIDDEN_FLUSH_INTERVAL_MS);
  return () => clearTimeout(handle);
}

function defaultObserveVisibility(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  const listener = () => {
    if (document.hidden) onChange();
  };
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

let shared: AgentChatEventBatcher | null = null;

function sharedBatcher(): AgentChatEventBatcher {
  shared ??= createAgentChatEventBatcher({
    apply: (threadId, events) =>
      useAgentChatStore.getState().applyLiveEvents(threadId, events),
  });
  return shared;
}

export function enqueueAgentChatEvent(
  threadId: string,
  event: ProviderRuntimeEvent,
  persistedId: number | null = null,
): void {
  sharedBatcher().enqueue(threadId, event, persistedId);
}

export function flushAgentChatEvents(threadId: string): void {
  sharedBatcher().flush(threadId);
}

export function flushAllAgentChatEvents(): void {
  sharedBatcher().flushAll();
}

export function holdAgentChatEvents(threadId: string): AgentChatHoldToken {
  return sharedBatcher().hold(threadId);
}

export function releaseAgentChatEvents(
  threadId: string,
  token: AgentChatHoldToken,
  filter?: HeldEventFilter,
): void {
  sharedBatcher().release(threadId, token, filter);
}

export function dropAgentChatEvents(
  threadId: string,
  token: AgentChatHoldToken,
): void {
  sharedBatcher().drop(threadId, token);
}
