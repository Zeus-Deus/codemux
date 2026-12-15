import { useAgentChatStore } from "@/stores/agent-chat-store";
import {
  agentChatListMessagesAfter,
  agentChatListMessagesBefore,
  agentChatListMessagesTail,
  agentChatThreadHeadId,
  agentChatTurnActive,
  type AgentChatMessageRow,
  type AgentChatMessageTail,
} from "@/tauri/commands";
import type { AgentChatProviderKind } from "@/tauri/types";

import { waitForAgentChatAttach } from "./attach-registry";
import {
  dropAgentChatEvents,
  flushAgentChatEvents,
  holdAgentChatEvents,
  releaseAgentChatEvents,
  type HeldEventFilter,
} from "./event-batcher";
import { MAX_WARM_TAIL_ROWS } from "./hydrate";
import { endSubMeasure, startSubMeasure } from "@/lib/perf/interaction-trace";
import type { LiveChatEvent } from "./types";

export interface CursorHydrateDeps {
  listAfter: (
    threadId: string,
    afterId: number | null,
  ) => Promise<AgentChatMessageRow[]>;
  headId: (threadId: string) => Promise<number | null>;
  turnActive: (
    provider: AgentChatProviderKind,
    threadId: string,
  ) => Promise<boolean>;
  listTail?: (threadId: string, limit: number) => Promise<AgentChatMessageTail>;
  listBefore?: (
    threadId: string,
    beforeId: number,
    limit: number,
  ) => Promise<AgentChatMessageRow[]>;
  backfillPageRows?: number;
  awaitAttach?: (threadId: string) => Promise<void>;
  delay?: (ms: number) => Promise<void>;
}

const defaultDeps: CursorHydrateDeps = {
  listAfter: agentChatListMessagesAfter,
  headId: agentChatThreadHeadId,
  turnActive: agentChatTurnActive,
  listTail: agentChatListMessagesTail,
  listBefore: agentChatListMessagesBefore,
};

export const TAIL_FIRST_ROWS = 400;

export const BACKFILL_PAGE_ROWS = 2_000;

async function probeRunLive(
  deps: CursorHydrateDeps,
  provider: AgentChatProviderKind,
  threadId: string,
): Promise<boolean | null> {
  try {
    return await deps.turnActive(provider, threadId);
  } catch (err) {
    console.warn("[agent-chat] turn-active probe failed:", err);
    return null;
  }
}

const MAX_UNANSWERED_PROBE_FALLBACKS = 3;

const unansweredProbes = new Map<string, number>();

function resolveRunLive(
  probed: boolean | null,
  threadId: string,
): boolean {
  if (probed !== null) {
    unansweredProbes.delete(threadId);
    return probed;
  }
  const seen = (unansweredProbes.get(threadId) ?? 0) + 1;
  unansweredProbes.set(threadId, seen);
  if (seen > MAX_UNANSWERED_PROBE_FALLBACKS) return false;
  return useAgentChatStore.getState().threads[threadId]?.streaming ?? false;
}

export async function resolveThreadRunLive(
  provider: AgentChatProviderKind,
  threadId: string,
  deps: CursorHydrateDeps = defaultDeps,
): Promise<boolean> {
  return resolveRunLive(await probeRunLive(deps, provider, threadId), threadId);
}

export const EMPTY_COLD_RETRY_MS = 500;

export function dropDeltasSettledByRead(cursor: number): HeldEventFilter {
  return (events: LiveChatEvent[]) => {
    let lastCovered = -1;
    for (let i = 0; i < events.length; i += 1) {
      const persistedId = events[i].persistedId;
      if (persistedId != null && persistedId <= cursor) lastCovered = i;
    }
    if (lastCovered < 0) return events;
    return events.filter(
      (item, index) =>
        index > lastCovered || item.event.type !== "content_delta",
    );
  };
}

export async function hydrateThreadByCursor(
  threadId: string,
  provider: AgentChatProviderKind,
  isCancelled: () => boolean,
  deps: CursorHydrateDeps = defaultDeps,
): Promise<void> {
  const retry = await hydratePass(threadId, provider, isCancelled, deps);
  if (!retry || isCancelled()) return;
  await (deps.delay ?? defaultDelay)(EMPTY_COLD_RETRY_MS);
  if (isCancelled()) return;
  await hydratePass(threadId, provider, isCancelled, deps, false);
}

