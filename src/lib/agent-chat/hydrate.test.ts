import { describe, expect, it } from "vitest";

import type { ProviderRuntimeEvent } from "@/tauri/events";

import {
  applyReplayTail,
  lastTurnUnsettled,
  parseReplayPayloads,
  replayPayloads,
  replayTimed,
} from "./hydrate";
import { appendUserMessage, applyEvent, createEmptyThreadState } from "./reducer";
import {
  findSubagentView,
  runningSubagentEntries,
  subagentElapsedMs,
} from "./subagents";
import type {
  ChatThreadState,
  PermissionRequestItem,
  WorkflowRunItem,
} from "./types";

function user(text: string): string {
  return JSON.stringify({ type: "user_message", thread_id: "t", text });
}

function event(e: ProviderRuntimeEvent): string {
  return JSON.stringify(e);
}

describe("replayPayloads", () => {
  it("returns an empty quiescent state for [] input", () => {
    const state = replayPayloads([]);
    expect(state.messages).toEqual([]);
    expect(state.streaming).toBe(false);
    expect(state.pendingRequestIds).toEqual([]);
    expect(state.nextSeq).toBe(0);
  });

  it("preserves a legacy lifetime total on the same provider's first tagged update", () => {
    const legacy: ProviderRuntimeEvent = {
      type: "context_usage_updated",
      thread_id: "t",
      usage: { used_tokens: 30_000, total_processed_tokens: 91_000 },
    };
    const tagged: ProviderRuntimeEvent = {
      type: "context_usage_updated",
      thread_id: "t",
      usage: { provider: "claude", used_tokens: 40_000 },
    };
    const opts = { provider: "claude" } as const;
    const restored = replayPayloads([event(legacy)], opts);
    for (const state of [
      applyEvent(restored, tagged),
      replayPayloads([event(legacy), event(tagged)], opts),
      applyReplayTail(restored, [tagged], { ...opts, previousUnsettled: false }),
    ]) {
      expect(state.contextUsage).toMatchObject({
        provider: "claude", used_tokens: 40_000, total_processed_tokens: 91_000,
      });
    }
  });

  it("attributes legacy readings before a switch to its outgoing provider", () => {
    const state = replayPayloads([
      event({
        type: "context_usage_updated",
        thread_id: "t",
        usage: { used_tokens: 30_000, total_processed_tokens: 91_000 },
      }),
      event({
        type: "context_usage_updated",
        thread_id: "t",
        usage: { provider: "claude", used_tokens: 4_000 },
      }),
      event({
        type: "provider_switched",
        thread_id: "t",
        from_provider: "codex",
        to_provider: "claude",
        handoff_kind: "direct",
      }),
    ], { provider: "claude" });
    expect(state.contextUsage).toMatchObject({
      provider: "claude", used_tokens: 4_000, total_processed_tokens: null,
    });
  });

  it("maps a user_message envelope's images onto the item, dropping malformed entries", () => {
    const state = replayPayloads([
      JSON.stringify({
        type: "user_message",
        thread_id: "t",
        text: "see attached",
        images: [
          { path: "/tmp/codemux/a.png", media_type: "image/png" },
          { path: "/tmp/codemux/b.jpg" },
          { media_type: "image/png" },
          "not-an-object",
          null,
        ],
      }),
      user("plain"),
    ]);
    const [withImages, plain] = state.messages;
    expect(withImages).toMatchObject({
      kind: "user_message",
      images: [
        { src: "/tmp/codemux/a.png", mediaType: "image/png" },
        { src: "/tmp/codemux/b.jpg", mediaType: undefined },
      ],
    });
    expect("images" in plain).toBe(false);
  });

  it("stamps searchable prose with its durable persisted event id", () => {
    const state = replayTimed([
      {
        event: {
          type: "user_message",
          thread_id: "t",
          text: "find this prompt",
        },
        persistedId: 17,
      },
      {
        event: {
          type: "item_completed",
          thread_id: "t",
          turn_id: "turn-search",
          item: { kind: "assistant_text", text: "find this answer" },
        },
        persistedId: 18,
      },
    ]);

    expect(state.messages[0]).toMatchObject({
      kind: "user_message",
      source_event_id: 17,
    });
    expect(state.messages[1]).toMatchObject({
      kind: "assistant_message",
      turn_id: "turn-search",
      source_event_id: 18,
    });
  });

  it("restores durable row timestamps for stable worked-time labels", () => {
    const state = replayTimed([
      {
        event: { type: "user_message", thread_id: "t", text: "time this" },
        createdAtMs: 1_000,
      },
      {
        event: {
          type: "item_completed",
          thread_id: "t",
          turn_id: "turn-1",
          item: { kind: "assistant_text", text: "done" },
        },
        createdAtMs: 2_000,
      },
      {
        event: {
          type: "turn_completed",
          thread_id: "t",
          turn_id: "turn-1",
          status: { kind: "success" },
          usage: null,
        },
        createdAtMs: 6_500,
      },
    ]);

    expect(state.messages[0]).toMatchObject({
      kind: "user_message",
      created_at: 1_000,
    });
    expect(state.messages[state.messages.length - 1]).toMatchObject({
      kind: "turn_ended",
      completed_at: 6_500,
    });
  });

  describe("tool calls a dead run left running", () => {
    const toolUse = (turn: string, id: string) =>
      event({
        type: "item_completed",
        thread_id: "t",
        turn_id: turn,
        item: { kind: "tool_use", tool_name: "Bash", input: { command: "npm test" }, tool_use_id: id },
      });
    const status = (state: ChatThreadState, id: string) => {
      const call = state.messages.find((m) => m.kind === "tool_call" && m.tool_use_id === id);
      return call?.kind === "tool_call" ? call.status : undefined;
    };

    it("settles a call cut off by a crash or quit as unconfirmed, not running", () => {
      const state = replayPayloads([user("run the tests"), toolUse("turn-1", "tu-1")]);
      expect(status(state, "tu-1")).toBe("unconfirmed");
      expect(state.interrupted).toBe(true);
    });

    it("settles the cut-off turn's call when the resumed turn is the live one", () => {
      const state = replayPayloads(
        [
          user("run the tests"),
          toolUse("turn-1", "tu-1"),
          user("[Resumed automatically after an app restart. Check the state first.]"),
          toolUse("turn-2", "tu-2"),
        ],
        { runLive: true },
      );
      expect(status(state, "tu-1")).toBe("unconfirmed");
      expect(status(state, "tu-2")).toBe("running");
    });

    it("keeps a live turn's call running across a message steered into it", () => {
      const state = replayPayloads(
        [
          user("run the tests"),
          toolUse("turn-1", "tu-1"),
          JSON.stringify({
            type: "user_message",
            thread_id: "t",
            text: "use the fast config",
            client_nonce: "steer-1",
            steered_turn_id: "turn-1",
          }),
        ],
        { runLive: true },
      );
      expect(status(state, "tu-1")).toBe("running");
    });

    it("keeps a live turn's call running past an optimistic bubble", () => {
      const slice = appendUserMessage(
        replayPayloads([user("run the tests"), toolUse("turn-1", "tu-1")], { runLive: true }),
        "also lint",
      );
      const merged = applyReplayTail(slice, parseReplayPayloads([]), {
        runLive: true,
        previousUnsettled: slice.turnUnsettled,
        provider: "claude",
      });
      expect(status(merged, "tu-1")).toBe("running");
    });

    it("settles a cut-off turn's call on a live tail merge too", () => {
      const slice = replayPayloads([user("run the tests"), toolUse("turn-1", "tu-1")], {
        runLive: true,
      });
      expect(status(slice, "tu-1")).toBe("running");
      const merged = applyReplayTail(
        slice,
        parseReplayPayloads([
          user("[Resumed automatically after an app restart.]"),
          toolUse("turn-2", "tu-2"),
        ]),
        { runLive: true, previousUnsettled: slice.turnUnsettled, provider: "claude" },
      );
      expect(status(merged, "tu-1")).toBe("unconfirmed");
      expect(status(merged, "tu-2")).toBe("running");
    });

    it("keeps a live parent call running past a child's approval request", () => {
      const state = replayPayloads(
        [
          user("run the tests"),
          toolUse("turn-1", "tu-1"),
          event({
            type: "request_opened",
            thread_id: "t",
            turn_id: "child-turn",
            request_id: "req-1",
            request_kind: "command",
            payload: {},
            tool_use_id: null,
            subagent_id: "child-1",
          } as ProviderRuntimeEvent),
        ],
        { runLive: true },
      );
      expect(status(state, "tu-1")).toBe("running");
    });

    it("keeps a stopped turn's call settled while the next turn is live", () => {
      const state = replayPayloads(
        [
          user("run the tests"),
          toolUse("turn-1", "tu-1"),
          event({
            type: "turn_completed",
            thread_id: "t",
            turn_id: "turn-1",
            status: { kind: "error", subtype: "interrupted", message: "turn interrupted" },
            usage: null,
          }),
          user("run only the unit tests"),
        ],
        { runLive: true },
      );
      expect(status(state, "tu-1")).toBe("unconfirmed");
    });

    it("keeps the next turn finished when a stopped call's late result replays", () => {
      const state = replayPayloads([
        user("run the tests"),
        toolUse("turn-1", "tu-1"),
        event({
          type: "turn_completed",
          thread_id: "t",
          turn_id: "turn-1",
          status: { kind: "error", subtype: "interrupted", message: "turn interrupted" },
          usage: null,
        }),
        user("run only the unit tests"),
        event({
          type: "item_completed",
          thread_id: "t",
          turn_id: "turn-2",
          item: { kind: "assistant_text", text: "Done." },
        }),
        event({
          type: "turn_completed",
          thread_id: "t",
          turn_id: "turn-2",
          status: { kind: "success" },
          usage: null,
        }),
        event({
          type: "item_completed",
          thread_id: "t",
          turn_id: "turn-1",
          item: { kind: "tool_result", tool_use_id: "tu-1", content: "ok", is_error: false },
        }),
      ]);
      expect(status(state, "tu-1")).toBe("done");
      expect(state.messages.some((m) => m.kind === "turn_ended" && m.interim)).toBe(false);
    });

    it("reopens on resumed output replayed after a leaked spawn result", () => {
      const state = replayPayloads(
        [
          user("start the report"),
          event({
            type: "subagent_updated",
            thread_id: "t",
            subagent: { subagent_id: "spawn-1", status: "running", background_task: true },
          } as ProviderRuntimeEvent),
          event({
            type: "turn_completed",
            thread_id: "t",
            turn_id: "turn-1",
            status: { kind: "success" },
            usage: null,
          }),
          event({
            type: "item_completed",
            thread_id: "t",
            turn_id: "turn-1",
            item: { kind: "tool_result", tool_use_id: "spawn-1", content: "launched", is_error: false },
          }),
          event({
            type: "item_completed",
            thread_id: "t",
            turn_id: "turn-1",
            item: { kind: "assistant_text", text: "The task reported back." },
          }),
        ],
        { runLive: true },
      );
      expect(state.messages.some((m) => m.kind === "turn_ended" && m.interim)).toBe(true);
    });

    it("reopens on resumed output merged in a tail after a leaked spawn result", () => {
      const slice = replayPayloads(
        [
          user("start the report"),
          event({
            type: "subagent_updated",
            thread_id: "t",
            subagent: { subagent_id: "spawn-1", status: "running", background_task: true },
          } as ProviderRuntimeEvent),
          event({
            type: "turn_completed",
            thread_id: "t",
            turn_id: "turn-1",
            status: { kind: "success" },
            usage: null,
          }),
        ],
        { runLive: true },
      );
      const merged = applyReplayTail(
        slice,
        parseReplayPayloads([
          event({
            type: "item_completed",
            thread_id: "t",
            turn_id: "turn-1",
            item: { kind: "tool_result", tool_use_id: "spawn-1", content: "launched", is_error: false },
          }),
          event({
            type: "item_completed",
            thread_id: "t",
            turn_id: "turn-1",
            item: { kind: "assistant_text", text: "The task reported back." },
          }),
        ]),
        { runLive: true, previousUnsettled: slice.turnUnsettled, provider: "claude" },
      );
      expect(merged.messages.some((m) => m.kind === "turn_ended" && m.interim)).toBe(true);
    });

    it("leaves a finished call alone", () => {
      const state = replayPayloads([
        user("run the tests"),
        toolUse("turn-1", "tu-1"),
        event({
          type: "item_completed",
          thread_id: "t",
          turn_id: "turn-1",
          item: { kind: "tool_result", tool_use_id: "tu-1", content: "ok", is_error: false },
        }),
      ]);
      expect(status(state, "tu-1")).toBe("done");
    });
  });

  it("links a permission_request to its tool_call by tool_use_id", () => {
    const state = replayPayloads([
      event({
        type: "item_completed",
        thread_id: "t",
        turn_id: "turn-1",
        item: {
          kind: "tool_use",
          tool_name: "Bash",
          input: { command: "ls" },
          tool_use_id: "tu-1",
        },
      }),
      event({
        type: "request_opened",
        thread_id: "t",
        turn_id: "turn-1",
        request_id: "req-1",
        request_kind: "tool",
        payload: {},
        tool_use_id: "tu-1",
      }),
      event({
        type: "request_resolved",
        thread_id: "t",
        request_id: "req-1",
        decision: { decision: "allow_for_session" },
      }),
    ]);
    const toolCall = state.messages.find((m) => m.kind === "tool_call");
    const permReq = state.messages.find(
      (m) => m.kind === "permission_request",
    );
    expect(toolCall).toBeDefined();
    expect(permReq).toBeDefined();
    if (toolCall?.kind === "tool_call") {
      expect(toolCall.approval_request_id).toBe("req-1");
    }
    if (permReq?.kind === "permission_request") {
      expect(permReq.resolution).toEqual({
        state: "resolved",
        decision: { decision: "allow_for_session" },
      });
    }
    // Resolved requests are removed from pendingRequestIds. The
    // post-replay invariant — pendingRequestIds is empty — also
    // belt-and-braces clears it inside replayPayloads.
    expect(state.pendingRequestIds).toEqual([]);
  });

  it("expires the rendered request, not only its pending id, when the source ended mid-turn", () => {
    const state = replayPayloads([
      event({
        type: "item_completed",
        thread_id: "t",
        turn_id: "turn-1",
        item: { kind: "assistant_text", text: "thinking…" },
      }),
      event({
        type: "request_opened",
        thread_id: "t",
        turn_id: "turn-1",
        request_id: "req-stuck",
        request_kind: "tool",
        payload: {},
        tool_use_id: null,
      }),
    ]);
    expect(state.streaming).toBe(false);
    expect(state.pendingRequestIds).toEqual([]);
    const request = state.messages.find(
      (m): m is PermissionRequestItem => m.kind === "permission_request",
    );
    expect(request?.resolution).toMatchObject({
      state: "failed",
      reason: "stale_provider_callback",
    });
  });

  it("preserves an open request when the backend confirms its turn is still live", () => {
    const state = replayPayloads(
      [
        event({
          type: "request_opened",
          thread_id: "t",
          turn_id: "turn-live",
          request_id: "req-live",
          request_kind: "user-input",
          payload: { questions: [] },
          tool_use_id: null,
        }),
      ],
      { runLive: true },
    );
    const request = state.messages.find(
      (m): m is PermissionRequestItem => m.kind === "permission_request",
    );
    expect(request?.resolution.state).toBe("pending");
    expect(state.pendingRequestIds).toEqual(["req-live"]);
  });

  describe("provider-aware orphan expiry", () => {
    function openRequest(): string[] {
      return [
        user("run the thing"),
        event({
          type: "request_opened",
          thread_id: "t",
          turn_id: "turn-1",
          request_id: "req-orphan",
          request_kind: "tool",
          payload: {},
          tool_use_id: null,
        }),
      ];
    }

    function soleRequest(
      state: ReturnType<typeof replayPayloads>,
    ): PermissionRequestItem | undefined {
      return state.messages.find(
        (m): m is PermissionRequestItem => m.kind === "permission_request",
      );
    }

    it("keeps an OpenCode request actionable with no live turn", () => {
      const state = replayPayloads(openRequest(), { provider: "opencode" });
      expect(soleRequest(state)?.resolution.state).toBe("pending");
      expect(state.pendingRequestIds).toEqual(["req-orphan"]);
    });

    it.each(["claude", "codex"] as const)(
      "expires a %s request with no live turn (process-local callback)",
      (provider) => {
        const state = replayPayloads(openRequest(), { provider });
        expect(soleRequest(state)?.resolution).toMatchObject({
          state: "failed",
          reason: "stale_provider_callback",
        });
        expect(state.pendingRequestIds).toEqual([]);
      },
    );

    it("preserves a pending_approval OpenCode workflow with no live turn", () => {
      const state = replayPayloads(
        [
          user("/workflow audit"),
          event({
            type: "workflow_updated",
            thread_id: "t",
            workflow: {
              workflow_id: "wf",
              status: "pending_approval",
              name: "Audit",
              phases: [{ title: "Run", detail: null }],
            },
          } as ProviderRuntimeEvent),
          event({
            type: "request_opened",
            thread_id: "t",
            turn_id: "turn-1",
            request_id: "req-wf",
            request_kind: "other",
            payload: {},
            tool_use_id: "wf",
          }),
        ],
        { provider: "opencode" },
      );
      const wf = state.messages.find(
        (m): m is WorkflowRunItem => m.kind === "workflow_run",
      );
      expect(wf?.status).toBe("pending_approval");
      expect(soleRequest(state)?.resolution.state).toBe("pending");
    });
  });

  it("skips malformed rows without affecting the rest of the replay", () => {
    const state = replayPayloads([
      user("first"),
      "not-valid-json",
      "{not even close}",
      JSON.stringify({ thread_id: "t", text: "no type" }),
      JSON.stringify({ type: "user_message", thread_id: "t" }),
      "null",
      "42",
      '"a string"',
      user("second"),
    ]);
    expect(state.messages).toMatchObject([
      { kind: "user_message", text: "first" },
      { kind: "user_message", text: "second" },
    ]);
  });

  it("handles a long replay without losing rows or reordering", () => {
    const payloads: string[] = [];
    for (let i = 0; i < 100; i++) {
      payloads.push(user(`u-${i}`));
      payloads.push(
        event({
          type: "item_completed",
          thread_id: "t",
          turn_id: `turn-${i}`,
          item: { kind: "assistant_text", text: `a-${i}` },
        }),
      );
      payloads.push(
        event({
          type: "turn_completed",
          thread_id: "t",
          turn_id: `turn-${i}`,
          status: { kind: "success" },
          usage: null,
        }),
      );
    }
    const state = replayPayloads(payloads);
    expect(state.messages).toHaveLength(300);
    for (let i = 0; i < 100; i++) {
      const userItem = state.messages[i * 3];
      const asstItem = state.messages[i * 3 + 1];
      const endedItem = state.messages[i * 3 + 2];
      expect(userItem.kind).toBe("user_message");
      expect(asstItem.kind).toBe("assistant_message");
      expect(endedItem.kind).toBe("turn_ended");
      if (userItem.kind === "user_message") {
        expect(userItem.text).toBe(`u-${i}`);
      }
      if (asstItem.kind === "assistant_message") {
        expect(asstItem.text).toBe(`a-${i}`);
      }
    }
    const seqs = state.messages.map((m) => m.seq);
    seqs.forEach((seq, i) => i > 0 && expect(seq).toBeGreaterThan(seqs[i - 1]));
    expect(state.nextSeq).toBeGreaterThan(seqs[seqs.length - 1]);
  });

  it("seals a reasoning block left streaming by a transcript truncated mid-thinking", () => {
    const state = replayPayloads([
      event({
        type: "content_delta",
        thread_id: "t",
        turn_id: "turn-1",
        delta: { kind: "thinking", text: "half a thought" },
      }),
    ]);
    const reasoning = state.messages.find((m) => m.kind === "reasoning");
    expect(reasoning).toBeDefined();
    if (reasoning?.kind === "reasoning") {
      expect(reasoning.text).toBe("half a thought");
      expect(reasoning.streaming).toBe(false);
    }
    expect(state.streaming).toBe(false);
  });

  it("interrupts a subagent left running by a transcript that ends mid-run", () => {
    const state = replayPayloads([
      user("delegate"),
      event({
        type: "subagent_updated",
        thread_id: "t",
        subagent: {
          subagent_id: "s1",
          status: "running",
          name: "Explore",
          parent_item_id: "tool-1",
        },
      } as ProviderRuntimeEvent),
    ]);
    const sub = findSubagentView(state.messages, "s1");
    expect(sub?.status).toBe("interrupted");
    expect(sub?.statusAssumed).toBe(true);
    expect(runningSubagentEntries(state.messages)).toHaveLength(0);
  });

  it("restores nested child transcripts, usage and terminal status", () => {
    const state = replayPayloads([
      user("Delegate"),
      event({
        type: "subagent_updated", thread_id: "t",
        subagent: { subagent_id: "parent", status: "running" },
      }),
      event({
        type: "subagent_updated", thread_id: "t",
        subagent: { subagent_id: "nested", parent_subagent_id: "parent", status: "running" },
      }),
      event({
        type: "item_completed", thread_id: "t", turn_id: "turn-1", subagent_id: "nested",
        item: { kind: "assistant_text", text: "Nested report" },
      }),
      event({
        type: "subagent_updated", thread_id: "t",
        subagent: { subagent_id: "nested", status: "completed", total_tokens: 4321, cost_usd: 0.02 },
      }),
    ]);
    expect(findSubagentView(state.messages, "parent")).toMatchObject({ status: "interrupted", items: [] });
    expect(findSubagentView(state.messages, "nested")).toMatchObject({
      parentSubagentId: "parent", totalTokens: 4321, costUsd: 0.02, status: "completed",
      items: [{ text: "Nested report" }],
    });
  });

  it("stamps the forced settle with the last persisted row time, not mount time", () => {
    const state = replayTimed([
      {
        event: JSON.parse(user("delegate")) as ProviderRuntimeEvent,
        createdAtMs: 1_000_000,
      },
      {
        event: {
          type: "subagent_updated",
          thread_id: "t",
          subagent: {
            subagent_id: "s1",
            status: "running",
            name: "Explore",
          },
        } as ProviderRuntimeEvent,
        createdAtMs: 1_060_000,
      },
      {
        event: {
          type: "item_completed",
          thread_id: "t",
          turn_id: "turn-1",
          item: { kind: "assistant_text", text: "still going" },
        } as ProviderRuntimeEvent,
        createdAtMs: 1_100_000,
      },
    ]);
    const sub = findSubagentView(state.messages, "s1");
    expect(sub?.status).toBe("interrupted");
    expect(sub?.startedAt).toBe(1_060_000);
    expect(sub?.finishedAt).toBe(1_100_000);
    expect(subagentElapsedMs(sub!, 1_100_000 + 12 * 86_400_000)).toBe(40_000);
  });

  it("self-heals: a running snapshot then a parent tool_result hydrates as completed (not interrupted)", () => {
    const state = replayPayloads([
      user("delegate"),
      event({
        type: "subagent_updated",
        thread_id: "t",
        subagent: {
          subagent_id: "s1",
          status: "running",
          name: "Explore",
          parent_item_id: "tool-1",
        },
      } as ProviderRuntimeEvent),
      event({
        type: "item_completed",
        thread_id: "t",
        turn_id: "turn-1",
        item: { kind: "tool_result", tool_use_id: "tool-1", content: "ok", is_error: false },
      }),
    ]);
    const sub = findSubagentView(state.messages, "s1");
    expect(sub?.status).toBe("completed");
    expect(sub?.statusAssumed).toBe(true);
    expect(runningSubagentEntries(state.messages)).toHaveLength(0);
  });

  it("stops a workflow left running by a truncated transcript", () => {
    const state = replayPayloads([
      user("/workflow audit"),
      event({
        type: "workflow_updated",
        thread_id: "t",
        workflow: {
          workflow_id: "wf",
          status: "running",
          name: "Audit",
          phases: [{ title: "Run", detail: null }],
        },
      } as ProviderRuntimeEvent),
    ]);
    const wf = state.messages.find(
      (m): m is WorkflowRunItem => m.kind === "workflow_run",
    );
    expect(wf?.status).toBe("stopped");
  });

  it("preserves a pending_approval workflow only while its provider turn is live", () => {
    const state = replayPayloads(
      [
        user("/workflow audit"),
        event({
          type: "workflow_updated",
          thread_id: "t",
          workflow: {
            workflow_id: "wf",
            status: "pending_approval",
            name: "Audit",
            phases: [{ title: "Run", detail: null }],
          },
        } as ProviderRuntimeEvent),
        event({
          type: "request_opened",
          thread_id: "t",
          turn_id: "turn-1",
          request_id: "req-1",
          request_kind: "other",
          payload: {},
          tool_use_id: "wf",
        }),
      ],
      { runLive: true },
    );
    const wf = state.messages.find(
      (m): m is WorkflowRunItem => m.kind === "workflow_run",
    );
    expect(wf?.status).toBe("pending_approval");
  });
});

