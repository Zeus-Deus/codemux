// Tests for `src/session.ts`. Drive the ClaudeSession against a
// FakeQuery by injecting `setQueryFactoryForTests`.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import type { EventEmitter } from "../src/session.ts";
import {
  ClaudeSession,
  resetInterruptExitTimeoutForTests,
  resetMcpRefreshTimeoutForTests,
  setMcpRefreshTimeoutForTests,
  resetQueryFactoryForTests,
  resolveHostCommand,
  setInterruptExitTimeoutForTests,
  setQueryFactoryForTests,
  type SessionStartInput,
} from "../src/session.ts";
import { callSdk } from "./sdk-mcp-client.ts";
import { setMcpBridgeWriter } from "../src/mcp-bridge.ts";
import { dispatchResponse, _resetUpstreamRpcForTests } from "../src/upstream-rpc.ts";
import { FakeQuery } from "./fake-query.ts";
import { buildMethods, _resetSessionsForTests } from "../src/methods/index.ts";

interface RecordedNotification {
  method: string;
  params: unknown;
}

function recordingEmitter(): {
  emit: EventEmitter;
  events: RecordedNotification[];
} {
  const events: RecordedNotification[] = [];
  const emit: EventEmitter = {
    notification(method, params) {
      events.push({ method, params });
    },
  };
  return { emit, events };
}

function minimalInput(overrides: Partial<SessionStartInput> = {}): SessionStartInput {
  return {
    threadId: "t-1",
    cwd: "/tmp/test-cwd",
    pathToClaudeCodeExecutable: "/usr/bin/claude",
    ...overrides,
  };
}

/** Minimal assistant SDK message carrying a `session_id`, shared by
 *  the interrupt/rebuild tests. */
function mkAssistant(sessionId: string): SDKMessage {
  return {
    type: "assistant",
    message: {
      id: "m1",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-opus",
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    parent_tool_use_id: null,
    uuid: "u-1" as `${string}-${string}-${string}-${string}-${string}`,
    session_id: sessionId,
  } as unknown as SDKMessage;
}

/** An abort-like error matching the SDK's interrupt-abort shape. */
function abortLikeError(): Error {
  const err = new Error("request was aborted");
  err.name = "AbortError";
  return err;
}

/** A `result` message shaped like the SDK's stale-resume failure: an
 *  error subtype whose `errors` array names the missing session. */
function mkStaleResumeResult(sessionId: string): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    errors: [`No conversation found with session ID: ${sessionId}`],
    session_id: "ignored",
  } as unknown as SDKMessage;
}

/** A successful `result` message. */
function mkSuccessResult(): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    result: "done",
    session_id: "s-ok",
  } as unknown as SDKMessage;
}

let fake: FakeQuery;

/** Swap in a factory that keeps every query a session builds, oldest first. */
function recordFakes(): FakeQuery[] {
  const fakes: FakeQuery[] = [];
  setQueryFactoryForTests((args) => {
    const f = new FakeQuery(args);
    fakes.push(f);
    return f;
  });
  return fakes;
}

beforeEach(() => {
  setQueryFactoryForTests((args) => {
    fake = new FakeQuery(args);
    return fake;
  });
  // Keep the interrupt-exit race short so the soft-interrupt (timeout)
  // path doesn't stall the suite.
  setInterruptExitTimeoutForTests(50);
});

afterEach(() => {
  resetQueryFactoryForTests();
  resetInterruptExitTimeoutForTests();
  resetMcpRefreshTimeoutForTests();
});

test("session starts with minimal options and emits session-configured", () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  expect(session.threadId).toBe("t-1");
  expect(events.find((e) => e.method === "session-configured")).toBeDefined();
  expect(fake.capturedOptions?.cwd).toBe("/tmp/test-cwd");
  expect(fake.capturedOptions?.pathToClaudeCodeExecutable).toBe(
    "/usr/bin/claude",
  );
  expect(fake.capturedOptions?.settingSources).toEqual([
    "user",
    "project",
    "local",
  ]);
  expect(fake.capturedOptions?.includePartialMessages).toBe(true);
  expect(fake.capturedOptions?.systemPrompt).toEqual({
    type: "preset",
    preset: "claude_code",
  });
});

test("start-session RPC appends Codemux instructions to Claude Code's prompt", async () => {
  const { emit } = recordingEmitter();
  const methods = buildMethods(emit);
  try {
    await methods["start-session"]!({
      threadId: "append-rpc",
      cwd: "/tmp/fake-checkout",
      pathToClaudeCodeExecutable: "/fake/claude",
      appendSystemPrompt: "## Showing visuals",
    });
    expect(fake.capturedOptions?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: "## Showing visuals",
    });
    await methods["stop-session"]!({ threadId: "append-rpc" });
  } finally {
    _resetSessionsForTests();
  }
});

test("send-turn RPC preserves the host's checkpoint prompt UUID", async () => {
  const { emit } = recordingEmitter();
  const methods = buildMethods(emit);
  const threadId = "checkpoint-prompt";
  const promptId = crypto.randomUUID();
  try {
    await methods["start-session"]!({
      threadId,
      cwd: "/tmp/fake-checkout",
      pathToClaudeCodeExecutable: "/fake/claude",
    });
    await expect(methods["send-turn"]!({ threadId, text: "same prompt", promptId: "invalid" }))
      .rejects.toThrow("promptId must be a UUID");
    await methods["send-turn"]!({ threadId, text: "same prompt", promptId });
    await Bun.sleep(0);
    expect(fake.capturedPrompts.map((prompt) => prompt.uuid)).toEqual([promptId]);
  } finally {
    _resetSessionsForTests();
  }
});

test("authenticated orchestration callbacks are available in supervised and plan modes", async () => {
  const { emit } = recordingEmitter();
  const tool = (prefixedName: string) => ({
    name: prefixedName.split("__").pop()!,
    prefixedName,
    description: null,
    inputSchema: { type: "object" },
    serverId: "codemux-host",
  });
  const session = new ClaudeSession(minimalInput({
    permissionMode: "default",
    mcpTools: [tool("mcp__codemux__suggest_tasks"), tool("mcp__codemux__ask_user_async"), tool("mcp__codemux__delegate_task")],
  }), emit);
  expect(fake.capturedOptions?.allowedTools).toEqual(["mcp__codemux__mcp__codemux__suggest_tasks", "mcp__codemux__mcp__codemux__ask_user_async", "mcp__codemux__mcp__codemux__delegate_task"]);
  await session.close();

  const plain = new ClaudeSession(minimalInput({ permissionMode: "plan", mcpTools: [tool("mcp__codemux__delegate_task"), tool("mcp__codemux__thread_send"), tool("mcp__codemux__thread_respond")] }), emit);
  expect(fake.capturedOptions?.allowedTools).toEqual(["mcp__codemux__mcp__codemux__delegate_task", "mcp__codemux__mcp__codemux__thread_send"]);
  await plain.close();
});

test("managed workflows expose only virtual tools and ignore native settings", async () => {
  // An empty Claude home keeps the developer's own settings.json (an
  // apiKeyHelper, say) out of the exact `settings` assertion below.
  await withClaudeHome({}, async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput({
    managed: true,
    appendSystemPrompt: "## Showing visuals",
    effort: "ultracode",
    settings: { hooks: { PreToolUse: ["unsafe"] }, ultracode: true },
    extraArgs: { tools: "Bash,Agent", "plugin-dir": "/tmp/plugin" },
    permissionMode: "bypassPermissions",
    additionalDirectories: ["/tmp/outside"],
    resume: "old-unscoped-session",
    mcpTools: [{ name: "workflow_submit_result", prefixedName: "workflow_submit_result", description: "submit", inputSchema: { type: "object" }, serverId: "workflow" }],
  }), emit);
  const options = fake.capturedOptions;
  expect(options?.tools).toEqual([]);
  expect(options?.env?.ENABLE_TOOL_SEARCH).toBe("false");
  expect(options?.env?.MCP_CONNECTION_NONBLOCKING).toBe("0");
  expect(options?.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
  expect(options?.settingSources).toEqual([]);
  expect(options?.strictMcpConfig).toBe(true);
  expect(options?.plugins).toEqual([]);
  expect(options?.extraArgs).toEqual({});
  expect(options?.additionalDirectories).toEqual([]);
  expect(options?.resume).toBeUndefined();
  expect(options?.permissionMode).toBe("default");
  expect(options?.settings).toEqual({ disableAllHooks: true, ultracode: false });
  expect(options?.allowedTools).toEqual(["mcp__codemux__workflow_submit_result"]);
  expect(options?.systemPrompt).toBeUndefined();
  expect((await options!.canUseTool!("Bash", { command: "unsafe" }, { signal: new AbortController().signal, requestId: "sdk-request-1", toolUseID: "native" }))?.behavior).toBe("deny");
  expect((await options!.canUseTool!("mcp__codemux__workflow_submit_result", { output: true }, { signal: new AbortController().signal, requestId: "sdk-request-1", toolUseID: "virtual" }))?.behavior).toBe("allow");
  await session.close();
  });
});

/** Point the sidecar at a throwaway Claude home for one test. */
async function withClaudeHome(settings: unknown, run: (home: string) => Promise<void>): Promise<void> {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "claude-home-"));
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    await run(home);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

