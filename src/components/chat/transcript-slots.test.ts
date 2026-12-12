import { describe, it, expect } from "vitest";

import type {
  ChatViewItem,
  PermissionRequestItem,
  ReasoningItem,
  SubagentRunItem,
  ToolCallItem,
} from "@/lib/agent-chat/types";

import { buildTranscriptSlots, reuseTranscriptSlots } from "./transcript-slots";

function userMsg(seq: number, text = "hi", createdAt?: number): ChatViewItem {
  return { kind: "user_message", id: `um-${seq}`, seq, text, created_at: createdAt };
}

function assistantMsg(seq: number, text = "ok"): ChatViewItem {
  return {
    kind: "assistant_message",
    id: `am-${seq}`,
    seq,
    turn_id: "t1",
    text,
    streaming: false,
  };
}

function reasoning(seq: number, overrides: Partial<ReasoningItem> = {}): ReasoningItem {
  return {
    kind: "reasoning",
    id: `re-${seq}`,
    seq,
    turn_id: "t1",
    text: "thinking about it",
    streaming: false,
    ...overrides,
  };
}

function tool(seq: number, overrides: Partial<ToolCallItem> = {}): ToolCallItem {
  return {
    kind: "tool_call",
    id: `tc-${seq}`,
    seq,
    tool_use_id: `tu-${seq}`,
    tool_name: "Read",
    input: { file_path: `/f${seq}` },
    status: "done",
    result_content: null,
    approval_request_id: null,
    ...overrides,
  };
}

function turnEnd(
  seq: number,
  completedAt?: number,
  status: Extract<ChatViewItem, { kind: "turn_ended" }>["status"] = {
    kind: "success",
  },
): ChatViewItem {
  return {
    kind: "turn_ended",
    id: `te-${seq}`,
    seq,
    turn_id: "t1",
    status,
    completed_at: completedAt,
  };
}

