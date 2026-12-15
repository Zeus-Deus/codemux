import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAgentChatStore } from "@/stores/agent-chat-store";
import type { AgentChatMessageRow } from "@/tauri/commands";
import type { ProviderRuntimeEvent } from "@/tauri/events";

import { hydrateThreadByCursor, type CursorHydrateDeps } from "./cursor-hydrate";
import { enqueueAgentChatEvent, flushAllAgentChatEvents } from "./event-batcher";

/**
 * The attach/hydrate/live-drain race.
 *
 * A remounting pane attaches its live channel and reads the persisted
 * tail concurrently. Events can land in three windows:
 *
 *   1. BEFORE the hydrate reads the slice,
 *   2. after the read but before the merge applies,
 *   3. after the merge.
 *
 * Every ordering must end with each event applied EXACTLY ONCE (no
 * duplicate from the replay overlap) and NOTHING missing (no gap from
 * the window where no channel was attached). These tests drive the real
 * store, the real coalescer and the real hydrate orchestration; only the
 * IPC reads are faked.
 */

const THREAD = "thread-race";
const PROVIDER = "claude" as const;

function assistantEvent(text: string, turnId = "turn-1"): ProviderRuntimeEvent {
  return {
    type: "item_completed",
    thread_id: THREAD,
    turn_id: turnId,
    item: { kind: "assistant_text", text },
  } as ProviderRuntimeEvent;
}

function row(id: number, event: ProviderRuntimeEvent): AgentChatMessageRow {
  return { id, payload: JSON.stringify(event) };
}

function userRow(id: number, text: string, clientNonce?: string): AgentChatMessageRow {
  return {
    id,
    payload: JSON.stringify({
      type: "user_message",
      thread_id: THREAD,
      text,
      ...(clientNonce ? { client_nonce: clientNonce } : {}),
    }),
  };
}

function transcript(threadId = THREAD): string[] {
  const slice = useAgentChatStore.getState().threads[threadId];
  if (!slice) return [];
  return slice.messages.flatMap((m) =>
    m.kind === "assistant_message" || m.kind === "user_message" ? [m.text] : [],
  );
}

function deferredDeps(rows: AgentChatMessageRow[], headId: number | null) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deps: CursorHydrateDeps = {
    listAfter: async (_threadId, afterId) => {
      await gate;
      return afterId === null ? rows : rows.filter((r) => r.id > afterId);
    },
    headId: async () => headId,
    turnActive: async () => false,
  };
  return { deps, release };
}

function seedWarmSlice(cursor: number, seedText: string) {
  useAgentChatStore.getState().hydrateThread(THREAD, [
    { id: cursor, payload: JSON.stringify(assistantEvent(seedText, "turn-0")) },
  ]);
  expect(
    useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
  ).toBe(cursor);
}

