// ClaudeSession — one live SDK `query()` per chat thread.
//
// Streaming-input mode always: the `prompt` handed to the SDK is an
// `AsyncPromptQueue<SDKUserMessage>` that user turns push into. This
// shape is what unlocks `interrupt`, `setModel`, and
// `setPermissionMode` on the returned `Query`.
//
// SDK messages arrive via the returned `Query`'s async iterator. Each
// message is forwarded to the RPC layer as an opaque JSON payload —
// the Rust side owns classification.
//
// Three special-case exceptions to the pass-through rule:
//
//   * `ExitPlanMode` tool uses surface as a `plan-proposed`
//     notification (in addition to the raw `sdk-message`), and the
//     permission callback denies the tool with a stop-now message.
//   * `AskUserQuestion` tool uses surface as a `user-input-requested`
//     notification (in addition to the raw `sdk-message`).
//   * `permission-request` events fired from the permission bridge
//     the first time a tool is gated.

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

/** User-facing event channel. The RPC dispatcher implements this by
 *  writing a JSON-RPC notification line to stdout. */
export interface EventEmitter extends PermissionsEmitter {
  notification(method: string, params: unknown): void;
}

/** Parameters for `start-session`. Mirrors the subset of SDK
 *  `Options` a production integration actually sets; everything else
 *  is intentionally left unset (see the research report §14). */
export interface SessionStartInput {
  /** Set only by a host-owned workflow attempt registration. */
  managed?: boolean;
  /** Local workspace pane. Each query owns its CLI's routing environment,
   *  even when several queries share the same SDK helper. */
  paneId?: string;
  workspaceName?: string;
  agentContext?: string;
  /** Runtime-owned thread identifier (not the SDK's session uuid). */
  threadId: string;
  /** Absolute working directory for the session. Required. */
  cwd: string;
  /** Optional initial model id — opaque string passed to the SDK. */
  model?: string;
  /** Reasoning-effort hint. Stored as a raw string and cast through
   *  `unknown` into the SDK's `EffortLevel` so that callers can pass
   *  values like `"xhigh"` / `"max"` even if a future SDK release
   *  tightens the union. */
  effort?: string;
  /** Premium inference speed for this session. The companion
   *  `fastModePerSessionOptIn` flag prevents this UI choice from leaking into
   *  the user's next standalone Claude Code session. */
  fastMode?: boolean;
  maxBudgetUsd?: number;
  maxTurns?: number;
  /** Initial permission mode. */
  permissionMode?: PermissionMode;
  /** Must be `true` when `permissionMode === "bypassPermissions"`. */
  allowDangerouslySkipPermissions?: boolean;
  /** Extra directories (beyond `cwd`) the agent is allowed to touch. */
  additionalDirectories?: string[];
  /** Flag-layer settings, forwarded opaquely. */
  settings?: Record<string, unknown>;
  /** SDK session uuid to resume from. */
  resume?: string;
  localImport?: boolean;
  /** Explicit uuid for a brand-new session. */
  sessionId?: string;
  /** Absolute path to the user's local `claude` binary. Required. */
  pathToClaudeCodeExecutable: string;
  /** Raw CLI flags the user added in settings. `null` value means
   *  the flag is a boolean. */
  extraArgs?: Record<string, string | null>;
  /** Stage 3 — tools from Codemux's MCP runtime registry to register
   *  with the SDK as the in-process `codemux` MCP server. Each
   *  tool's prefixed name (`mcp__<server>__<tool>`) is what the
   *  agent sees and what permission rules key on. */
  mcpTools?: RegisteredMcpTool[];
  /** A stdio MCP server on the machine this sidecar runs on, registered as
   *  `codemux` for this session only: a device's or a remote task host's
   *  own `codemux-remote mcp`. A leading `~/` is that machine's home.
   *  Ignored when the in-process facade is present and for managed attempts. */
  hostMcpServer?: { command: string; args: string[] };
  /** Codemux instructions appended to Claude Code's system prompt. */
  appendSystemPrompt?: string;
}