describe("lastTurnUnsettled (issue #154)", () => {
  const completed = (turnId: string): string =>
    event({
      type: "turn_completed",
      thread_id: "t",
      turn_id: turnId,
      status: { kind: "success" },
      usage: null,
    });

  const unsettled = (payloads: string[], previous = false): boolean =>
    lastTurnUnsettled(parseReplayPayloads(payloads), previous);

  it.each([
    { name: "an empty thread", rows: [], expected: false },
    { name: "a last user turn with no later turn_completed", rows: [completed("turn-0"), user("still running…")], expected: true },
    { name: "a settled last user turn", rows: [user("hi"), completed("turn-1")], expected: false },
    { name: "a settled turn followed by a fresh unsettled one", rows: [user("one"), completed("turn-1"), user("two")], expected: true },
    { name: "malformed rows (ignored)", rows: ["not json", user("hi")], expected: true },
  ])("is $expected for $name", ({ rows, expected }) => {
    expect(unsettled(rows)).toBe(expected);
  });

  describe("cursor tail (a prefix already in memory)", () => {
    it("carries the prefix answer through a tail with no turn markers", () => {
      expect(unsettled([], true)).toBe(true);
      expect(unsettled([], false)).toBe(false);
    });

    it("lets the tail override the prefix in both directions", () => {
      expect(unsettled([completed("turn-1")], true)).toBe(false);
      expect(unsettled([user("new turn")], false)).toBe(true);
    });

    it("matches a scan of the whole concatenated history", () => {
      const prefix = [user("one"), completed("turn-1")];
      const tail = [user("two"), completed("turn-2"), user("three")];
      expect(unsettled(tail, unsettled(prefix))).toBe(
        unsettled([...prefix, ...tail]),
      );
    });
  });
});

