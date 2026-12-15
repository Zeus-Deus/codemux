import {
  query as defaultQuery,
  type CanUseTool,
  type HookCallback,
  type Options,
  type PermissionMode,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { AsyncPromptQueue } from "./async-queue.ts";
import {
  buildCodemuxMcpServer,
  type RegisteredMcpTool,
} from "./mcp-bridge.ts";
import {
  askToolDenial,
  makeCanUseTool,
  type ApprovalDecision,
  type PendingApprovals,
  type PermissionsEmitter,
} from "./permissions.ts";
import { claudeProcessEnv } from "./claude-env.ts";
import { logger } from "./logger.ts";
import { createPluginPermissions } from "./plugin-permissions.ts";
import { userRouting } from "./user-routing.ts";

export interface EventEmitter extends PermissionsEmitter {
  notification(method: string, params: unknown): void;
}

export interface SessionStartInput {
  managed?: boolean;
  paneId?: string;
  workspaceName?: string;
  agentContext?: string;
  threadId: string;
  cwd: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  maxBudgetUsd?: number;
  maxTurns?: number;
  permissionMode?: PermissionMode;
  /** Must be `true` when `permissionMode === "bypassPermissions"`. */
  allowDangerouslySkipPermissions?: boolean;
  additionalDirectories?: string[];
  settings?: Record<string, unknown>;
  resume?: string;
  localImport?: boolean;
  sessionId?: string;
  pathToClaudeCodeExecutable: string;
  extraArgs?: Record<string, string | null>;
  mcpTools?: RegisteredMcpTool[];
  hostMcpServer?: { command: string; args: string[] };
  appendSystemPrompt?: string;
}

export interface SendTurnInput {
  readOnly?: boolean;
  text: string;
  promptId?: NonNullable<SDKUserMessage["uuid"]>;
  modelOverride?: string;
  /** Inline image attachments. Bytes arrive base64-encoded so the
   *  JSON-RPC frame stays text-only; this matches what the Anthropic
   *  SDK consumes for `image/base64` content blocks. */
  images?: Array<{ mediaType: string; dataBase64: string }>;
}

export interface SteerTurnInput {
  text: string;
  uuid: string;
  images?: Array<{ mediaType: string; dataBase64: string }>;
}

// ---------------------------------------------------------------------------
// Dependency-injection seam for tests. Real RPCs use the SDK's `query`;
// tests swap in a `FakeQuery` factory.
// ---------------------------------------------------------------------------

export type ChatQuery = AsyncIterable<SDKMessage> &
  Pick<Query, "close" | "interrupt" | "setModel" | "setPermissionMode" |
    "setMcpServers" | "mcpServerStatus"> & {
    initializationResult(): Promise<unknown>;
  };

export type QueryFactory = (args: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}) => ChatQuery;

let queryFactory: QueryFactory = defaultQuery;

export function resolveHostCommand(
  command: string,
  home: string = homedir(),
  isExecutable: (path: string) => boolean = executable,
): string {
  if (!command.startsWith("~/")) return command;
  const path = join(home, command.slice(2));
  return isExecutable(path) ? path : basename(path);
}

function executable(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function setQueryFactoryForTests(factory: QueryFactory): void {
  queryFactory = factory;
}

export function currentQueryFactory(): QueryFactory {
  return queryFactory;
}

export function resetQueryFactoryForTests(): void {
  queryFactory = defaultQuery;
}

let interruptExitTimeoutMs = 2000;
let mcpRefreshTimeoutMs = 5000;
export function setMcpRefreshTimeoutForTests(ms: number): void {
  mcpRefreshTimeoutMs = ms;
}
export function resetMcpRefreshTimeoutForTests(): void {
  mcpRefreshTimeoutMs = 5000;
}

export function setInterruptExitTimeoutForTests(ms: number): void {
  interruptExitTimeoutMs = ms;
}

export function resetInterruptExitTimeoutForTests(): void {
  interruptExitTimeoutMs = 2000;
}

let interruptAckTimeoutMs = 10_000;

export function setInterruptAckTimeoutForTests(ms: number): void {
  interruptAckTimeoutMs = ms;
}

export function resetInterruptAckTimeoutForTests(): void {
  interruptAckTimeoutMs = 10_000;
}

/** Prepend "Ultrathink:\n" to `text` when `effort === "ultrathink"`,
 *  idempotently. Port of `applyClaudePromptEffortPrefix` from a
 *  reference multi-provider client
 *  (packages/shared/src/model.ts:285). The canonical prepend lives
 *  client-side; this copy exists as a defensive belt-and-braces layer
 *  in case a caller bypasses the client and writes the effort field
 *  directly in `start-session`. Idempotency keeps the double-fire
 *  safe. */
function applyClaudePromptEffortPrefix(text: string, effort: string | undefined): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  if (effort !== "ultrathink") return trimmed;
  if (trimmed.startsWith("Ultrathink:")) return trimmed;
  return `Ultrathink:\n${trimmed}`;
}

function isAbortLikeError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (name === "AbortError") return true;
  const m = message.toLowerCase();
  return (
    m.includes("all fibers interrupted without error") ||
    m.includes("request was aborted") ||
    m.includes("interrupted by user") ||
    m.includes("aborted")
  );
}