test("managed workflows carry provider routing from settings.json and nothing else", async () => {
  const { emit } = recordingEmitter();
  const previousHost = process.env.CLAUDE_CODE_HOST_SESSION_ID;
  process.env.CLAUDE_CODE_HOST_SESSION_ID = "launching-session";
  const previousUrl = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = "http://shell-proxy:1";
  try {
    await withClaudeHome({
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317", ANTHROPIC_AUTH_TOKEN: "dummy", ENABLE_TOOL_SEARCH: "true", CLAUDE_CODE_ENTRYPOINT: "routing-test" },
      apiKeyHelper: "print-key",
      outputStyle: "Pirate",
      enabledPlugins: { "x@y": true },
      permissions: { allow: ["Bash(*)"] },
    }, async () => {
      const managed = new ClaudeSession(minimalInput({ managed: true }), emit);
      const options = fake.capturedOptions!;
      expect(options.settingSources).toEqual([]);
      expect(options.plugins).toEqual([]);
      // settings.json routing wins over the inherited shell value, as in the CLI.
      expect(options.env?.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8317");
      expect(options.env?.ANTHROPIC_AUTH_TOKEN).toBe("dummy");
      expect(options.env?.CLAUDE_CODE_ENTRYPOINT).toBe("routing-test");
      expect(options.env?.CLAUDE_CODE_HOST_SESSION_ID).toBeUndefined();
      // A non-routing env entry cannot loosen the managed MCP setup.
      expect(options.env?.ENABLE_TOOL_SEARCH).toBe("false");
      // Only the helper command reaches `--settings`; the token never does.
      expect(options.settings).toEqual({ disableAllHooks: true, ultracode: false, apiKeyHelper: "print-key" });
      await managed.close();

      // Ordinary chats load user settings themselves.
      const ordinary = new ClaudeSession(minimalInput(), emit);
      expect(fake.capturedOptions?.env?.ANTHROPIC_BASE_URL).toBe("http://shell-proxy:1");
      expect(fake.capturedOptions?.env?.ANTHROPIC_AUTH_TOKEN).toBe(process.env.ANTHROPIC_AUTH_TOKEN);
      await ordinary.close();
    });
  } finally {
    if (previousHost === undefined) delete process.env.CLAUDE_CODE_HOST_SESSION_ID;
    else process.env.CLAUDE_CODE_HOST_SESSION_ID = previousHost;
    if (previousUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previousUrl;
  }
});

test("managed MCP discovery override preserves environment and does not affect ordinary chats", async () => {
  const { emit } = recordingEmitter();
  const oldSearch = process.env.ENABLE_TOOL_SEARCH;
  const oldConnect = process.env.MCP_CONNECTION_NONBLOCKING;
  const oldCloudMcp = process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
  process.env.ENABLE_TOOL_SEARCH = "true";
  process.env.MCP_CONNECTION_NONBLOCKING = "1";
  process.env.ENABLE_CLAUDEAI_MCP_SERVERS = "true";
  try {
    const managed = new ClaudeSession(minimalInput({ managed: true }), emit);
    expect(fake.capturedOptions?.env?.ENABLE_TOOL_SEARCH).toBe("false");
    expect(fake.capturedOptions?.env?.MCP_CONNECTION_NONBLOCKING).toBe("0");
    expect(fake.capturedOptions?.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(fake.capturedOptions?.env?.PATH).toBe(process.env.PATH);
    // Never the Agent SDK's `sdk-ts` (a settings.json override may rename it).
    expect(fake.capturedOptions?.env?.CLAUDE_CODE_ENTRYPOINT).toBeTruthy();
    expect(fake.capturedOptions?.env?.CLAUDE_CODE_ENTRYPOINT).not.toMatch(/^sdk-/);
    expect(fake.capturedOptions?.tools).toEqual([]);
    await managed.close();
    const ordinary = new ClaudeSession(minimalInput(), emit);
    expect(fake.capturedOptions?.env?.CLAUDE_CODE_ENTRYPOINT).toBeTruthy();
    expect(fake.capturedOptions?.env?.CLAUDE_CODE_ENTRYPOINT).not.toMatch(/^sdk-/);
    expect(fake.capturedOptions?.env?.ENABLE_TOOL_SEARCH).toBe("true");
    expect(fake.capturedOptions?.env?.MCP_CONNECTION_NONBLOCKING).toBe("1");
    expect(fake.capturedOptions?.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("true");
    expect(fake.capturedOptions?.tools).toBeUndefined();
    await ordinary.close();
  } finally {
    if (oldSearch === undefined) delete process.env.ENABLE_TOOL_SEARCH;
    else process.env.ENABLE_TOOL_SEARCH = oldSearch;
    if (oldConnect === undefined) delete process.env.MCP_CONNECTION_NONBLOCKING;
    else process.env.MCP_CONNECTION_NONBLOCKING = oldConnect;
    if (oldCloudMcp === undefined) delete process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
    else process.env.ENABLE_CLAUDEAI_MCP_SERVERS = oldCloudMcp;
  }
});

test("start-session RPC forwards the host managed flag to SDK isolation", async () => {
  const { emit } = recordingEmitter();
  const methods = buildMethods(emit);
  try {
    await methods["start-session"]!({
      threadId: "managed-rpc",
      cwd: "/tmp/fake-checkout",
      pathToClaudeCodeExecutable: "/fake/claude",
      managed: true,
      maxBudgetUsd: 0.2,
      maxTurns: 6,
      extraArgs: { tools: "Bash" },
    });
    expect(fake.capturedOptions?.tools).toEqual([]);
    expect(fake.capturedOptions?.settingSources).toEqual([]);
    expect(fake.capturedOptions?.extraArgs).toEqual({});
    expect(fake.capturedOptions?.maxBudgetUsd).toBe(0.2);
    expect(fake.capturedOptions?.maxTurns).toBe(6);
    await methods["stop-session"]!({ threadId: "managed-rpc" });
  } finally {
    _resetSessionsForTests();
  }
});

test("start-session rejects invalid native budget and turn caps", async () => {
  const { emit } = recordingEmitter();
  const methods = buildMethods(emit);
  for (const limits of [
    { maxBudgetUsd: 0 }, { maxBudgetUsd: -1 }, { maxBudgetUsd: "0.2" },
    { maxBudgetUsd: Infinity }, { maxBudgetUsd: NaN },
    { maxTurns: 0 }, { maxTurns: -1 }, { maxTurns: 1.5 }, { maxTurns: 2 ** 32 },
  ]) {
    await expect(methods["start-session"]!({
      threadId: "invalid-budget", cwd: "/tmp/fake-checkout",
      pathToClaudeCodeExecutable: "/fake/claude", ...limits,
    })).rejects.toThrow("must be a finite positive");
  }
});

test("managed start ACK waits for SDK initialization and the captured MCP catalog", async () => {
  let initialize!: () => void;
  const initialized = new Promise<void>(resolve => { initialize = resolve; });
  setQueryFactoryForTests(args => {
    fake = new FakeQuery(args);
    fake.initializationResult = async () => { await initialized; return {}; };
    return fake;
  });
  const { emit } = recordingEmitter();
  const methods = buildMethods(emit);
  try {
    let acknowledged = false;
    const started = methods["start-session"]!({threadId:"ready-test",cwd:"/tmp/fake",pathToClaudeCodeExecutable:"/fake/claude",managed:true,mcpTools:[{name:"workflow_submit_result",prefixedName:"workflow_submit_result",description:"submit",serverId:"workflow",inputSchema:{type:"object"}}]}).then(() => { acknowledged=true; });
    await new Promise(resolve=>setTimeout(resolve,10));
    expect(acknowledged).toBe(false);
    expect(fake.capturedPrompts).toHaveLength(0);
    initialize();
    await started;
    expect(acknowledged).toBe(true);
    await methods["stop-session"]!({threadId:"ready-test"});
  } finally { _resetSessionsForTests(); }
});

test("managed start rejects a connected catalog with missing captured tools", async () => {
  setQueryFactoryForTests(args => {
    fake = new FakeQuery(args);
    fake.mcpServerStatus = async () => [{name:"codemux",status:"connected",tools:[]}];
    return fake;
  });
  const { emit } = recordingEmitter();
  const methods = buildMethods(emit);
  await expect(methods["start-session"]!({threadId:"missing-test",cwd:"/tmp/fake",pathToClaudeCodeExecutable:"/fake/claude",managed:true,mcpTools:[{name:"workflow_wait",prefixedName:"workflow_wait",description:"wait",serverId:"workflow",inputSchema:{type:"object"}}]})).rejects.toThrow("catalog does not match");
  expect(fake.closed).toBe(true);
  expect(fake.capturedPrompts).toHaveLength(0);
});

test("fast mode is scoped to the current session and wins over raw settings", () => {
  const { emit } = recordingEmitter();
  new ClaudeSession(
    minimalInput({
      fastMode: true,
      settings: { fastMode: false, theme: "dark" },
    }),
    emit,
  );
  expect(fake.capturedOptions?.settings).toEqual({
    permissions: {},
    fastMode: true,
    fastModePerSessionOptIn: true,
    theme: "dark",
  });
});

describe("read-only Ask turns", () => {
  const signal = new AbortController().signal;
  const toolOptions = { signal, toolUseID: "ask-test", requestId: "ask-request" };
  const preToolUse = (toolName: string) => {
    const hook = fake.capturedOptions?.hooks?.PreToolUse?.find(({ matcher }) => !matcher)?.hooks[0];
    if (!hook) throw new Error("Missing read-only permission hook");
    return hook({
      hook_event_name: "PreToolUse",
      tool_name: toolName,
      tool_input: {},
      tool_use_id: "ask-test",
      session_id: "session",
      transcript_path: "/fixture",
      cwd: "/fixture",
    }, "ask-test", { signal });
  };

  test("denies writes and shell before approval, including in Full access", async () => {
    const { emit, events } = recordingEmitter();
    const session = new ClaudeSession(minimalInput({ permissionMode: "bypassPermissions" }), emit);
    await session.sendTurn({ text: "Explain the code", readOnly: true });

    for (const name of ["Edit", "MultiEdit", "Write", "NotebookEdit", "Bash", "Agent", "mcp__example__write"]) {
      expect(await preToolUse(name)).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("read-only") },
      });
      expect(await fake.capturedOptions?.canUseTool?.(name, {}, toolOptions)).toMatchObject({
        behavior: "deny",
        message: expect.stringContaining("read-only"),
      });
    }
    for (const name of ["Read", "Grep", "Glob", "WebFetch", "mcp__codemux__mcp__codemux__ask_user_async"]) {
      expect(await preToolUse(name)).toEqual({});
    }
    expect(events.some(({ method }) => method === "request-opened")).toBe(false);

    fake.emit(mkSuccessResult());
    await Bun.sleep(0);
    expect(await preToolUse("Write")).toEqual({});
    expect(fake.setPermissionModeCalls).toEqual([]);
    await session.close();
  });

  test("only the Ask prompt's own result ends the guard", async () => {
    const { emit } = recordingEmitter();
    const session = new ClaudeSession(minimalInput({ permissionMode: "bypassPermissions" }), emit);
    await session.sendTurn({ text: "Explain the code", readOnly: true });
    await Bun.sleep(10);
    const askPrompt = fake.capturedPrompts.at(-1)?.uuid;
    expect(askPrompt).toBeString();

    fake.emit({ ...mkSuccessResult(), user_message_uuids: ["cli-follow-up"] } as unknown as SDKMessage);
    await Bun.sleep(0);
    expect(await preToolUse("Write")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });

    fake.emit({ ...mkSuccessResult(), user_message_uuids: [askPrompt] } as unknown as SDKMessage);
    await Bun.sleep(0);
    expect(await preToolUse("Write")).toEqual({});
    await session.close();
  });

  test("leaves earlier background subagents on their own policy", async () => {
    const { emit } = recordingEmitter();
    const session = new ClaudeSession(minimalInput({ permissionMode: "bypassPermissions" }), emit);
    await session.sendTurn({ text: "Explain the code", readOnly: true });
    const hook = fake.capturedOptions?.hooks?.PreToolUse?.find(({ matcher }) => !matcher)?.hooks[0];
    expect(await hook?.({
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: {},
      tool_use_id: "bg-write",
      session_id: "session",
      transcript_path: "/fixture",
      cwd: "/fixture",
      agent_id: "background-agent",
    }, "bg-write", { signal })).toEqual({});
    expect(await fake.capturedOptions?.canUseTool?.("Write", {}, { ...toolOptions, agentID: "background-agent" }))
      .not.toMatchObject({ message: expect.stringContaining("read-only") });
    await session.close();
  });

  test("checks plugin permissions for earlier background subagents during Ask", async () => {
    const session = new ClaudeSession(minimalInput({ permissionMode: "bypassPermissions" }), recordingEmitter().emit);
    try {
      await session.sendTurn({ text: "Explain the code", readOnly: true });
      Object.assign(fake, { getSettings: async () => ({ effective: { permissions: {} } }) });
      const tool = "mcp__codemux__codemux_call_plugin_tool";
      const hook = fake.capturedOptions!.hooks!.PreToolUse!.find(({ matcher }) => matcher?.includes(tool))!.hooks[0]!;
      const input = {
        hook_event_name: "PreToolUse" as const,
        tool_name: tool,
        tool_input: { name: "fixture__x", arguments: {} },
        tool_use_id: "background-plugin",
        session_id: "session",
        transcript_path: "/fixture",
        cwd: "/fixture",
      };
      expect(await hook(input, input.tool_use_id, { signal })).toEqual({});
      const agent_id = "background-agent";
      expect(await hook({ ...input, agent_id }, input.tool_use_id, { signal })).toMatchObject({
        hookSpecificOutput: { permissionDecision: "allow" },
      });
      // The callback needs the ticket issued by the hook.
      expect(await fake.capturedOptions!.canUseTool!(tool, input.tool_input, {
        ...toolOptions, toolUseID: input.tool_use_id, agentID: agent_id,
      })).toMatchObject({ behavior: "allow" });
    } finally {
      await session.close();
    }
  });

  test("interrupt retires the Ask query and the next ordinary turn keeps Full access", async () => {
    const { emit } = recordingEmitter();
    const session = new ClaudeSession(minimalInput({ permissionMode: "bypassPermissions" }), emit);
    fake.emit(mkAssistant("ask-session"));
    await Bun.sleep(0);
    await session.sendTurn({ text: "Explain the code", readOnly: true });
    await session.interrupt();
    await session.sendTurn({ text: "Make the change" });

    expect(fake.capturedOptions?.permissionMode).toBe("bypassPermissions");
    expect(await preToolUse("Write")).toEqual({});
    await session.close();
  });
});