/** Parameters for `send-turn`. */
export interface SendTurnInput {
  readOnly?: boolean;
  /** User text. */
  text: string;
  /** Matches the host turn journal so a checkpoint can find this prompt. */
  promptId?: NonNullable<SDKUserMessage["uuid"]>;
  /** Per-turn model override (falls back to the session default). */
  modelOverride?: string;
  /** Inline image attachments. Bytes arrive base64-encoded so the
   *  JSON-RPC frame stays text-only; this matches what the Anthropic
   *  SDK consumes for `image/base64` content blocks. */
  images?: Array<{ mediaType: string; dataBase64: string }>;
}

/** Parameters for `steer-turn`: guidance for the running turn. */
export interface SteerTurnInput {
  text: string;
  /** Host-chosen prompt uuid. The CLI echoes it in `user_message_uuids` on
   *  the `result` of whichever turn consumed the message. */
  uuid: string;
  images?: Array<{ mediaType: string; dataBase64: string }>;
}

// ---------------------------------------------------------------------------
// Dependency-injection seam for tests. Real RPCs use the SDK's `query`;
// tests swap in a `FakeQuery` factory.
// ---------------------------------------------------------------------------

/** Query operations used by chat sessions. Initialization data is passed
 *  through to Rust, which also handles older CLI response shapes. */
export type ChatQuery = AsyncIterable<SDKMessage> &
  Pick<Query, "close" | "interrupt" | "setModel" | "setPermissionMode" |
    "setMcpServers" | "mcpServerStatus"> & {
    initializationResult(): Promise<unknown>;
  };

/** Active SDK query or the test implementation. */
export type QueryFactory = (args: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}) => ChatQuery;

let queryFactory: QueryFactory = defaultQuery;

/** Swap the factory so tests can hand in a fake `Query`. */
/** A host MCP server's command on this machine. A `~/` path is under this
 *  machine's home; when nothing executable is there, its file name is looked
 *  up on PATH instead, the way Codemux finds `codemux-remote` on a device
 *  (the bootstrap copy in `~/.local/bin` wins over a packaged one). */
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

/** The active query factory (the SDK's, or a test double). Side chats
 *  share this seam so the same fake drives their tests. */
export function currentQueryFactory(): QueryFactory {
  return queryFactory;
}

/** Restore the default factory. Call from test teardown. */
export function resetQueryFactoryForTests(): void {
  queryFactory = defaultQuery;
}

/** How long `interrupt()` waits for the SDK query's iterator to exit
 *  before assuming the interrupt was treated as soft. Real SDK aborts
 *  land in single-digit milliseconds; the ceiling only guards against
 *  a hung subprocess. */
let interruptExitTimeoutMs = 2000;
let mcpRefreshTimeoutMs = 5000;
export function setMcpRefreshTimeoutForTests(ms: number): void {
  mcpRefreshTimeoutMs = ms;
}
export function resetMcpRefreshTimeoutForTests(): void {
  mcpRefreshTimeoutMs = 5000;
}

/** Lower the interrupt-exit timeout so tests don't wait on the real
 *  ceiling. Mirrors the `setQueryFactoryForTests` DI seam. */
export function setInterruptExitTimeoutForTests(ms: number): void {
  interruptExitTimeoutMs = ms;
}

/** Restore the default interrupt-exit timeout. Call from test teardown. */
export function resetInterruptExitTimeoutForTests(): void {
  interruptExitTimeoutMs = 2000;
}

/** How long `interrupt()` waits for the CLI to acknowledge the interrupt
 *  control request. A wedged CLI never replies, and the SDK waits forever.
 *  Must stay below the host's 20s RPC timeout so Stop falls back to ending
 *  the CLI process instead of failing. */
let interruptAckTimeoutMs = 10_000;

export function setInterruptAckTimeoutForTests(ms: number): void {
  interruptAckTimeoutMs = ms;
}