/** These callbacks enforce authenticated caller policy in Rust on every call.
 * SDK mode must not hide them or grant a broader native operation. */
const AUTO_ALLOWED_HOST_TOOLS = new Set([
  "suggest_tasks", "ask_user_async", "orchestrator_capabilities", "delegate_task", "task_status", "task_cancel",
  "thread_launch", "create_threads", "thread_send", "thread_read", "thread_wait", "thread_list",
  "thread_search", "thread_interrupt", "operation_status",
].map((name) => `mcp__codemux__${name}`));

const parentGuard = "/usr/bin/setpriv";
const guardArgs = ["--pdeathsig=TERM", "--"];
let guardAvailable: boolean | undefined;

function guardLocalQuery(options: Options): void {
  if (process.platform !== "linux" || options.env?.DEBUG_CLAUDE_AGENT_SDK) return;
  guardAvailable ??= spawnSync(parentGuard, [...guardArgs, "/usr/bin/true"], {
    stdio: "ignore",
    timeout: 1000,
  }).status === 0;
  if (!guardAvailable) return;
  options.spawnClaudeCodeProcess = ({ command, args, cwd, env, signal }) =>
    spawn(parentGuard, [...guardArgs, command, ...args], {
      cwd, env, signal, stdio: ["pipe", "pipe", "ignore"],
    });
}

function buildQueryOptions(
  input: SessionStartInput,
  canUseTool: CanUseTool,
  pluginGuard?: ReturnType<typeof createPluginPermissions>,
): Options {
  const opts: Options = {
    cwd: input.cwd,
    pathToClaudeCodeExecutable: input.pathToClaudeCodeExecutable,
    settingSources: ["user", "project", "local"],
    // The SDK sends an empty system prompt unless asked for Claude Code's,
    // which chats need for the same tool and safety guidance as the CLI.
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      ...(input.appendSystemPrompt ? { append: input.appendSystemPrompt } : {}),
    },
    includePartialMessages: true,
    agentProgressSummaries: true,
    canUseTool,
    env: {
      ...claudeProcessEnv({ cwd: input.cwd }),
      ...(input.paneId !== undefined ? { CODEMUX_PANE_ID: input.paneId } : {}),
      ...(input.workspaceName !== undefined ? { CODEMUX_WORKSPACE_NAME: input.workspaceName } : {}),
      ...(input.agentContext !== undefined ? { CODEMUX_AGENT_CONTEXT: input.agentContext } : {}),
    },
  };

  if (input.paneId && !input.managed) guardLocalQuery(opts);
  if (input.model !== undefined) opts.model = input.model;
  if (input.maxBudgetUsd !== undefined) opts.maxBudgetUsd = input.maxBudgetUsd;
  if (input.maxTurns !== undefined) opts.maxTurns = input.maxTurns;
  if (input.effort !== undefined) {
    opts.effort = (input.effort === "ultracode"
      ? "xhigh"
      : input.effort) as unknown as NonNullable<Options["effort"]>;
  }
  if (input.permissionMode !== undefined) opts.permissionMode = input.permissionMode;
  if (input.permissionMode === "bypassPermissions") {
    opts.allowDangerouslySkipPermissions =
      input.allowDangerouslySkipPermissions ?? true;
  }
  const flagSettings: Record<string, unknown> = {
    permissions: {},
    ...(input.settings ?? {}),
  };
  if (input.fastMode !== undefined) {
    flagSettings.fastMode = input.fastMode;
    flagSettings.fastModePerSessionOptIn = true;
  }
  if (input.effort === "ultracode") {
    flagSettings.ultracode = true;
  }
  if (Object.keys(flagSettings).length > 0) {
    opts.settings = flagSettings as unknown as NonNullable<Options["settings"]>;
  }
  if (input.resume !== undefined) opts.resume = input.resume;
  if (input.sessionId !== undefined) opts.sessionId = input.sessionId;
  if (input.additionalDirectories && input.additionalDirectories.length > 0) {
    opts.additionalDirectories = [...input.additionalDirectories];
  }
  if (input.extraArgs && Object.keys(input.extraArgs).length > 0) {
    opts.extraArgs = { ...input.extraArgs };
  }

  const mcpTools = (input.mcpTools ?? []).filter(
    (tool) =>
      !input.managed ||
      !["codemux_call_plugin_tool", "codemux_list_plugin_tools"].includes(
        tool.prefixedName,
      ),
  );
  if (mcpTools.length > 0) {
    opts.mcpServers = {
      codemux: buildCodemuxMcpServer(mcpTools, pluginGuard, input.threadId),
    };
    const autoAllowed = mcpTools
      .filter((tool) => AUTO_ALLOWED_HOST_TOOLS.has(tool.prefixedName))
      .map((tool) => `mcp__codemux__${tool.prefixedName}`);
    if (autoAllowed.length > 0) opts.allowedTools = autoAllowed;
  } else if (input.hostMcpServer && !input.managed) {
    const { command, args } = input.hostMcpServer;
    opts.mcpServers = {
      codemux: {
        type: "stdio",
        command: resolveHostCommand(command),
        args: [...args],
      },
    };
  }

  if (input.managed) {
    // Workflows use only host-authorized virtual tools. Native shell, file,
    // delegation, plugins, and configured MCPs cannot bypass attempt scope.
    opts.tools = [];
    const routing = userRouting(opts.env ?? {});
    opts.env = { ...routing.env, ENABLE_TOOL_SEARCH: "false", MCP_CONNECTION_NONBLOCKING: "0", ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
    opts.disallowedTools = ["Bash", "Agent", "Task", "Workflow"];
    opts.settingSources = [];
    // Attempts keep the bare prompt they were built against; Claude Code's
    // guidance describes tools they cannot use.
    delete opts.systemPrompt;
    opts.strictMcpConfig = true;
    opts.plugins = [];
    const managedSettings = { disableAllHooks: true, ultracode: false, ...routing.settings };
    opts.settings = managedSettings;
    opts.allowedTools = mcpTools.map((tool) => `mcp__codemux__${tool.prefixedName}`);
    const managedNames = new Set(mcpTools.flatMap((tool) => [tool.prefixedName, `mcp__codemux__${tool.prefixedName}`]));
    opts.canUseTool = async (name, toolInput) => managedNames.has(name)
      ? { behavior: "allow", updatedInput: toolInput }
      : { behavior: "deny", message: "Native tools are unavailable to this managed workflow attempt" };
    opts.permissionMode = "default";
    opts.allowDangerouslySkipPermissions = false;
    opts.extraArgs = {};
    opts.additionalDirectories = [];
    delete opts.resume;
    delete opts.sessionId;
  }

  return opts;
}

