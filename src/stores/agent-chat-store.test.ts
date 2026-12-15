import { describe, it, expect, beforeEach } from "vitest";

import {
  DEFAULT_THREAD_PERMISSION_MODE,
  useAgentChatStore,
  type Attachment,
} from "./agent-chat-store";

function makeFileAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "att-1",
    kind: "file",
    ref: "src/components/chat/Composer.tsx",
    metadata: { label: "Composer.tsx", lineCount: 421 },
    ...overrides,
  };
}

// Reset the store between tests — Zustand's singleton keeps state
// across test cases inside the same suite otherwise.
function resetStore() {
  useAgentChatStore.setState({ threads: {} });
}

describe("agent-chat-store", () => {
  it("keeps the active turn when an async question is answered", () => {
    resetStore();
    const store = useAgentChatStore.getState();
    store.ensureThread("async");
    store.applyEvent("async", {
      type: "session_state_changed",
      thread_id: "async",
      status: { status: "running", active_turn: "turn" },
    });
    store.applyEvent("async", {
      type: "questions_asked",
      thread_id: "async",
      question: {
        id: "q",
        target: "native",
        source_item_id: "q",
        source_turn_id: "turn",
        text: "",
        questions: [{ title: "Storage?", options: [] }],
      },
    });
    store.applyEvent("async", {
      type: "question_resolved",
      thread_id: "async",
      question_id: "q",
      resolution: {
        status: "answered",
        answers: ["SQLite"],
        submission_id: "reply",
        delivery: { kind: "inflight", turn_id: "turn" },
      },
    });
    expect(useAgentChatStore.getState().threads.async.activeTurnId).toBe(
      "turn",
    );
    expect(useAgentChatStore.getState().threads.async.streaming).toBe(true);
  });
  beforeEach(() => {
    resetStore();
  });

  describe("queued turns cancelled by the backend", () => {
    function queue(thread: string, queuedId: string, text: string) {
      useAgentChatStore.getState().applyEvent(thread, {
        type: "turn_queued",
        thread_id: thread,
        queued_id: queuedId,
        client_nonce: null,
        text,
      });
    }
    function cancel(thread: string, queuedId: string) {
      useAgentChatStore.getState().applyEvent(thread, {
        type: "queued_turn_cancelled",
        thread_id: thread,
        queued_id: queuedId,
      });
    }

    it("disposes automatic wakes without restoring agent text to the composer", () => {
      const store = useAgentChatStore.getState();
      store.ensureThread("disposed");
      store.setInputDraft("disposed", "human draft");
      queue("disposed", "wake", "automatic wake text");
      store.applyEvent("disposed", { type: "queued_turn_disposed", thread_id: "disposed", queued_id: "wake" });
      const slice = useAgentChatStore.getState().threads.disposed;
      expect(slice.inputDraft).toBe("human draft");
      expect(slice.messages.some(m => m.kind === "user_message" && m.queued)).toBe(false);
    });

    it("returns their text to the composer in queue order", () => {
      resetStore();
      const store = useAgentChatStore.getState();
      store.ensureThread("t");
      store.setInputDraft("t", "typed now");
      queue("t", "q1", "first queued");
      queue("t", "q2", "second queued");
      cancel("t", "q1");
      cancel("t", "q2");
      const slice = useAgentChatStore.getState().threads.t;
      expect(slice.inputDraft).toBe("typed now\nfirst queued\nsecond queued");
      expect(
        slice.messages.some((m) => m.kind === "user_message" && m.queued),
      ).toBe(false);
    });

    it("leaves the draft alone for an unknown or already-dispatched id", () => {
      resetStore();
      const store = useAgentChatStore.getState();
      store.ensureThread("t");
      store.setInputDraft("t", "typed now");
      cancel("t", "never-queued");
      expect(useAgentChatStore.getState().threads.t.inputDraft).toBe(
        "typed now",
      );
    });
  });

  describe("ensureThread / emptySlice defaults", () => {
    it("seeds a fresh slice with null config and empty attachments, idempotently", () => {
      useAgentChatStore.getState().ensureThread("t1");
      const slice = useAgentChatStore.getState().threads["t1"];
      expect(slice.effort).toBeNull();
      expect(slice.contextWindow).toBeNull();
      expect(slice.permissionMode).toBe(DEFAULT_THREAD_PERMISSION_MODE);
      expect(slice.model).toBeNull();
      expect(slice.hasDebugActivity).toBe(false);
      expect(slice.debugActivityResolved).toBe(false);
      expect(slice.stagedAttachments).toEqual([]);
      useAgentChatStore.getState().ensureThread("t1");
      expect(useAgentChatStore.getState().threads["t1"]).toBe(slice);
    });
  });

  describe("slice setters", () => {
    const cases = [
      ["setEffort", "effort", "xhigh"],
      ["setContextWindow", "contextWindow", "1m"],
      ["setPermissionMode", "permissionMode", "read-only"],
      ["setHasDebugActivity", "hasDebugActivity", true],
      ["setDebugActivityResolved", "debugActivityResolved", true],
    ] as const;

    it.each(cases)("%s writes, creates unknown slices, and is a no-op when unchanged", (action, field, value) => {
      const set = useAgentChatStore.getState()[action] as (threadId: string, value: unknown) => void;
      set("new", value);
      const before = useAgentChatStore.getState().threads["new"];
      expect(before[field]).toBe(value);
      set("new", value);
      expect(useAgentChatStore.getState().threads["new"]).toBe(before);
    });

    it("clears effort and contextWindow to null", () => {
      const store = useAgentChatStore.getState();
      store.setEffort("t1", "high");
      store.setContextWindow("t1", "1m");
      store.setEffort("t1", null);
      store.setContextWindow("t1", null);
      expect(useAgentChatStore.getState().threads["t1"]).toMatchObject({
        effort: null,
        contextWindow: null,
      });
    });
  });

  describe("migrateThreadId (silent restart)", () => {
    it("carries config, context usage and staged attachments to the new id", () => {
      const store = useAgentChatStore.getState();
      store.ensureThread("old-thread");
      store.setEffort("old-thread", "xhigh");
      store.setContextWindow("old-thread", "1m");
      store.setPermissionMode("old-thread", "acceptEdits");
      store.addStagedAttachment("old-thread", makeFileAttachment());
      store.applyEvent("old-thread", {
        type: "context_usage_updated",
        thread_id: "old-thread",
        usage: { used_tokens: 44_000, max_tokens: 200_000 },
      });
      store.migrateThreadId("old-thread", "new-thread");
      const migrated = useAgentChatStore.getState().threads["new-thread"];
      expect(migrated.effort).toBe("xhigh");
      expect(migrated.contextWindow).toBe("1m");
      expect(migrated.permissionMode).toBe("acceptEdits");
      expect(migrated.stagedAttachments).toHaveLength(1);
      expect(migrated.contextUsage).toMatchObject({ used_tokens: 44_000, max_tokens: 200_000 });
      expect(useAgentChatStore.getState().threads["old-thread"]).toBeUndefined();
    });
  });

  describe("applyPayloadsTail — interrupted across a remount", () => {
    function rows(startId: number, ...payloads: string[]) {
      return payloads.map((payload, index) => ({
        id: startId + index,
        payload,
      }));
    }
    const subagentRow = (status: string) =>
      JSON.stringify({
        type: "subagent_updated",
        thread_id: "t",
        subagent: { subagent_id: "sub-1", name: "Explore", status },
      });

    function seedInterimHold() {
      const store = useAgentChatStore.getState();
      store.ensureThread("t");
      store.applyEvent("t", {
        type: "user_message",
        thread_id: "t",
        text: "go",
      } as never);
      store.applyEvent("t", JSON.parse(subagentRow("running")));
      store.applyEvent("t", {
        type: "turn_completed",
        thread_id: "t",
        turn_id: "turn-1",
        status: { kind: "success" },
      } as never);
      useAgentChatStore.setState((state) => ({
        threads: {
          ...state.threads,
          t: { ...state.threads.t, lastPersistedEventId: 10 },
        },
      }));
      return useAgentChatStore.getState().threads["t"];
    }

    it("keeps a delegated-work hold live instead of showing Continue", () => {
      const before = seedInterimHold();
      expect(before.streaming).toBe(true);
      expect(before.turnUnsettled).toBe(false);

      useAgentChatStore
        .getState()
        .applyPayloadsTail("t", rows(11, subagentRow("running")), {
          runLive: true,
          provider: "claude",
        });

      const after = useAgentChatStore.getState().threads["t"];
      expect(after.interrupted).toBe(false);
      expect(after.streaming).toBe(true);
      expect(after.interrupted && !after.streaming).toBe(false);
    });

    it("does not resurrect an unsettled tail from the streaming flag alone", () => {
      seedInterimHold();
      useAgentChatStore
        .getState()
        .applyPayloadsTail("t", rows(11, subagentRow("running")), {
          runLive: false,
          provider: "claude",
        });
      expect(useAgentChatStore.getState().threads["t"].interrupted).toBe(false);
    });

    it("still raises the divider for a turn that never settled", () => {
      const store = useAgentChatStore.getState();
      store.ensureThread("t");
      store.applyEvent("t", {
        type: "user_message",
        thread_id: "t",
        text: "go",
      } as never);
      useAgentChatStore.setState((state) => ({
        threads: {
          ...state.threads,
          t: { ...state.threads.t, lastPersistedEventId: 10 },
        },
      }));
      expect(useAgentChatStore.getState().threads["t"].turnUnsettled).toBe(true);

      useAgentChatStore
        .getState()
        .applyPayloadsTail("t", rows(11, subagentRow("running")), {
          runLive: false,
          provider: "claude",
        });

      const after = useAgentChatStore.getState().threads["t"];
      expect(after.interrupted).toBe(true);
      expect(after.streaming).toBe(false);
    });
  });

  describe("hydrateThread", () => {
    function rows(...payloads: string[]) {
      return payloads.map((payload, index) => ({ id: index + 1, payload }));
    }
    function userPayload(text: string): string {
      return JSON.stringify({ type: "user_message", thread_id: "t", text });
    }
    function assistantPayload(turnId: string, text: string): string {
      return JSON.stringify({
        type: "item_completed",
        thread_id: "t",
        turn_id: turnId,
        item: { kind: "assistant_text", text },
      });
    }

    it("creates a slice with the replayed transcript when the thread is unknown", () => {
      useAgentChatStore
        .getState()
        .hydrateThread(
          "fresh",
          rows(userPayload("hi"), assistantPayload("turn-1", "hello back")),
        );
      const slice = useAgentChatStore.getState().threads["fresh"];
      expect(slice).toBeDefined();
      expect(slice.messages).toHaveLength(2);
      expect(slice.messages[0].kind).toBe("user_message");
      expect(slice.messages[1].kind).toBe("assistant_message");
      expect(slice.permissionMode).toBe(DEFAULT_THREAD_PERMISSION_MODE);
      expect(slice.model).toBeNull();
      expect(slice.streaming).toBe(false);
      expect(slice.activeTurnId).toBeNull();
    });

    it("preserves UI-only fields on an existing slice", () => {
      useAgentChatStore.getState().ensureThread("t");
      useAgentChatStore.getState().setModel("t", "claude-opus-4-7");
      useAgentChatStore.getState().setPermissionMode("t", "acceptEdits");
      useAgentChatStore.getState().setMode("t", "plan");
      useAgentChatStore.getState().setEffort("t", "high");
      useAgentChatStore.getState().setContextWindow("t", "1m");
      useAgentChatStore.getState().setInputDraft("t", "wip text");

      useAgentChatStore
        .getState()
        .hydrateThread("t", rows(userPayload("recovered")));

      const after = useAgentChatStore.getState().threads["t"];
      expect(after.model).toBe("claude-opus-4-7");
      expect(after.permissionMode).toBe("acceptEdits");
      expect(after.mode).toBe("plan");
      expect(after.effort).toBe("high");
      expect(after.contextWindow).toBe("1m");
      expect(after.inputDraft).toBe("wip text");
      expect(after.messages).toHaveLength(1);
    });

    it("replaces the messages list — does not append to existing transcript", () => {
      useAgentChatStore.getState().ensureThread("t");
      useAgentChatStore.getState().appendUserMessage("t", "stale");
      expect(useAgentChatStore.getState().threads["t"].messages).toHaveLength(
        1,
      );

      useAgentChatStore
        .getState()
        .hydrateThread("t", rows(userPayload("fresh-1"), userPayload("fresh-2")));

      const after = useAgentChatStore.getState().threads["t"];
      expect(after.messages).toHaveLength(2);
      const texts = after.messages
        .filter((m) => m.kind === "user_message")
        .map((m) => (m.kind === "user_message" ? m.text : ""));
      expect(texts).toEqual(["fresh-1", "fresh-2"]);
    });

    it("clears ephemeral turn-state fields", () => {
      useAgentChatStore.getState().ensureThread("t");
      useAgentChatStore.setState((s) => ({
        threads: {
          ...s.threads,
          t: { ...s.threads.t, activeTurnId: "turn-stuck" },
        },
      }));
      useAgentChatStore.getState().hydrateThread("t", []);
      expect(useAgentChatStore.getState().threads["t"].activeTurnId).toBeNull();
    });

    it("ignores malformed payloads instead of throwing", () => {
      expect(() =>
        useAgentChatStore
          .getState()
          .hydrateThread("t", rows("not-json", userPayload("ok"))),
      ).not.toThrow();
      const slice = useAgentChatStore.getState().threads["t"];
      expect(slice.messages).toHaveLength(1);
    });

  });

  describe("user turns fanned out to a second client", () => {

    function userEvent(text: string, clientNonce?: string) {
      return {
        type: "user_message" as const,
        thread_id: "t",
        text,
        ...(clientNonce ? { client_nonce: clientNonce } : {}),
      };
    }

    function assistantEvent(text: string, turnId = "turn-1") {
      return {
        type: "item_completed" as const,
        thread_id: "t",
        turn_id: turnId,
        item: { kind: "assistant_text" as const, text },
      };
    }

    function userTexts(threadId: string): string[] {
      return useAgentChatStore
        .getState()
        .threads[threadId].messages.filter((m) => m.kind === "user_message")
        .map((m) => (m.kind === "user_message" ? m.text : ""));
    }

    function warmSlice(cursor: number) {
      useAgentChatStore.getState().hydrateThread("t", []);
      useAgentChatStore.setState((s) => ({
        threads: { ...s.threads, t: { ...s.threads.t, lastPersistedEventId: cursor } },
      }));
    }

    it("renders the other client's turn and advances the cursor over its row", () => {
      warmSlice(10);

      useAgentChatStore
        .getState()
        .applyLiveEvents("t", [
          { event: userEvent("from the phone", "nonce-phone"), persistedId: 11 },
          { event: assistantEvent("on it"), persistedId: 12 },
        ]);

      const slice = useAgentChatStore.getState().threads["t"];
      expect(userTexts("t")).toEqual(["from the phone"]);
      expect(slice.messages).toHaveLength(2);
      expect(slice.lastPersistedEventId).toBe(12);
    });

    it("the sending client dedups its own turn by nonce", () => {
      warmSlice(10);
      useAgentChatStore
        .getState()
        .appendUserMessage("t", "from this client", "nonce-mine");
      expect(userTexts("t")).toEqual(["from this client"]);

      useAgentChatStore
        .getState()
        .applyLiveEvents("t", [
          { event: userEvent("from this client", "nonce-mine"), persistedId: 11 },
        ]);

      const slice = useAgentChatStore.getState().threads["t"];
      expect(userTexts("t")).toEqual(["from this client"]);
      expect(slice.lastPersistedEventId).toBe(11);
    });

    it("a tail read that overlaps the live fan-out does not double the bubble", () => {
      warmSlice(10);
      useAgentChatStore
        .getState()
        .applyLiveEvents("t", [
          { event: userEvent("overlapping", "nonce-x"), persistedId: 11 },
        ]);
      expect(userTexts("t")).toEqual(["overlapping"]);

      useAgentChatStore
        .getState()
        .applyLiveEvents("t", [
          { event: userEvent("overlapping", "nonce-x"), persistedId: 11 },
        ]);

      expect(userTexts("t")).toEqual(["overlapping"]);
      expect(
        useAgentChatStore.getState().threads["t"].lastPersistedEventId,
      ).toBe(11);
    });

    it("a nonce-less turn from another client still lands", () => {
      warmSlice(10);
      useAgentChatStore
        .getState()
        .applyLiveEvents("t", [{ event: userEvent("no nonce"), persistedId: 11 }]);

      expect(userTexts("t")).toEqual(["no nonce"]);
      expect(
        useAgentChatStore.getState().threads["t"].lastPersistedEventId,
      ).toBe(11);
    });

    it("hydrating the same rows afterwards reproduces one bubble, not two", () => {
      warmSlice(10);
      useAgentChatStore
        .getState()
        .applyLiveEvents("t", [
          { event: userEvent("shared", "nonce-s"), persistedId: 11 },
        ]);

      useAgentChatStore
        .getState()
        .hydrateThread("t", [
          {
            id: 11,
            payload: JSON.stringify({
              type: "user_message",
              thread_id: "t",
              text: "shared",
              client_nonce: "nonce-s",
            }),
          },
        ]);

      expect(userTexts("t")).toEqual(["shared"]);
    });
  });

  describe("stagedAttachments (Step 8 Stage 1)", () => {
    const a = makeFileAttachment({ id: "a", metadata: { label: "A.ts" } });
    const b = makeFileAttachment({ id: "b", metadata: { label: "B.ts" } });
    const ids = () =>
      useAgentChatStore.getState().threads["t1"].stagedAttachments.map((x) => x.id);

    it("add appends in insertion order (creating the slice) and remove drops by id", () => {
      useAgentChatStore.getState().addStagedAttachment("t1", a);
      useAgentChatStore.getState().addStagedAttachment("t1", b);
      expect(ids()).toEqual(["a", "b"]);
      useAgentChatStore.getState().removeStagedAttachment("t1", "a");
      expect(ids()).toEqual(["b"]);
      useAgentChatStore.getState().clearStagedAttachments("t1");
      expect(ids()).toEqual([]);
    });

    it("updateStagedAttachment merges metadata one level deep and patches resolvedContent", () => {
      useAgentChatStore.getState().addStagedAttachment(
        "t1",
        makeFileAttachment({
          metadata: { label: "Composer.tsx", lineCount: 421, isLoading: true },
        }),
      );
      useAgentChatStore.getState().updateStagedAttachment("t1", "att-1", {
        metadata: { label: "Composer.tsx", isLoading: false, fetchedAt: 123 },
        resolvedContent: "// composer body",
      });
      const next = useAgentChatStore.getState().threads["t1"].stagedAttachments[0];
      expect(next.metadata).toMatchObject({ isLoading: false, fetchedAt: 123, lineCount: 421 });
      expect(next.resolvedContent).toBe("// composer body");
    });

    it("update/remove of an unknown id and clearing an empty list keep the slice reference", () => {
      useAgentChatStore.getState().ensureThread("empty");
      const empty = useAgentChatStore.getState().threads["empty"];
      useAgentChatStore.getState().clearStagedAttachments("empty");
      expect(useAgentChatStore.getState().threads["empty"]).toBe(empty);

      useAgentChatStore.getState().addStagedAttachment("t1", makeFileAttachment());
      const before = useAgentChatStore.getState().threads["t1"];
      useAgentChatStore.getState().updateStagedAttachment("t1", "nope", {
        metadata: { label: "ghost" },
      });
      useAgentChatStore.getState().removeStagedAttachment("t1", "nope");
      expect(useAgentChatStore.getState().threads["t1"]).toBe(before);
    });
  });
});