describe("Claude artifacts at local chat startup", () => {
  const start = () => new ClaudeSession(minimalInput({ paneId: "local" }), recordingEmitter().emit);

  test("accepts turns immediately and releases them in order as soon as artifacts connect", async () => {
    const session = start();
    expect(fake.capturedOptions?.env?.MCP_CONNECTION_NONBLOCKING).toBeUndefined();
    let checks = 0;
    let connected = false;
    fake.mcpServerStatus = async () => {
      checks++;
      return [
        { name: "unrelated", status: "pending" },
        { name: "claude-artifacts", status: connected ? "connected" : "pending" },
      ];
    };
    try {
      await session.sendTurn({ text: "first" });
      await session.steerTurn({ text: "guidance", uuid: "guidance-1" });
      await Bun.sleep(10);
      expect(checks).toBeGreaterThan(0);
      expect(fake.capturedPrompts).toHaveLength(0);
      await session.setPermissionMode("plan");
      expect(fake.setPermissionModeCalls).toEqual(["plan"]);
      connected = true;
      await Bun.sleep(150);
      const count = checks;
      expect(fake.capturedPrompts.map(p => p.message.content)).toEqual(["first", "guidance"]);
      await session.sendTurn({ text: "second" });
      await Bun.sleep(0);
      expect(fake.capturedPrompts[2]?.message.content).toBe("second");
      expect(checks).toBe(count);
    } finally {
      await session.close();
    }
  });

  test("leaves startup alone for missing, failed, disabled or unsupported artifacts", async () => {
    for (const mode of ["missing", "failed", "needs-auth", "disabled", "unsupported"] as const) {
      const session = start();
      fake.mcpServerStatus = async () => {
        if (mode === "unsupported") throw new Error("old CLI");
        if (mode === "missing") return [{ name: "unrelated", status: "pending" }];
        return [{ name: "claude-artifacts", status: mode }];
      };
      await session.sendTurn({ text: mode });
      await Bun.sleep(0);
      expect(fake.capturedPrompts[0]?.message.content).toBe(mode);
      await session.close();
    }
  });

  test("never sends a buffered prompt after Stop or to a rebuilt CLI", async () => {
    const session = start();
    const first = fake;
    const pending = Promise.withResolvers<Awaited<ReturnType<FakeQuery["mcpServerStatus"]>>>();
    first.mcpServerStatus = () => pending.promise;
    try {
      await session.sendTurn({ text: "cancel this" });
      await session.interrupt();
      expect(first.closed).toBe(true);
      await session.sendTurn({ text: "replacement" });
      pending.resolve([{ name: "claude-artifacts", status: "connected" }]);
      await Bun.sleep(0);
      expect(first.capturedPrompts).toHaveLength(0);
      expect(fake.capturedPrompts.map(p => p.message.content)).toEqual(["replacement"]);
    } finally {
      await session.close();
    }
  });

  test("a stalled status RPC falls back and never releases the first prompt twice", async () => {
    const session = start();
    const pending = Promise.withResolvers<Awaited<ReturnType<FakeQuery["mcpServerStatus"]>>>();
    let checks = 0;
    fake.mcpServerStatus = () => { checks++; return pending.promise; };
    try {
      await session.sendTurn({ text: "still answer" });
      await Bun.sleep(10);
      expect(fake.capturedPrompts).toHaveLength(0);
      await Bun.sleep(1300);
      expect(fake.capturedPrompts[0]?.message.content).toBe("still answer");
      pending.resolve([{ name: "claude-artifacts", status: "pending" }]);
      await Bun.sleep(90);
      expect(checks).toBe(1);
      expect(fake.capturedPrompts).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("honors explicit connection settings without sending a status RPC", async () => {
    for (const key of ["MCP_CONNECTION_NONBLOCKING", "CLAUDE_CODE_MCP_STARTUP_WAIT_MS", "MCP_CONNECT_TIMEOUT_MS"]) {
      const original = process.env[key];
      process.env[key] = "1";
      try {
        const session = start();
        let checks = 0;
        fake.mcpServerStatus = async () => { checks++; return []; };
        await session.sendTurn({ text: key });
        await Bun.sleep(0);
        expect(fake.capturedOptions?.env?.[key]).toBe("1");
        expect(fake.capturedPrompts[0]?.message.content).toBe(key);
        expect(checks).toBe(0);
        await session.close();
      } finally {
        if (original === undefined) delete process.env[key];
        else process.env[key] = original;
      }
    }
  });
});

test("unchanged first-turn model does not block on the uninitialized SDK control channel", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput({ model: "configured-model" }), emit);
  fake.setModel = () => new Promise<void>(() => {});
  const accepted = await Promise.race([
    session.sendTurn({ text: "first prompt", modelOverride: "configured-model" }).then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
  ]);
  expect(accepted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(fake.capturedPrompts[0]?.message.content).toBe("first prompt");
  await session.close();
});

test("changed per-turn model still uses the SDK control channel", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput({ model: "configured-model" }), emit);
  await session.sendTurn({ text: "next prompt", modelOverride: "other-model" });
  expect(fake.setModelCalls).toEqual(["other-model"]);
  await session.close();
});

test("per-turn model A to B to A restores the actual live model", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput({ model: "A" }), emit);
  await session.sendTurn({ text: "first", modelOverride: "A" });
  await session.sendTurn({ text: "second", modelOverride: "B" });
  await session.sendTurn({ text: "third", modelOverride: "A" });
  expect(fake.setModelCalls).toEqual(["B", "A"]);
  await session.setModel("B");
  await session.sendTurn({ text: "fourth", modelOverride: "A" });
  expect(fake.setModelCalls).toEqual(["B", "A", "B", "A"]);
  await session.close();
});

test("sendTurn text-only path keeps content as a plain string", async () => {
  // Stage 6 regression: when no images are passed the user-message
  // content stays string-shaped so the SDK's existing string-content
  // fast-path (and any historical SDK assertions tied to it) remain
  // unchanged.
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.sendTurn({ text: "hello" });
  // Allow the fake's background consumer to drain.
  await new Promise((r) => setTimeout(r, 10));
  expect(fake.capturedPrompts.length).toBe(1);
  const enqueued = fake.capturedPrompts[0];
  expect(enqueued?.type).toBe("user");
  // Bun's structural typing on the SDK's discriminated content union
  // keeps the type as `string | ContentBlock[]`. Walk the runtime
  // shape directly.
  expect(typeof (enqueued as { message: { content: unknown } }).message.content)
    .toBe("string");
  await session.close();
});

test("sendTurn with images builds a multi-block content array (image first, text last)", async () => {
  // Locked Stage 6 wire shape: each image lands as
  // `{type:"image", source:{type:"base64", media_type, data}}` and
  // the text block is appended last per Anthropic's "describe these
  // images" guidance.
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.sendTurn({
    text: "what's in this?",
    images: [
      { mediaType: "image/png", dataBase64: "AAA" },
      { mediaType: "image/jpeg", dataBase64: "BBB" },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));
  const enqueued = fake.capturedPrompts[0];
  const content = (enqueued as { message: { content: unknown } }).message
    .content as Array<{
    type: string;
    source?: { type: string; media_type: string; data: string };
    text?: string;
  }>;
  expect(Array.isArray(content)).toBe(true);
  expect(content.length).toBe(3);
  expect(content[0]?.type).toBe("image");
  expect(content[0]?.source?.type).toBe("base64");
  expect(content[0]?.source?.media_type).toBe("image/png");
  expect(content[0]?.source?.data).toBe("AAA");
  expect(content[1]?.type).toBe("image");
  expect(content[1]?.source?.media_type).toBe("image/jpeg");
  // Text comes last — Anthropic's recommended ordering for the
  // "look at these and answer" prompt pattern.
  expect(content[2]?.type).toBe("text");
  expect(content[2]?.text).toBe("what's in this?");
  await session.close();
});

test("sdk-session-id notification fires once, with the SDK message's session_id", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  fake.emit(mkAssistant("sdk-session-abc"));
  fake.emit(mkAssistant("sdk-session-abc"));
  fake.emit(mkAssistant("different-id-should-be-ignored"));
  await new Promise((r) => setTimeout(r, 10));
  const idEvents = events.filter((e) => e.method === "sdk-session-id");
  expect(idEvents.length).toBe(1);
  expect((idEvents[0]?.params as { sessionId: string }).sessionId).toBe(
    "sdk-session-abc",
  );
  await session.close();
});