export class ClaudeSession {
  readonly threadId: string;
  private promptQueue: AsyncPromptQueue<SDKUserMessage>;
  private query: ChatQuery;
  private waitingForArtifacts: AsyncPromptQueue<SDKUserMessage> | null = null;
  private currentQueryModel: string | undefined;
  private readonly emitter: EventEmitter;
  private readonly pendingApprovals: PendingApprovals;
  private closed = false;
  private iterationTask: Promise<void>;
  private readonly startInput: SessionStartInput;
  private readonly canUseTool: CanUseTool;
  private readOnlyTurn = false;
  private readOnlyPromptId: string | undefined;

  private readonly askPermissionHook: HookCallback = async (input) => {
    if (!this.readOnlyTurn || input.hook_event_name !== "PreToolUse") return {};
    if (input.agent_id) return {};
    const reason = askToolDenial(input.tool_name);
    if (!reason) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  };
  private readonly pluginPermissionHook: ReturnType<
    typeof createPluginPermissions
  >["hook"];
  private readonly resetPluginSessionRules: ReturnType<
    typeof createPluginPermissions
  >["resetSessionRules"];
  private readonly pluginBridgeGuard: ReturnType<
    typeof createPluginPermissions
  >;
  private interrupting = false;
  private stopTask: Promise<void> | null = null;
  private queryDead = false;
  private sdkSessionId: string | null = null;
  private lastUserMessage: SDKUserMessage | null = null;
  private importResumeFailure: Error | undefined;
  private resumeFallbackAttempted = false;
  /** Session-level effort, captured at start. Used by `sendTurn` to
   *  apply the ultrathink prompt-prepend defensively. The canonical
   *  prepend lives in the frontend; this one fires only when a caller
   *  bypasses it and writes `effort: "ultrathink"` directly. */
  private readonly effort: string | undefined;
  /** One-shot guard for the bypass-downgrade restore. The CLI can
   *  silently drop a `bypassPermissions` launch to `default` when its
   *  boot-time consent read loses a race with concurrent settings
   *  writers (see `permissions.ts`). The first `canUseTool` under
   *  intended bypass fires a single live `setPermissionMode` restore
   *  attempt; further calls only auto-allow. Reset by
   *  `ensureLiveQuery`, since a rebuilt query is a fresh CLI boot that
   *  deserves its own restore attempt. */
  private bypassRestoreAttempted = false;
  private readonly pendingSteers = new Set<string>();
  /** Queries a Stop ended; see `retireForStop`. Their consumer loops may
   *  outlive the Stop, so they must stay silent once a replacement runs. */
  private readonly retiredQueries = new WeakSet<ChatQuery>();
  /** Aborting it sends the query's CLI process SIGTERM at once; `close()`
   *  alone only schedules that two seconds later. */
  private queryAbort = new AbortController();
  private acceptsSteers = false;
  private mcpTurnActive = false;
  private readonly backgroundTasks = new Set<string>();
  private pendingMcpTools: RegisteredMcpTool[] | null = null;
  private mcpRefreshTask: Promise<void> | null = null;