describe("cursor hydrate — attach/hydrate/live-drain race", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ threads: {} });
  });

  it("ordering 1: an event applied BEFORE the read advances the cursor, so the tail never replays it", async () => {
    seedWarmSlice(10, "seed");
    enqueueAgentChatEvent(THREAD, assistantEvent("live-11"), 11);
    expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBe(11);
    const listAfter = vi
      .fn<CursorHydrateDeps["listAfter"]>()
      .mockResolvedValue([]);
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter,
      headId: async () => 11,
      turnActive: async () => false,
    });
    expect(listAfter).toHaveBeenCalledWith(THREAD, 11);
    expect(transcript()).toEqual(["seed", "live-11"]);
  });

  it("ordering 2: an event arriving mid-read is held, then deduped against the tail", async () => {
    seedWarmSlice(10, "seed");
    const { deps, release } = deferredDeps(
      [row(11, assistantEvent("row-11")), row(12, assistantEvent("row-12"))],
      12,
    );
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);

    enqueueAgentChatEvent(THREAD, assistantEvent("row-12"), 12);
    expect(transcript()).toEqual(["seed"]);

    release();
    await running;

    expect(transcript()).toEqual(["seed", "row-11", "row-12"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(12);
  });

  it("ordering 2b: a held event ABOVE the tail still lands", async () => {
    seedWarmSlice(10, "seed");
    const { deps, release } = deferredDeps([row(11, assistantEvent("row-11"))], 11);
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);
    enqueueAgentChatEvent(THREAD, assistantEvent("live-12"), 12);
    release();
    await running;

    expect(transcript()).toEqual(["seed", "row-11", "live-12"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(12);
  });

  it("ordering 3: an event delivered after the merge applies once and advances the cursor", async () => {
    seedWarmSlice(10, "seed");
    const { deps, release } = deferredDeps([row(11, assistantEvent("row-11"))], 11);
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);
    release();
    await running;

    enqueueAgentChatEvent(THREAD, assistantEvent("live-12"), 12);
    expect(transcript()).toEqual(["seed", "row-11", "live-12"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(12);
  });

  it("all three windows at once, with the whole tail overlapping the live stream", async () => {
    seedWarmSlice(10, "seed");
    enqueueAgentChatEvent(THREAD, assistantEvent("e-11"), 11);
    const { deps, release } = deferredDeps(
      [
        row(11, assistantEvent("e-11")),
        row(12, assistantEvent("e-12")),
        row(13, assistantEvent("e-13")),
      ],
      13,
    );
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);
    enqueueAgentChatEvent(THREAD, assistantEvent("e-12"), 12);
    enqueueAgentChatEvent(THREAD, assistantEvent("e-13"), 13);
    release();
    await running;
    enqueueAgentChatEvent(THREAD, assistantEvent("e-14"), 14);

    expect(transcript()).toEqual(["seed", "e-11", "e-12", "e-13", "e-14"]);
  });

  it("a cancelled hydrate discards held events and leaves the cursor put", async () => {
    seedWarmSlice(10, "seed");
    const { deps, release } = deferredDeps([row(11, assistantEvent("row-11"))], 11);
    let cancelled = false;
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => cancelled, deps);
    enqueueAgentChatEvent(THREAD, assistantEvent("row-11"), 11);
    cancelled = true;
    release();
    await running;

    expect(transcript()).toEqual(["seed"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(10);

    const retry = deferredDeps([row(11, assistantEvent("row-11"))], 11);
    retry.release();
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, retry.deps);
    expect(transcript()).toEqual(["seed", "row-11"]);
  });

  it("a failed read forgets the cursor so the next visit rebuilds cold", async () => {
    seedWarmSlice(10, "seed");
    const failing: CursorHydrateDeps = {
      listAfter: async () => {
        throw new Error("simulated read failure");
      },
      headId: async () => 11,
      turnActive: async () => false,
    };
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, failing);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBeNull();

    const cold = deferredDeps(
      [row(10, assistantEvent("seed")), row(11, assistantEvent("row-11"))],
      11,
    );
    cold.release();
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, cold.deps);
    expect(transcript()).toEqual(["seed", "row-11"]);
  });
});