describe("compaction across chat navigation", () => {
  beforeEach(resetStore);
  it("preserves live summarization on remount but clears it for a stopped session", () => {
    const store = useAgentChatStore.getState();
    store.ensureThread("t");
    store.applyEvent("t", { type: "context_compaction_changed", thread_id: "t", active: true });
    store.hydrateThread("t", [], { runLive: true });
    expect(useAgentChatStore.getState().threads.t.compacting).toBe(true);
    store.hydrateThread("t", [], { runLive: false });
    expect(useAgentChatStore.getState().threads.t.compacting).toBe(false);
  });
  it("does not carry summarization into a restarted thread", () => {
    const store = useAgentChatStore.getState();
    store.ensureThread("old");
    store.applyEvent("old", { type: "context_compaction_changed", thread_id: "old", active: true });
    store.migrateThreadId("old", "new");
    expect(useAgentChatStore.getState().threads.new.compacting).toBe(false);
  });
  it("isolates activity between chats", () => {
    const store = useAgentChatStore.getState();
    store.ensureThread("a");
    store.ensureThread("b");
    store.applyEvent("a", { type: "context_compaction_changed", thread_id: "a", active: true });
    expect(useAgentChatStore.getState().threads.a.compacting).toBe(true);
    expect(useAgentChatStore.getState().threads.b.compacting).toBe(false);
  });
});