describe("buildTranscriptSlots — activity grouping", () => {
  it("folds a run of ≥2 completed tool calls into one activity slot", () => {
    const slots = buildTranscriptSlots([tool(0), tool(1), tool(2)]);
    expect(slots).toHaveLength(1);
    expect(slots[0].body.kind).toBe("activity");
    if (slots[0].body.kind === "activity") {
      expect(slots[0].body.items).toHaveLength(3);
      expect(slots[0].body.working).toBe(false);
    }
    // Key is derived from the first step's id (stable as the run grows).
    expect(slots[0].messageId).toBe("run:tc-0");
  });

  it("drops a lone successful observational tool call", () => {
    const slots = buildTranscriptSlots([tool(0)]);
    expect(slots).toHaveLength(0);
  });

  it("renders a lone completed action as a compact activity row", () => {
    const slots = buildTranscriptSlots([
      tool(0, { tool_name: "Bash", input: { command: "npm test" } }),
    ]);
    expect(slots).toHaveLength(1);
    expect(slots[0].body.kind).toBe("activity");
  });

  it("folds contiguous reasoning + tool calls into ONE activity block", () => {
    const slots = buildTranscriptSlots([reasoning(0), tool(1), reasoning(2), tool(3)]);
    expect(slots).toHaveLength(1);
    expect(slots[0].body.kind).toBe("activity");
    if (slots[0].body.kind === "activity") {
      expect(slots[0].body.items.map((s) => s.kind)).toEqual([
        "reasoning",
        "tool_call",
        "reasoning",
        "tool_call",
      ]);
    }
    // Keyed off the first step (a reasoning item here).
    expect(slots[0].messageId).toBe("run:re-0");
  });

  it("keeps a lone reasoning run (no tools) as ReasoningBlock items, not an activity block", () => {
    const slots = buildTranscriptSlots([reasoning(0), reasoning(1)]);
    expect(slots.map((s) => s.body.kind)).toEqual(["item", "item"]);
  });

  it("folds running, errored and edit tool calls in as steps", () => {
    const running = tool(1, { status: "running" });
    const errored = tool(2, { status: "error" });
    const edit = tool(3, {
      tool_name: "Edit",
      input: { file_path: "/a", old_string: "x", new_string: "y" },
    });
    const slots = buildTranscriptSlots([tool(0), running, errored, edit]);
    expect(slots).toHaveLength(1);
    expect(slots[0].body.kind).toBe("activity");
    if (slots[0].body.kind === "activity") {
      expect(slots[0].body.items).toHaveLength(4);
    }
  });

  it("shows a single running tool as a WORKING activity block on the streaming tail (GROUP_MIN drops to 1)", () => {
    const slots = buildTranscriptSlots([tool(0, { status: "running" })], true);
    expect(slots).toHaveLength(1);
    expect(slots[0].body.kind).toBe("activity");
    if (slots[0].body.kind === "activity") {
      expect(slots[0].body.working).toBe(true);
      expect(slots[0].body.items).toHaveLength(1);
    }
  });

  it("uses the same compact activity treatment for a lone non-streaming tool", () => {
    const slots = buildTranscriptSlots([tool(0, { status: "running" })], false);
    expect(slots[0].body.kind).toBe("activity");
    if (slots[0].body.kind === "activity") {
      expect(slots[0].body.working).toBe(false);
    }
  });

  it("marks working only on the tail run of an active turn; earlier runs settle", () => {
    const slots = buildTranscriptSlots(
      [tool(0), tool(1), assistantMsg(2), tool(3, { status: "running" })],
      true,
    );
    expect(slots.map((s) => s.body.kind)).toEqual(["activity", "item", "activity"]);
    if (slots[0].body.kind === "activity") expect(slots[0].body.working).toBe(false);
    if (slots[2].body.kind === "activity") expect(slots[2].body.working).toBe(true);
  });

  it("never absorbs an approval-gated tool call — it stays standalone", () => {
    const gated = tool(2, { status: "running", approval_request_id: "req-x" });
    const slots = buildTranscriptSlots([tool(0), tool(1), gated]);
    // Two reads fold into an activity; the gated tool is its own item.
    expect(slots.map((s) => s.body.kind)).toEqual(["activity", "item"]);
    expect(slots[1].messageId).toBe("tc-2");
  });

  it("never absorbs a TodoWrite / task-summary tool", () => {
    const todo = tool(2, {
      tool_name: "TodoWrite",
      input: { todos: [{ content: "a", status: "pending" }] },
    });
    const slots = buildTranscriptSlots([tool(0), tool(1), todo]);
    expect(slots.map((s) => s.body.kind)).toEqual(["activity", "item"]);
    expect(slots[1].messageId).toBe("tc-2");
  });

  it("keeps an html_render page out of the work log and the turn fold", () => {
    const page = tool(2, {
      tool_name: "mcp__codemux__mcp__codemux__html_render",
      input: { title: "Chart", html: "<p>hi</p>" },
    });
    const slots = buildTranscriptSlots([
      userMsg(0, "chart it", 1_000),
      tool(1, { tool_name: "Bash", input: { command: "ls" } }),
      page,
      assistantMsg(3, "Done."),
      turnEnd(4, 5_000),
    ]);
    expect(slots.map((s) => s.body.kind)).toEqual(["item", "turn_fold", "item", "item"]);
    expect(slots[2].messageId).toBe("tc-2");
  });

  it("keeps an approval-gated html_render call on its own tool card row", () => {
    const gated = tool(1, {
      tool_name: "mcp__codemux__mcp__codemux__html_render",
      input: { title: "Chart", html: "<p>hi</p>" },
      status: "running",
      approval_request_id: "req-1",
    });
    const request: PermissionRequestItem = {
      kind: "permission_request",
      id: "pr-2",
      seq: 2,
      request_id: "req-1",
      turn_id: "t1",
      request_kind: "tool",
      payload: {},
      tool_use_id: "tu-1",
      resolution: { state: "pending" },
    };
    const slots = buildTranscriptSlots([
      tool(0, { tool_name: "Bash", input: { command: "ls" } }),
      gated,
      request,
    ]);
    // The request row merges into the call's card footer rather than rendering twice.
    expect(slots.map((s) => s.body.kind)).toEqual(["activity", "item"]);
    expect(slots[1].messageId).toBe("tc-1");
  });

  it("folds a failed html_render call like any other failed step", () => {
    const failed = tool(1, {
      tool_name: "mcp__codemux__mcp__codemux__html_render",
      input: { title: "Chart", html: "<p>hi</p>" },
      status: "error",
    });
    const slots = buildTranscriptSlots([tool(0), failed]);
    expect(slots.map((s) => s.body.kind)).toEqual(["activity"]);
  });

  it("breaks a run at a non-step item, yielding two activity blocks", () => {
    const slots = buildTranscriptSlots([
      tool(0),
      tool(1),
      assistantMsg(2),
      tool(3),
      tool(4),
    ]);
    expect(slots.map((s) => s.body.kind)).toEqual(["activity", "item", "activity"]);
  });

  it("marks every work log of the running turn live, but only the tail as working", () => {
    const slots = buildTranscriptSlots(
      [userMsg(0), tool(1), tool(2), assistantMsg(3), tool(4), tool(5, { status: "running" })],
      true,
    );
    const activity = slots
      .map((slot) => slot.body)
      .filter((body) => body.kind === "activity");
    expect(activity.map((body) => [body.working, body.turnLive])).toEqual([
      [false, true],
      [true, true],
    ]);
  });

  it("marks a standalone card live only while its turn runs", () => {
    const gated = tool(1, { status: "running", approval_request_id: "req-1" });
    const cardLive = (streaming: boolean) =>
      buildTranscriptSlots([userMsg(0), gated], streaming).map((slot) =>
        slot.body.kind === "item" && slot.body.item.id === "tc-1"
          ? slot.body.turnLive === true
          : null,
      );
    // The live turn header sits between the prompt and the card.
    expect(cardLive(true)).toEqual([null, null, true]);
    // Rehydrated or crashed: nothing settled the call, but it is not running.
    expect(cardLive(false)).toEqual([null, false]);
  });
});