describe("cursor hydrate — path selection", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ threads: {} });
  });

  it("does no reduction when a warm thread has not moved", async () => {
    seedWarmSlice(10, "seed");
    const before = useAgentChatStore.getState().threads[THREAD];
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async () => [],
      headId: async () => 10,
      turnActive: async () => {
        throw new Error("liveness must not be probed for an empty tail");
      },
    });
    expect(useAgentChatStore.getState().threads[THREAD]).toBe(before);
  });

  it("cold-hydrates a thread with no cursor and never probes the head", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const headId = vi.fn<CursorHydrateDeps["headId"]>().mockResolvedValue(2);
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async () => [row(1, assistantEvent("only"))],
      headId,
      turnActive: async () => false,
    });
    expect(headId).not.toHaveBeenCalled();
    expect(transcript()).toEqual(["only"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(1);
  });

  it("cold-hydrates when the cursor sits above the thread's head", async () => {
    seedWarmSlice(900, "stale-seed");
    const listAfter = vi
      .fn<CursorHydrateDeps["listAfter"]>()
      .mockImplementation(async (_thread, afterId) =>
        afterId === null ? [row(5, assistantEvent("real"))] : [],
      );
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter,
      headId: async () => 5,
      turnActive: async () => false,
    });
    expect(listAfter).toHaveBeenCalledWith(THREAD, 900);
    expect(listAfter).toHaveBeenCalledWith(THREAD, null);
    expect(transcript()).toEqual(["real"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(5);
  });

  it("skips the optimistic bubble a tail row duplicates (matched on nonce)", async () => {
    seedWarmSlice(10, "seed");
    useAgentChatStore.getState().appendUserMessage(THREAD, "do the thing", "nonce-1");
    expect(transcript()).toEqual(["seed", "do the thing"]);

    const rows = [
      userRow(11, "do the thing", "nonce-1"),
      row(12, assistantEvent("on it")),
    ];
    const deps = deferredDeps(rows, 12);
    deps.release();
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps.deps);

    expect(transcript()).toEqual(["seed", "do the thing", "on it"]);
  });

  it("promotes a queued bubble when hydrate replays its dispatched user row", async () => {
    seedWarmSlice(10, "seed");
    useAgentChatStore
      .getState()
      .appendUserMessage(THREAD, "queued follow-up", "nonce-queued");
    useAgentChatStore.getState().applyEvent(THREAD, {
      type: "turn_queued",
      thread_id: THREAD,
      queued_id: "q-1",
      client_nonce: "nonce-queued",
      text: "queued follow-up",
    });
    const before = useAgentChatStore.getState().threads[THREAD].messages.find(
      (m) => m.kind === "user_message" && m.clientNonce === "nonce-queued",
    );
    expect(before?.kind === "user_message" ? before.queued : undefined).toEqual({
      queuedId: "q-1",
    });

    const deps = deferredDeps(
      [
        userRow(11, "queued follow-up", "nonce-queued"),
        row(12, assistantEvent("handled it", "turn-2")),
      ],
      12,
    );
    deps.release();
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps.deps);

    expect(transcript()).toEqual(["seed", "queued follow-up", "handled it"]);
    const after = useAgentChatStore.getState().threads[THREAD].messages.find(
      (m) => m.kind === "user_message" && m.clientNonce === "nonce-queued",
    );
    expect(
      after?.kind === "user_message" ? after.queued : undefined,
    ).toBeUndefined();
  });

  it("applies a tail user_message that has no local bubble", async () => {
    seedWarmSlice(10, "seed");
    const deps = deferredDeps([userRow(11, "from elsewhere", "nonce-9")], 11);
    deps.release();
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps.deps);
    expect(transcript()).toEqual(["seed", "from elsewhere"]);
  });
});

describe("cursor hydrate — an empty cold read must not wipe a live transcript", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ threads: {} });
  });

  function seedResumedSlice() {
    useAgentChatStore
      .getState()
      .hydrateThread(THREAD, [
        row(41, assistantEvent("resumed history", "turn-0")),
      ]);
  }

  it("keeps the transcript, drops the cursor, and recovers on the retry", async () => {
    seedResumedSlice();
    const listAfter = vi
      .fn<CursorHydrateDeps["listAfter"]>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([row(41, assistantEvent("resumed history", "turn-0"))]);

    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter,
      headId: async () => null,
      turnActive: async () => false,
      delay: async () => undefined,
    });

    expect(transcript()).toEqual(["resumed history"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(41);
  });

  it("leaves the cursor null when even the retry reads nothing", async () => {
    seedResumedSlice();
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async () => [],
      headId: async () => null,
      turnActive: async () => false,
      delay: async () => undefined,
    });
    expect(transcript()).toEqual(["resumed history"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBeNull();
  });

  it("still hydrates an genuinely empty thread that has no local messages", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const listAfter = vi
      .fn<CursorHydrateDeps["listAfter"]>()
      .mockResolvedValue([]);
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter,
      headId: async () => null,
      turnActive: async () => false,
      delay: async () => undefined,
    });
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(0);
    expect(listAfter).toHaveBeenCalledTimes(1);
  });
});