test("fake query emitting assistant message produces sdk-message opaquely", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  const msg = mkAssistant("s-1");
  fake.emit(msg);
  await new Promise((r) => setTimeout(r, 10));
  const captured = events.find((e) => e.method === "sdk-message");
  expect(captured).toBeDefined();
  expect((captured?.params as { message: unknown })?.message).toEqual(msg);
  await session.close();
});

test("30 different SDKMessage subtype variants are each forwarded", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  // Construct 30 distinct minimally-plausible messages. Field shape
  // is not validated by the sidecar — it just JSON-forwards.
  const variants: SDKMessage[] = [];
  const base = { uuid: "u", session_id: "s" };
  const types = [
    "assistant",
    "user",
    "user-replay",
    "result",
    "system:init",
    "system:status",
    "system:compact_boundary",
    "system:api_retry",
    "system:local_command_output",
    "system:hook_started",
    "system:hook_progress",
    "system:hook_response",
    "system:plugin_install",
    "system:task_started",
    "system:task_updated",
    "system:task_progress",
    "system:task_notification",
    "system:session_state_changed",
    "system:notification",
    "system:files_persisted",
    "system:memory_recall",
    "system:elicitation_complete",
    "system:mirror_error",
    "auth_status",
    "stream_event",
    "tool_progress",
    "tool_use_summary",
    "rate_limit_event",
    "prompt_suggestion",
    "unknown_future_variant",
  ];
  for (const t of types) {
    if (t.startsWith("system:")) {
      const sub = t.slice("system:".length);
      variants.push({ type: "system", subtype: sub, ...base } as unknown as SDKMessage);
    } else {
      variants.push({ type: t, ...base } as unknown as SDKMessage);
    }
  }
  for (const v of variants) fake.emit(v);
  await new Promise((r) => setTimeout(r, 20));
  const sdkMessages = events.filter((e) => e.method === "sdk-message");
  // Forwarded verbatim, so e.g. system.init keeps its subtype.
  expect(sdkMessages.map((e) => (e.params as { message: unknown }).message)).toEqual(variants);
  await session.close();
});

test("interrupt calls query.interrupt and does not hang", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.interrupt();
  expect(fake.interruptCalls).toBe(1);
  await session.close();
});

test("setModel and setPermissionMode reach the live query", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.setModel("claude-opus-4-7");
  // No model means the query's default, sent as no argument.
  await session.setModel(undefined);
  expect(fake.setModelCalls).toEqual(["claude-opus-4-7", undefined]);
  await session.setPermissionMode("plan");
  expect(fake.setPermissionModeCalls).toEqual(["plan"]);
  await session.close();
});

test("close triggers query.close and subsequent sendTurn fails cleanly", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.close();
  expect(fake.closed).toBe(true);
  await expect(session.sendTurn({ text: "late" })).rejects.toThrow(
    /session is closed/,
  );
});

test("session-ended notification fires when query iteration completes", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  fake.endStream();
  // Wait for iteration task to complete.
  await new Promise((r) => setTimeout(r, 20));
  const ended = events.find(
    (e) =>
      e.method === "session-ended" &&
      (e.params as { reason: string }).reason === "iteration-complete",
  );
  expect(ended).toBeDefined();
  await session.close();
});

test("session-error notification fires when query throws non-abort", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  fake.errorStream(new Error("boom"));
  await new Promise((r) => setTimeout(r, 20));
  const errored = events.find((e) => e.method === "session-error");
  expect(errored).toBeDefined();
  await session.close();
});

for (const exit of ["error", "eof"] as const) {
  test(`the next send resumes a lost CLI after ${exit} without retrying its last turn`, async () => {
    const ended = Promise.withResolvers<void>();
    const session = new ClaudeSession(minimalInput({ permissionMode: "default" }), {
      notification(method) {
        if (method === "session-ended" || method === "session-error") ended.resolve();
      },
    });
    const first = fake;
    try {
      await session.sendTurn({ text: "original" });
      first.emit(mkAssistant("saved-id"));
      if (exit === "error") first.errorStream(new Error("CLI exited"));
      else first.endStream();
      await ended.promise;
      expect(fake).toBe(first);
      await session.sendTurn({ text: "continue" });
      expect(fake).not.toBe(first);
      expect(fake.capturedOptions?.resume).toBe("saved-id");
      expect(fake.capturedOptions?.permissionMode).toBe("default");
      await Bun.sleep(0);
      expect(fake.capturedPrompts.map((msg) => msg.message.content)).toEqual(["continue"]);
      expect(first.capturedPrompts.map((msg) => msg.message.content)).toEqual(["original"]);
    } finally {
      await session.close();
    }
  });
}

test("a lost CLI expires its own unanswered tool approval", async () => {
  const opened = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const session = new ClaudeSession(minimalInput({ permissionMode: "default" }), {
    notification(method) {
      if (method === "request-opened") opened.resolve();
      if (method === "session-error") ended.resolve();
    },
  });
  try {
    const ask = fake.capturedOptions?.canUseTool;
    if (!ask) throw new Error("expected permission callback");
    const result = ask("Read", { file_path: "file.txt" }, canUseToolOptions());
    await opened.promise;
    fake.errorStream(new Error("CLI exited"));
    await ended.promise;
    expect(await result).toMatchObject({ behavior: "deny" });
  } finally {
    await session.close();
  }
});

test("session-ended with reason=interrupted when query throws AbortError-like", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  fake.errorStream(abortLikeError());
  await new Promise((r) => setTimeout(r, 20));
  const ended = events.find(
    (e) =>
      e.method === "session-ended" &&
      (e.params as { reason: string }).reason === "interrupted",
  );
  expect(ended).toBeDefined();
  await session.close();
});

test("interrupt on an abort-like exit emits turn-interrupted, not session-ended", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  // The SDK aborts the query when interrupted; model that on the fake.
  fake.interruptError = abortLikeError();
  await session.interrupt();
  expect(events.filter((e) => e.method === "session-ended")).toHaveLength(0);
  const interrupted = events.filter((e) => e.method === "turn-interrupted");
  expect(interrupted).toHaveLength(1);
  expect((interrupted[0]?.params as { threadId: string }).threadId).toBe("t-1");
  await session.close();
});

test("sendTurn after an interrupt rebuilds a resumed query that consumes the turn", async () => {
  const fakes = recordFakes();
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  // Observe an sdk session id on the original query.
  fakes[0]?.emit(mkAssistant("sdk-sess-1"));
  await new Promise((r) => setTimeout(r, 10));
  // Interrupt kills the original query.
  const first = fakes[0] as FakeQuery;
  first.interruptError = abortLikeError();
  await session.interrupt();
  // The next turn transparently rebuilds a resumed query.
  await session.sendTurn({ text: "resumed turn" });
  await new Promise((r) => setTimeout(r, 10));
  expect(fakes.length).toBe(2);
  // The rebuild resumes from the previously observed sdk session id and
  // drops the explicit fresh-session uuid.
  expect(fakes[1]?.capturedOptions?.resume).toBe("sdk-sess-1");
  expect(fakes[1]?.capturedOptions?.sessionId).toBeUndefined();
  // The message lands on the NEW query, not the dead one.
  expect(fakes[1]?.capturedPrompts.length).toBe(1);
  expect(fakes[0]?.capturedPrompts.length).toBe(0);
  await session.close();
});

test("rebuilt query re-emits sdk-session-id when its first message carries a new id", async () => {
  const fakes = recordFakes();
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  fakes[0]?.emit(mkAssistant("sdk-sess-1"));
  await new Promise((r) => setTimeout(r, 10));
  const first = fakes[0] as FakeQuery;
  first.interruptError = abortLikeError();
  await session.interrupt();
  await session.sendTurn({ text: "again" });
  // The resumed session is issued a fresh id.
  fakes[1]?.emit(mkAssistant("sdk-sess-2"));
  await new Promise((r) => setTimeout(r, 10));
  const ids = events
    .filter((e) => e.method === "sdk-session-id")
    .map((e) => (e.params as { sessionId: string }).sessionId);
  expect(ids).toEqual(["sdk-sess-1", "sdk-sess-2"]);
  await session.close();
});

test("setModel/setPermissionMode while the query is dead don't throw and are reflected on rebuild", async () => {
  const fakes = recordFakes();
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  const first = fakes[0] as FakeQuery;
  first.interruptError = abortLikeError();
  await session.interrupt();
  // Query is dead — these record without touching the dead query.
  await session.setModel("claude-opus-4-8");
  await session.setPermissionMode("plan");
  expect(fakes[0]?.setModelCalls).toEqual([]);
  expect(fakes[0]?.setPermissionModeCalls).toEqual([]);
  await session.sendTurn({ text: "go" });
  await new Promise((r) => setTimeout(r, 10));
  expect(fakes[1]?.capturedOptions?.model).toBe("claude-opus-4-8");
  expect(fakes[1]?.capturedOptions?.permissionMode).toBe("plan");
  await session.close();
});

test("interrupt with a soft (non-exiting) iterator resolves without turn-interrupted and stays usable", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  // interruptError stays null — the fake's iterator keeps running, so
  // the interrupt-exit race resolves via the (lowered) timeout.
  await session.interrupt();
  expect(fake.interruptCalls).toBe(1);
  expect(events.some((e) => e.method === "turn-interrupted")).toBe(false);
  // Session is still usable and did NOT rebuild (query still live).
  await session.sendTurn({ text: "still here" });
  await new Promise((r) => setTimeout(r, 10));
  expect(fake.capturedPrompts.length).toBe(1);
  await session.close();
});