describe("buildTranscriptSlots — non-rendering rows", () => {
  it("drops a permission request already merged into a tool card footer", () => {
    const gated = tool(0, { status: "running", approval_request_id: "req-1" });
    const merged: PermissionRequestItem = {
      kind: "permission_request",
      id: "req-1",
      seq: 1,
      request_id: "req-1",
      turn_id: "t1",
      request_kind: "command",
      payload: {},
      tool_use_id: "tu-0",
      resolution: { state: "pending" },
    };
    const slots = buildTranscriptSlots([gated, merged]);
    // Only the gated tool card row survives (standalone item).
    expect(slots).toHaveLength(1);
    expect(slots[0].messageId).toBe("tc-0");
  });

  it("drops a non-error turn_ended row but keeps an error one", () => {
    const ok: ChatViewItem = {
      kind: "turn_ended",
      id: "te-ok",
      seq: 0,
      turn_id: "t1",
      status: { kind: "success" },
    };
    const bad: ChatViewItem = {
      kind: "turn_ended",
      id: "te-bad",
      seq: 1,
      turn_id: "t2",
      status: { kind: "error", subtype: "boom", message: "kaboom" },
    };
    const slots = buildTranscriptSlots([ok, bad]);
    expect(slots).toHaveLength(1);
    expect(slots[0].messageId).toBe("te-bad");
  });
});