export function resetInterruptAckTimeoutForTests(): void {
  interruptAckTimeoutMs = 10_000;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

/** Heuristic: is this thrown value an abort / interrupt rather than a
 *  genuine error? Matches the pattern the research report §9c saw in
 *  production — no `import { AbortError }`, just string checks. */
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

// EOF from a crashed helper doesn't cancel an in-flight HTTP request. A late
// response can otherwise write to a transcript after another query resumed it.
// Linux clears the parent-death signal on fork, so shell jobs keep their own
// lifetime. Only the SDK's direct child gets the same signal as an SDK abort.
const parentGuard = "/usr/bin/setpriv";
const guardArgs = ["--pdeathsig=TERM", "--"];
let guardAvailable: boolean | undefined;

function guardLocalQuery(options: Options): void {
  if (process.platform !== "linux" || options.env?.DEBUG_CLAUDE_AGENT_SDK) return;
  // Older util-linux builds and some containers lack this option. Keep the
  // SDK's default launcher in those environments and for SDK debug logging.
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

/** Build the full SDK `Options` object from our public `SessionStartInput`.
 *  Every field is set conditionally except the hardcoded infrastructure
 *  flags (`settingSources`, `includePartialMessages`, `systemPrompt`) and
 *  the two always-required ones (`pathToClaudeCodeExecutable`, `env`). */
function buildQueryOptions(
  input: SessionStartInput,
  canUseTool: CanUseTool,
  pluginGuard?: ReturnType<typeof createPluginPermissions>,
): Options {
  const opts: Options = {
    // Always.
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
    // Ask the SDK to emit human-readable `summary` fields on
    // `task_progress` events so the subagent card's activity line can
    // show "currently doing X" instead of only a tool name. Subagent
    // view (Stage 1). Everything else in the subagent pipeline is
    // Rust-side.
    agentProgressSummaries: true,
    canUseTool,
    // The sidecar's env, labelled as Codemux (see `claude-env.ts`). The
    // SDK itself is responsible for reading the user's Claude
    // credentials — the sidecar never peeks.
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
    // `EffortLevel` in 0.2.114 accepts "xhigh" and "max", but older
    // and newer versions have historically tightened/loosened this
    // union. Cast through `unknown` so the literal string is passed
    // straight to the CLI regardless of the published type.
    //
    // `ultracode` is the one level that is not a CLI `--effort` value
    // ("Valid values: low, medium, high, xhigh, max"). It is xhigh
    // effort plus standing dynamic-workflow orchestration, activated by
    // the `ultracode` setting — so it normalizes here to `xhigh` on the
    // wire, with the setting merged in below. `this.effort` keeps the
    // raw selection, so the ultrathink prompt-prefix path is unaffected.
    opts.effort = (input.effort === "ultracode"
      ? "xhigh"
      : input.effort) as unknown as NonNullable<Options["effort"]>;
  }
  if (input.permissionMode !== undefined) opts.permissionMode = input.permissionMode;
  if (input.permissionMode === "bypassPermissions") {
    opts.allowDangerouslySkipPermissions =
      input.allowDangerouslySkipPermissions ?? true;
  }
  // A clean CLI omits effective.permissions unless a layer supplies it.
  // An empty flag layer preserves project/user rules (real CLI probe).
  const flagSettings: Record<string, unknown> = {
    permissions: {},
    ...(input.settings ?? {}),
  };
  if (input.fastMode !== undefined) {
    flagSettings.fastMode = input.fastMode;
    flagSettings.fastModePerSessionOptIn = true;
  }
  if (input.effort === "ultracode") {
    // The other half of the `ultracode` → `xhigh` normalization above:
    // the level is activated by this session-scoped setting, which the
    // SDK forwards to the CLI as `--settings`. The bundled 0.2.114
    // `Settings` type doesn't declare the key, so it rides along as a
    // plain property and reaches `opts.settings` through the cast below.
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

  // Stage 3 — register Codemux's in-process MCP facade so every
  // user-installed MCP's tools surface to this Claude session via a
  // single virtual server. Tool calls are dispatched back to Rust
  // via the `mcp-tool-call` upstream RPC; see `mcp-bridge.ts`.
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
    // The host rechecks the live caller and permission ceiling. Keep these
    // schemas callable in Supervised and Plan without a second SDK grant.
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
    // All MCP tools are deferred by current CLIs. This small captured set
    // must load upfront because managed sessions expose no ToolSearch.
    // No setting sources load; only the user's provider routing
    // (settings.json `env` / `apiKeyHelper`) is carried over.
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

// ---------------------------------------------------------------------------
// ClaudeSession
// ---------------------------------------------------------------------------

/** A single live SDK session bound to one runtime thread. */
export class ClaudeSession {
  readonly threadId: string;
  /** Rebuilt by `ensureLiveQuery` after an interrupt, so mutable. */
  private promptQueue: AsyncPromptQueue<SDKUserMessage>;
  /** Rebuilt by `ensureLiveQuery` after an interrupt, so mutable. */
  private query: ChatQuery;
  private waitingForArtifacts: AsyncPromptQueue<SDKUserMessage> | null = null;
  private currentQueryModel: string | undefined;
  private readonly emitter: EventEmitter;
  private readonly pendingApprovals: PendingApprovals;
  private closed = false;
  private iterationTask: Promise<void>;
  /** Full start input, retained so `ensureLiveQuery` can rebuild a
   *  resumed query after an interrupt kills the original. Mutable
   *  session settings (`model`, `permissionMode`, `mcpTools`) are
   *  recorded here as they change so a rebuild keeps fidelity. */
  private readonly startInput: SessionStartInput;
  /** The `canUseTool` bridge, retained so a rebuilt query reuses the
   *  same closure over `pendingApprovals` and the emitter. */
  private readonly canUseTool: CanUseTool;
  private readOnlyTurn = false;
  /** Prompt uuid of the Ask turn, so only its own `result` ends the guard. */
  private readOnlyPromptId: string | undefined;

  // Auto-approved tools can skip canUseTool. The SDK runs PreToolUse before
  // permission evaluation, including in sessions launched with Full access.
  private readonly askPermissionHook: HookCallback = async (input) => {
    if (!this.readOnlyTurn || input.hook_event_name !== "PreToolUse") return {};
    // Ask turns cannot start subagents (Agent is denied), so a subagent call
    // belongs to background work from an earlier turn and keeps its policy.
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
  /** True while `interrupt()` is in flight, so `consumeMessages` knows
   *  an iterator exit is expected and stays silent instead of firing
   *  `session-ended`. */
  private interrupting = false;
  /** The Stop in flight, shared by concurrent `interrupt()` calls and
   *  awaited by `sendTurn` so a new turn never lands on a query the Stop
   *  is about to end. */
  private stopTask: Promise<void> | null = null;
  /** True once the SDK query has ended. The next
   *  `sendTurn` rebuilds a resumed query via `ensureLiveQuery`. */
  private queryDead = false;
  /** SDK-assigned session id, observed from the first incoming SDK
   *  message that carries `session_id`. Forwarded to the Rust side
   *  as a `sdk-session-id` notification so restarts can resume from
   *  this session. The reference impl uses the same
   *  `context.resumeSessionId = message.session_id` pattern
   *  (ClaudeAdapter.ts:1255). */
  private sdkSessionId: string | null = null;
  /** The most recent user turn, retained so a stale-resume self-heal
   *  can replay it onto a freshly-rebuilt query. Reset per turn is not
   *  needed — it always holds the latest turn. */
  private lastUserMessage: SDKUserMessage | null = null;
  /** Guards the stale-resume recovery to one attempt per user turn.
   *  Reset to false at the start of each `sendTurn` so every new turn
   *  earns a fresh recovery chance; set true once recovery fires so a
   *  retry that fails the same way surfaces normally instead of looping. */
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
  /** Steer uuids no top-level `result` has echoed as consumed yet. */
  private readonly pendingSteers = new Set<string>();
  /** Queries a Stop ended; see `retireForStop`. Their consumer loops may
   *  outlive the Stop, so they must stay silent once a replacement runs. */
  private readonly retiredQueries = new WeakSet<ChatQuery>();
  /** Aborting it sends the query's CLI process SIGTERM at once; `close()`
   *  alone only schedules that two seconds later. */
  private queryAbort = new AbortController();
  /** Set by each `sendTurn`, cleared by a Stop: guidance arriving after a
   *  Stop must not reach the turn the CLI runs next. */
  private acceptsSteers = false;
  private mcpTurnActive = false;
  private readonly backgroundTasks = new Set<string>();
  private pendingMcpTools: RegisteredMcpTool[] | null = null;
  private mcpRefreshTask: Promise<void> | null = null;

  constructor(input: SessionStartInput, emit: EventEmitter) {
    this.threadId = input.threadId;
    this.emitter = emit;
    this.effort = input.effort;
    // Shallow copy so later `setModel`/`setPermissionMode`/`updateMcpTools`
    // recordings don't mutate the caller's object; copy `mcpTools` too
    // since it's the one array field a rebuild reads back.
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
        // `setPermissionMode` records mode changes into `startInput`,
        // so this getter always reflects the session's live intended
        // mode — e.g. a Plan-pill flip to "plan" disables the
        // auto-allow, which is correct.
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

    // Announce the session to subscribers up front.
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

  /** Sending before Claude's artifacts connector is ready can put both its
   *  large built-in fallback and the connector in context. Hold only an
   *  early first prompt. The RPC loop stays available for Stop and steers. */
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
    } catch {
      // Older CLIs may not support status. Keep Claude's native fallback.
    } finally {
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

  /** Drive the SDK's async iterator, forwarding every message to the
   *  RPC layer. Unknown / not-yet-enumerated variants are forwarded
   *  raw; classification lives on the Rust side. */
  private async consumeMessages(): Promise<void> {
    const query = this.query;
    try {
      for await (const message of query) {
        if (this.closed || this.retiredQueries.has(query)) break;
        // Stale-resume self-heal: the SDK reported that the JSONL for
        // the session we asked to resume is gone from disk. Rather than
        // let the error surface (which permanently wedges the thread),
        // suppress it, rebuild a FRESH session, and replay the pending
        // turn if one exists. The CLI validates `--resume` EAGERLY, so
        // this error can arrive right after session start with no turn
        // in flight yet — recovery must not depend on `lastUserMessage`
        // (the replay inside `recoverFromStaleResume` is conditional).
        // One attempt per turn/eager-start; the error result is never
        // forwarded to the host while a recovery is possible.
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
        // A steer may already be running as a separate CLI turn when the
        // previous result arrives. Subagent results are not turn boundaries.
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
          // Deliver the result before starting control RPCs. A stalled
          // refresh must not stall the message iterator or the visible turn.
          void this.flushMcpTools();
        }
      }
      // Stop owns its notification. A stale-resume replacement owns a
      // different iterator and must never be retired by this one's exit.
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
      // Stale-resume can also surface as a thrown error from the
      // iterator rather than a `result` message. Same self-heal.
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

  /** The helper may be healthy after an individual CLI exits. Retire
   *  only that prompt queue before reporting the exit. A later user
   *  send resumes the conversation without replaying the failed turn. */
  private endQuery(): void {
    this.queryDead = true;
    this.promptQueue.close();
    this.pluginBridgeGuard.clearTickets();
    this.denyPendingApprovals("Claude process ended");
  }

  /** Watch incoming SDK messages for a `session_id` field. Emit a
   *  one-shot `sdk-session-id` notification the first time one is
   *  observed so the Rust side can store it as a resume cursor. */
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

  /** Detect the SDK's "the session I asked to resume no longer exists"
   *  failure: a `result` message whose `subtype` is an error variant
   *  and whose payload names the missing session. The `errors` array of
   *  strings is the primary signal; `JSON.stringify` is a defensive
   *  fallback for SDK versions that bury the detail elsewhere. */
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

  /** String-match variant of the stale-resume signal for the throw
   *  path, where the failure arrives as a thrown error. */
  private isStaleResumeError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    return message.includes("No conversation found with session ID");
  }

  /** Self-heal a stale resume: announce the fallback, drop every scrap
   *  of resume state, rebuild a FRESH (non-resumed) query, and replay
   *  the pending user turn so the send transparently retries. Marks the
   *  attempt so a same-turn repeat surfaces normally instead of looping. */
  private recoverFromStaleResume(): void {
    this.resumeFallbackAttempted = true;
    // The resume id that was in effect for the failed attempt — surfaced
    // so the host can drop it from its persisted cursor.
    const staleSessionId =
      this.sdkSessionId ?? this.startInput.resume ?? null;
    this.emitter.notification("resume-fallback", {
      threadId: this.threadId,
      staleSessionId,
    });
    // Clear all resume state so the rebuild starts a brand-new session.
    this.sdkSessionId = null;
    delete this.startInput.resume;
    delete this.startInput.sessionId;
    // Rebuild without any resume, then re-push the user's turn onto the
    // new prompt queue so it retries against the fresh session.
    this.rebuildQuery({ resume: undefined });
    if (this.lastUserMessage !== null) {
      this.promptQueue.push(this.lastUserMessage);
    }
  }

  /** Emit a side-channel notification for `ExitPlanMode`, which
   *  permissions.ts denies before a `request-opened` ever fires —
   *  so without this extra hop the UI would never learn the plan
   *  text. `AskUserQuestion` used to ride the same side-channel but
   *  was removed in Stage 1 once canUseTool's `request-opened`
   *  started carrying `kind: "user-input"` — the two emissions
   *  previously produced duplicate cards with different request ids.
   */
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

  /** Enqueue a user turn on the prompt queue. Rejects if the session
   *  has already been closed. */
  async sendTurn(input: SendTurnInput): Promise<void> {
    // A failed Stop is reported to its own caller; the turn still goes.
    if (this.stopTask) await this.stopTask.catch(() => undefined);
    if (this.closed) {
      throw new Error("session is closed");
    }
    if (input.readOnly && /^\/[\w:.-]+(?:\s|$)/.test(input.text.trimStart())) {
      throw new Error("Leave Ask mode to run a native command.");
    }
    // If the previous query ended, transparently rebuild a
    // resumed one before enqueuing this turn.
    if (this.importResumeFailure) throw this.importResumeFailure;
    this.ensureLiveQuery(input.modelOverride);
    await this.flushMcpTools();
    if (this.importResumeFailure) throw this.importResumeFailure;
    if (this.closed) throw new Error("session is closed");
    this.ensureLiveQuery(input.modelOverride);
    // If a per-turn model override was supplied, apply it before the
    // turn is dispatched. The SDK applies `setModel` to subsequent
    // messages, not retroactively, which matches what we want.
    // The initial query already owns its configured model. Its control
    // channel may wait for initialization, which needs the first prompt.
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
    // A close can now cancel the control request above. Never acknowledge
    // a prompt that could not be delivered to the retired query.
    if (this.closed) throw new Error("session is closed");
    if (this.queryDead) throw new Error("Claude process ended before receiving the prompt");
    const msg = this.buildUserMessage(input.text, input.images);
    this.mcpTurnActive = true;
    // The CLI echoes a prompt's uuid in `user_message_uuids` only when the
    // prompt carries one; the host relies on that echo to steer.
    msg.uuid = input.promptId ?? crypto.randomUUID();
    this.readOnlyTurn = input.readOnly === true;
    this.readOnlyPromptId = this.readOnlyTurn ? msg.uuid : undefined;
    this.acceptsSteers = !this.readOnlyTurn;
    // Retain the turn and grant it one stale-resume recovery attempt
    // before it's dispatched, so a self-heal can replay it verbatim.
    this.lastUserMessage = msg;
    this.resumeFallbackAttempted = false;
    this.promptQueue.push(msg);
  }

  /** Steer the running turn: push guidance into the live prompt stream
   *  without interrupting. With `priority: "next"` the CLI reads it when it
   *  builds its next API request, usually after the current tool returns. If
   *  the turn ends first, the CLI runs it as a turn of its own. The host
   *  tells the two apart by `uuid`. Rejected while an interrupt is ending
   *  the query, which would silently drop the message. */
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

  /** End the Ask guard on its own prompt's `result`. A result for another
   *  prompt (e.g. a CLI-started follow-up) leaves it armed. Results without
   *  `user_message_uuids` cannot be attributed and end it as before. */
  private settleReadOnlyTurn(message: SDKMessage): void {
    if (!this.readOnlyTurn) return;
    const uuids = (message as unknown as { user_message_uuids?: unknown }).user_message_uuids;
    if (Array.isArray(uuids) && this.readOnlyPromptId && !uuids.includes(this.readOnlyPromptId)) return;
    this.readOnlyTurn = false;
    this.readOnlyPromptId = undefined;
  }

  /** Forget steers a top-level `result` reports as consumed. */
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
      // The process is gone either way; never reuse its query.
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

  /** Stage 6 — when images are attached we build a multi-block content
   *  array per Anthropic's vision spec: image blocks come BEFORE the text
   *  block ("describe these images" pattern). The text-only fast path keeps
   *  the string-content shape so existing unit tests that match on
   *  `content === text` stay green. */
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

  /** Halt the current turn. `query.interrupt()` makes the SDK query's
   *  iterator exit, so the query is marked dead and the next
   *  `sendTurn` rebuilds a resumed query. A `turn-interrupted`
   *  notification (not `session-ended`) tells the host the turn is
   *  over but the session lives. */
  async interrupt(): Promise<void> {
    // Concurrent Stops share the one in flight.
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

  /** Every step targets the query that was running when Stop began. A
   *  stale-resume self-heal can replace it mid-Stop, and the replacement
   *  must never be ended by this Stop's timers. */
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
        // The CLI never answered; end its process so Stop still wins.
        logger.warn("interrupt not acknowledged; ending the CLI", {
          threadId: this.threadId,
        });
        return await this.retireForStop();
      }
      // Wait for `consumeMessages` to observe the iterator exit (which
      // flips `queryDead`), bounded by a timeout in case the SDK
      // treated the interrupt as soft and kept iterating.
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
      // If the timeout won (iterator still alive), do nothing extra:
      // the `finally` reset restores old behavior for a later exit.
    } finally {
      this.interrupting = false;
    }
  }

  /** Rebuild the SDK query after its iterator ended. No-op
   *  while the query is live or the session is closed. The rebuilt
   *  query resumes the SDK session so history is preserved; the SDK
   *  issues a fresh session id which `observeSdkSessionId` re-emits so
   *  the host updates its resume cursor. Mirrors the reference impl's
   *  `ensureSessionForThread`. */
  private ensureLiveQuery(modelOverride?: string): void {
    if (!this.queryDead || this.closed) return;

    const resume = this.sdkSessionId ?? this.startInput.resume;
    // A resumed session is issued a NEW session id by the SDK; clear
    // the observed id so `observeSdkSessionId` re-emits it.
    this.sdkSessionId = null;

    this.rebuildQuery({
      resume,
      ...(modelOverride === undefined ? {} : { modelOverride }),
    });
  }

  /** Tear down the current query and stand up a replacement with the
   *  given resume disposition, wiring a fresh prompt queue and iteration
   *  task. Shared by `ensureLiveQuery` (resume-preserving, after an
   *  interrupt) and the stale-resume self-heal (`resume: undefined`, a
   *  fresh session). Callers own resume-cursor bookkeeping
   *  (`sdkSessionId`, `startInput.resume`) before calling. */
  private rebuildQuery(opts: {
    resume: string | undefined;
    modelOverride?: string;
  }): void {
    // Best-effort reap of the dead subprocess.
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
    // The replacement starts with the latest snapshot, so no control swap
    // is needed before its first prompt initializes the CLI.
    this.pendingMcpTools = null;
    this.pendingSteers.clear();
    this.resetPluginSessionRules();
    // A rebuilt query is a fresh CLI boot that may or may not be
    // downgraded on its own; give it a fresh restore attempt.
    this.bypassRestoreAttempted = false;
    this.promptQueue = new AsyncPromptQueue<SDKUserMessage>();
    // Drop the explicit `sessionId` — that uuid named the ORIGINAL
    // fresh session; the rebuild resumes (or starts fresh) instead.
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

  /** Stage changes during a turn: replacing the shared SDK server must
   * not interrupt any of its in-flight tool calls. The result boundary and
   * next send both flush, coalescing changes to the latest catalog. */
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
          // The SDK retains an in-process instance when its name stays
          // present. Explicit removal connects the replacement catalog.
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
          // A Stop may already have rebuilt with a newer snapshot.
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

  /** Swap the session's default model. `undefined` reverts to the
   *  SDK default. */
  async setModel(model: string | undefined): Promise<void> {
    if (this.closed) {
      throw new Error("session is closed");
    }
    // Record first so a rebuild after an interrupt keeps the latest
    // model even if the live query call below throws / is skipped.
    // `undefined` reverts to the SDK default, so drop the recorded key.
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
    // Reference `this.query` lazily: this closure is created in the
    // constructor BEFORE `this.query` is assigned, and `ensureLiveQuery`
    // later reassigns it — so capture `this`, not the query value.
    this.query.setPermissionMode("bypassPermissions").catch((err) => {
      logger.warn("live setPermissionMode(bypassPermissions) restore failed", {
        threadId: this.threadId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** Change the permission mode on the live session. */
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.closed) {
      throw new Error("session is closed");
    }
    this.startInput.permissionMode = mode;
    if (this.queryDead) return;
    await this.query.setPermissionMode(mode);
  }

  /** Resolve a pending approval request with the user's decision.
   *  Throws if `requestId` is not currently awaiting a decision. */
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

  /** Hook for the AskUserQuestion flow. Treats `answers` as an
   *  allow-with-updatedInput approval — the eventual full UX will
   *  differentiate but this is the shape the SDK already expects. */
  async respondToUserInput(
    requestId: string,
    answers: unknown[],
  ): Promise<void> {
    await this.respondToRequest(requestId, {
      behavior: "allow",
      updatedInput: { answers },
    });
  }

  /** Fetch the SDK's cached init response. Typed as `unknown` on the
   *  way out so the Rust side can classify. */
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

  /** Close the session: stop the iteration loop, close the prompt
   *  queue, tear down the SDK subprocess, reject pending approvals. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pluginBridgeGuard.clearTickets();

    this.denyPendingApprovals("session closed");

    // Stop accepting new user turns. The iterator may still yield
    // buffered messages; that's fine.
    this.promptQueue.close();

    // `close()` on the SDK's Query is sync and tears down the
    // subprocess. After this, the iterator will terminate.
    try {
      this.query.close();
    } catch (err) {
      logger.warn("query.close threw", {
        threadId: this.threadId,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    // Wait for iterationTask so `session-ended` is emitted before we
    // return. Don't propagate its error — already surfaced via
    // session-error.
    try {
      await this.iterationTask;
    } catch {
      // swallowed — surfaced via session-error
    }
  }

  /** For tests: returns true after `close()`. */
  isClosed(): boolean {
    return this.closed;
  }
}
