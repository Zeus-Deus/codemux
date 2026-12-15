import { afterEach, describe, expect, test } from "bun:test";

import type { ApprovalDecision } from "../src/permissions.ts";
import type { ClaudeSession, EventEmitter } from "../src/session.ts";
import {
  _peekSessionsForTests,
  _resetSessionsForTests,
  buildMethods,
  InvalidParamsError,
} from "../src/methods/index.ts";

const emit: EventEmitter = { notification() {} };

function makeFakeSession(): {
  session: ClaudeSession;
  recordedDecisions: Array<{ requestId: string; decision: ApprovalDecision }>;
} {
  const recordedDecisions: Array<{
    requestId: string;
    decision: ApprovalDecision;
  }> = [];
  const session = {
    async respondToRequest(requestId: string, decision: ApprovalDecision) {
      recordedDecisions.push({ requestId, decision });
    },
  } as unknown as ClaudeSession;
  return { session, recordedDecisions };
}

async function respond(decision: unknown) {
  const { session, recordedDecisions } = makeFakeSession();
  _peekSessionsForTests().set("thr-1", session);
  await buildMethods(emit)["respond-to-request"]!({ threadId: "thr-1", requestId: "req-1", decision });
  expect(recordedDecisions).toHaveLength(1);
  expect(recordedDecisions[0]!.requestId).toBe("req-1");
  return recordedDecisions[0]!.decision;
}

afterEach(() => {
  _resetSessionsForTests();
});

describe("respond-to-request handler — updatedPermissions forwarding", () => {
  test("copies updatedPermissions verbatim onto the ApprovalDecision", async () => {
    const ruleArray = [
      {
        type: "addRules",
        rules: [{ toolName: "Bash" }],
        behavior: "allow",
        destination: "localSettings",
      },
    ];

    const decision = await respond({
      behavior: "allow",
      updatedInput: { command: "ls" },
      updatedPermissions: ruleArray,
    });

    expect(decision.behavior).toBe("allow");
    if (decision.behavior === "allow") {
      expect(decision.updatedPermissions).toEqual(ruleArray);
      expect(decision.updatedInput).toEqual({ command: "ls" });
    }
  });

  test("omits updatedPermissions when the param is absent (one-shot allow)", async () => {
    const recorded = await respond({ behavior: "allow", updatedInput: { command: "ls" } });
    if (recorded.behavior === "allow") {
      expect("updatedPermissions" in recorded).toBe(false);
    } else {
      throw new Error("expected allow");
    }
  });

  test("preserves an empty updatedPermissions array (legacy AllowForSession)", async () => {
    const recorded = await respond({
      behavior: "allow",
      updatedInput: undefined,
      updatedPermissions: [],
    });
    if (recorded.behavior === "allow") {
      expect(recorded.updatedPermissions).toEqual([]);
    } else {
      throw new Error("expected allow");
    }
  });

  test("rejects an unknown thread id with a clear error (does not silently drop the decision)", async () => {
    const handler = buildMethods(emit)["respond-to-request"]!;
    await expect(
      handler({
        threadId: "thr-missing",
        requestId: "req-1",
        decision: { behavior: "allow", updatedInput: undefined },
      }),
    ).rejects.toThrow(/thr-missing/);
  });

  test("rejects unknown decision.behavior with InvalidParamsError", async () => {
    const { session } = makeFakeSession();
    _peekSessionsForTests().set("thr-1", session);

    const handler = buildMethods(emit)["respond-to-request"]!;
    await expect(
      handler({
        threadId: "thr-1",
        requestId: "req-1",
        decision: { behavior: "maybe" },
      }),
    ).rejects.toThrow(InvalidParamsError);
  });

  test("deny decision passes message + interrupt through (regression guard against the allow branch leaking)", async () => {
    const recorded = await respond({
      behavior: "deny",
      message: "no thanks",
      interrupt: true,
    });
    expect(recorded.behavior).toBe("deny");
    if (recorded.behavior === "deny") {
      expect(recorded.message).toBe("no thanks");
      expect(recorded.interrupt).toBe(true);
      expect("updatedPermissions" in recorded).toBe(false);
      expect("updatedInput" in recorded).toBe(false);
    }
  });
});