describe("buildTranscriptSlots — settled turn presentation", () => {
  const settledTurn = (): ChatViewItem[] => [
    userMsg(0, "please inspect this", 1_000),
    assistantMsg(1, "I’ll inspect the renderer."),
    reasoning(2),
    tool(3),
    assistantMsg(4, "The renderer now uses a compact final answer."),
    turnEnd(5, 14_400),
  ];

  it("keeps the final answer and replaces completed work with one quiet fold", () => {
    const slots = buildTranscriptSlots(settledTurn());

    expect(slots.map((slot) => slot.body.kind)).toEqual([
      "item",
      "turn_fold",
      "item",
    ]);
    const fold = slots[1].body;
    expect(fold.kind).toBe("turn_fold");
    if (fold.kind === "turn_fold") {
      expect(fold.label).toBe("Worked for 13s");
      expect(fold.hiddenCount).toBe(3);
      expect(fold.expanded).toBe(false);
    }
    const final = slots[2].body;
    expect(final.kind).toBe("item");
    if (final.kind === "item" && final.item.kind === "assistant_message") {
      expect(final.item.text).toContain("compact final answer");
    }
  });

  it("carries the turn's changed files on the fold, and none for a read-only turn", () => {
    const readOnly = buildTranscriptSlots(settledTurn())[1].body;
    expect(readOnly.kind === "turn_fold" && readOnly.changes).toBeUndefined();

    const edited = buildTranscriptSlots([
      userMsg(0, "fix it", 1_000),
      tool(1, {
        tool_name: "Edit",
        input: { file_path: "/repo/a.ts", old_string: "a", new_string: "b" },
      }),
      assistantMsg(2, "Fixed."),
      turnEnd(3, 2_000),
    ])[1].body;
    expect(edited.kind).toBe("turn_fold");
    if (edited.kind === "turn_fold") {
      expect(edited.changes).toEqual({
        files: [{ path: "/repo/a.ts", added: 1, removed: 1 }],
        added: 1,
        removed: 1,
      });
    }
  });

  it("restores the original work chronologically when the fold is expanded", () => {
    const slots = buildTranscriptSlots(settledTurn(), false, new Set(["t1"]));

    expect(slots.map((slot) => slot.body.kind)).toEqual([
      "item",
      "turn_fold",
      "item",
      "activity",
      "item",
    ]);
    const expanded = slots[1].body;
    expect(expanded.kind).toBe("turn_fold");
    if (expanded.kind === "turn_fold") expect(expanded.expanded).toBe(true);
  });

  it("marks narration as commentary and only the settled final answer as the reply", () => {
    const commentaryOf = (slots: ReturnType<typeof buildTranscriptSlots>) =>
      slots.flatMap((slot) =>
        slot.body.kind === "item" && slot.body.item.kind === "assistant_message"
          ? [[slot.body.item.id, slot.body.commentary]]
          : [],
      );

    expect(
      commentaryOf(buildTranscriptSlots(settledTurn(), false, new Set(["t1"]))),
    ).toEqual([
      ["am-1", true],
      ["am-4", false],
    ]);

    // While the turn runs, even its latest message is narration.
    const live = settledTurn().slice(0, -1);
    expect(commentaryOf(buildTranscriptSlots(live, true))).toEqual([
      ["am-1", true],
      ["am-4", true],
    ]);
  });

  it("settles expanded when the user had that turn's work log open", () => {
    // `re-2` is the first entry of the work log, pinned while the turn ran.
    const slots = buildTranscriptSlots(settledTurn(), false, new Set(["re-2"]));

    expect(slots.map((slot) => slot.body.kind)).toEqual([
      "item",
      "turn_fold",
      "item",
      "activity",
      "item",
    ]);
    const fold = slots[1].body;
    if (fold.kind !== "turn_fold") throw new Error("expected a fold");
    expect(fold.expanded).toBe(true);
    expect(fold.pinnedBy).toEqual(["re-2"]);
    expect(buildTranscriptSlots(settledTurn())[1].body).toMatchObject({
      expanded: false,
      pinnedBy: [],
    });
  });

  it("settles expanded when the pinned log starts with a still-running subagent", () => {
    // A background subagent keeps running after its turn settles, so it is
    // not foldable — the pin on it must still hold the fold open.
    const background: ChatViewItem = {
      kind: "subagent_run",
      id: "run-2",
      seq: 2,
      turn_id: "t1",
      subagents: [{ id: "a", status: "running", items: [], toneIndex: 0 }],
    };
    const slots = buildTranscriptSlots(
      [
        userMsg(0, "please inspect this", 1_000),
        assistantMsg(1, "Starting a background check."),
        background,
        tool(3),
        assistantMsg(4, "Done."),
        turnEnd(5, 14_400),
      ],
      false,
      new Set(["run-2"]),
    );
    const fold = slots.find((slot) => slot.body.kind === "turn_fold")?.body;
    if (fold?.kind !== "turn_fold") throw new Error("expected a fold");
    expect(fold.expanded).toBe(true);
    expect(fold.pinnedBy).toEqual(["run-2"]);
    const log = slots.find((slot) => slot.body.kind === "activity")?.body;
    if (log?.kind !== "activity") throw new Error("expected a work log");
    expect(log.items.map((item) => item.id)).toEqual(["run-2", "tc-3"]);
  });

  it("leaves pending approvals visible even after a terminal event", () => {
    const gated = tool(2, {
      status: "running",
      approval_request_id: "req-1",
    });
    const request: PermissionRequestItem = {
      kind: "permission_request",
      id: "req-1",
      seq: 3,
      request_id: "req-1",
      turn_id: "t1",
      request_kind: "command",
      payload: {},
      tool_use_id: gated.tool_use_id,
      resolution: { state: "pending" },
    };
    const slots = buildTranscriptSlots([
      userMsg(0),
      assistantMsg(1, "Working"),
      gated,
      request,
      assistantMsg(4, "Waiting for approval"),
      turnEnd(5),
    ]);

    expect(slots.some((slot) => slot.messageId === gated.id)).toBe(true);
    expect(slots.some((slot) => slot.body.kind === "turn_fold")).toBe(true);
  });
});