describe("replayPayloads interrupted/stalled (issue #154)", () => {
  it("is not interrupted for a cleanly settled thread", () => {
    const state = replayPayloads([
      user("go"),
      event({
        type: "turn_completed",
        thread_id: "t",
        turn_id: "turn-1",
        status: { kind: "success" },
        usage: null,
      }),
    ]);
    expect(state.interrupted).toBe(false);
    expect(state.stalled).toBeNull();
  });
});

describe("replayPayloads runLive (workspace-switch remount of a live run)", () => {
  it("suppresses interrupted and streams for an unsettled tail when runLive is true", () => {
    const payloads = [
      user("first"),
      event({
        type: "turn_completed",
        thread_id: "t",
        turn_id: "turn-1",
        status: { kind: "success" },
        usage: null,
      }),
      user("second — still in flight"),
    ];
    expect(replayPayloads(payloads).interrupted).toBe(true);
    const live = replayPayloads(payloads, { runLive: true });
    expect(live.interrupted).toBe(false);
    expect(live.streaming).toBe(true);
  });

  it("keeps current behavior when runLive is false or the opts are absent", () => {
    const payloads = [user("only — never finished")];
    const absent = replayPayloads(payloads);
    const explicit = replayPayloads(payloads, { runLive: false });
    for (const state of [absent, explicit]) {
      expect(state.interrupted).toBe(true);
      expect(state.streaming).toBe(false);
    }
  });

  it("overrides a replay-observed child_exited when runLive is true", () => {
    const payloads = [
      user("go"),
      event({
        type: "turn_completed",
        thread_id: "t",
        turn_id: "turn-1",
        status: {
          kind: "error",
          subtype: "child_exited",
          message: "sidecar exited unexpectedly",
        },
        usage: null,
      }),
    ];
    expect(replayPayloads(payloads).interrupted).toBe(true);
    const live = replayPayloads(payloads, { runLive: true });
    expect(live.interrupted).toBe(false);
    expect(live.streaming).toBe(true);
  });
});

