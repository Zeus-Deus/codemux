// Tests for `fork-session`: finding the cut in the SDK transcript and
// moving a fork into the project directory of the folder it will run in.

import { afterEach, describe, expect, test } from "bun:test";
import { forkSession, getSessionMessages, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  findCut,
  forkClaudeSession,
  projectDirName,
  rewindClaudeSession,
  syntheticUserMessages,
  type ForkSessionDeps,
} from "../src/fork-session.ts";

const user = (uuid: string, content: unknown): SessionMessage => ({
  type: "user",
  uuid,
  session_id: "s",
  message: { role: "user", content },
  parent_tool_use_id: null,
  parent_agent_id: null,
});
const assistant = (uuid: string): SessionMessage => ({
  type: "assistant",
  uuid,
  session_id: "s",
  message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
  parent_tool_use_id: null,
  parent_agent_id: null,
});

const TRANSCRIPT = [
  user("u1", "fix the parser"),
  assistant("a1"),
  user("t1", [{ type: "tool_result", tool_use_id: "x", content: "done" }]),
  assistant("a1b"),
  user("i1", [{ type: "text", text: "[Request interrupted by user]" }]),
  user("u2", [{ type: "text", text: "=== Attached context ===\n…\n=== End context ===" }, { type: "text", text: "now  add tests" }]),
  assistant("a2"),
  user("u3", "continue"),
  assistant("a3"),
];

describe("findCut", () => {
  const typed = ["fix the parser", "now add tests", "continue"];

  test("keeps everything before the first prompt left out", () => {
    expect(findCut(TRANSCRIPT, { prompts: typed, cutIndex: 1 })).toBe("i1");
    expect(findCut(TRANSCRIPT, { prompts: typed, cutIndex: 2 })).toBe("a2");
  });

  test("lines up from the end when older prompts went to another provider", () => {
    const repeated = [
      user("r1", "one"),
      assistant("ra1"),
      user("r2", "continue"),
      assistant("ra2"),
      user("r3", "continue"),
      assistant("ra3"),
    ];
    // Cutting before the first "continue" must not keep it.
    expect(findCut(repeated, { prompts: ["handed off", "one", "continue", "continue"], cutIndex: 2 })).toBe(
      "ra1",
    );
  });

  test("places a cut after a prompt Codemux expanded from a skill", () => {
    const expanded = [
      user("s1", "fix it"),
      assistant("sa1"),
      user("s2", [{ type: "text", text: "<skill name=review>…</skill>" }, { type: "text", text: "continue" }]),
      assistant("sa2"),
    ];
    expect(findCut(expanded, { prompts: ["fix it", "/review continue"], cutIndex: 1 })).toBe("sa1");
  });

  test("skips compaction summaries the CLI wrote as user messages", () => {
    const compacted = [
      user("c0", "This session is being continued from a previous conversation…"),
      assistant("ca0"),
      user("c1", "now add tests"),
      assistant("ca1"),
      user("c2", "continue"),
      assistant("ca2"),
    ];
    // The chat still lists the prompt the summary replaced.
    const prompts = ["fix the parser", "now add tests", "continue"];
    expect(findCut(compacted, { prompts, cutIndex: 2 }, new Set(["c0"]))).toBe("ca1");
    expect(() => findCut(compacted, { prompts, cutIndex: 2 })).toThrow("fork_point_not_found");
  });

  test("refuses a cut it can't place with certainty", () => {
    // The lists don't line up: a checkable prompt differs.
    expect(() => findCut(TRANSCRIPT, { prompts: ["fix the parser", "something else", "continue"], cutIndex: 2 })).toThrow(
      "fork_point_not_found",
    );
    // Claude holds prompts the chat never sent.
    expect(() => findCut(TRANSCRIPT, { prompts: ["now add tests", "continue"], cutIndex: 1 })).toThrow(
      "fork_point_not_found",
    );
    // The turn predates this Claude session.
    expect(() => findCut(TRANSCRIPT, { prompts: ["old", "fix the parser", "now add tests", "continue"], cutIndex: 0 })).toThrow(
      "fork_point_not_found",
    );
  });
});

describe("syntheticUserMessages", () => {
  test("reads the flags getSessionMessages drops", async () => {
    const config = mkdtempSync(join(tmpdir(), "codemux-fork-flags-"));
    try {
      const dir = join(config, "projects", "-repo");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "s.jsonl"),
        [
          JSON.stringify({ type: "user", uuid: "u1", message: { content: "hi" } }),
          JSON.stringify({ type: "user", uuid: "c1", isCompactSummary: true, message: { content: "summary" } }),
          JSON.stringify({ type: "user", uuid: "m1", isMeta: true, message: { content: "meta" } }),
          '{"type":"user","uuid":"torn","isMeta":tr',
        ].join("\n"),
      );
      expect([...(await syntheticUserMessages(config, "s"))].sort()).toEqual(["c1", "m1"]);
      expect((await syntheticUserMessages(config, "missing")).size).toBe(0);
    } finally {
      rmSync(config, { recursive: true, force: true });
    }
  });
});

describe("projectDirName", () => {
  test("matches the CLI's folder slug", () => {
    expect(projectDirName("/home/user/my.repo")).toBe("-home-user-my-repo");
    const long = `/${"a".repeat(250)}`;
    expect(projectDirName(long).startsWith(`-${"a".repeat(199)}-`)).toBe(true);
    expect(projectDirName(long).length).toBeGreaterThan(200);
  });
});