describe("buildTranscriptSlots — subagent runs share the work log", () => {
  function subagentRun(seq: number): ChatViewItem {
    return {
      kind: "subagent_run",
      id: `run-${seq}`,
      seq,
      turn_id: "t1",
      subagents: [
        {
          id: "a",
          status: "running",
          items: [],
          toneIndex: 0,
        },
      ],
    };
  }

  it("renders a lone subagent_run as a one-entry work log", () => {
    const slots = buildTranscriptSlots([subagentRun(0)]);
    expect(slots).toHaveLength(1);
    expect(slots[0].body.kind).toBe("activity");
    expect(slots[0].messageId).toBe("run:run-0");
    // Assistant-side, but never a scroll anchor (not a user turn).
    expect(slots[0].side).toBe("assistant");
    expect(slots[0].scrollAnchor).toBe(false);
  });

  it("keeps tool bursts on either side of a subagent run on one line", () => {
    const slots = buildTranscriptSlots([
      tool(0),
      tool(1),
      subagentRun(2),
      tool(3),
      tool(4),
    ]);
    expect(slots).toHaveLength(1);
    expect(slots[0].body.kind).toBe("activity");
    if (slots[0].body.kind === "activity") {
      expect(slots[0].body.items.map((entry) => entry.id)).toEqual([
        "tc-0",
        "tc-1",
        "run-2",
        "tc-3",
        "tc-4",
      ]);
    }
  });

  it("marks the line working while a subagent run is the live tail", () => {
    const slots = buildTranscriptSlots(
      [userMsg(0), tool(1), subagentRun(2)],
      true,
    );
    const line = slots.find((slot) => slot.body.kind === "activity");
    expect(line?.body.kind === "activity" && line.body.working).toBe(true);
  });

  it("merges runs across invisible turn-ended markers", () => {
    const ended: ChatViewItem = {
      kind: "turn_ended",
      id: "ended",
      seq: 1,
      turn_id: "t1",
      status: { kind: "success" },
    };
    const first = subagentRun(0);
    const second = subagentRun(2);
    const slots = buildTranscriptSlots([first, ended, second]);
    expect(slots).toHaveLength(1);
    expect(slots[0].body.kind).toBe("activity");
    if (slots[0].body.kind === "activity") {
      expect(slots[0].body.items).toEqual([first, second]);
    }
  });

  it("splits the line when visible prose lands between runs", () => {
    const slots = buildTranscriptSlots([
      subagentRun(0),
      assistantMsg(1, "First pass is in."),
      subagentRun(2),
    ]);
    expect(slots.map((slot) => slot.body.kind)).toEqual([
      "activity",
      "item",
      "activity",
    ]);
  });
});