  constructor(input: SessionStartInput, emit: EventEmitter) {
    this.threadId = input.threadId;
    this.emitter = emit;
    this.effort = input.effort;
    this.startInput = { ...input };
    this.currentQueryModel = input.model;
    if (input.mcpTools) {
      this.startInput.mcpTools = input.mcpTools.filter(
        (tool) =>
          !input.managed ||
          !["codemux_call_plugin_tool", "codemux_list_plugin_tools"].includes(
            tool.prefixedName,
          ),
      );
    }
    this.promptQueue = new AsyncPromptQueue<SDKUserMessage>();
    this.pendingApprovals = new Map();

    const normalCanUseTool = makeCanUseTool(
      input.threadId,
      emit,
      this.pendingApprovals,
      {
        getPermissionMode: () => this.startInput.permissionMode,
        onBypassDowngradeDetected: () => this.restoreBypassOnce(),
      },
    );
    const bridgeCanUseTool = makeCanUseTool(
      input.threadId,
      {
        notification: (method, params) =>
          emit.notification(
            method,
            method === "request-opened" &&
              typeof params === "object" &&
              params !== null
              ? { ...params, pluginBridgeTarget: true }
              : params,
          ),
      },
      this.pendingApprovals,
    );
    const permissions = createPluginPermissions({
      threadId: input.threadId,
      getQuery: () => this.query,
      getMode: () => this.startInput.permissionMode,
      extraArgs: input.extraArgs ?? {},
      canUseTool: normalCanUseTool,
      canUseTarget: bridgeCanUseTool,
      onIdle: () => {
        void this.flushMcpTools();
      },
    });
    this.canUseTool = async (name, toolInput, options) => {
      const message = this.readOnlyTurn && !options.agentID ? askToolDenial(name) : undefined;
      return message
        ? { behavior: "deny", message }
        : permissions.canUseTool(name, toolInput, options);
    };
    this.pluginPermissionHook = permissions.hook;
    this.resetPluginSessionRules = permissions.resetSessionRules;
    this.pluginBridgeGuard = permissions;
    this.query = this.startQuery(input);

    emit.notification("session-configured", {
      threadId: this.threadId,
      pathToClaudeCodeExecutable: input.pathToClaudeCodeExecutable,
      cwd: input.cwd,
    });

    this.iterationTask = this.consumeMessages();
  }

  private startQuery(input: SessionStartInput): ChatQuery {
    const options = buildQueryOptions(input, this.canUseTool, this.pluginBridgeGuard);
    if (!input.managed) options.hooks = this.toolHooks();
    options.abortController = this.queryAbort;
    const env = options.env;
    const checkArtifacts =
      input.paneId && !input.managed &&
      env?.MCP_CONNECTION_NONBLOCKING === undefined &&
      env?.CLAUDE_CODE_MCP_STARTUP_WAIT_MS === undefined &&
      env?.MCP_CONNECT_TIMEOUT_MS === undefined;
    const prompt = checkArtifacts
      ? this.localPrompts(this.promptQueue, performance.now() + 1200)
      : this.promptQueue;
    return queryFactory({ prompt, options });
  }

  private async *localPrompts(queue: AsyncPromptQueue<SDKUserMessage>, deadline: number) {
    let first = true;
    for await (const message of queue) {
      if (first && performance.now() < deadline) {
        await this.waitForArtifacts(queue, deadline);
      }
      first = false;
      if (queue.isClosed()) return;
      yield message;
    }
  }