describe("cursor hydrate — held deltas settled by the read", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ threads: {} });
  });

  function textDelta(text: string, turnId = "turn-1"): ProviderRuntimeEvent {
    return {
      type: "content_delta",
      thread_id: THREAD,
      turn_id: turnId,
      delta: { kind: "text", text },
    };
  }

  function thinkingDelta(text: string, turnId = "turn-1"): ProviderRuntimeEvent {
    return {
      type: "content_delta",
      thread_id: THREAD,
      turn_id: turnId,
      delta: { kind: "thinking", text },
    };
  }

  it("does not duplicate an assistant block the tail already settled", async () => {
    seedWarmSlice(10, "seed");
    const settled = assistantEvent("hello world", "turn-1");
    const { deps, release } = deferredDeps([row(11, settled)], 11);
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);

    enqueueAgentChatEvent(THREAD, textDelta("hello "));
    enqueueAgentChatEvent(THREAD, textDelta("world"));
    enqueueAgentChatEvent(THREAD, settled, 11);

    release();
    await running;
    flushAllAgentChatEvents();

    expect(transcript()).toEqual(["seed", "hello world"]);
  });

  it("does not duplicate a reasoning block the tail already settled", async () => {
    seedWarmSlice(10, "seed");
    const settled = {
      type: "item_completed",
      thread_id: THREAD,
      turn_id: "turn-1",
      item: { kind: "assistant_thinking", text: "a whole thought" },
    } as ProviderRuntimeEvent;
    const { deps, release } = deferredDeps([row(11, settled)], 11);
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);

    enqueueAgentChatEvent(THREAD, thinkingDelta("a whole "));
    enqueueAgentChatEvent(THREAD, thinkingDelta("thought"));
    enqueueAgentChatEvent(THREAD, settled, 11);

    release();
    await running;
    flushAllAgentChatEvents();

    const reasoning = useAgentChatStore
      .getState()
      .threads[THREAD].messages.filter((m) => m.kind === "reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0].kind === "reasoning" && reasoning[0].text).toBe(
      "a whole thought",
    );
  });

  it("keeps deltas that are NEWER than everything the read returned", async () => {
    seedWarmSlice(10, "seed");
    const settled = assistantEvent("first block", "turn-1");
    const { deps, release } = deferredDeps([row(11, settled)], 11);
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);

    enqueueAgentChatEvent(THREAD, settled, 11);
    enqueueAgentChatEvent(THREAD, textDelta("second block", "turn-1"));

    release();
    await running;
    flushAllAgentChatEvents();

    expect(transcript()).toEqual(["seed", "first block", "second block"]);
  });

  it("keeps every delta when the read settled nothing the buffer saw", async () => {
    seedWarmSlice(10, "seed");
    const { deps, release } = deferredDeps([row(11, assistantEvent("row-11"))], 11);
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);
    enqueueAgentChatEvent(THREAD, textDelta("live tokens", "turn-9"));
    release();
    await running;
    flushAllAgentChatEvents();

    expect(transcript()).toEqual(["seed", "row-11", "live tokens"]);
  });
});

describe("cursor hydrate — overlapping hydrates (hold ownership)", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ threads: {} });
  });

  it("a stale hydrate's teardown does not disturb the newer one", async () => {
    seedWarmSlice(10, "seed");
    const first = deferredDeps([row(11, assistantEvent("row-11"))], 11);
    let cancelledFirst = false;
    const running1 = hydrateThreadByCursor(
      THREAD,
      PROVIDER,
      () => cancelledFirst,
      first.deps,
    );

    const second = deferredDeps([row(11, assistantEvent("row-11"))], 11);
    const running2 = hydrateThreadByCursor(
      THREAD,
      PROVIDER,
      () => false,
      second.deps,
    );

    enqueueAgentChatEvent(THREAD, assistantEvent("row-11"), 11);

    cancelledFirst = true;
    first.release();
    await running1;
    expect(transcript()).toEqual(["seed"]);

    second.release();
    await running2;
    flushAllAgentChatEvents();

    expect(transcript()).toEqual(["seed", "row-11"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(11);
  });

  it("a double-run of the same hydrate converges (dev double-mount)", async () => {
    seedWarmSlice(10, "seed");
    const rows = [row(11, assistantEvent("row-11")), row(12, assistantEvent("row-12"))];
    const deps: CursorHydrateDeps = {
      listAfter: async (_thread, afterId) =>
        afterId === null ? rows : rows.filter((r) => r.id > afterId),
      headId: async () => 12,
      turnActive: async () => false,
    };

    await Promise.all([
      hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps),
      hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps),
    ]);
    flushAllAgentChatEvents();

    expect(transcript()).toEqual(["seed", "row-11", "row-12"]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(12);
  });
});