describe("reuseTranscriptSlots — per-token slot-object reuse", () => {
  it("reuses the subagent slot while its visible roots stay the same", () => {
    const run: SubagentRunItem = {
      kind: "subagent_run",
      id: "run",
      seq: 0,
      turn_id: "t1",
      subagents: [
        { id: "parent", status: "running", items: [], toneIndex: 0 },
        { id: "nested", parentSubagentId: "parent", status: "running", items: [], toneIndex: 1 },
        { id: "orphan", parentSubagentId: "later-parent", status: "running", items: [], toneIndex: 2 },
      ],
    };
    const previous = buildTranscriptSlots([run, assistantMsg(1, "First")], true);
    const next = buildTranscriptSlots([run, assistantMsg(1, "Next")], true);
    expect(reuseTranscriptSlots(previous, next)[0]).toBe(previous[0]);
    expect(previous[0].body).toMatchObject({
      kind: "activity",
      items: [{ subagents: [{ id: "parent" }, { id: "orphan" }] }],
    });

    const laterParent: SubagentRunItem = {
      ...run,
      id: "later",
      seq: 2,
      subagents: [{ id: "later-parent", status: "running", items: [], toneIndex: 3 }],
    };
    const withParent = buildTranscriptSlots([run, assistantMsg(1, "Next"), laterParent], true);
    expect(reuseTranscriptSlots(previous, withParent)[0].body).toMatchObject({
      kind: "activity",
      items: [{ subagents: [{ id: "parent" }] }],
    });
  });

  it("refreshes an unchanged answer when a newer answer makes it commentary", () => {
    const answer = assistantMsg(0, "First answer");
    const prev = buildTranscriptSlots([answer]);
    const next = buildTranscriptSlots([answer, assistantMsg(1, "Final answer")]);
    const reused = reuseTranscriptSlots(prev, next);

    expect(prev[0].body).toMatchObject({ item: answer, commentary: false });
    expect(reused[0]).toBe(next[0]);
    expect(reused[0]).not.toBe(prev[0]);
    expect(reused[0].body).toMatchObject({ item: answer, commentary: true });
  });

  it("refreshes an unchanged tool when its turn stops being live", () => {
    const call = tool(0, { approval_request_id: "request-1", status: "running" });
    const prev = buildTranscriptSlots([call], true);
    const next = buildTranscriptSlots([call], false);
    const reused = reuseTranscriptSlots(prev, next);

    expect(prev[0].body).toMatchObject({ item: call, turnLive: true });
    expect(reused[0]).toBe(next[0]);
    expect(reused[0]).not.toBe(prev[0]);
    expect(reused[0].body).not.toHaveProperty("turnLive");
  });

  it("(a) reuses every slot object except the changed one on a token delta", () => {
    const a0 = assistantMsg(0, "a");
    const a1 = assistantMsg(1, "b");
    const a2 = assistantMsg(2, "c");
    const prev = buildTranscriptSlots([a0, a1, a2]);
    // Reducer `replaceItem` for a streaming delta: the tail item is a NEW
    // object (same id), the rest keep their references.
    const a2next = assistantMsg(2, "c plus-token");
    const next = buildTranscriptSlots([a0, a1, a2next]);

    const reused = reuseTranscriptSlots(prev, next);
    expect(reused).not.toBe(prev); // an element changed → new array
    expect(reused[0]).toBe(prev[0]);
    expect(reused[1]).toBe(prev[1]);
    // The mutated row is the fresh slot, not the stale prev one.
    expect(reused[2]).toBe(next[2]);
    expect(reused[2]).not.toBe(prev[2]);
  });

  it("(b) returns the prev ARRAY identity when nothing changed", () => {
    const items = [assistantMsg(0, "a"), assistantMsg(1, "b"), assistantMsg(2, "c")];
    const prev = buildTranscriptSlots(items);
    // A rebuild off the SAME item references — fresh slot objects, equivalent.
    const next = buildTranscriptSlots(items);
    const reused = reuseTranscriptSlots(prev, next);
    expect(reused).toBe(prev);
  });

  it("(c) rebuilds only the grown tail activity run, reusing earlier slots", () => {
    const t0 = tool(0);
    const t1 = tool(1);
    const am = assistantMsg(2);
    const t3 = tool(3);
    const t4 = tool(4);
    const t5 = tool(5);
    // Two activity runs split by a prose row: [activity, item, activity].
    const prev = buildTranscriptSlots([t0, t1, am, t3, t4]);
    // A new step lands on the TAIL run only.
    const next = buildTranscriptSlots([t0, t1, am, t3, t4, t5]);

    const reused = reuseTranscriptSlots(prev, next);
    expect(reused).not.toBe(prev);
    expect(reused[0]).toBe(prev[0]); // leading run unchanged
    expect(reused[1]).toBe(prev[1]); // prose row unchanged
    expect(reused[2]).toBe(next[2]); // grown run is the fresh slot
    expect(reused[2]).not.toBe(prev[2]);
    if (reused[2].body.kind === "activity") {
      expect(reused[2].body.items).toHaveLength(3);
    }
  });

  it("(d) matches by key (not index), so a removal doesn't leak the wrong reuse", () => {
    const a0 = assistantMsg(0, "a");
    const a1 = assistantMsg(1, "b");
    const a2 = assistantMsg(2, "c");
    const prev = buildTranscriptSlots([a0, a1, a2]);
    // Drop the middle row: am-2 shifts from index 2 to index 1.
    const next = buildTranscriptSlots([a0, a2]);

    const reused = reuseTranscriptSlots(prev, next);
    expect(reused).toHaveLength(2);
    expect(reused[0]).toBe(prev[0]);
    // am-2 is reused by KEY from prev[2], even though it now sits at index 1.
    expect(reused[1]).toBe(prev[2]);
    expect(reused[1].messageId).toBe("am-2");
  });
});