test("shared helper keeps pane environment and concurrent MCP callbacks scoped to each query", async () => {
  const { emit } = recordingEmitter();
  const methods = buildMethods(emit);
  const tool = {
    name: "echo", prefixedName: "fixture__echo", serverId: "fixture", description: "echo",
    inputSchema: { type: "object", properties: { threadId: { type: "string" } } },
  };
  const requests: { threadId: string; arguments: { threadId: string } }[] = [];
  setMcpBridgeWriter((line) => {
    const { id, params } = JSON.parse(line);
    requests.push(params);
    dispatchResponse({
      jsonrpc: "2.0", id,
      result: { content: [{ type: "text", text: params.threadId }] },
    });
  });
  const start = async (threadId: string) => {
    const result = await methods["start-session"]!(minimalInput({
      threadId, paneId: `pane-${threadId}`, mcpTools: [tool],
      workspaceName: `name-${threadId}`, agentContext: `context-${threadId}`,
    }));
    expect(result).toMatchObject({ threadId, routedSessions: true });
    const options = fake.capturedOptions;
    expect(options?.env?.CODEMUX_PANE_ID).toBe(`pane-${threadId}`);
    expect(options?.env?.CODEMUX_WORKSPACE_NAME).toBe(`name-${threadId}`);
    expect(options?.env?.CODEMUX_AGENT_CONTEXT).toBe(`context-${threadId}`);
    const server = options?.mcpServers?.codemux;
    if (!server || !("instance" in server)) throw new Error("expected SDK MCP server");
    return server;
  };
  try {
    const first = await start("first");
    const second = await start("second");
    const replies = await Promise.all([
      callSdk(first, tool.prefixedName, { threadId: "second" }),
      callSdk(second, tool.prefixedName, { threadId: "first" }),
    ]);
    expect(replies).toMatchObject([
      { result: { content: [{ text: "first" }] } },
      { result: { content: [{ text: "second" }] } },
    ]);
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(request.threadId).not.toBe(request.arguments.threadId);
  } finally {
    await methods["stop-session"]!({ threadId: "first" });
    await methods["stop-session"]!({ threadId: "second" });
    _resetUpstreamRpcForTests();
    _resetSessionsForTests();
  }
});

test("a shared helper cannot approve or close another chat's pending request", async () => {
  let opened = Promise.withResolvers<unknown>();
  const methods = buildMethods({
    notification(method, params) {
      if (method === "request-opened") opened.resolve(params);
    },
  });
  const ask = async (threadId: string) => {
    await methods["start-session"]!(minimalInput({
      threadId, paneId: `pane-${threadId}`, permissionMode: "default",
    }));
    const canUseTool = fake.capturedOptions?.canUseTool;
    if (!canUseTool) throw new Error("expected permission callback");
    opened = Promise.withResolvers<unknown>();
    const result = canUseTool("Read", { file_path: "file.txt" }, canUseToolOptions());
    const params = await opened.promise;
    if (!params || typeof params !== "object" || !("requestId" in params) || typeof params.requestId !== "string") {
      throw new Error("expected approval request");
    }
    expect(params).toMatchObject({ threadId });
    return { result, requestId: params.requestId };
  };
  const allow = (threadId: string, requestId: string) =>
    methods["respond-to-request"]!({
      threadId, requestId, decision: { behavior: "allow", updatedInput: { file_path: "file.txt" } },
    });
  try {
    const a = await ask("one");
    const b = await ask("two");
    await expect(allow("one", b.requestId)).rejects.toThrow("not found or already resolved");
    await methods["stop-session"]!({ threadId: "one" });
    expect(await a.result).toMatchObject({ behavior: "deny", message: "session closed" });
    await allow("two", b.requestId);
    expect(await b.result).toMatchObject({ behavior: "allow" });
  } finally {
    await methods["stop-session"]!({ threadId: "one" });
    await methods["stop-session"]!({ threadId: "two" });
  }
});

test("closing during a model override rejects the pending turn", async () => {
  const session = new ClaudeSession(minimalInput(), recordingEmitter().emit);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  fake.setModel = () => { started(); return wait; };
  const turn = session.sendTurn({ text: "not delivered", modelOverride: "opus" });
  await ready;
  await session.close();
  release();
  await expect(turn).rejects.toThrow("session is closed");
  expect(fake.capturedPrompts).toHaveLength(0);
});

test("closing one session does not affect another session", async () => {
  const fakes = recordFakes();
  const { emit: e1 } = recordingEmitter();
  const { emit: e2 } = recordingEmitter();
  const s1 = new ClaudeSession(minimalInput({ threadId: "ta" }), e1);
  const s2 = new ClaudeSession(minimalInput({ threadId: "tb" }), e2);
  await s1.close();
  expect(fakes[0]?.closed).toBe(true);
  expect(fakes[1]?.closed).toBe(false);
  await s2.sendTurn({ text: "still alive" });
  await new Promise((r) => setTimeout(r, 10));
  expect(fakes[1]?.capturedPrompts.length).toBe(1);
  await s2.close();
});

test("initializationResult forwards the SDK response opaquely", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  const payload = {
    commands: [{ name: "test", description: "x", argumentHint: "" }],
    agents: [],
    output_style: "default",
    available_output_styles: ["default"],
    models: [],
    account: { email: "a@b.c" },
  };
  fake.initResult = payload;
  const got = await session.initializationResult();
  expect(got).toEqual(payload);
  await session.close();
});

test("AskUserQuestion tool_use does NOT emit a user-input-requested side-channel", async () => {
  // Stage 1 dedup: the canUseTool permission bridge now carries the
  // AskUserQuestion request through `request-opened` with
  // `kind: "user-input"`. Firing an additional side-channel here
  // produced duplicate cards with mismatching request ids.
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  const msg = {
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tu1",
          name: "AskUserQuestion",
          input: { questions: [{ prompt: "color?" }] },
        },
      ],
    },
    parent_tool_use_id: null,
  } as unknown as SDKMessage;
  fake.emit(msg);
  await new Promise((r) => setTimeout(r, 10));
  // The raw sdk-message still fires — the UI derives the tool_call
  // row from it. The side-channel is gone.
  expect(events.some((e) => e.method === "sdk-message")).toBe(true);
  expect(events.some((e) => e.method === "user-input-requested")).toBe(false);
  await session.close();
});

test("ExitPlanMode tool_use emits a plan-proposed side-channel", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  const msg = {
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tu-plan",
          name: "ExitPlanMode",
          input: { plan: "step one" },
        },
      ],
    },
    parent_tool_use_id: null,
  } as unknown as SDKMessage;
  fake.emit(msg);
  await new Promise((r) => setTimeout(r, 10));
  const plan = events.find((e) => e.method === "plan-proposed");
  expect(plan).toBeDefined();
  expect((plan?.params as { plan: string }).plan).toBe("step one");
  await session.close();
});

test("effort option is passed through opaquely even for future values", () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ effort: "xhigh" }),
    emit,
  );
  expect((fake.capturedOptions as { effort?: string })?.effort).toBe("xhigh");
  // A plain xhigh selection adds no workflow setting.
  expect(fake.capturedOptions?.settings).toEqual({ permissions: {} });
  void session;
});

test("ultracode normalizes to xhigh effort plus the ultracode setting, composing with fast mode and caller settings", () => {
  // The CLI rejects `ultracode` as an `--effort` value; it is xhigh
  // effort plus the session-scoped `ultracode` setting.
  const { emit } = recordingEmitter();
  new ClaudeSession(
    minimalInput({
      effort: "ultracode",
      fastMode: true,
      settings: { theme: "dark" },
    }),
    emit,
  );
  expect((fake.capturedOptions as { effort?: string })?.effort).toBe("xhigh");
  expect(fake.capturedOptions?.settings).toEqual({
    permissions: {},
    theme: "dark",
    fastMode: true,
    fastModePerSessionOptIn: true,
    ultracode: true,
  });
});

test("allowDangerouslySkipPermissions only set when permissionMode=bypass", () => {
  const { emit } = recordingEmitter();
  new ClaudeSession(
    minimalInput({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    }),
    emit,
  );
  expect(fake.capturedOptions?.allowDangerouslySkipPermissions).toBe(true);

  const { emit: e2 } = recordingEmitter();
  new ClaudeSession(
    minimalInput({ permissionMode: "default" }),
    e2,
  );
  expect(fake.capturedOptions?.allowDangerouslySkipPermissions).toBeUndefined();
});

// ---------------------------------------------------------------------------
// Stale-resume self-heal
// ---------------------------------------------------------------------------

test("local import resume surfaces a stale session without starting fresh", async () => {
  const fakes: FakeQuery[] = [];
  setQueryFactoryForTests((args) => {
    const fake = new FakeQuery(args);
    fakes.push(fake);
    return fake;
  });
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ resume: "original-session", localImport: true }),
    emit,
  );
  expect(fakes[0]?.capturedOptions?.resume).toBe("original-session");
  fakes[0]?.emit(mkStaleResumeResult("original-session"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(fakes).toHaveLength(1);
  expect(events).toContainEqual({
    method: "session-error",
    params: expect.objectContaining({
      error: expect.objectContaining({
        message: expect.stringContaining("local_import_resume_failed:"),
      }),
    }),
  });
  await session.close();
});

test("stale-resume error result fires resume-fallback and replays the turn on a fresh query", async () => {
  const fakes = recordFakes();
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ resume: "stale-xyz" }),
    emit,
  );
  await session.sendTurn({ text: "hello there" });
  await new Promise((r) => setTimeout(r, 10));
  // The original query reports the resumed session's JSONL is gone.
  fakes[0]?.emit(mkStaleResumeResult("stale-xyz"));
  await new Promise((r) => setTimeout(r, 10));

  // resume-fallback fired, naming the stale id, before any surface.
  const fallback = events.find((e) => e.method === "resume-fallback");
  expect(fallback).toBeDefined();
  expect((fallback?.params as { threadId: string }).threadId).toBe("t-1");
  expect(
    (fallback?.params as { staleSessionId: string | null }).staleSessionId,
  ).toBe("stale-xyz");

  // The error result was NOT forwarded as an sdk-message.
  const forwardedResults = events.filter(
    (e) =>
      e.method === "sdk-message" &&
      (e.params as { message: { type?: string } }).message.type === "result",
  );
  expect(forwardedResults.length).toBe(0);

  // A second query was built WITHOUT any resume / sessionId.
  expect(fakes.length).toBe(2);
  expect(fakes[1]?.capturedOptions?.resume).toBeUndefined();
  expect(fakes[1]?.capturedOptions?.sessionId).toBeUndefined();

  // The user's turn was replayed onto the new query's prompt.
  expect(fakes[1]?.capturedPrompts.length).toBe(1);
  expect(
    (fakes[1]?.capturedPrompts[0] as { message: { content: unknown } }).message
      .content,
  ).toBe("hello there");
  await session.close();
});