  private async waitForArtifacts(queue: AsyncPromptQueue<SDKUserMessage>, deadline: number): Promise<void> {
    this.waitingForArtifacts = queue;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), deadline - performance.now());
    });
    try {
      while (!queue.isClosed() && performance.now() < deadline) {
        const servers = await Promise.race([this.query.mcpServerStatus(), timeout]);
        if (!servers?.some(s => s.name === "claude-artifacts" && s.status === "pending")) return;
        await new Promise(resolve => setTimeout(resolve, Math.min(60, deadline - performance.now())));
      }
    } catch {} finally {
      clearTimeout(timer);
      if (this.waitingForArtifacts === queue) this.waitingForArtifacts = null;
    }
  }

  private toolHooks(): NonNullable<Options["hooks"]> {
    return {
      PreToolUse: [
        {
          matcher: "^mcp__codemux__codemux_call_plugin_tool$",
          hooks: [async (input, ...args) =>
            this.readOnlyTurn && !input.agent_id ? {} : this.pluginPermissionHook(input, ...args)],
        },
        { hooks: [this.askPermissionHook] },
      ],
    };
  }

  private async consumeMessages(): Promise<void> {
    const query = this.query;
    try {
      for await (const message of query) {
        if (this.closed || this.retiredQueries.has(query)) break;
        if (this.startInput.localImport && this.isStaleResumeResult(message)) {
          throw new Error("No conversation found with session ID");
        }
        if (
          this.isStaleResumeResult(message) &&
          !this.resumeFallbackAttempted &&
          !this.closed
        ) {
          this.recoverFromStaleResume();
          break;
        }
        const parentToolUseId =
          "parent_tool_use_id" in message ? message.parent_tool_use_id : null;
        if (
          (message.type === "assistant" || message.type === "stream_event") &&
          !parentToolUseId
        ) {
          this.mcpTurnActive = true;
        }
        if (message.type === "system" && message.subtype === "task_started")
          this.backgroundTasks.add(message.task_id);
        if (
          message.type === "system" &&
          message.subtype === "task_notification"
        ) {
          this.backgroundTasks.delete(message.task_id);
          void this.flushMcpTools();
        }
        if (message.type === "user" && Array.isArray(message.message?.content))
          for (const block of message.message.content)
            if (block.type === "tool_result")
              this.pluginBridgeGuard.cancelCall(block.tool_use_id);
        this.observeSdkSessionId(message);
        this.settleSteers(message);
        if (message.type === "result" && !parentToolUseId) this.settleReadOnlyTurn(message);
        this.emitter.notification("sdk-message", {
          threadId: this.threadId,
          message,
        });
        this.emitSpecialCases(message);
        if (
          message.type === "result" &&
          !parentToolUseId &&
          this.pendingSteers.size === 0 &&
          this.promptQueue.isEmpty()
        ) {
          this.mcpTurnActive = false;
          void this.flushMcpTools();
        }
      }
      if (this.closed || this.retiredQueries.has(query) || query !== this.query) return;
      this.endQuery();
      if (!this.interrupting) {
        this.emitter.notification("session-ended", {
          threadId: this.threadId,
          reason: "iteration-complete",
        });
      }
    } catch (err) {
      if (this.closed || this.retiredQueries.has(query) || query !== this.query) return;
      if (
        !this.startInput.localImport &&
        !this.resumeFallbackAttempted &&
        !this.interrupting &&
        this.isStaleResumeError(err)
      ) {
        this.recoverFromStaleResume();
        return;
      }
      if (this.startInput.localImport && this.isStaleResumeError(err)) {
        this.importResumeFailure = new Error(
          "local_import_resume_failed: The original session could not be found in its working directory.",
        );
      }
      this.endQuery();
      if (this.interrupting && isAbortLikeError(err)) return;
      if (isAbortLikeError(err)) {
        this.emitter.notification("session-ended", {
          threadId: this.threadId,
          reason: "interrupted",
        });
      } else {
        this.emitter.notification("session-error", {
          threadId: this.threadId,
          error: {
            message: this.importResumeFailure?.message ??
              (err instanceof Error ? err.message : String(err)),
            stack: err instanceof Error ? err.stack ?? null : null,
          },
        });
      }
    }
  }

  private endQuery(): void {
    this.queryDead = true;
    this.promptQueue.close();
    this.pluginBridgeGuard.clearTickets();
    this.denyPendingApprovals("Claude process ended");
  }

  private observeSdkSessionId(message: SDKMessage): void {
    if (this.sdkSessionId !== null) return;
    const maybeId = (message as unknown as { session_id?: unknown }).session_id;
    if (typeof maybeId !== "string" || maybeId.length === 0) return;
    this.sdkSessionId = maybeId;
    this.emitter.notification("sdk-session-id", {
      threadId: this.threadId,
      sessionId: maybeId,
    });
  }

  private isStaleResumeResult(message: SDKMessage): boolean {
    const m = message as unknown as {
      type?: unknown;
      subtype?: unknown;
      errors?: unknown;
    };
    if (m.type !== "result") return false;
    if (typeof m.subtype !== "string" || !m.subtype.startsWith("error")) {
      return false;
    }
    const needle = "No conversation found with session ID";
    if (
      Array.isArray(m.errors) &&
      m.errors.some((e) => typeof e === "string" && e.includes(needle))
    ) {
      return true;
    }
    try {
      return JSON.stringify(message).includes(needle);
    } catch {
      return false;
    }
  }

  private isStaleResumeError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    return message.includes("No conversation found with session ID");
  }

  private recoverFromStaleResume(): void {
    this.resumeFallbackAttempted = true;
    const staleSessionId =
      this.sdkSessionId ?? this.startInput.resume ?? null;
    this.emitter.notification("resume-fallback", {
      threadId: this.threadId,
      staleSessionId,
    });
    this.sdkSessionId = null;
    delete this.startInput.resume;
    delete this.startInput.sessionId;
    this.rebuildQuery({ resume: undefined });
    if (this.lastUserMessage !== null) {
      this.promptQueue.push(this.lastUserMessage);
    }
  }

  private emitSpecialCases(message: SDKMessage): void {
    if (message.type !== "assistant") return;
    const content = (message as unknown as {
      message?: { content?: unknown[] };
    }).message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (
        typeof block !== "object" ||
        block === null ||
        (block as { type?: string }).type !== "tool_use"
      ) {
        continue;
      }
      const toolUse = block as {
        type: string;
        name?: string;
        id?: string;
        input?: unknown;
      };
      if (toolUse.name === "ExitPlanMode") {
        this.emitter.notification("plan-proposed", {
          threadId: this.threadId,
          toolUseId: toolUse.id ?? null,
          plan:
            (toolUse.input as { plan?: unknown } | undefined)?.plan ?? null,
          input: toolUse.input ?? null,
        });
      }
    }
  }

  async sendTurn(input: SendTurnInput): Promise<void> {
    if (this.stopTask) await this.stopTask.catch(() => undefined);
    if (this.closed) {
      throw new Error("session is closed");
    }
    if (input.readOnly && /^\/[\w:.-]+(?:\s|$)/.test(input.text.trimStart())) {
      throw new Error("Leave Ask mode to run a native command.");
    }
    if (this.importResumeFailure) throw this.importResumeFailure;
    this.ensureLiveQuery(input.modelOverride);
    await this.flushMcpTools();
    if (this.importResumeFailure) throw this.importResumeFailure;
    if (this.closed) throw new Error("session is closed");
    this.ensureLiveQuery(input.modelOverride);
    if (input.modelOverride !== undefined && input.modelOverride !== this.currentQueryModel) {
      try {
        await this.query.setModel(input.modelOverride);
        this.currentQueryModel = input.modelOverride;
      } catch (err) {
        logger.warn("setModel on turn-override failed", {
          threadId: this.threadId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (this.closed) throw new Error("session is closed");
    if (this.queryDead) throw new Error("Claude process ended before receiving the prompt");
    const msg = this.buildUserMessage(input.text, input.images);
    this.mcpTurnActive = true;
    msg.uuid = input.promptId ?? crypto.randomUUID();
    this.readOnlyTurn = input.readOnly === true;
    this.readOnlyPromptId = this.readOnlyTurn ? msg.uuid : undefined;
    this.acceptsSteers = !this.readOnlyTurn;
    this.lastUserMessage = msg;
    this.resumeFallbackAttempted = false;
    this.promptQueue.push(msg);
  }

  async steerTurn(input: SteerTurnInput): Promise<void> {
    if (this.closed) {
      throw new Error("session is closed");
    }
    if (this.interrupting || this.queryDead || !this.acceptsSteers) {
      throw new Error("no running turn to steer");
    }
    await this.flushMcpTools();
    if (this.closed || this.interrupting || !this.acceptsSteers)
      throw new Error("no running turn to steer");
    this.ensureLiveQuery();
    const msg = this.buildUserMessage(input.text, input.images);
    msg.priority = "next";
    msg.uuid = input.uuid as NonNullable<SDKUserMessage["uuid"]>;
    this.mcpTurnActive = true;
    this.pendingSteers.add(input.uuid);
    this.promptQueue.push(msg);
  }

  private settleReadOnlyTurn(message: SDKMessage): void {
    if (!this.readOnlyTurn) return;
    const uuids = (message as unknown as { user_message_uuids?: unknown }).user_message_uuids;
    if (Array.isArray(uuids) && this.readOnlyPromptId && !uuids.includes(this.readOnlyPromptId)) return;
    this.readOnlyTurn = false;
    this.readOnlyPromptId = undefined;
  }

  private settleSteers(message: SDKMessage): void {
    if (this.pendingSteers.size === 0) return;
    const m = message as unknown as {
      type?: unknown;
      parent_tool_use_id?: unknown;
      user_message_uuids?: unknown;
    };
    if (m.type !== "result" || m.parent_tool_use_id) return;
    if (!Array.isArray(m.user_message_uuids)) return;
    for (const uuid of m.user_message_uuids) {
      if (typeof uuid === "string") this.pendingSteers.delete(uuid);
    }
  }

  /** Stop with prompts still unread. `query.interrupt()` is soft: the CLI
   *  keeps queued prompts and runs them as its next turn, so Stop
   *  would not win. End the CLI process instead; the next `sendTurn`
   *  rebuilds a resumed query, as after any interrupt that killed it. */
  private async retireForStop(): Promise<void> {
    this.interrupting = true;
    const query = this.query;
    const iterationTask = this.iterationTask;
    this.retiredQueries.add(query);
    this.promptQueue.close();
    this.pendingSteers.clear();
    try {
      try {
        this.queryAbort.abort();
        query.close();
      } catch (err) {
        logger.warn("query.close during stop threw", {
          threadId: this.threadId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        iterationTask,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, interruptExitTimeoutMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (this.query === query) this.queryDead = true;
      if (!this.closed) {
        this.emitter.notification("turn-interrupted", {
          threadId: this.threadId,
        });
      }
    } finally {
      this.readOnlyTurn = false;
      this.readOnlyPromptId = undefined;
      this.interrupting = false;
    }
  }

  private buildUserMessage(
    text: string,
    images: SendTurnInput["images"] = [],
  ): SDKUserMessage {
    const preparedText = applyClaudePromptEffortPrefix(text, this.effort);
    const content =
      images.length === 0
        ? preparedText
        : [
            ...images.map((img) => ({
              type: "image" as const,
              source: {
                type: "base64" as const,
                media_type: img.mediaType,
                data: img.dataBase64,
              },
            })),
            { type: "text" as const, text: preparedText },
          ];
    return {
      type: "user",
      message: {
        role: "user",
        content: content as SDKUserMessage["message"]["content"],
      },
      parent_tool_use_id: null,
    };
  }

  /** Idle compaction: run Claude Code's `/compact` on the live query
   *  while its prompt cache is still warm. A plugin decides when; the
   *  host owns every safety gate (busy state, opt-outs); this only
   *  refuses when the query cannot run it as-is. A query killed by an interrupt
   *  is refused rather than rebuilt: a rebuilt CLI boot is not the warm
   *  cache this compaction exists to read.
   *
   *  The compaction is not a user turn, so it must never be replayed by
   *  the stale-resume self-heal. */
  compactIdle(): { started: boolean; reason?: string } {
    if (this.closed) return { started: false, reason: "closed" };
    if (this.mcpRefreshTask || this.pendingMcpTools)
      return { started: false, reason: "mcp_refresh" };
    if (this.queryDead) return { started: false, reason: "query_dead" };
    this.lastUserMessage = null;
    this.mcpTurnActive = true;
    this.promptQueue.push({
      type: "user",
      message: { role: "user", content: "/compact" },
      parent_tool_use_id: null,
    });
    return { started: true };
  }

  async interrupt(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    if (this.closed || this.queryDead) return;
    this.acceptsSteers = false;
    this.pluginBridgeGuard.clearTickets();
    const unread = this.pendingSteers.size > 0 || !this.promptQueue.isEmpty() ||
      this.waitingForArtifacts === this.promptQueue;
    const stop = this.readOnlyTurn || unread ? this.retireForStop() : this.softInterrupt();
    this.stopTask = stop;
    try {
      await stop;
    } finally {
      if (this.stopTask === stop) this.stopTask = null;
    }
  }

  private async softInterrupt(): Promise<void> {
    const query = this.query;
    const iterationTask = this.iterationTask;
    this.interrupting = true;
    try {
      let ackTimer: ReturnType<typeof setTimeout> | undefined;
      const acked = await Promise.race([
        query.interrupt().then(() => true),
        new Promise<boolean>((resolve) => {
          ackTimer = setTimeout(() => resolve(false), interruptAckTimeoutMs);
        }),
      ]).finally(() => clearTimeout(ackTimer));
      if (!acked && this.query === query && !this.queryDead && !this.closed) {
        logger.warn("interrupt not acknowledged; ending the CLI", {
          threadId: this.threadId,
        });
        return await this.retireForStop();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        iterationTask,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, interruptExitTimeoutMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (this.query === query && this.queryDead && !this.closed) {
        this.emitter.notification("turn-interrupted", {
          threadId: this.threadId,
        });
      }
    } finally {
      this.interrupting = false;
    }
  }

  private ensureLiveQuery(modelOverride?: string): void {
    if (!this.queryDead || this.closed) return;

    const resume = this.sdkSessionId ?? this.startInput.resume;
    this.sdkSessionId = null;

    this.rebuildQuery({
      resume,
      ...(modelOverride === undefined ? {} : { modelOverride }),
    });
  }

  private rebuildQuery(opts: {
    resume: string | undefined;
    modelOverride?: string;
  }): void {
    this.promptQueue.close();
    try {
      this.query.close();
    } catch (err) {
      logger.warn("query.close during rebuild threw", {
        threadId: this.threadId,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    this.queryDead = false;
    this.mcpTurnActive = false;
    this.backgroundTasks.clear();
    this.pendingMcpTools = null;
    this.pendingSteers.clear();
    this.resetPluginSessionRules();
    this.bypassRestoreAttempted = false;
    this.promptQueue = new AsyncPromptQueue<SDKUserMessage>();
    const rebuildInput: SessionStartInput = { ...this.startInput };
    if (opts.modelOverride !== undefined)
      rebuildInput.model = opts.modelOverride;
    delete rebuildInput.sessionId;
    if (opts.resume === undefined) {
      delete rebuildInput.resume;
    } else {
      rebuildInput.resume = opts.resume;
    }
    this.queryAbort = new AbortController();
    this.query = this.startQuery(rebuildInput);
    this.currentQueryModel = rebuildInput.model;
    this.iterationTask = this.consumeMessages();
  }

  async updateMcpTools(tools: RegisteredMcpTool[]): Promise<void> {
    if (this.closed) return;
    if (this.startInput.managed)
      tools = tools.filter(
        (tool) =>
          !["codemux_call_plugin_tool", "codemux_list_plugin_tools"].includes(
            tool.prefixedName,
          ),
      );
    this.startInput.mcpTools = tools;
    this.pendingMcpTools = tools;
    if (!this.mcpTurnActive) await this.flushMcpTools();
  }

  private mcpBackgroundBusy(): boolean {
    return (
      this.backgroundTasks.size > 0 ||
      this.pendingApprovals.size > 0 ||
      this.pluginBridgeGuard.isBusy()
    );
  }

  private async flushMcpTools(): Promise<void> {
    if (this.mcpRefreshTask) return this.mcpRefreshTask;
    if (
      this.closed ||
      this.queryDead ||
      this.interrupting ||
      this.mcpTurnActive ||
      this.mcpBackgroundBusy() ||
      !this.pendingMcpTools
    )
      return;
    this.mcpRefreshTask = (async () => {
      while (
        this.pendingMcpTools &&
        !this.closed &&
        !this.queryDead &&
        !this.interrupting &&
        !this.mcpTurnActive &&
        !this.mcpBackgroundBusy()
      ) {
        const tools = this.pendingMcpTools;
        this.pendingMcpTools = null;
        const query = this.query;
        const queryAbort = this.queryAbort;
        try {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let result;
          try {
            result = await Promise.race([
              (async () => {
                await query.setMcpServers({});
                if (this.closed || this.query !== query || this.queryDead)
                  throw new Error("MCP refresh query retired");
                return query.setMcpServers(
                  tools.length > 0
                    ? {
                        codemux: buildCodemuxMcpServer(
                          tools,
                          this.pluginBridgeGuard,
                          this.threadId,
                        ),
                      }
                    : {},
                );
              })(),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  this.retiredQueries.add(query);
                  if (this.query === query) {
                    this.queryDead = true;
                    this.promptQueue.close();
                  }
                  try {
                    queryAbort.abort();
                    query.close();
                  } catch (error) {
                    logger.warn("closing timed-out MCP query failed", {
                      threadId: this.threadId,
                      err: String(error),
                    });
                  } finally {
                    reject(
                      new Error(
                        "MCP refresh timed out; query will resume with the pending catalog",
                      ),
                    );
                  }
                }, mcpRefreshTimeoutMs);
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          if (Object.keys(result.errors ?? {}).length > 0) {
            throw new Error(
              `MCP refresh failed: ${JSON.stringify(result.errors)}`,
            );
          }
        } catch (err) {
          if (this.query === query) this.pendingMcpTools ??= tools;
          logger.warn("setMcpServers failed", {
            threadId: this.threadId,
            toolCount: tools.length,
            err: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }
    })();
    try {
      await this.mcpRefreshTask;
    } finally {
      this.mcpRefreshTask = null;
    }
  }

  async setModel(model: string | undefined): Promise<void> {
    if (this.closed) {
      throw new Error("session is closed");
    }
    if (model === undefined) {
      delete this.startInput.model;
    } else {
      this.startInput.model = model;
    }
    if (this.queryDead) return;
    await this.query.setModel(model);
    this.currentQueryModel = model;
  }

  /** One-shot attempt to restore real bypass on the live query after
   *  the permission bridge detected a CLI downgrade (see
   *  `permissions.ts`). Fire-and-forget: the CLI may reject a live
   *  switch to bypass when its boot-time gate already stripped the
   *  launch flag — that's fine, the per-call auto-allow still
   *  guarantees Full access semantics, so a rejection is only logged.
   *  Idempotent per query boot via `bypassRestoreAttempted`. */
  private restoreBypassOnce(): void {
    if (this.bypassRestoreAttempted) return;
    this.bypassRestoreAttempted = true;
    this.query.setPermissionMode("bypassPermissions").catch((err) => {
      logger.warn("live setPermissionMode(bypassPermissions) restore failed", {
        threadId: this.threadId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.closed) {
      throw new Error("session is closed");
    }
    this.startInput.permissionMode = mode;
    if (this.queryDead) return;
    await this.query.setPermissionMode(mode);
  }

  async respondToRequest(
    requestId: string,
    decision: ApprovalDecision,
  ): Promise<void> {
    const resolver = this.pendingApprovals.get(requestId);
    if (!resolver) {
      throw new Error(`request ${requestId} not found or already resolved`);
    }
    this.pendingApprovals.delete(requestId);
    resolver(decision);
  }

  async respondToUserInput(
    requestId: string,
    answers: unknown[],
  ): Promise<void> {
    await this.respondToRequest(requestId, {
      behavior: "allow",
      updatedInput: { answers },
    });
  }

  async initializationResult(): Promise<unknown> {
    if (this.closed) {
      throw new Error("session is closed");
    }
    const result = await this.query.initializationResult();
    if (this.importResumeFailure) throw this.importResumeFailure;
    return result;
  }

  /** A managed first prompt must not race SDK initialization or its MCP
   * connection: the stream-input path can otherwise start without tools. */
  async waitManagedReady(): Promise<void> {
    if (!this.startInput.managed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = async () => {
      await this.query.initializationResult();
      const expected = this.startInput.mcpTools?.map(tool => tool.prefixedName) ?? [];
      if (expected.length === 0) return;
      while (!this.closed) {
        const servers = await this.query.mcpServerStatus();
        if (servers.some(server => server.name !== "codemux")) {
          throw new Error("Managed session exposed an unexpected MCP server");
        }
        const server = servers.find(server => server.name === "codemux");
        if (server?.status === "connected") {
          const actual = new Set(server.tools?.map(tool => tool.name) ?? []);
          if (actual.size !== expected.length || expected.some(name => !actual.has(name))) {
            throw new Error("Managed MCP catalog does not match the captured workflow tools");
          }
          return;
        }
        if (server && server.status !== "pending") {
          throw new Error("Managed MCP server failed to connect");
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("Managed session closed during tool initialization");
    };
    try {
      await Promise.race([
        ready(),
        new Promise<void>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Managed tool initialization timed out")), 15_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private denyPendingApprovals(message: string): void {
    for (const resolver of this.pendingApprovals.values()) {
      resolver({ behavior: "deny", message, interrupt: true });
    }
    this.pendingApprovals.clear();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pluginBridgeGuard.clearTickets();

    this.denyPendingApprovals("session closed");

    this.promptQueue.close();

    try {
      this.query.close();
    } catch (err) {
      logger.warn("query.close threw", {
        threadId: this.threadId,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      await this.iterationTask;
    } catch {}
  }

  isClosed(): boolean {
    return this.closed;
  }
}