async function hydratePass(
  threadId: string,
  provider: AgentChatProviderKind,
  isCancelled: () => boolean,
  deps: CursorHydrateDeps,
  allowRetry = true,
): Promise<boolean> {
  flushAgentChatEvents(threadId);
  const holdToken = holdAgentChatEvents(threadId);
  let releaseFilter: HeldEventFilter | undefined;
  let retry = false;
  try {
    // Read-after-attach: everything persisted up to this point is
    // guaranteed fetchable, everything after it lands in the held buffer.
    await (deps.awaitAttach ?? waitForAgentChatAttach)(threadId);
    if (isCancelled()) return false;
    const slice = useAgentChatStore.getState().threads[threadId];
    const cursor = slice?.lastPersistedEventId ?? null;
    const warm = slice != null && cursor != null;
    const tailFirst = !warm && deps.listTail != null && deps.listBefore != null;
    const readStarted = startSubMeasure();
    const [rows, headId, tail] = await Promise.all([
      tailFirst
        ? Promise.resolve([] as AgentChatMessageRow[])
        : deps.listAfter(threadId, warm ? cursor : null),
      warm ? deps.headId(threadId) : Promise.resolve(null),
      tailFirst
        ? deps.listTail!(threadId, TAIL_FIRST_ROWS)
        : Promise.resolve<AgentChatMessageTail | null>(null),
    ]);
    endSubMeasure(
      warm
        ? "hydrate:read-tail"
        : tail != null && !tail.complete
          ? `hydrate:read-tail-first(${tail.rows.length}/${tail.total_rows})`
          : "hydrate:read-full",
      readStarted,
    );
    if (isCancelled()) return false;
    const cursorAhead =
      warm && cursor !== 0 && (headId === null || headId < cursor);
    if (warm && !cursorAhead && rows.length <= MAX_WARM_TAIL_ROWS) {
      if (rows.length === 0) return false;
      const runLive = await resolveThreadRunLive(provider, threadId, deps);
      if (isCancelled()) return false;
      useAgentChatStore
        .getState()
        .applyPayloadsTail(threadId, rows, { runLive, provider });
      releaseFilter = dropDeltasSettledByRead(rows[rows.length - 1].id);
      return false;
    }
    if (tail != null && (
      (tail.complete && tail.rows.length !== tail.total_rows) ||
      (!tail.complete && tail.rows.length === 0)
    )) {
      throw new Error("Incomplete chat tail read");
    }
    if (tail != null && !tail.complete) {
      releaseFilter = await hydrateTailFirst(
        threadId,
        provider,
        isCancelled,
        deps,
        tail,
        (filter) => { releaseFilter = filter; },
      );
      return false;
    }
    const full = tail != null ? tail.rows : warm ? await deps.listAfter(threadId, null) : rows;
    if (isCancelled()) return false;
    const local = useAgentChatStore.getState().threads[threadId];
    if (full.length === 0 && (local?.messages.length ?? 0) > 0) {
      useAgentChatStore.getState().invalidateThreadCursor(threadId);
      retry = allowRetry;
      return retry;
    }
    const liveStarted = startSubMeasure();
    const runLive = await resolveThreadRunLive(provider, threadId, deps);
    endSubMeasure("hydrate:run-live-probe", liveStarted);
    if (isCancelled()) return false;
    const applyStarted = startSubMeasure();
    useAgentChatStore
      .getState()
      .hydrateThread(threadId, full, { runLive, provider });
    endSubMeasure(`hydrate:replay(${full.length})`, applyStarted);
    if (full.length > 0) {
      releaseFilter = dropDeltasSettledByRead(full[full.length - 1].id);
    }
    return false;
  } catch (err) {
    useAgentChatStore.getState().invalidateThreadCursor(threadId);
    console.warn("[agent-chat] hydrate-on-mount failed:", err);
    return false;
  } finally {
    if (isCancelled()) {
      dropAgentChatEvents(threadId, holdToken);
    } else {
      releaseAgentChatEvents(threadId, holdToken, releaseFilter);
      if (!retry) useAgentChatStore.getState().evictColdThreads([threadId]);
    }
  }
}

async function hydrateTailFirst(
  threadId: string,
  provider: AgentChatProviderKind,
  isCancelled: () => boolean,
  deps: CursorHydrateDeps,
  tail: AgentChatMessageTail,
  setReleaseFilter: (filter: HeldEventFilter) => void,
): Promise<HeldEventFilter | undefined> {
  const liveStarted = startSubMeasure();
  const runLive = await resolveThreadRunLive(provider, threadId, deps);
  endSubMeasure("hydrate:run-live-probe", liveStarted);
  if (isCancelled()) return undefined;

  const previewStarted = startSubMeasure();
  useAgentChatStore
    .getState()
    .hydrateThreadTail(threadId, tail.rows, { runLive, provider });
  const previewIds = new Set(tail.rows.map((row) => row.id));
  const dropSettledDeltas = dropDeltasSettledByRead(tail.rows[tail.rows.length - 1].id);
  setReleaseFilter((events) => dropSettledDeltas(events).filter(
    ({ persistedId }) => persistedId == null || !previewIds.has(persistedId),
  ));
  endSubMeasure(`hydrate:replay(${tail.rows.length})`, previewStarted);

  const backfillStarted = startSubMeasure();
  const pageRows = deps.backfillPageRows ?? BACKFILL_PAGE_ROWS;
  const pagesNewestFirst: AgentChatMessageRow[][] = [];
  let beforeId = tail.rows[0].id;
  let fetched = 0;
  for (;;) {
    const page = await deps.listBefore!(threadId, beforeId, pageRows);
    if (isCancelled()) {
      useAgentChatStore.getState().invalidateThreadCursor(threadId);
      return undefined;
    }
    if (page.length === 0) break;
    pagesNewestFirst.push(page);
    fetched += page.length;
    if (page.length < pageRows) break;
    beforeId = page[0].id;
  }
  endSubMeasure(
    `hydrate:backfill(${fetched}/${pagesNewestFirst.length}p)`,
    backfillStarted,
  );

  const all: AgentChatMessageRow[] = [];
  for (let i = pagesNewestFirst.length - 1; i >= 0; i -= 1) {
    for (const row of pagesNewestFirst[i]) all.push(row);
  }
  for (const row of tail.rows) all.push(row);

  if (all.length !== tail.total_rows) {
    throw new Error("Chat history changed during backfill");
  }

  const replayStarted = startSubMeasure();
  useAgentChatStore
    .getState()
    .hydrateThread(threadId, all, { runLive, provider });
  endSubMeasure(`hydrate:backfill-replay(${all.length})`, replayStarted);
  return dropDeltasSettledByRead(all[all.length - 1].id);
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
