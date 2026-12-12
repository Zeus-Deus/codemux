// Method registry. `main.ts` imports a single `buildMethods(emit)`
// function and dispatches incoming JSON-RPC calls against it.
//
// Each method is a plain async function from `unknown` params to an
// `unknown` result. Validation lives inside each handler — failures
// throw a regular `Error`, which `main.ts` turns into a structured
// JSON-RPC error response.

import { getSessionInfo, type PermissionMode } from "@anthropic-ai/claude-agent-sdk";

import {
  probeAuthenticated,
  probeInstalled,
} from "../auth-probe.ts";
import type { EventEmitter } from "../session.ts";
import {
  ClaudeSession,
  type SendTurnInput,
  type SteerTurnInput,
  type SessionStartInput,
} from "../session.ts";
import type { ApprovalDecision } from "../permissions.ts";
import { currentQueryFactory } from "../session.ts";
import { SideChat, type SideChatStartInput } from "../side-chat.ts";
import { forkClaudeSession, rewindClaudeSession, type ForkSessionInput } from "../fork-session.ts";
import { getUsage } from "./get-usage.ts";
import { listCommands } from "./list-commands.ts";
import { listModels } from "./list-models.ts";
import { ping } from "./ping.ts";

/** The live sessions this process is managing, keyed by `threadId`. */
const sessions = new Map<string, ClaudeSession>();

/** A stop can overtake a blocked control request only after startup. */
export function hasSession(threadId: string): boolean {
  return sessions.has(threadId);
}

/** A sidecar launched for a `/btw` side chat hosts exactly one fork. */
let sideChat: SideChat | null = null;

/** Signature every method handler must satisfy. */
export type MethodHandler = (params: unknown) => Promise<unknown>;

/** Human-visible error thrown by handlers that want JSON-RPC
 *  -32602 invalid-params semantics. Main.ts surfaces this code. */
export class InvalidParamsError extends Error {
  override readonly name = "InvalidParamsError";
}

// ---------------------------------------------------------------------------
// Param validation helpers
// ---------------------------------------------------------------------------

function asObject(p: unknown, what: string): Record<string, unknown> {
  if (p === null || p === undefined || typeof p !== "object" || Array.isArray(p)) {
    throw new InvalidParamsError(`${what} requires an object payload`);
  }
  return p as Record<string, unknown>;
}

function asString(v: unknown, field: string): string {
  if (typeof v !== "string") {
    throw new InvalidParamsError(`${field} must be a string`);
  }
  return v;
}

function optString(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") {
    throw new InvalidParamsError(`${field} must be a string when present`);
  }
  return v;
}

function optBoolean(v: unknown, field: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") {
    throw new InvalidParamsError(`${field} must be a boolean when present`);
  }
  return v;
}

function optArray(v: unknown, field: string): unknown[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) {
    throw new InvalidParamsError(`${field} must be an array when present`);
  }
  return v;
}

function optRecord(
  v: unknown,
  field: string,
): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) {
    throw new InvalidParamsError(`${field} must be an object when present`);
  }
  return v as Record<string, unknown>;
}