describe("interim yield — a remount while delegated agents keep working", () => {
  // The regression this suite exists for: Claude Code emits an SDK `result`
  // (persisted as `turn_completed`) every time the model yields to wait on a
  // `Task` it spawned, then resumes the SAME session when the subagent
  // reports back. The reducer models that as an `interim` boundary and keeps
  // the turn live. Hydrate has to agree, or switching tabs mid-delegation
  // paints a perfectly healthy run as interrupted.
  const subagent = (status: string, activity?: string): ProviderRuntimeEvent =>
    ({
      type: "subagent_updated",
      thread_id: "t",
      subagent: {
        subagent_id: "sub-1",
        name: "Explore",
        status,
        ...(activity ? { activity } : {}),
      },
    }) as ProviderRuntimeEvent;

  const resultEvent: ProviderRuntimeEvent = {
    type: "turn_completed",
    thread_id: "t",
    turn_id: "turn-1",
    status: { kind: "success" },
  } as ProviderRuntimeEvent;

  function interimHoldSlice(): ChatThreadState {
    let state = createEmptyThreadState();
    state = applyEvent(state, {
      type: "user_message",
      thread_id: "t",
      text: "go",
    } as ProviderRuntimeEvent);
    state = applyEvent(state, subagent("running"));
    state = applyEvent(state, resultEvent);
    return state;
  }

  it("parks in an interim hold: streaming, settled, not interrupted", () => {
    const slice = interimHoldSlice();
    expect(slice.streaming).toBe(true);
    expect(slice.interrupted).toBe(false);
    expect(slice.turnUnsettled).toBe(false);
    const trailing = slice.messages[slice.messages.length - 1];
    expect(trailing.kind).toBe("turn_ended");
    expect(trailing.kind === "turn_ended" && trailing.interim).toBe(true);
  });

  it("does NOT flip to interrupted when the tail is delegated-agent output", () => {
    const slice = interimHoldSlice();
    const merged = applyReplayTail(
      slice,
      parseReplayPayloads([event(subagent("running", "reading files"))]),
      {
        runLive: true,
        previousUnsettled: slice.turnUnsettled,
        provider: "claude",
      },
    );

    expect(merged.interrupted).toBe(false);
    expect(merged.streaming).toBe(true);
    expect(merged.interrupted && !merged.streaming).toBe(false);
    expect(runningSubagentEntries(merged.messages)).toHaveLength(1);
  });

  it("seeds the tail scan from turnUnsettled, not from streaming", () => {
    const slice = interimHoldSlice();
    const oldSeed = slice.interrupted || slice.streaming;
    expect(oldSeed).toBe(true);
    expect(slice.turnUnsettled).toBe(false);

    const tail = parseReplayPayloads([event(subagent("running", "still going"))]);
    expect(lastTurnUnsettled(tail, oldSeed)).toBe(true);
    expect(lastTurnUnsettled(tail, slice.turnUnsettled)).toBe(false);
  });

  it("still reports interrupted when the run really did die mid-turn", () => {
    let slice = createEmptyThreadState();
    slice = applyEvent(slice, {
      type: "user_message",
      thread_id: "t",
      text: "go",
    } as ProviderRuntimeEvent);
    expect(slice.turnUnsettled).toBe(true);

    const merged = applyReplayTail(slice, parseReplayPayloads([]), {
      runLive: false,
      previousUnsettled: slice.turnUnsettled,
      provider: "claude",
    });
    expect(merged.interrupted).toBe(true);
    expect(merged.streaming).toBe(false);
  });

  it("marks a dispatched queued turn unsettled, live and on replay alike", () => {
    const nonce = "nonce-b";
    let slice = createEmptyThreadState();
    slice = applyEvent(slice, {
      type: "user_message",
      thread_id: "t",
      text: "A",
    } as ProviderRuntimeEvent);
    slice = applyEvent(slice, {
      type: "turn_queued",
      thread_id: "t",
      queued_id: "q-1",
      text: "B",
      client_nonce: nonce,
    } as ProviderRuntimeEvent);
    slice = applyEvent(slice, resultEvent);
    expect(slice.turnUnsettled).toBe(false);
    slice = applyEvent(slice, {
      type: "queued_turn_dispatched",
      thread_id: "t",
      queued_id: "q-1",
      turn_id: "turn-2",
    } as ProviderRuntimeEvent);

    const persisted = parseReplayPayloads([
      user("A"),
      event(resultEvent),
      JSON.stringify({
        type: "user_message",
        thread_id: "t",
        text: "B",
        client_nonce: nonce,
      }),
    ]);

    expect(lastTurnUnsettled(persisted, false)).toBe(true);
    expect(slice.turnUnsettled).toBe(true);

    const merged = applyReplayTail(slice, parseReplayPayloads([]), {
      runLive: false,
      previousUnsettled: slice.turnUnsettled,
      provider: "claude",
    });
    expect(merged.interrupted).toBe(true);

    let missed = createEmptyThreadState();
    missed = applyEvent(missed, {
      type: "user_message",
      thread_id: "t",
      text: "A",
    } as ProviderRuntimeEvent);
    missed = applyEvent(missed, {
      type: "turn_queued",
      thread_id: "t",
      queued_id: "q-1",
      text: "B",
      client_nonce: nonce,
    } as ProviderRuntimeEvent);
    missed = applyEvent(missed, resultEvent);
    missed = applyEvent(missed, {
      type: "user_message",
      thread_id: "t",
      text: "B",
      client_nonce: nonce,
    } as ProviderRuntimeEvent);
    expect(missed.turnUnsettled).toBe(true);
  });

  it("keeps turnUnsettled independent of the runLive override", () => {
    let slice = createEmptyThreadState();
    slice = applyEvent(slice, {
      type: "user_message",
      thread_id: "t",
      text: "go",
    } as ProviderRuntimeEvent);

    const merged = applyReplayTail(slice, parseReplayPayloads([]), {
      runLive: true,
      previousUnsettled: slice.turnUnsettled,
      provider: "claude",
    });
    expect(merged.interrupted).toBe(false);
    expect(merged.turnUnsettled).toBe(true);
  });
});