describe("buildTranscriptSlots — turn boundaries", () => {
  it("marks user rows as scroll anchors on the user side", () => {
    const slots = buildTranscriptSlots([userMsg(0)]);
    expect(slots[0].side).toBe("user");
    expect(slots[0].scrollAnchor).toBe(true);
    expect(slots[0].turnStart).toBe(true);
    expect(slots[0].showAvatar).toBe(false);
  });

  it("keeps assistant rows on a clean, avatar-free reading rail", () => {
    const slots = buildTranscriptSlots([
      userMsg(0),
      assistantMsg(1),
      assistantMsg(2),
      tool(3, { tool_name: "Bash", input: { command: "npm test" } }),
    ]);
    const [u, a1, a2, t3] = slots;
    expect(u.showAvatar).toBe(false);
    expect(a1.showAvatar).toBe(false);
    expect(a1.turnStart).toBe(true);
    expect(a2.showAvatar).toBe(false);
    expect(a2.turnStart).toBe(false);
    expect(t3.showAvatar).toBe(false);
    expect(t3.scrollAnchor).toBe(false);
  });

  it("starts a fresh assistant turn rhythm after a user interjection", () => {
    const slots = buildTranscriptSlots([
      assistantMsg(0),
      userMsg(1),
      assistantMsg(2),
    ]);
    expect(slots[0].showAvatar).toBe(false);
    expect(slots[2].showAvatar).toBe(false);
    expect(slots[2].turnStart).toBe(true);
  });
});