test("eager stale-resume error before any turn recovers without a replay", async () => {
  // The CLI validates `--resume` EAGERLY: the stale-session error result
  // can arrive right after session start, before any user turn exists.
  // Recovery must still fire (rebuild fresh, clear resume state) — with
  // nothing to replay — so the user's first send lands on the fresh query.
  const fakes = recordFakes();
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ resume: "stale-xyz" }),
    emit,
  );
  // No sendTurn — the error result arrives straight away.
  fakes[0]?.emit(mkStaleResumeResult("stale-xyz"));
  await new Promise((r) => setTimeout(r, 10));

  // Recovery fired, naming the stale id; the error was suppressed.
  const fallback = events.find((e) => e.method === "resume-fallback");
  expect(fallback).toBeDefined();
  expect(
    (fallback?.params as { staleSessionId: string | null }).staleSessionId,
  ).toBe("stale-xyz");
  expect(
    events.filter(
      (e) =>
        e.method === "sdk-message" &&
        (e.params as { message: { type?: string } }).message.type === "result",
    ).length,
  ).toBe(0);
  // No session teardown was announced — the session survives.
  expect(events.some((e) => e.method === "session-ended")).toBe(false);
  expect(events.some((e) => e.method === "session-error")).toBe(false);

  // A fresh query exists with no resume and an EMPTY prompt (no replay).
  expect(fakes.length).toBe(2);
  expect(fakes[1]?.capturedOptions?.resume).toBeUndefined();
  expect(fakes[1]?.capturedPrompts.length).toBe(0);

  // The user's first send now lands on the fresh query.
  await session.sendTurn({ text: "first message" });
  await new Promise((r) => setTimeout(r, 10));
  expect(fakes[1]?.capturedPrompts.length).toBe(1);
  expect(
    (fakes[1]?.capturedPrompts[0] as { message: { content: unknown } }).message
      .content,
  ).toBe("first message");
  await session.close();
});

test("messages from the rebuilt query forward normally and re-emit sdk-session-id", async () => {
  const fakes = recordFakes();
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ resume: "stale-xyz" }),
    emit,
  );
  await session.sendTurn({ text: "hello" });
  await new Promise((r) => setTimeout(r, 10));
  fakes[0]?.emit(mkStaleResumeResult("stale-xyz"));
  await new Promise((r) => setTimeout(r, 10));
  // The fresh session yields its own id and completes successfully.
  fakes[1]?.emit(mkAssistant("fresh-sess-9"));
  fakes[1]?.emit(mkSuccessResult());
  await new Promise((r) => setTimeout(r, 10));

  const ids = events
    .filter((e) => e.method === "sdk-session-id")
    .map((e) => (e.params as { sessionId: string }).sessionId);
  expect(ids).toEqual(["fresh-sess-9"]);

  const successForwarded = events.some(
    (e) =>
      e.method === "sdk-message" &&
      (e.params as { message: { subtype?: string } }).message.subtype ===
        "success",
  );
  expect(successForwarded).toBe(true);
  await session.close();
});

test("a second stale-resume error after recovery is forwarded (retry cap)", async () => {
  const fakes = recordFakes();
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ resume: "stale-xyz" }),
    emit,
  );
  await session.sendTurn({ text: "hello" });
  await new Promise((r) => setTimeout(r, 10));
  fakes[0]?.emit(mkStaleResumeResult("stale-xyz"));
  await new Promise((r) => setTimeout(r, 10));
  // The rebuilt query ALSO reports a stale resume — no more recovery.
  fakes[1]?.emit(mkStaleResumeResult("stale-again"));
  await new Promise((r) => setTimeout(r, 10));

  // Recovery fired exactly once; no third query built.
  expect(events.filter((e) => e.method === "resume-fallback").length).toBe(1);
  expect(fakes.length).toBe(2);
  // The second stale-resume result was forwarded as a normal sdk-message.
  const forwarded = events.some(
    (e) =>
      e.method === "sdk-message" &&
      (e.params as { message: { type?: string } }).message.type === "result",
  );
  expect(forwarded).toBe(true);
  await session.close();
});

test("an unrelated error_during_execution result is forwarded untouched", async () => {
  const fakes = recordFakes();
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ resume: "stale-xyz" }),
    emit,
  );
  await session.sendTurn({ text: "hello" });
  await new Promise((r) => setTimeout(r, 10));
  const unrelated = {
    type: "result",
    subtype: "error_during_execution",
    errors: ["some other failure"],
    session_id: "s",
  } as unknown as SDKMessage;
  fakes[0]?.emit(unrelated);
  await new Promise((r) => setTimeout(r, 10));

  expect(events.some((e) => e.method === "resume-fallback")).toBe(false);
  expect(fakes.length).toBe(1);
  const forwarded = events.some(
    (e) =>
      e.method === "sdk-message" &&
      (e.params as { message: { subtype?: string } }).message.subtype ===
        "error_during_execution",
  );
  expect(forwarded).toBe(true);
  await session.close();
});

test("stale-resume error thrown from the iterator recovers without session-error", async () => {
  const fakes = recordFakes();
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ resume: "stale-xyz" }),
    emit,
  );
  await session.sendTurn({ text: "hello" });
  await new Promise((r) => setTimeout(r, 10));
  // The failure surfaces as a thrown error rather than a result message.
  fakes[0]?.errorStream(
    new Error("No conversation found with session ID: stale-xyz"),
  );
  await new Promise((r) => setTimeout(r, 10));

  expect(events.some((e) => e.method === "resume-fallback")).toBe(true);
  expect(events.some((e) => e.method === "session-error")).toBe(false);
  expect(fakes.length).toBe(2);
  expect(fakes[1]?.capturedOptions?.resume).toBeUndefined();
  expect(fakes[1]?.capturedPrompts.length).toBe(1);
  await session.close();
});

// ────────────────────────────────────────────────────────────────────
// Bypass-downgrade restore. The CLI can silently boot a
// `bypassPermissions` launch in `default` mode when its consent read
// loses a race with concurrent settings writers, which makes the SDK
// call `canUseTool`. The session's canUseTool context auto-allows and
// fires a single live `setPermissionMode("bypassPermissions")` restore.
// Drive the captured `canUseTool` directly.
// ────────────────────────────────────────────────────────────────────

/** A never-aborting callbackOptions shim for the captured canUseTool. */
function canUseToolOptions() {
  return {
    signal: new AbortController().signal,
    toolUseID: "tu-restore",
  } as unknown as Parameters<
    NonNullable<import("@anthropic-ai/claude-agent-sdk").Options["canUseTool"]>
  >[2];
}

test("intended-bypass downgrade auto-allows and attempts a single live restore", async () => {
  const { emit } = recordingEmitter();
  new ClaudeSession(
    minimalInput({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    }),
    emit,
  );
  const canUseTool = fake.capturedOptions?.canUseTool;
  expect(canUseTool).toBeDefined();

  // Three tool calls arrive while the session still intends bypass.
  const r1 = await canUseTool!("Bash", { command: "ls" }, canUseToolOptions());
  const r2 = await canUseTool!("Edit", { path: "/x" }, canUseToolOptions());
  const r3 = await canUseTool!("Bash", { command: "pwd" }, canUseToolOptions());

  // Every call is auto-allowed with its original input.
  expect(r1?.behavior).toBe("allow");
  expect(r2?.behavior).toBe("allow");
  expect(r3?.behavior).toBe("allow");
  if (r1?.behavior === "allow") expect(r1.updatedInput).toEqual({ command: "ls" });

  // Only the FIRST call fires the live restore; the one-shot guard
  // suppresses the rest.
  expect(fake.setPermissionModeCalls).toEqual(["bypassPermissions"]);
});

test("downgrade restore re-arms after ensureLiveQuery rebuilds the query", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    }),
    emit,
  );
  const firstQuery = fake;
  const canUseTool = firstQuery.capturedOptions?.canUseTool;

  await canUseTool!("Bash", { command: "ls" }, canUseToolOptions());
  await canUseTool!("Bash", { command: "ls" }, canUseToolOptions());
  expect(firstQuery.setPermissionModeCalls).toEqual(["bypassPermissions"]);

  // Emit a session id, interrupt to kill the query, then send a turn
  // to trigger ensureLiveQuery rebuilding a fresh (resumed) query.
  firstQuery.emit(mkAssistant("sess-1"));
  await new Promise((r) => setTimeout(r, 10));
  firstQuery.interruptError = abortLikeError();
  await session.interrupt();
  await session.sendTurn({ text: "again" });
  await new Promise((r) => setTimeout(r, 10));

  // `fake` now points at the rebuilt query. Its canUseTool gets a fresh
  // one-shot restore budget.
  const rebuilt = fake;
  expect(rebuilt).not.toBe(firstQuery);
  const rebuiltCanUseTool = rebuilt.capturedOptions?.canUseTool;
  await rebuiltCanUseTool!("Bash", { command: "ls" }, canUseToolOptions());
  await rebuiltCanUseTool!("Bash", { command: "ls" }, canUseToolOptions());
  expect(rebuilt.setPermissionModeCalls).toEqual(["bypassPermissions"]);

  await session.close();
});

// ---------------------------------------------------------------------------
// Idle compaction
// ---------------------------------------------------------------------------

test("compactIdle pushes /compact onto the live query's prompt", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  expect(session.compactIdle()).toEqual({ started: true });
  await new Promise((r) => setTimeout(r, 10));
  expect(fake.capturedPrompts).toHaveLength(1);
  expect(
    (fake.capturedPrompts[0] as { message: { content: unknown } }).message.content,
  ).toBe("/compact");
  await session.close();
});

test("compactIdle refuses a query an interrupt killed instead of rebuilding it", async () => {
  const fakes = recordFakes();
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  (fakes[0] as FakeQuery).interruptError = abortLikeError();
  await session.interrupt();
  expect(session.compactIdle()).toEqual({ started: false, reason: "query_dead" });
  await new Promise((r) => setTimeout(r, 10));
  expect(fakes).toHaveLength(1);
  expect(fakes[0]?.capturedPrompts).toHaveLength(0);
  await session.close();
});

test("compactIdle refuses a closed session", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.close();
  expect(session.compactIdle()).toEqual({ started: false, reason: "closed" });
});