describe("applyReplayTail — a live run's streaming reasoning", () => {
  const thinking = (text: string): ProviderRuntimeEvent => ({
    type: "content_delta",
    thread_id: "t",
    turn_id: "turn-1",
    delta: { kind: "thinking", text },
  });

  function reasoningBlocks(state: ChatThreadState) {
    return state.messages.filter((m) => m.kind === "reasoning");
  }

  it("leaves a reasoning block streaming when the tail merges into a live run", () => {
    const warm = applyEvent(createEmptyThreadState(), thinking("half a "));
    expect(reasoningBlocks(warm)).toHaveLength(1);

    const merged = applyReplayTail(warm, parseReplayPayloads([]), {
      runLive: true,
      previousUnsettled: true,
    });
    const [block] = reasoningBlocks(merged);
    expect(block.kind === "reasoning" && block.streaming).toBe(true);

    const next = applyEvent(merged, thinking("thought"));
    const blocks = reasoningBlocks(next);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind === "reasoning" && blocks[0].text).toBe(
      "half a thought",
    );
  });

  it("still seals when the run is NOT live", () => {
    const warm = applyEvent(createEmptyThreadState(), thinking("half a thought"));
    const merged = applyReplayTail(warm, parseReplayPayloads([]), {
      previousUnsettled: true,
    });
    const [block] = reasoningBlocks(merged);
    expect(block.kind === "reasoning" && block.streaming).toBe(false);
  });
});

describe("persisted steering", () => {
  it("keeps guidance inside its original turn after reopening", () => {
    const rows = [user("Build"), JSON.stringify({ type: "user_message", thread_id: "t", text: "Use SQLite", client_nonce: "n1", steered_turn_id: "turn1" })];
    const state = replayPayloads(rows);
    expect(state.messages[1]).toMatchObject({ kind: "user_message", inflight: true, turn_id: "turn1" });
  });
  it("does not invent an unfinished turn when delayed guidance is persisted after completion", () => {
    expect(lastTurnUnsettled(parseReplayPayloads([user("Build"), event({ type: "turn_completed", thread_id: "t", turn_id: "turn1", status: { kind: "success" }, usage: null }), JSON.stringify({ type: "user_message", thread_id: "t", text: "Use SQLite", steered_turn_id: "turn1" })]))).toBe(false);
  });
});