describe("buildTranscriptSlots — live turn header", () => {
  it("heads a running turn with a Working header right under the prompt", () => {
    const slots = buildTranscriptSlots(
      [userMsg(0, "fix it", 1_000), tool(1, { status: "running" })],
      true,
    );
    expect(slots.map((slot) => slot.body.kind)).toEqual(["item", "turn_fold", "activity"]);
    const header = slots[1].body;
    expect(header).toMatchObject({ label: "Working", liveSince: 1_000, hiddenCount: 0 });
  });

  it("swaps to the settled Worked-for fold in the same place when the turn ends", () => {
    const slots = buildTranscriptSlots(
      [userMsg(0, "fix it", 1_000), tool(1), assistantMsg(2, "done"), turnEnd(3, 65_000)],
      true,
    );
    const header = slots[1].body;
    expect(header.kind).toBe("turn_fold");
    if (header.kind === "turn_fold") {
      expect(header.label).toBe("Worked for 1m 4s");
      expect(header.liveSince).toBeUndefined();
    }
  });

  it("keeps a plain duration row in place for a text-only answer", () => {
    const live = buildTranscriptSlots(
      [userMsg(0, "hi", 1_000), { ...assistantMsg(1, "hello"), streaming: true } as ChatViewItem],
      true,
    );
    const settled = buildTranscriptSlots(
      [userMsg(0, "hi", 1_000), assistantMsg(1, "hello"), turnEnd(2, 4_000)],
      false,
    );
    expect(live.map((slot) => slot.body.kind)).toEqual(["item", "turn_fold", "item"]);
    expect(settled.map((slot) => slot.body.kind)).toEqual(["item", "turn_fold", "item"]);
    expect(settled[1].body).toMatchObject({ label: "Worked for 3s", hiddenCount: 0 });
  });

  it("keeps the header under the prompt when a visible card precedes the work", () => {
    const delegate = tool(1, {
      tool_name: "mcp__codemux__delegate_task",
      input: { provider: "codex", title: "Task", task: "A complete, self-contained brief." },
      result_content: [{ type: "text", text: JSON.stringify({ started: { provider: "codex", thread: "c1" } }) }],
    });
    const work = [tool(2), tool(3)];
    const live = buildTranscriptSlots([userMsg(0, "go", 1_000), delegate, ...work], true);
    const settled = buildTranscriptSlots(
      [userMsg(0, "go", 1_000), delegate, ...work, assistantMsg(4, "done"), turnEnd(5, 9_000)],
      false,
    );
    expect(live[1].body.kind).toBe("turn_fold");
    expect(settled[1].body).toMatchObject({ kind: "turn_fold", label: "Worked for 8s" });
    // The delegation card stays visible below the header.
    expect(settled[2].body.kind).toBe("delegation");
    expect(settled[1].body.kind === "turn_fold" && settled[1].body.hiddenCount).toBeGreaterThan(0);
  });

  it("shows no live header while nothing streams", () => {
    const slots = buildTranscriptSlots([userMsg(0, "fix it", 1_000), tool(1)], false);
    expect(slots.some((slot) => slot.body.kind === "turn_fold")).toBe(false);
  });
});

describe("buildTranscriptSlots — interim turn ends (provider yielded on background work)", () => {
  const interimEnd = (seq: number, completedAt: number): ChatViewItem => ({
    ...(turnEnd(seq, completedAt) as Extract<ChatViewItem, { kind: "turn_ended" }>),
    interim: true,
  });

  it("keeps the turn live across an interim boundary: no settled fold, tail work stays working", () => {
    const slots = buildTranscriptSlots(
      [
        userMsg(0, "fix it", 1_000),
        tool(1, { tool_name: "Bash" }),
        assistantMsg(2, "Waiting on the report — still in flight."),
        interimEnd(3, 405_000),
        reasoning(4),
        tool(5, { tool_name: "Bash", status: "running" }),
      ],
      true,
    );
    expect(slots.map((slot) => slot.body.kind)).toEqual([
      "item",
      "turn_fold",
      "activity",
      "item",
      "activity",
    ]);
    // The only header is the live one, still ticking from the prompt.
    const header = slots[1].body;
    expect(header.kind === "turn_fold" && header.liveSince).toBe(1_000);
    const tail = slots[4].body;
    if (tail.kind === "activity") expect(tail.working).toBe(true);
  });

  it("folds once at the final boundary with the honest prompt-to-settle duration", () => {
    const slots = buildTranscriptSlots([
      userMsg(0, "fix it", 1_000),
      tool(1),
      assistantMsg(2, "Waiting on the report — still in flight."),
      interimEnd(3, 405_000),
      reasoning(4),
      tool(5, { tool_name: "Bash" }),
      assistantMsg(6, "Verified end to end."),
      turnEnd(7, 724_000),
    ]);
    const folds = slots.filter((slot) => slot.body.kind === "turn_fold");
    expect(folds).toHaveLength(1);
    const fold = folds[0].body;
    if (fold.kind === "turn_fold") {
      expect(fold.label).toBe("Worked for 12m 3s");
      // Work on both sides of the interim marker folds together (the
      // interim marker itself is invisible and never counted).
      expect(fold.hiddenCount).toBe(4);
    }
    const last = slots[slots.length - 1].body;
    if (last.kind === "item" && last.item.kind === "assistant_message") {
      expect(last.item.text).toBe("Verified end to end.");
    }
  });
});