describe("cursor hydrate — read-after-attach", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ threads: {} });
  });

  it("waits for the attach before reading, so a row persisted in that window is not skipped", async () => {
    seedWarmSlice(10, "seed");
    let attachDone!: () => void;
    const attached = new Promise<void>((resolve) => {
      attachDone = resolve;
    });
    const listAfter = vi
      .fn<CursorHydrateDeps["listAfter"]>()
      .mockImplementation(async (_thread, afterId) =>
        [row(11, assistantEvent("persisted-during-attach"))].filter(
          (r) => afterId === null || r.id > afterId,
        ),
      );

    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter,
      headId: async () => 11,
      turnActive: async () => false,
      awaitAttach: () => attached,
    });
    await Promise.resolve();
    expect(listAfter).not.toHaveBeenCalled();

    attachDone();
    await running;
    enqueueAgentChatEvent(THREAD, assistantEvent("live-12"), 12);
    flushAllAgentChatEvents();

    expect(transcript()).toEqual([
      "seed",
      "persisted-during-attach",
      "live-12",
    ]);
    expect(
      useAgentChatStore.getState().threads[THREAD].lastPersistedEventId,
    ).toBe(12);
  });

  it("reads anyway when the attach never resolves (timeout fallback)", async () => {
    seedWarmSlice(10, "seed");
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async () => [row(11, assistantEvent("row-11"))],
      headId: async () => 11,
      turnActive: async () => false,
      awaitAttach: async () => undefined,
    });
    expect(transcript()).toEqual(["seed", "row-11"]);
  });
});

describe("cursor hydrate — the turn-active probe", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ threads: {} });
  });

  function seedStreamingSlice(cursor: number) {
    const store = useAgentChatStore.getState();
    store.ensureThread(THREAD);
    store.applyEvent(THREAD, {
      type: "user_message",
      thread_id: THREAD,
      text: "go",
    } as ProviderRuntimeEvent);
    store.applyEvent(THREAD, {
      type: "session_state_changed",
      thread_id: THREAD,
      status: { status: "running" },
    } as ProviderRuntimeEvent);
    useAgentChatStore.setState((state) => ({
      threads: {
        ...state.threads,
        [THREAD]: { ...state.threads[THREAD], lastPersistedEventId: cursor },
      },
    }));
    expect(useAgentChatStore.getState().threads[THREAD].streaming).toBe(true);
  }

  it("a rejected probe does not mark a live thread interrupted", async () => {
    seedStreamingSlice(10);
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async (_t, afterId) =>
        afterId === null ? [] : [row(11, assistantEvent("still working"))],
      headId: async () => 11,
      turnActive: async () => {
        throw new Error("provider_not_configured: Claude");
      },
    });
    const slice = useAgentChatStore.getState().threads[THREAD];
    expect(slice.interrupted).toBe(false);
    expect(slice.streaming).toBe(true);
  });

  it("a definite false still settles a thread that is not streaming", async () => {
    seedStreamingSlice(10);
    useAgentChatStore.setState((state) => ({
      threads: {
        ...state.threads,
        [THREAD]: { ...state.threads[THREAD], streaming: false },
      },
    }));
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async (_t, afterId) =>
        afterId === null ? [] : [row(11, assistantEvent("last words"))],
      headId: async () => 11,
      turnActive: async () => false,
    });
    const slice = useAgentChatStore.getState().threads[THREAD];
    expect(slice.streaming).toBe(false);
    expect(slice.interrupted).toBe(true);
  });

  it("bounds the no-information fallback so a permanently broken probe settles", async () => {
    const THREAD_2 = "thread-probe-fixpoint";
    const store = useAgentChatStore.getState();
    store.ensureThread(THREAD_2);
    store.applyEvent(THREAD_2, {
      type: "user_message",
      thread_id: THREAD_2,
      text: "go",
    } as ProviderRuntimeEvent);
    store.applyEvent(THREAD_2, {
      type: "session_state_changed",
      thread_id: THREAD_2,
      status: { status: "running" },
    } as ProviderRuntimeEvent);

    const hydrateOnce = async (cursor: number) => {
      useAgentChatStore.setState((state) => ({
        threads: {
          ...state.threads,
          [THREAD_2]: { ...state.threads[THREAD_2], lastPersistedEventId: cursor },
        },
      }));
      await hydrateThreadByCursor(THREAD_2, PROVIDER, () => false, {
        listAfter: async (_t, afterId) =>
          afterId === null ? [] : [row(cursor + 1, assistantEvent("tick"))],
        headId: async () => cursor + 1,
        turnActive: async () => {
          throw new Error("provider_not_configured: Claude");
        },
      });
      return useAgentChatStore.getState().threads[THREAD_2];
    };

    expect((await hydrateOnce(10)).streaming).toBe(true);
    expect((await hydrateOnce(11)).streaming).toBe(true);
    expect((await hydrateOnce(12)).streaming).toBe(true);
    expect((await hydrateOnce(13)).streaming).toBe(false);
  });

  it("a probe reporting a delegated-work hold keeps the run live", async () => {
    seedStreamingSlice(10);
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async (_t, afterId) =>
        afterId === null ? [] : [row(11, assistantEvent("subagent output"))],
      headId: async () => 11,
      turnActive: async () => true,
    });
    const slice = useAgentChatStore.getState().threads[THREAD];
    expect(slice.interrupted).toBe(false);
    expect(slice.streaming).toBe(true);
  });
});