test("a stale-resume self-heal never replays an idle compaction", async () => {
  const fakes = recordFakes();
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput({ resume: "stale-xyz" }), emit);
  await session.sendTurn({ text: "hello there" });
  fakes[0]?.emit(mkSuccessResult());
  session.compactIdle();
  await new Promise((r) => setTimeout(r, 10));
  fakes[0]?.emit(mkStaleResumeResult("stale-xyz"));
  await new Promise((r) => setTimeout(r, 10));
  expect(fakes).toHaveLength(2);
  expect(fakes[1]?.capturedPrompts).toHaveLength(0);
  await session.close();
});

test("compact-idle RPC routes to the thread's session", async () => {
  _resetSessionsForTests();
  const { emit } = recordingEmitter();
  const methods = buildMethods(emit);
  await methods["start-session"]!(minimalInput());
  expect(await methods["compact-idle"]!({ threadId: "t-1" })).toEqual({ started: true });
  await methods["stop-session"]!({ threadId: "t-1" });
  _resetSessionsForTests();
});


test("MCP replacement waits for result, coalesces changes and preserves session settings", async () => {
  const {emit,events}=recordingEmitter();
  const session=new ClaudeSession(minimalInput({model:"claude-sonnet",permissionMode:"bypassPermissions"}),emit);
  const tool=(name:string)=>({name,prefixedName:name,description:name,inputSchema:{type:"object"},serverId:"fixture"});
  await session.sendTurn({text:"run the long tool"});
  await session.updateMcpTools([tool("first")]);
  await session.updateMcpTools([tool("last")]);
  expect(fake.setMcpServersCalls).toEqual([]);
  fake.emit({type:"result",subtype:"success",session_id:"same-session",uuid:"result-1",result:"LONG-CALL-COMPLETED"} as unknown as SDKMessage);
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(fake.setMcpServersCalls).toEqual([[],["codemux"]]);
  expect(fake.setModelCalls).toEqual([]);
  expect(fake.setPermissionModeCalls).toEqual([]);
  expect(fake.capturedOptions?.model).toBe("claude-sonnet");
  expect(fake.capturedOptions?.permissionMode).toBe("bypassPermissions");
  expect(events.filter(e=>e.method==="sdk-message")).toHaveLength(1);
  expect(fake.capturedPrompts.map(x=>x.message.content)).toEqual(["run the long tool"]);
  await session.close();
});


test("MCP review: pending steer owns the next CLI turn until its result", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.sendTurn({ text: "first" });
  await session.steerTurn({ text: "late guidance", uuid: "late-steer" });
  await session.updateMcpTools([{ name: "new", prefixedName: "fixture__new", description: "new", inputSchema: { type: "object" }, serverId: "fixture" }]);
  await new Promise(resolve => setTimeout(resolve, 0));
  fake.emit(mkSuccessResult());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(events.filter(event => event.method === "sdk-message")).toHaveLength(1);
  expect(fake.setMcpServersCalls).toEqual([]);
  fake.emit({ ...mkSuccessResult(), parent_tool_use_id: "subagent", user_message_uuids: ["late-steer"] } as unknown as SDKMessage);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fake.setMcpServersCalls).toEqual([]);
  fake.emit({ ...mkSuccessResult(), user_message_uuids: ["late-steer"] } as unknown as SDKMessage);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fake.setMcpServersCalls).toEqual([[], ["codemux"]]);
  await session.close();
});

test("MCP review: control refresh cannot hold the result notification", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.sendTurn({ text: "first" });
  await session.updateMcpTools([]);
  let release!: () => void;
  fake.setMcpServers = () => new Promise(resolve => { release = () => resolve({ added: [], removed: [], errors: {} }); });
  fake.emit(mkSuccessResult());
  await new Promise(resolve => setTimeout(resolve, 0));
  try {
    expect(events.some(event => event.method === "sdk-message")).toBe(true);
  } finally {
    release();
    fake.setMcpServers = async () => ({ added: [], removed: [], errors: {} });
    await session.close();
  }
});

test("MCP review: a subagent result does not end the enclosing turn", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.sendTurn({ text: "first" });
  await session.updateMcpTools([]);
  fake.emit({ ...mkSuccessResult(), parent_tool_use_id: "subagent" } as unknown as SDKMessage);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fake.setMcpServersCalls).toEqual([]);
  fake.emit(mkSuccessResult());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fake.setMcpServersCalls).toEqual([[], []]);
  await session.close();
});

test("MCP round 3: a steer at the result boundary waits for the swap and runs next", async () => {
  const { emit } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  await session.sendTurn({ text: "first" });
  await session.updateMcpTools([]);
  let finish!: () => void;
  fake.setMcpServers = () =>
    new Promise((resolve) => {
      finish = () => resolve({ added: [], removed: [], errors: {} });
    });
  fake.emit(mkSuccessResult());
  await new Promise((resolve) => setTimeout(resolve, 0));
  const steered = session.steerTurn({
    text: "boundary guidance",
    uuid: "boundary-steer",
  });
  void steered.catch(() => {});
  try {
    expect(fake.capturedPrompts).toHaveLength(1);
    fake.setMcpServers = async () => ({ added: [], removed: [], errors: {} });
    finish();
    await expect(steered).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.capturedPrompts[1]?.uuid as string).toBe("boundary-steer");
  } finally {
    finish?.();
    await session.close();
  }
});

test("MCP round 3: bridge permissions are checked before an allowed bridge can run", async () => {
  const session = new ClaudeSession(
    minimalInput({
      mcpTools: [
        {
          name: "codemux_call_plugin_tool",
          prefixedName: "codemux_call_plugin_tool",
          description: "call",
          serverId: "codemux-plugin-bridge",
          inputSchema: { type: "object" },
        },
      ],
    }),
    recordingEmitter().emit,
  );
  expect(fake.capturedOptions?.hooks?.PreToolUse?.length).toBeGreaterThan(0);
  await session.close();
});

test("MCP round 3: a stalled swap cannot hold the next user turn", async () => {
  setMcpRefreshTimeoutForTests(20);
  const session = new ClaudeSession(minimalInput(), recordingEmitter().emit);
  await session.sendTurn({ text: "first" });
  await session.updateMcpTools([]);
  fake.setMcpServers = () => new Promise(() => {});
  fake.emit(mkSuccessResult());
  await new Promise((resolve) => setTimeout(resolve, 0));
  let sent = false;
  const send = session.sendTurn({ text: "next" }).then(() => {
    sent = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  // The production bound has a short test override below once implemented.
  expect(sent).toBe(true);
  await session.close();
  void send;
});

test("MCP round 3: real CLI error-result UUID shape settles a separate steer turn", async () => {
  const session = new ClaudeSession(minimalInput(), recordingEmitter().emit);
  await session.sendTurn({ text: "first" });
  await session.steerTurn({ text: "next", uuid: "error-steer" });
  await session.updateMcpTools([]);
  // Observed on Claude Code 2.1.299: error_max_turns still identifies the
  // user prompt consumed by each error result, including the separate steer.
  fake.emit({
    ...mkSuccessResult(),
    subtype: "error_max_turns",
    is_error: true,
    user_message_uuids: ["original-prompt"],
  } as unknown as SDKMessage);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fake.setMcpServersCalls).toEqual([]);
  fake.emit({
    ...mkSuccessResult(),
    subtype: "error_max_turns",
    is_error: true,
    user_message_uuids: ["error-steer"],
  } as unknown as SDKMessage);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fake.setMcpServersCalls).toEqual([[], []]);
  await session.close();
});

test("MCP round 3: an old swap timeout cannot retire the replacement query", async () => {
  setMcpRefreshTimeoutForTests(40);
  const session = new ClaudeSession(minimalInput(), recordingEmitter().emit);
  const old = fake;
  let release!: () => void;
  old.setMcpServers = () =>
    new Promise((resolve) => {
      release = () => resolve({ added: [], removed: [], errors: {} });
    });
  const refresh = session.updateMcpTools([]);
  old.interruptError = abortLikeError();
  await session.interrupt();
  const send = session.sendTurn({ text: "replacement" });
  const replacement = fake;
  try {
    expect(replacement).not.toBe(old);
    await refresh;
    await send;
    expect(replacement.capturedOptions?.abortController?.signal.aborted).toBe(
      false,
    );
    expect(fake).toBe(replacement);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(replacement.setMcpServersCalls).toEqual([]);
    expect(
      replacement.capturedPrompts.map((prompt) => prompt.message.content),
    ).toEqual(["replacement"]);
  } finally {
    release?.();
    await session.close();
  }
});