function getSession(threadId: string): ClaudeSession {
  const s = sessions.get(threadId);
  if (!s) {
    throw new InvalidParamsError(`no session for thread ${threadId}`);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Method handlers
// ---------------------------------------------------------------------------

function makeStartSession(emit: EventEmitter): MethodHandler {
  return async (params) => {
    const p = asObject(params, "start-session");
    const threadId = asString(p["threadId"], "threadId");
    if (sessions.has(threadId)) {
      throw new InvalidParamsError(
        `session already exists for thread ${threadId}`,
      );
    }
    const cwd = asString(p["cwd"], "cwd");
    const pathToClaudeCodeExecutable = asString(
      p["pathToClaudeCodeExecutable"],
      "pathToClaudeCodeExecutable",
    );
    const input: SessionStartInput = {
      threadId,
      cwd,
      pathToClaudeCodeExecutable,
    };
    const paneId = optString(p["paneId"], "paneId");
    if (paneId !== undefined) {
      input.paneId = paneId;
      const workspaceName = optString(p["workspaceName"], "workspaceName");
      const agentContext = optString(p["agentContext"], "agentContext");
      if (workspaceName !== undefined) input.workspaceName = workspaceName;
      if (agentContext !== undefined) input.agentContext = agentContext;
    }
    const managed = optBoolean(p["managed"], "managed");
    if (managed !== undefined) input.managed = managed;
    const model = optString(p["model"], "model");
    if (model !== undefined) input.model = model;
    const effort = optString(p["effort"], "effort");
    if (effort !== undefined) input.effort = effort;
    const fastMode = optBoolean(p["fastMode"], "fastMode");
    if (fastMode !== undefined) input.fastMode = fastMode;
    for (const key of ["maxBudgetUsd", "maxTurns"] as const) {
      const value = p[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 ||
        (key === "maxTurns" && (!Number.isInteger(value) || value > 0xffff_ffff))) {
        throw new InvalidParamsError(`${key} must be a finite positive ${key === "maxTurns" ? "32-bit integer" : "number"}`);
      }
      input[key] = value;
    }
    const permissionMode = optString(p["permissionMode"], "permissionMode");
    if (permissionMode !== undefined) {
      input.permissionMode = permissionMode as PermissionMode;
    }
    if (p["allowDangerouslySkipPermissions"] !== undefined) {
      input.allowDangerouslySkipPermissions = Boolean(
        p["allowDangerouslySkipPermissions"],
      );
    }
    const addl = optArray(p["additionalDirectories"], "additionalDirectories");
    if (addl !== undefined) {
      input.additionalDirectories = addl.map((x, i) =>
        asString(x, `additionalDirectories[${i}]`),
      );
    }
    const settings = optRecord(p["settings"], "settings");
    if (settings !== undefined) input.settings = settings;
    const resume = optString(p["resume"], "resume");
    if (resume !== undefined) input.resume = resume;
    const sessionId = optString(p["sessionId"], "sessionId");
    if (sessionId !== undefined) input.sessionId = sessionId;
    const appendSystemPrompt = optString(p["appendSystemPrompt"], "appendSystemPrompt");
    if (appendSystemPrompt !== undefined) input.appendSystemPrompt = appendSystemPrompt;
    const extraArgs = optRecord(p["extraArgs"], "extraArgs");
    if (extraArgs !== undefined) {
      input.extraArgs = Object.fromEntries(
        Object.entries(extraArgs).map(([k, v]) => {
          if (v === null || v === undefined) return [k, null] as const;
          if (typeof v !== "string") {
            throw new InvalidParamsError(
              `extraArgs.${k} must be a string or null`,
            );
          }
          return [k, v] as const;
        }),
      );
    }
    // Stage 3 — MCP tools registered with the SDK as the in-process
    // `codemux` virtual MCP server. Validation is structural only;
    // each entry's prefixedName is the agent-facing identifier and
    // the inputSchema is JSON Schema.
    const rawMcpTools = optArray(p["mcpTools"], "mcpTools");
    if (rawMcpTools && rawMcpTools.length > 0) {
      input.mcpTools = rawMcpTools.map((raw, idx) => {
        const obj = asObject(raw, `mcpTools[${idx}]`);
        return {
          name: asString(obj["name"], `mcpTools[${idx}].name`),
          prefixedName: asString(
            obj["prefixedName"],
            `mcpTools[${idx}].prefixedName`,
          ),
          description:
            obj["description"] === null || obj["description"] === undefined
              ? null
              : asString(obj["description"], `mcpTools[${idx}].description`),
          inputSchema: obj["inputSchema"] ?? {},
          serverId: asString(obj["serverId"], `mcpTools[${idx}].serverId`),
        };
      });
    }

    // A stdio server on the machine this sidecar runs on: a device's or a
    // remote task host's own `codemux-remote mcp`. Typed and checked here,
    // so free-form extras can never add or replace an MCP server.
    const rawHostMcp = p["hostMcpServer"];
    if (rawHostMcp !== undefined && rawHostMcp !== null) {
      const obj = asObject(rawHostMcp, "hostMcpServer");
      const args = optArray(obj["args"], "hostMcpServer.args") ?? [];
      input.hostMcpServer = {
        command: asString(obj["command"], "hostMcpServer.command"),
        args: args.map((arg, idx) => asString(arg, `hostMcpServer.args[${idx}]`)),
      };
    }

    const localImport = optBoolean(p["localImport"], "localImport");
    if (localImport !== undefined) input.localImport = localImport;
    if (localImport && (!resume || !(await getSessionInfo(resume, { dir: cwd })))) {
      throw new Error("The original session could not be found in its working directory.");
    }
    const session = new ClaudeSession(input, emit);
    try {
      if (localImport) await session.initializationResult();
      await session.waitManagedReady();
    } catch (error) {
      await session.close();
      throw error;
    }
    sessions.set(threadId, session);
    return {
      threadId,
      pathToClaudeCodeExecutable,
      // Older binaries omit this acknowledgement and keep a private helper.
      ...(input.paneId && !input.managed ? { routedSessions: true } : {}),
    };
  };
}

const sendTurn: MethodHandler = async (params) => {
  const p = asObject(params, "send-turn");
  const threadId = asString(p["threadId"], "threadId");
  const session = getSession(threadId);
  const text = asString(p["text"], "text");
  const input: SendTurnInput = { text };
  if (p["promptId"] !== undefined) input.promptId = asUuid(p["promptId"], "promptId");
  const readOnly = optBoolean(p["readOnly"], "readOnly");
  if (readOnly !== undefined) input.readOnly = readOnly;
  const modelOverride = optString(p["modelOverride"], "modelOverride");
  if (modelOverride !== undefined) input.modelOverride = modelOverride;
  // Stage 6 — image attachments. Bytes arrive base64-encoded so the
  // JSON-RPC frame stays text-only; we don't decode them here, the
  // SDK accepts the same shape verbatim as part of its multimodal
  // user message content array.
  const images = parseImages(p["images"]);
  if (images) input.images = images;
  await session.sendTurn(input);
  return { turnStarted: true };
};

function parseImages(raw: unknown): SendTurnInput["images"] {
  const rawImages = optArray(raw, "images");
  if (!rawImages || rawImages.length === 0) return undefined;
  return rawImages.map((item, idx) => {
    const obj = asObject(item, `images[${idx}]`);
    return {
      mediaType: asString(obj["mediaType"], `images[${idx}].mediaType`),
      dataBase64: asString(obj["dataBase64"], `images[${idx}].dataBase64`),
    };
  });
}

const steerTurn: MethodHandler = async (params) => {
  const p = asObject(params, "steer-turn");
  const session = getSession(asString(p["threadId"], "threadId"));
  const input: SteerTurnInput = {
    text: asString(p["text"], "text"),
    uuid: asString(p["uuid"], "uuid"),
  };
  const images = parseImages(p["images"]);
  if (images) input.images = images;
  await session.steerTurn(input);
  return { steered: true };
};

const interrupt: MethodHandler = async (params) => {
  const p = asObject(params, "interrupt");
  const threadId = asString(p["threadId"], "threadId");
  const session = getSession(threadId);
  await session.interrupt();
  return {};
};

const compactIdle: MethodHandler = async (params) => {
  const p = asObject(params, "compact-idle");
  const threadId = asString(p["threadId"], "threadId");
  return getSession(threadId).compactIdle();
};

const setModel: MethodHandler = async (params) => {
  const p = asObject(params, "set-model");
  const threadId = asString(p["threadId"], "threadId");
  const session = getSession(threadId);
  const raw = p["model"];
  const model = raw === null || raw === undefined ? undefined : asString(raw, "model");
  await session.setModel(model);
  return {};
};

const updateMcpTools: MethodHandler = async (params) => {
  const p = asObject(params, "update-mcp-tools");
  const threadId = asString(p["threadId"], "threadId");
  const session = getSession(threadId);
  const rawTools = optArray(p["mcpTools"], "mcpTools") ?? [];
  const tools = rawTools.map((raw, idx) => {
    const obj = asObject(raw, `mcpTools[${idx}]`);
    return {
      name: asString(obj["name"], `mcpTools[${idx}].name`),
      prefixedName: asString(
        obj["prefixedName"],
        `mcpTools[${idx}].prefixedName`,
      ),
      description:
        obj["description"] === null || obj["description"] === undefined
          ? null
          : asString(obj["description"], `mcpTools[${idx}].description`),
      inputSchema: obj["inputSchema"] ?? {},
      serverId: asString(obj["serverId"], `mcpTools[${idx}].serverId`),
    };
  });
  await session.updateMcpTools(tools);
  return { ok: true, count: tools.length };
};

const setPermissionMode: MethodHandler = async (params) => {
  const p = asObject(params, "set-permission-mode");
  const threadId = asString(p["threadId"], "threadId");
  const session = getSession(threadId);
  const mode = asString(p["mode"], "mode") as PermissionMode;
  await session.setPermissionMode(mode);
  return {};
};

const respondToRequest: MethodHandler = async (params) => {
  const p = asObject(params, "respond-to-request");
  const threadId = asString(p["threadId"], "threadId");
  const session = getSession(threadId);
  const requestId = asString(p["requestId"], "requestId");
  const decisionRaw = asObject(p["decision"], "decision");
  const behavior = asString(decisionRaw["behavior"], "decision.behavior");
  let decision: ApprovalDecision;
  if (behavior === "allow") {
    decision = {
      behavior: "allow",
      updatedInput: decisionRaw["updatedInput"],
    };
    if (decisionRaw["updatedPermissions"] !== undefined) {
      decision.updatedPermissions = decisionRaw["updatedPermissions"];
    }
  } else if (behavior === "deny") {
    decision = {
      behavior: "deny",
      message: asString(decisionRaw["message"], "decision.message"),
    };
    if (decisionRaw["interrupt"] !== undefined) {
      decision.interrupt = Boolean(decisionRaw["interrupt"]);
    }
  } else {
    throw new InvalidParamsError(
      `decision.behavior must be "allow" or "deny", got ${behavior}`,
    );
  }
  try {
    await session.respondToRequest(requestId, decision);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (
      message.includes("not found or already resolved") ||
      message.toLowerCase().includes("unknown pending")
    ) {
      throw new InvalidParamsError(message);
    }
    throw err;
  }
  return {};
};

const respondToUserInput: MethodHandler = async (params) => {
  const p = asObject(params, "respond-to-user-input");
  const threadId = asString(p["threadId"], "threadId");
  const session = getSession(threadId);
  const requestId = asString(p["requestId"], "requestId");
  const answers = optArray(p["answers"], "answers") ?? [];
  await session.respondToUserInput(requestId, answers);
  return {};
};

const initializationResult: MethodHandler = async (params) => {
  const p = asObject(params, "initialization-result");
  const threadId = asString(p["threadId"], "threadId");
  const session = getSession(threadId);
  return session.initializationResult();
};

const stopSession: MethodHandler = async (params) => {
  const p = asObject(params, "stop-session");
  const threadId = asString(p["threadId"], "threadId");
  const session = sessions.get(threadId);
  if (!session) {
    return { alreadyClosed: true };
  }
  sessions.delete(threadId);
  await session.close();
  return {};
};

const probeInstalledMethod: MethodHandler = async (params) => {
  const p = params === undefined || params === null ? {} : asObject(params, "probe-installed");
  const binaryPath = optString(p["binaryPath"], "binaryPath") ?? "claude";
  return probeInstalled(binaryPath);
};

const probeAuthenticatedMethod: MethodHandler = async (params) => {
  const p = params === undefined || params === null ? {} : asObject(params, "probe-authenticated");
  const binaryPath = optString(p["binaryPath"], "binaryPath") ?? "claude";
  return probeAuthenticated(binaryPath);
};

const listModelsMethod: MethodHandler = async (params) => {
  const p = asObject(params, "list-models");
  return listModels({
    cwd: asString(p["cwd"], "cwd"),
    pathToClaudeCodeExecutable: asString(
      p["pathToClaudeCodeExecutable"],
      "pathToClaudeCodeExecutable",
    ),
  });
};

const listCommandsMethod: MethodHandler = async (params) => {
  const p = asObject(params, "list-commands");
  return listCommands({
    cwd: asString(p["cwd"], "cwd"),
    pathToClaudeCodeExecutable: asString(
      p["pathToClaudeCodeExecutable"],
      "pathToClaudeCodeExecutable",
    ),
  });
};

const getUsageMethod: MethodHandler = async (params) => {
  const p = asObject(params, "get-usage");
  return getUsage({
    cwd: asString(p["cwd"], "cwd"),
    pathToClaudeCodeExecutable: asString(
      p["pathToClaudeCodeExecutable"],
      "pathToClaudeCodeExecutable",
    ),
  });
};

function makeStartSideChat(emit: EventEmitter): MethodHandler {
  return async (params) => {
    const p = asObject(params, "start-side-chat");
    if (sideChat) throw new InvalidParamsError("a side chat is already running in this sidecar");
    const sideId = asString(p["sideId"], "sideId");
    const resume = asString(p["resume"], "resume");
    const text = asString(p["text"], "text");
    if (!resume.trim()) throw new InvalidParamsError("resume must name the main session");
    if (!text.trim()) throw new InvalidParamsError("text must not be empty");
    const input: SideChatStartInput = {
      sideId,
      cwd: asString(p["cwd"], "cwd"),
      resume,
      pathToClaudeCodeExecutable: asString(
        p["pathToClaudeCodeExecutable"],
        "pathToClaudeCodeExecutable",
      ),
      text,
    };
    const model = optString(p["model"], "model");
    if (model !== undefined) input.model = model;
    const effort = optString(p["effort"], "effort");
    if (effort !== undefined && effort.trim()) input.effort = effort.trim();
    const appendSystemPrompt = optString(p["appendSystemPrompt"], "appendSystemPrompt");
    if (appendSystemPrompt !== undefined) input.appendSystemPrompt = appendSystemPrompt;
    sideChat = new SideChat(input, emit, currentQueryFactory());
    return { sideId };
  };
}

const sideChatSend: MethodHandler = async (params) => {
  const p = asObject(params, "side-chat-send");
  const text = asString(p["text"], "text");
  if (!sideChat) throw new InvalidParamsError("no side chat is running");
  if (!text.trim()) throw new InvalidParamsError("text must not be empty");
  sideChat.send(text);
  return { turnStarted: true };
};

const stopSideChat: MethodHandler = async () => {
  const chat = sideChat;
  sideChat = null;
  if (!chat) return { alreadyClosed: true };
  await chat.close();
  return {};
};

function asUuid(value: unknown, name: string): `${string}-${string}-${string}-${string}-${string}` {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  ) {
    throw new InvalidParamsError(`${name} must be a UUID`);
  }
  const [a, b, c, d, e] = value.split("-");
  return `${a}-${b}-${c}-${d}-${e}`;
}

const rewindSessionMethod: MethodHandler = async (params) => {
  const p = asObject(params, "rewind-session");
  return rewindClaudeSession({
    sessionId: asUuid(p["sessionId"], "sessionId"),
    promptId: asUuid(p["promptId"], "promptId"),
    dir: asString(p["dir"], "dir"),
  });
};

const forkSessionMethod: MethodHandler = async (params) => {
  const p = asObject(params, "fork-session");
  const sessionId = asString(p["sessionId"], "sessionId");
  if (!sessionId.trim()) throw new InvalidParamsError("sessionId must name the session to fork");
  const input: ForkSessionInput = {
    sessionId,
    dir: asString(p["dir"], "dir"),
    targetDir: asString(p["targetDir"], "targetDir"),
  };
  const cut = optRecord(p["cut"], "cut");
  if (cut) {
    const prompts = optArray(cut["prompts"], "cut.prompts");
    const cutIndex = cut["cutIndex"];
    if (!prompts || !prompts.every((prompt) => typeof prompt === "string")) {
      throw new InvalidParamsError("cut.prompts must be an array of strings");
    }
    if (!Number.isInteger(cutIndex)) throw new InvalidParamsError("cut.cutIndex must be an integer");
    input.cut = { prompts: prompts as string[], cutIndex: cutIndex as number };
  }
  return forkClaudeSession(input);
};

// ---------------------------------------------------------------------------
// Public: build the registry
// ---------------------------------------------------------------------------

/** Construct the full method registry. `emit` is the event emitter
 *  that forwards notifications to stdout — sessions capture it on
 *  creation and use it for their message stream. */
export function buildMethods(emit: EventEmitter): Record<string, MethodHandler> {
  return {
    ping: (params) => ping((params ?? {}) as Record<string, unknown>),
    "start-session": makeStartSession(emit),
    "send-turn": sendTurn,
    "steer-turn": steerTurn,
    interrupt,
    "compact-idle": compactIdle,
    "set-model": setModel,
    "set-permission-mode": setPermissionMode,
    "update-mcp-tools": updateMcpTools,
    "respond-to-request": respondToRequest,
    "respond-to-user-input": respondToUserInput,
    "initialization-result": initializationResult,
    "stop-session": stopSession,
    "probe-installed": probeInstalledMethod,
    "probe-authenticated": probeAuthenticatedMethod,
    "list-models": listModelsMethod,
    "list-commands": listCommandsMethod,
    "get-usage": getUsageMethod,
    "start-side-chat": makeStartSideChat(emit),
    "side-chat-send": sideChatSend,
    "stop-side-chat": stopSideChat,
    "fork-session": forkSessionMethod,
    "rewind-session": rewindSessionMethod,
  };
}

/** Test-only: drop every live session without going through the RPC
 *  layer. Used between test cases to avoid state leaking. */
export function _resetSessionsForTests(): void {
  sessions.clear();
  sideChat = null;
}

/** Test-only: inspect the internal map. */
export function _peekSessionsForTests(): Map<string, ClaudeSession> {
  return sessions;
}