describe("cursor hydrate — tail-first cold open", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ ...useAgentChatStore.getInitialState() }, true);
  });

  const allRows: AgentChatMessageRow[] = [
    userRow(1, "q1"),
    row(2, assistantEvent("a1", "turn-1")),
    userRow(3, "q2"),
    row(4, assistantEvent("a2", "turn-2")),
    userRow(5, "q3"),
    row(6, assistantEvent("a3", "turn-3")),
  ];
  const tailRows = allRows.slice(4);

  it.each([false, true])("keeps live approval controls after backfill (failure=%s)", async (fail) => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async () => allRows,
      headId: async () => 6,
      turnActive: async () => true,
      listTail: async () => ({ rows: tailRows, total_rows: 6, complete: false }),
      listBefore: async () => {
        enqueueAgentChatEvent(THREAD, {
          type: "request_opened",
          thread_id: THREAD,
          turn_id: "turn-3",
          request_id: "approval-live",
          request_kind: "tool_approval",
          tool_use_id: null,
          payload: { tool_name: "Bash", input: { command: "pwd" } },
        }, 7);
        if (fail) throw new Error("backfill read failed");
        return allRows.slice(0, 4);
      },
    });
    warning.mockRestore();
    const slice = useAgentChatStore.getState().threads[THREAD];
    expect(slice.pendingRequestIds).toContain("approval-live");
    expect(slice.streaming).toBe(true);
    expect(slice.lastPersistedEventId).toBe(fail ? null : 7);
    useAgentChatStore.getState().markRequestResponding(THREAD, "approval-live", { decision: "allow" });
    enqueueAgentChatEvent(THREAD, {
      type: "request_resolved",
      thread_id: THREAD,
      request_id: "approval-live",
      decision: { decision: "allow" },
    }, 8);
    expect(useAgentChatStore.getState().threads[THREAD].pendingRequestIds).not.toContain("approval-live");
  });

  it.each(["empty preview", "short backfill", "incomplete full tail"])(
    "never marks an %s warm",
    async (failure) => {
      useAgentChatStore.getState().ensureThread(THREAD);
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
        listAfter: async () => allRows,
        headId: async () => 6,
        turnActive: async () => false,
        listTail: async () => ({
          rows: failure === "empty preview" ? [] : tailRows,
          total_rows: 6,
          complete: failure === "incomplete full tail",
        }),
        listBefore: async () => allRows.slice(2, 4),
      });
      warning.mockRestore();
      expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBeNull();
      if (failure === "short backfill") expect(transcript()).toEqual(["q3", "a3"]);
    },
  );

  it.each(["first page", "later page"])(
    "a failed %s releases only unseen events and stays cold",
    async (failure) => {
      useAgentChatStore.getState().ensureThread(THREAD);
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      let pages = 0;
      const delta = (text: string): ProviderRuntimeEvent => ({
        type: "content_delta",
        thread_id: THREAD,
        turn_id: "turn-3",
        delta: { kind: "text", text },
      });
      await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
        listAfter: async () => allRows,
        headId: async () => 6,
        turnActive: async () => true,
        listTail: async () => {
          enqueueAgentChatEvent(THREAD, JSON.parse(tailRows[0].payload), 5);
          enqueueAgentChatEvent(THREAD, delta("a3"));
          enqueueAgentChatEvent(THREAD, assistantEvent("a3", "turn-3"), 6);
          enqueueAgentChatEvent(THREAD, delta("new"));
          enqueueAgentChatEvent(THREAD, assistantEvent("new", "turn-3"), 7);
          enqueueAgentChatEvent(THREAD, {
            type: "turn_completed",
            thread_id: THREAD,
            turn_id: "turn-3",
            status: { kind: "success" },
            usage: null,
          }, 8);
          return { rows: tailRows, total_rows: 6, complete: false };
        },
        backfillPageRows: 2,
        listBefore: async () => {
          pages += 1;
          if (failure === "later page" && pages === 1) return allRows.slice(2, 4);
          throw new Error("backfill read failed");
        },
      });
      expect(warning).toHaveBeenCalled();
      warning.mockRestore();
      expect(transcript()).toEqual(["q3", "a3", "new"]);
      const slice = useAgentChatStore.getState().threads[THREAD];
      expect(slice.lastPersistedEventId).toBeNull();
      expect(slice.streaming).toBe(false);
      enqueueAgentChatEvent(THREAD, assistantEvent("after failure", "turn-4"), 9);
      expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBeNull();

      const retry = tailFirstDeps();
      const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, retry.deps);
      await retry.releasePage();
      await running;
      expect(retry.calls.listTail).toBe(1);
      expect(transcript()).toEqual(["q1", "a1", "q2", "a2", "q3", "a3"]);
    },
  );

  function tailFirstDeps() {
    const calls = { listAfter: 0, listTail: 0, listBefore: [] as number[] };
    const pending: Array<() => void> = [];
    let requested: Array<() => void> = [];
    const deps: CursorHydrateDeps = {
      listAfter: async (_t, afterId) => {
        calls.listAfter += 1;
        return afterId === null ? allRows : allRows.filter((r) => r.id > afterId);
      },
      headId: async () => 6,
      turnActive: async () => false,
      listTail: async () => {
        calls.listTail += 1;
        return { rows: tailRows, total_rows: allRows.length, complete: false };
      },
      listBefore: async (_t, beforeId, limit) => {
        calls.listBefore.push(beforeId);
        const waiters = requested;
        requested = [];
        for (const w of waiters) w();
        await new Promise<void>((resolve) => pending.push(resolve));
        const older = allRows.filter((r) => r.id < beforeId);
        return older.slice(Math.max(0, older.length - limit));
      },
    };
    const awaitPageRequest = () =>
      pending.length > 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => requested.push(resolve));
    const releasePage = async () => {
      await awaitPageRequest();
      pending.shift()?.();
    };
    return { deps, calls, awaitPageRequest, releasePage };
  }

  it("previews the tail, backfills, then does one full replay with the cursor at the head", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const store = useAgentChatStore.getState();
    const hydrateThread = vi.spyOn(store, "hydrateThread");
    const hydrateThreadTail = vi.spyOn(store, "hydrateThreadTail");
    const { deps, calls, releasePage } = tailFirstDeps();

    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);
    await releasePage();
    await running;

    expect(hydrateThreadTail).toHaveBeenCalledTimes(1);
    expect(hydrateThreadTail).toHaveBeenCalledWith(THREAD, tailRows, {
      runLive: false,
      provider: PROVIDER,
    });
    expect(calls.listBefore).toEqual([5]);
    expect(calls.listAfter).toBe(0);
    expect(hydrateThread).toHaveBeenCalledTimes(1);
    expect(hydrateThread).toHaveBeenCalledWith(THREAD, allRows, {
      runLive: false,
      provider: PROVIDER,
    });
    expect(transcript()).toEqual(["q1", "a1", "q2", "a2", "q3", "a3"]);
    expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBe(6);
  });

  it("renders the preview with a null cursor first, keeping its item ids across the final replay", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const { deps, releasePage, awaitPageRequest } = tailFirstDeps();
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);
    await awaitPageRequest();
    expect(transcript()).toEqual(["q3", "a3"]);
    expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBeNull();
    const previewIds = useAgentChatStore
      .getState()
      .threads[THREAD].messages.map((m) => m.id);
    expect(previewIds).toHaveLength(2);

    await releasePage();
    await running;
    const finalIds = useAgentChatStore.getState().threads[THREAD].messages.map((m) => m.id);
    expect(finalIds).toHaveLength(6);
    expect(finalIds.slice(-2)).toEqual(previewIds);
  });

  it("pages the backfill down to the start when a page comes back full", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const { deps, calls, releasePage } = tailFirstDeps();
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      ...deps,
      backfillPageRows: 2,
    });
    await releasePage();
    await releasePage();
    await releasePage();
    await running;
    expect(calls.listBefore).toEqual([5, 3, 1]);
    expect(transcript()).toEqual(["q1", "a1", "q2", "a2", "q3", "a3"]);
    expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBe(6);
  });

  it("holds live events through the backfill and releases them only after the final replay", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const { deps, releasePage, awaitPageRequest } = tailFirstDeps();
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, deps);
    await awaitPageRequest();
    expect(transcript()).toEqual(["q3", "a3"]);
    enqueueAgentChatEvent(THREAD, assistantEvent("live-7", "turn-3"), 7);
    expect(transcript()).toEqual(["q3", "a3"]);

    await releasePage();
    await running;
    flushAllAgentChatEvents();
    expect(transcript()).toEqual(["q1", "a1", "q2", "a2", "q3", "a3", "live-7"]);
    expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBe(7);
  });

  it("a cancel mid-backfill drops the held events and leaves the slice cold", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const store = useAgentChatStore.getState();
    const hydrateThread = vi.spyOn(store, "hydrateThread");
    const { deps, releasePage, awaitPageRequest } = tailFirstDeps();
    let cancelled = false;
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => cancelled, deps);
    await awaitPageRequest();
    enqueueAgentChatEvent(THREAD, assistantEvent("live-7", "turn-3"), 7);

    cancelled = true;
    await releasePage();
    await running;
    flushAllAgentChatEvents();

    expect(hydrateThread).not.toHaveBeenCalled();
    expect(transcript()).toEqual(["q3", "a3"]);
    expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBeNull();

    const again = tailFirstDeps();
    const rerun = hydrateThreadByCursor(THREAD, PROVIDER, () => false, again.deps);
    await again.releasePage();
    await rerun;
    expect(again.calls.listTail).toBe(1);
    expect(again.calls.listAfter).toBe(0);
    expect(transcript()).toEqual(["q1", "a1", "q2", "a2", "q3", "a3"]);
  });

  it("a warm revisit after a completed tail-first open uses the cursor path", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const first = tailFirstDeps();
    const running = hydrateThreadByCursor(THREAD, PROVIDER, () => false, first.deps);
    await first.releasePage();
    await running;
    expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBe(6);

    const second = tailFirstDeps();
    const listAfter = vi.fn<CursorHydrateDeps["listAfter"]>().mockResolvedValue([]);
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      ...second.deps,
      listAfter,
    });
    expect(listAfter).toHaveBeenCalledWith(THREAD, 6);
    expect(second.calls.listTail).toBe(0);
    expect(second.calls.listBefore).toEqual([]);
    expect(transcript()).toEqual(["q1", "a1", "q2", "a2", "q3", "a3"]);
  });

  it("a complete tail is the plain full replay — no preview, no backfill", async () => {
    useAgentChatStore.getState().ensureThread(THREAD);
    const store = useAgentChatStore.getState();
    const hydrateThread = vi.spyOn(store, "hydrateThread");
    const hydrateThreadTail = vi.spyOn(store, "hydrateThreadTail");
    const listBefore = vi.fn<NonNullable<CursorHydrateDeps["listBefore"]>>();
    await hydrateThreadByCursor(THREAD, PROVIDER, () => false, {
      listAfter: async () => {
        throw new Error("the cold path reads the tail, not the cursor");
      },
      headId: async () => 6,
      turnActive: async () => false,
      listTail: async () => ({ rows: allRows, total_rows: 6, complete: true }),
      listBefore,
    });
    expect(hydrateThreadTail).not.toHaveBeenCalled();
    expect(listBefore).not.toHaveBeenCalled();
    expect(hydrateThread).toHaveBeenCalledTimes(1);
    expect(transcript()).toEqual(["q1", "a1", "q2", "a2", "q3", "a3"]);
    expect(useAgentChatStore.getState().threads[THREAD].lastPersistedEventId).toBe(6);
  });
});
