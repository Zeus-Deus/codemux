import { describe, it, expect } from "vitest";

import type { ReasoningItem, ToolCallItem } from "@/lib/agent-chat/types";

import {
  editCounts,
  formatActivityDuration,
  stepDurationMs,
  stepElapsedLabel,
  stepMeta,
  toStepView,
  traceStepDescription,
  traceStepTitle,
} from "./activity-steps";

function tool(name: string, overrides: Partial<ToolCallItem> = {}): ToolCallItem {
  return {
    kind: "tool_call",
    id: `tc-${Math.random()}`,
    seq: 0,
    tool_use_id: "tu",
    tool_name: name,
    input: {},
    status: "done",
    result_content: null,
    approval_request_id: null,
    ...overrides,
  };
}

function think(overrides: Partial<ReasoningItem> = {}): ReasoningItem {
  return {
    kind: "reasoning",
    id: `re-${Math.random()}`,
    seq: 0,
    turn_id: "t1",
    text: "hmm",
    streaming: false,
    ...overrides,
  };
}

describe("formatActivityDuration", () => {
  it("formats seconds and minutes", () => {
    expect(formatActivityDuration(72_000)).toBe("1m 12s");
    expect(formatActivityDuration(8_000)).toBe("8s");
  });
});

describe("stepMeta / toStepView", () => {
  it("shows +added −removed for an edit", () => {
    const edit = tool("Edit", {
      input: { file_path: "/a", old_string: "one\ntwo", new_string: "one\ntwo\nthree" },
    });
    expect(stepMeta(edit)).toBe("+1 −0");
  });
  it("computes an edit's counts once per tool call object", () => {
    const edit = tool("Edit", {
      input: { file_path: "/a", old_string: "one", new_string: "two" },
    });
    const counts = editCounts(edit);
    expect(counts).toEqual({ added: 1, removed: 1 });
    expect(editCounts(edit)).toBe(counts);
    expect(editCounts({ ...edit })).not.toBe(counts);
  });
  it("labels a running step and an errored step", () => {
    expect(stepMeta(tool("Bash", { status: "running" }))).toBe("running");
    expect(stepMeta(tool("Bash", { status: "error" }))).toBe("failed");
  });
  it("maps tool + reasoning to a short verb", () => {
    expect(toStepView(tool("Bash", { input: { command: "ls" } })).verb).toBe("run");
    expect(toStepView(think({ text: "first line\nsecond" })).verb).toBe("think");
    expect(toStepView(think({ text: "first line\nsecond" })).summary).toBe("first line");
  });
  it("appends how long a settled step took, from one second up", () => {
    const timed = (completed_at: number) =>
      tool("Bash", { started_at: 1_000, completed_at });
    expect(toStepView(timed(4_200)).meta).toBe("ok · 3s");
    expect(toStepView(tool("Bash", { status: "error", started_at: 0, completed_at: 75_000 })).meta)
      .toBe("failed · 1m 15s");
    // Hydrated rows replay at one instant; a sub-second span is noise.
    expect(toStepView(timed(1_400)).meta).toBe("ok");
    expect(toStepView(think({ duration_ms: 2_000 })).meta).toBe("2s");
    expect(stepDurationMs(tool("Bash", { status: "running", started_at: 0 }))).toBeNull();
  });
  it("leaves the live elapsed label empty for the first second", () => {
    expect(stepElapsedLabel(10_000, 10_400)).toBe("");
    expect(stepElapsedLabel(10_000, 72_000)).toBe("1m 2s");
  });
});

describe("traceStepTitle / traceStepDescription", () => {
  it("puts the verb in the step's tense", () => {
    const cmd = { input: { command: "cargo test" } };
    expect(traceStepTitle(tool("Bash", { ...cmd, status: "running" })).verb).toBe("Running");
    expect(traceStepTitle(tool("Bash", cmd)).verb).toBe("Ran");
    expect(traceStepTitle(tool("Bash", { ...cmd, status: "error" })).verb).toBe("Failed to run");
    expect(traceStepTitle(tool("Bash", cmd)).target).toBe("cargo test");
  });
  it("never claims an unconfirmed call finished or failed", () => {
    const write = tool("Write", { status: "unconfirmed", input: { file_path: "/a" } });
    expect(traceStepTitle(write).verb).toBe("Started writing");
    expect(traceStepTitle(tool("memory", { status: "unconfirmed" })).verb).toBe("Started calling memory");
  });
  it("names unknown tools and keeps a thought's first line as its title", () => {
    expect(traceStepTitle(tool("mcp__linear__get_issue")).verb).toBe("Called mcp__linear__get_issue");
    expect(traceStepTitle(tool("mcp__x", { status: "running" })).verb).toBe("Calling mcp__x");
    expect(traceStepTitle(think({ text: "first line\nsecond" }))).toEqual({
      verb: "",
      target: "first line",
      argument: null,
    });
  });
  it("drops status words the tense already says, keeping figures and time", () => {
    expect(traceStepDescription(tool("Bash", { started_at: 1_000, completed_at: 4_200 }))).toBe("3s");
    expect(traceStepDescription(tool("Bash", { status: "error" }))).toBe("");
    expect(traceStepDescription(tool("Read"))).toBe("");
    const edit = tool("Edit", {
      input: { file_path: "/a", old_string: "one", new_string: "one\ntwo" },
    });
    expect(traceStepDescription(edit)).toBe("+1 −0");
    expect(traceStepDescription(tool("memory", { status: "unconfirmed" }))).toBe("outcome unconfirmed");
    // A call left hanging in a settled transcript still says so.
    expect(traceStepDescription(tool("Bash", { status: "running" }))).toBe("running");
  });
});

describe("Codex native items", () => {
  const command = tool("commandExecution", {
    input: { type: "commandExecution", id: "exec-1", command: "/usr/bin/bash -lc 'cargo check'" },
    result_content: "Finished",
  });
  const fileChange = tool("fileChange", {
    input: {
      type: "fileChange",
      id: "call-1",
      changes: [
        { path: "/repo/a.ts", kind: { type: "update" }, diff: "@@ -1,1 +1,2 @@\n-a\n+b\n+c\n" },
        { path: "/repo/b.ts", kind: { type: "add" }, diff: "x\n" },
      ],
    },
  });
  const dynamic = tool("dynamicToolCall", {
    input: {
      type: "dynamicToolCall",
      id: "exec-dyn",
      tool: "codemux_mcp__codemux__browser_navigate",
      arguments: { url: "http://localhost:1420" },
    },
  });

  it("describes a command as a run step", () => {
    expect(toStepView(command)).toMatchObject({ verb: "run", summary: "cargo check", meta: "ok" });
    expect(traceStepTitle(command)).toEqual({ verb: "Ran", target: "cargo check", argument: null });
  });

  it("describes a file change as an edit with summed counts", () => {
    expect(editCounts(fileChange)).toEqual({ added: 3, removed: 1 });
    expect(toStepView(fileChange)).toMatchObject({ verb: "edit", summary: "/repo/a.ts and 1 more file", meta: "+3 −1" });
    expect(traceStepTitle(fileChange).verb).toBe("Edited");
  });

  it("names a dynamic tool call by the tool, with its argument, never the envelope id", () => {
    const title = traceStepTitle(dynamic);
    expect(title.verb).toBe("Called codemux_mcp__codemux__browser_navigate");
    expect(title.target).toBe("http://localhost:1420");
    expect(toStepView(dynamic).summary).not.toContain("exec-dyn");
  });
});