test("MCP round 4: a turn model override applies to the query after a swap timeout", async () => {
  setMcpRefreshTimeoutForTests(20);
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({ model: "session-default" }),
    emit,
  );
  await session.sendTurn({ text: "first" });
  await session.updateMcpTools([]);
  fake.setMcpServers = () => new Promise(() => {});
  fake.emit(mkSuccessResult());
  await new Promise((resolve) => setTimeout(resolve, 0));
  await session.sendTurn({ text: "next", modelOverride: "turn-override" });
  expect(fake.capturedOptions?.model).toBe("turn-override");
  fake.emit(mkAssistant("rebuilt-session"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(events).toContainEqual({
    method: "sdk-session-id",
    params: { threadId: "t-1", sessionId: "rebuilt-session" },
  });
  await session.close();
});

test("MCP round 4: idle compaction does not overlap a pending swap", async () => {
  const session = new ClaudeSession(minimalInput(), recordingEmitter().emit);
  let release!: () => void;
  fake.setMcpServers = () =>
    new Promise((resolve) => {
      release = () => resolve({ added: [], removed: [], errors: {} });
    });
  const refresh = session.updateMcpTools([]);
  try {
    expect(session.compactIdle()).toEqual({
      started: false,
      reason: "mcp_refresh",
    });
    expect(fake.capturedPrompts).toEqual([]);
  } finally {
    fake.setMcpServers = async () => ({ added: [], removed: [], errors: {} });
    release();
    await refresh;
    await session.close();
  }
});

test("MCP round 4: managed sessions exclude plugin bridge names", async () => {
  const bridgeNames = ["codemux_call_plugin_tool", "codemux_list_plugin_tools"];
  const session = new ClaudeSession(
    minimalInput({
      managed: true,
      mcpTools: bridgeNames.map((name) => ({
        name,
        prefixedName: name,
        serverId: "codemux-plugin-bridge",
        description: name,
        inputSchema: { type: "object" },
      })),
    }),
    recordingEmitter().emit,
  );
  expect(fake.capturedOptions?.mcpServers).toBeUndefined();
  expect(fake.capturedOptions?.allowedTools).toEqual([]);
  await session.close();
});

test("a host MCP server is this session's own codemux stdio server", async () => {
  const hostMcpServer = { command: "/srv/bin/codemux-remote", args: ["mcp", "--state-dir", "/srv/state"] };
  const session = new ClaudeSession(minimalInput({ hostMcpServer }), recordingEmitter().emit);
  expect(fake.capturedOptions?.mcpServers).toEqual({
    codemux: { type: "stdio", command: "/srv/bin/codemux-remote", args: ["mcp", "--state-dir", "/srv/state"] },
  });
  await session.close();

  // Managed attempts keep their restricted map.
  const managed = new ClaudeSession(minimalInput({ threadId: "t-2", managed: true, hostMcpServer }), recordingEmitter().emit);
  expect(fake.capturedOptions?.mcpServers).toBeUndefined();
  await managed.close();

  // The in-process facade wins; the host server never shadows it.
  const local = new ClaudeSession(minimalInput({
    threadId: "t-3",
    hostMcpServer,
    mcpTools: [{ name: "workspace_info", prefixedName: "mcp__codemux__workspace_info", description: "x", inputSchema: { type: "object" }, serverId: "codemux-self" }],
  }), recordingEmitter().emit);
  expect(fake.capturedOptions?.mcpServers?.codemux?.type).toBe("sdk");
  await local.close();
});

test("a device's helper is the bootstrap copy, else codemux-remote on PATH", async () => {
  const { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "host-mcp-"));
  const helper = join(home, ".local/bin/codemux-remote");
  try {
    // Only a packaged or PATH install: no copy in ~/.local/bin.
    expect(resolveHostCommand("~/.local/bin/codemux-remote", home)).toBe("codemux-remote");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(helper, "");
    // Windows treats X_OK as an existence check; Unix requires execute bits.
    expect(resolveHostCommand("~/.local/bin/codemux-remote", home)).toBe(
      process.platform === "win32" ? helper : "codemux-remote",
    );
    chmodSync(helper, 0o755);
    expect(resolveHostCommand("~/.local/bin/codemux-remote", home)).toBe(helper);
    expect(resolveHostCommand("/srv/bin/codemux-remote", home)).toBe("/srv/bin/codemux-remote");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("start-session validates the host MCP server", async () => {
  const methods = buildMethods(recordingEmitter().emit);
  const start = methods["start-session"]!;
  await expect(start({ threadId: "bad", cwd: "/tmp", pathToClaudeCodeExecutable: "claude", hostMcpServer: { command: 7 } })).rejects.toThrow("hostMcpServer.command");
  await expect(start({ threadId: "bad2", cwd: "/tmp", pathToClaudeCodeExecutable: "claude", hostMcpServer: { command: "x", args: [1] } })).rejects.toThrow("hostMcpServer.args[0]");
  _resetSessionsForTests();
});

test("MCP round 3: query rebuild forgets CLI session-only target permissions", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(minimalInput(), emit);
  const name = "mcp__codemux__fixture__x";
  const approved = fake.capturedOptions!.canUseTool!(
    name,
    {},
    canUseToolOptions(),
  );
  const opened = events.find((event) => event.method === "request-opened")!;
  await session.respondToRequest(
    (opened.params as { requestId: string }).requestId,
    {
      behavior: "allow",
      updatedPermissions: [
        {
          type: "addRules",
          behavior: "allow",
          destination: "session",
          rules: [{ toolName: name }],
        },
      ],
    },
  );
  await approved;
  fake.interruptError = abortLikeError();
  await session.interrupt();
  await session.sendTurn({ text: "resumed" });
  Object.assign(fake, {
    getSettings: async () => ({ effective: { permissions: {} } }),
  });
  const hook = fake.capturedOptions!.hooks!.PreToolUse![0]!.hooks[0]!;
  const result = await hook(
    {
      hook_event_name: "PreToolUse",
      tool_name: "mcp__codemux__codemux_call_plugin_tool",
      tool_input: { name: "fixture__x", arguments: {} },
      tool_use_id: "call",
      session_id: "session",
      transcript_path: "/fixture",
      cwd: "/fixture",
    },
    "call",
    { signal: new AbortController().signal },
  );
  expect(result).toMatchObject({
    hookSpecificOutput: { permissionDecision: "ask" },
  });
  await session.close();
});

test("background bridge approval survives the parent result and defers the catalog swap", async () => {
  const { emit, events } = recordingEmitter();
  const session = new ClaudeSession(
    minimalInput({
      mcpTools: [
        {
          name: "codemux_call_plugin_tool",
          prefixedName: "codemux_call_plugin_tool",
          description: "call",
          serverId: "codemux-plugin-bridge",
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              arguments: { type: "object" },
            },
            required: ["name"],
          },
        },
      ],
    }),
    emit,
  );
  const query = fake;
  const options = query.capturedOptions!;
  const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
  const bridge = "mcp__codemux__codemux_call_plugin_tool";
  const args = { name: "fixture__x", arguments: { value: 7 } };
  const signal = new AbortController().signal;
  // FakeQuery exposes the same undocumented contract pinned against the SDK.
  Object.assign(query, {
    getSettings: async () => ({ effective: { permissions: {} } }),
  });
  await session.sendTurn({ text: "start background work" });
  await hook(
    {
      hook_event_name: "PreToolUse",
      tool_name: bridge,
      tool_input: args,
      tool_use_id: "background-call",
      session_id: "s",
      transcript_path: "/fixture",
      cwd: "/fixture",
    },
    "background-call",
    { signal },
  );
  const approval = options.canUseTool!(bridge, args, {
    signal,
    toolUseID: "background-call",
    requestId: "sdk-request-1",
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await session.updateMcpTools([]);
  query.emit(mkSuccessResult());
  await new Promise((resolve) => setTimeout(resolve, 0));
  const swapsBeforeApproval = [...query.setMcpServersCalls];
  const request = events.find((event) => event.method === "request-opened")!
    .params as { requestId: string };
  session.respondToRequest(request.requestId, { behavior: "allow" });
  const decision = await approval;
  try {
    expect(decision?.behavior).toBe("allow");
    expect(swapsBeforeApproval).toEqual([]);
    // Approval does not create a gap where a replacement can retire the server
    // before the SDK dispatches the approved background call.
    expect(query.setMcpServersCalls).toEqual([]);
    const server = options.mcpServers!.codemux!;
    if (!("instance" in server)) throw new Error("expected an SDK MCP server");
    let complete!: () => void;
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    setMcpBridgeWriter((line) => {
      const request = JSON.parse(line);
      complete = () =>
        dispatchResponse({
          jsonrpc: "2.0",
          id: request.id,
          result: { content: [{ type: "text", text: "BACKGROUND-COMPLETED" }] },
        });
      dispatched();
    });
    const call = callSdk(
      server,
      "codemux_call_plugin_tool",
      args,
      "background-call",
      () => {
        expect(query.setMcpServersCalls).toEqual([]);
      },
    );
    await started;
    expect(query.setMcpServersCalls).toEqual([]);
    complete();
    expect(await call).toMatchObject({
      result: { content: [{ text: "BACKGROUND-COMPLETED" }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(query.setMcpServersCalls).toEqual([[], []]);
  } finally {
    _resetUpstreamRpcForTests();
    await session.close();
  }
});

test("background task lifetime and a slow permission hook both defer native refresh", async () => {
  const session = new ClaudeSession(
    minimalInput({ permissionMode: "bypassPermissions" }),
    recordingEmitter().emit,
  );
  const query = fake;
  const options = query.capturedOptions!;
  let settings!: (value: unknown) => void;
  Object.assign(query, {
    getSettings: () =>
      new Promise((resolve) => {
        settings = resolve;
      }),
  });
  await session.sendTurn({ text: "start background task" });
  const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
  const checking = hook(
    {
      hook_event_name: "PreToolUse",
      tool_name: "mcp__codemux__codemux_call_plugin_tool",
      tool_input: { name: "fixture__x" },
      tool_use_id: "checking",
      session_id: "s",
      transcript_path: "/fixture",
      cwd: "/fixture",
    },
    "checking",
    { signal: new AbortController().signal },
  );
  await session.updateMcpTools([]);
  query.emit(mkSuccessResult());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(query.setMcpServersCalls).toEqual([]);
  settings({ effective: { permissions: {} } });
  expect(await checking).toMatchObject({
    hookSpecificOutput: { permissionDecision: "allow" },
  });
  query.emit({
    type: "system",
    subtype: "task_started",
    task_id: "background",
    task_type: "local_agent",
  } as SDKMessage);
  // A tool error/cancellation clears this call's ticket, not other tasks'.
  query.emit({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "checking",
          content: "cancelled",
          is_error: true,
        },
      ],
    },
  } as SDKMessage);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(query.setMcpServersCalls).toEqual([]);
  query.emit({
    type: "system",
    subtype: "task_notification",
    task_id: "background",
    status: "completed",
  } as SDKMessage);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(query.setMcpServersCalls).toEqual([[], []]);
  await session.close();
});

test("a background native MCP result is delivered before its server can be replaced", async () => {
  const tool = {
    name: "echo",
    prefixedName: "fixture__echo",
    serverId: "fixture",
    description: "echo",
    inputSchema: { type: "object" },
  };
  const session = new ClaudeSession(
    minimalInput({ mcpTools: [tool] }),
    recordingEmitter().emit,
  );
  const query = fake;
  const server = query.capturedOptions!.mcpServers!.codemux!;
  if (!("instance" in server)) throw new Error("expected SDK MCP server");
  let finish!: () => void;
  let dispatched!: () => void;
  const started = new Promise<void>((resolve) => {
    dispatched = resolve;
  });
  setMcpBridgeWriter((line) => {
    const request = JSON.parse(line);
    finish = () =>
      dispatchResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: { content: [{ type: "text", text: "NATIVE-COMPLETED" }] },
      });
    dispatched();
  });
  await session.sendTurn({ text: "background native tool" });
  const call = callSdk(
    server,
    tool.prefixedName,
    {},
    "native-background",
    () => {
      expect(query.setMcpServersCalls).toEqual([]);
    },
  );
  try {
    await started;
    await session.updateMcpTools([]);
    query.emit(mkSuccessResult());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(query.setMcpServersCalls).toEqual([]);
    finish();
    expect(await call).toMatchObject({
      result: { content: [{ text: "NATIVE-COMPLETED" }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(query.setMcpServersCalls).toEqual([[], []]);
  } finally {
    _resetUpstreamRpcForTests();
    await session.close();
  }
});