describe("forkClaudeSession", () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function deps(onFork: (options: unknown) => void): ForkSessionDeps {
    root = mkdtempSync(join(tmpdir(), "codemux-fork-"));
    const config = root;
    return {
      configDir: () => config,
      getSessionMessages: async () => TRANSCRIPT,
      forkSession: async (_id, options) => {
        onFork(options);
        const dir = join(config, "projects", "-src");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "fork-1.jsonl"), "{}\n");
        return { sessionId: "fork-1" };
      },
    };
  }

  test("forks the whole session in place", async () => {
    let options: unknown;
    const d = deps((o) => (options = o));
    const result = await forkClaudeSession({ sessionId: "s", dir: "/src", targetDir: "/src" }, d);
    expect(result).toEqual({ sessionId: "fork-1" });
    expect(options).toEqual({ dir: "/src" });
  });

  test("cuts at an earlier turn and moves the fork to its new folder", async () => {
    let options: unknown;
    const d = deps((o) => (options = o));
    const target = join(root!, "worktree");
    mkdirSync(target);
    await forkClaudeSession(
      { sessionId: "s", dir: "/src", targetDir: target, cut: { prompts: ["fix the parser", "now add tests", "continue"], cutIndex: 2 } },
      d,
    );
    expect(options).toEqual({ dir: "/src", upToMessageId: "a2" });
    // The fork lands under the resolved path, as the code resolves it
    // (on Windows that expands 8.3 short names like RUNNER~1).
    const moved = join(root!, "projects", projectDirName((await realpath(target)).normalize("NFC")));
    expect(readdirSync(moved)).toEqual(["fork-1.jsonl"]);
    expect(readdirSync(join(root!, "projects", "-src"))).toEqual([]);
  });
});

test("rewind uses native prompt UUIDs and the persisted fork supports another cut", async () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-claude-rewind-"));
  const oldConfig = process.env.CLAUDE_CONFIG_DIR;
  const dir = await realpath(root);
  process.env.CLAUDE_CONFIG_DIR = join(dir, "config");
  const project = join(process.env.CLAUDE_CONFIG_DIR, "projects", projectDirName(dir));
  mkdirSync(project, { recursive: true });
  const sessionId = crypto.randomUUID();
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const third = crypto.randomUUID();
  const entries = [
    { uuid: first, type: "user", message: { role: "user", content: "same prompt" } },
    { uuid: crypto.randomUUID(), type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "first reply" }] } },
    { uuid: second, type: "user", message: { role: "user", content: "same prompt" } },
    { uuid: crypto.randomUUID(), type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "second reply" }] } },
    { uuid: third, type: "user", message: { role: "user", content: "same prompt" } },
  ];
  const original = entries.map((entry, index) => JSON.stringify({
    ...entry,
    parentUuid: entries[index - 1]?.uuid ?? null,
    sessionId,
    cwd: dir,
    version: "2.1.341",
    timestamp: new Date().toISOString(),
  })).join("\n") + "\n";
  const path = join(project, `${sessionId}.jsonl`);
  writeFileSync(path, original);
  try {
    const deps: ForkSessionDeps = { forkSession, getSessionMessages, configDir: () => join(dir, "config") };
    const cut = await rewindClaudeSession({ sessionId, dir, promptId: third }, deps);
    if (!cut.sessionId || !cut.promptIds[second]) throw new Error("Missing fork or remapped prompt");
    const kept = await getSessionMessages(cut.sessionId, { dir });
    expect(kept.map((msg) => msg.uuid)).toContain(cut.promptIds[second]);
    expect(kept).toHaveLength(4);
    expect(cut.promptIds[third]).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe(original);
    const earlier = await rewindClaudeSession({
      sessionId: cut.sessionId, dir, promptId: cut.promptIds[second],
    }, deps);
    if (!earlier.sessionId || !cut.promptIds[first]) throw new Error("Missing second fork or original prompt");
    const earliest = earlier.promptIds[cut.promptIds[first]];
    if (!earliest) throw new Error("Missing twice-remapped prompt");
    expect(await getSessionMessages(earlier.sessionId, { dir })).toHaveLength(2);
    expect(await rewindClaudeSession({ sessionId: earlier.sessionId, dir, promptId: earliest }, deps))
      .toEqual({ sessionId: null, promptIds: {} });
    await expect(rewindClaudeSession({ sessionId: cut.sessionId, dir, promptId: third }, deps))
      .rejects.toThrow("fork_point_not_found");
  } finally {
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldConfig;
    rmSync(root, { recursive: true, force: true });
  }
});

test("rewind handles a transcript attachment before the first prompt and discards invalid forks", async () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-claude-rewind-"));
  const project = join(root, "projects", "-repo");
  mkdirSync(project, { recursive: true });
  const dir = "/repo";
  const sessionId = "source";
  const first = user("first", "start");
  const second = user("second", "continue");
  const source = [
    { type: "attachment", uuid: "hook", parentUuid: null },
    { ...first, parentUuid: "hook" },
    { ...second, parentUuid: first.uuid },
  ].map((entry) => JSON.stringify(entry)).join("\n");
  writeFileSync(join(project, "source.jsonl"), source);
  let forkCalls = 0;
  const deps: ForkSessionDeps = {
    configDir: () => root,
    getSessionMessages: async () => [first, second],
    forkSession: async () => {
      forkCalls++;
      writeFileSync(join(project, "forked.jsonl"), "{}\n");
      return { sessionId: "forked" };
    },
  };
  try {
    expect(await rewindClaudeSession({ sessionId, dir, promptId: first.uuid }, deps))
      .toEqual({ sessionId: null, promptIds: {} });
    expect(forkCalls).toBe(0);
    await expect(rewindClaudeSession({ sessionId, dir, promptId: second.uuid }, deps))
      .rejects.toThrow("did not preserve the expected history");
    expect(forkCalls).toBe(1);
    expect(readdirSync(project)).toEqual(["source.jsonl"]);
    expect(readFileSync(join(project, "source.jsonl"), "utf8")).toBe(source);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
