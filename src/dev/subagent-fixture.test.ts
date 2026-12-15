import { describe, it, expect } from "vitest";

import { replayPayloads } from "@/lib/agent-chat/hydrate";
import {
  countRunningSubagents,
  findSubagentView,
} from "@/lib/agent-chat/subagents";
import type { SubagentRunItem } from "@/lib/agent-chat/types";

import { subagentTurnEnvelopes } from "./mock-fixtures";

describe("subagentTurnEnvelopes seed", () => {
  it("replays into the two-subagent design card with one nested child", () => {
    const payloads = subagentTurnEnvelopes("t-mock", "turn-mock").map((e) =>
      JSON.stringify(e),
    );
    const state = replayPayloads(payloads);

    const card = state.messages.find(
      (m): m is SubagentRunItem => m.kind === "subagent_run",
    );
    expect(card).toBeDefined();
    expect(
      card!.subagents.filter((s) => !s.parentSubagentId).map((s) => s.id),
    ).toEqual(["impl", "verify"]);
    const review = findSubagentView(state.messages, "allowlist-review")!;
    expect(review.parentSubagentId).toBe("impl");
    expect(review.status).toBe("completed");

    const impl = findSubagentView(state.messages, "impl")!;
    expect(impl.status).toBe("completed");
    expect(impl.resultText).toContain("6 files changed");
    expect(impl.toolUseCount).toBe(28);
    expect(impl.durationMs).toBe(161000);
    expect(impl.items.some((i) => i.kind === "tool_call")).toBe(true);

    const verify = findSubagentView(state.messages, "verify")!;
    expect(verify.status).toBe("interrupted");
    expect(verify.statusAssumed).toBe(true);
    expect(
      verify.items.some(
        (i) => i.kind === "tool_call" && i.status === "running",
      ),
    ).toBe(true);

    expect(countRunningSubagents(state.messages)).toBe(0);
  });
});
