import { randomUUID } from "node:crypto";

import type {
  CanUseTool,
  PermissionResult,
  PermissionUpdate,
} from "@anthropic-ai/claude-agent-sdk";

import { logger } from "./logger.ts";

const ASK_READ_TOOLS = new Set([
  "Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "AskUserQuestion",
  "mcp__codemux__mcp__codemux__ask_user_async",
]);

export function askToolDenial(toolName: string): string | undefined {
  if (!ASK_READ_TOOLS.has(toolName)) {
    return `Ask mode is read-only. The ${toolName} tool is unavailable for this turn.`;
  }
}

export type ApprovalDecision =
  | {
      behavior: "allow";
      updatedInput?: unknown;
      updatedPermissions?: unknown;
    }
  | {
      behavior: "deny";
      message: string;
      interrupt?: boolean;
    };

export type PendingApprovalResolver = (decision: ApprovalDecision) => void;

export type PendingApprovals = Map<string, PendingApprovalResolver>;

export interface PermissionsEmitter {
  notification(method: string, params: unknown): void;
}

export function classifyToolKind(
  toolName: string,
  _toolInput: Record<string, unknown>,
): string {
  if (toolName === "AskUserQuestion") return "user-input";

  const n = toolName.toLowerCase();
  if (n === "bash" || n.includes("shell") || n.includes("command")) {
    return "command";
  }
  if (n === "read" || n === "fileread" || n.includes("read")) {
    return "file-read";
  }
  if (
    n === "edit" ||
    n === "write" ||
    n === "filechange" ||
    n.includes("edit") ||
    n.includes("write")
  ) {
    return "file-change";
  }
  return "other";
}

/** Extra context the bridge consults to detect a CLI bypass downgrade.
 *  Supplied by `ClaudeSession`; optional so standalone/legacy callers
 *  keep the plain prompt-every-call behavior. */
export interface CanUseToolContext {
  /** Current INTENDED permission mode for the session, kept current by
   *  `setPermissionMode`. When this reads `"bypassPermissions"` the
   *  user has explicitly chosen Full access. */
  getPermissionMode: () => string | undefined;
  /** Best-effort one-shot restore of real bypass on the live query,
   *  invoked when a downgrade is detected. */
  onBypassDowngradeDetected?: () => void;
}

/**
 * Build a `CanUseTool` callback suitable for the SDK's `Options.canUseTool`.
 *
 * @param threadId  - runtime-owned thread id, included on every event
 * @param emit      - event emitter that forwards notifications to stdout
 * @param pending   - the session's map of parked resolvers
 * @param context   - optional hooks for bypass-downgrade detection
 */
export function makeCanUseTool(
  threadId: string,
  emit: PermissionsEmitter,
  pending: PendingApprovals,
  context?: CanUseToolContext,
): (
  ...args: Parameters<CanUseTool>
) => Promise<PermissionResult> {
  return async (
    toolName,
    toolInput,
    callbackOptions,
  ): Promise<PermissionResult> => {
    const requestId = randomUUID();

    if (toolName === "ExitPlanMode") {
      emit.notification("plan-proposed", {
        threadId,
        requestId,
        toolUseId: callbackOptions.toolUseID,
        plan:
          (toolInput as { plan?: unknown } | undefined)?.plan ?? null,
        input: toolInput,
      });
      return {
        behavior: "deny",
        message:
          "Plan captured. Stop here and wait for the user's decision.",
        interrupt: true,
      } satisfies PermissionResult;
    }

    // ── Bypass-downgrade guard ──────────────────────────────────────
    // When the user picks Full access the session launches with
    // `permissionMode: bypassPermissions`, under which the CLI
    // short-circuits permission evaluation and NEVER calls this
    // callback. So if we are invoked while the session's intended mode
    // is still `bypassPermissions`, the launch was silently downgraded:
    // the CLI re-checks its danger-mode consent state at process boot,
    // and when that read transiently fails or looks absent — which
    // happens when concurrent sessions are rewriting the shared
    // settings/consent files at the same moment — it drops
    // bypassPermissions and boots in `default` mode, warning only on
    // stderr. The user still sees "Full access" in the composer, so a
    // permission prompt here would violate their explicit choice.
    //
    // Honor that choice: auto-allow the call with its original input
    // (no `request-opened`, no parked pending entry) and ask the
    // session to attempt a one-shot live restore of real bypass.
    //
    // `AskUserQuestion` is exempt: it is a clarification form, not a
    // permission gate. Auto-allowing it would hand the model an
    // unanswered question, so it must keep flowing through the
    // interactive prompt path even under intended bypass.
    if (
      toolName !== "AskUserQuestion" &&
      context?.getPermissionMode() === "bypassPermissions"
    ) {
      context.onBypassDowngradeDetected?.();
      logger.warn(
        "canUseTool fired under intended bypassPermissions — CLI silently downgraded the session to default (consent-read race); auto-allowing to honor Full access",
        { threadId, toolName },
      );
      return {
        behavior: "allow",
        updatedInput: toolInput as Record<string, unknown>,
      } satisfies PermissionResult;
    }

    const decisionPromise = new Promise<ApprovalDecision>(
      (resolve, reject) => {
        pending.set(requestId, resolve);
        const onAbort = (): void => {
          if (!pending.has(requestId)) return;
          pending.delete(requestId);
          reject(new Error("tool approval aborted"));
        };
        callbackOptions.signal.addEventListener("abort", onAbort, {
          once: true,
        });
      },
    );

    emit.notification("request-opened", {
      threadId,
      requestId,
      toolName,
      toolInput,
      toolUseId: callbackOptions.toolUseID,
      kind: classifyToolKind(toolName, toolInput),
      title: callbackOptions.title ?? null,
      displayName: callbackOptions.displayName ?? null,
      description: callbackOptions.description ?? null,
      suggestions: (callbackOptions.suggestions ?? []) as PermissionUpdate[],
      agentId: callbackOptions.agentID ?? null,
    });

    let decision: ApprovalDecision;
    try {
      decision = await decisionPromise;
    } catch {
      emit.notification("request-resolved", {
        threadId,
        requestId,
        decision: {
          behavior: "deny",
          message: "Tool request was aborted.",
        },
      });
      return {
        behavior: "deny",
        message: "Tool request was aborted.",
      } satisfies PermissionResult;
    }
    pending.delete(requestId);

    emit.notification("request-resolved", {
      threadId,
      requestId,
      decision,
    });

    if (decision.behavior === "allow") {
      const result: PermissionResult = {
        behavior: "allow",
        updatedInput: (decision.updatedInput ?? toolInput) as Record<
          string,
          unknown
        >,
      };
      if (decision.updatedPermissions !== undefined) {
        result.updatedPermissions =
          decision.updatedPermissions as PermissionUpdate[];
      }
      return result;
    }

    const denyResult: PermissionResult = {
      behavior: "deny",
      message: decision.message,
    };
    if (decision.interrupt) denyResult.interrupt = true;
    return denyResult;
  };
}
