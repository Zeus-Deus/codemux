// One-shot read of the claude.ai plan rate limits, for the Usage page.
//
// Opens a transient `query()` that never sends a prompt (the lifecycle
// `list-models.ts` uses), then asks the CLI for its structured `/usage`
// data through the `get_usage` control request. The CLI answers from
// its own login, so the sidecar never touches a credential or calls an
// Anthropic endpoint itself.
//
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeProcessEnv } from "../claude-env.ts";

import { routedOptions } from "../user-routing.ts";

export interface GetUsageInput {
  cwd: string;
  pathToClaudeCodeExecutable: string;
}

/** The deployed CLI rejected the control request because it does not know
 *  the subtype. Reported with its own JSON-RPC code so the caller can tell
 *  an outdated CLI from a failed read without parsing message text. */
export class CliUnsupportedError extends Error {
  override readonly name = "CliUnsupportedError";
}

/** The CLI's own rejection of a control request it does not implement. */
export function isUnsupportedSubtypeRejection(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.startsWith("Unsupported control request subtype") ||
    message.includes("get_usage is not supported")
  );
}

/** Yields nothing until aborted, so the CLI initializes but never runs a turn. */
function emptyPromptStream(
  signal: AbortSignal,
): AsyncIterable<SDKUserMessage> {
  return {
    async *[Symbol.asyncIterator]() {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
}

/** Returns the raw `get_usage` response; Rust maps it to quota windows. */
export async function getUsage(input: GetUsageInput): Promise<unknown> {
  const controller = new AbortController();
  const handle = query({
    prompt: emptyPromptStream(controller.signal),
    options: {
      cwd: input.cwd,
      pathToClaudeCodeExecutable: input.pathToClaudeCodeExecutable,
      // Ask the account the user's chats use, including one reached
      // through settings.json routing.
      ...routedOptions(claudeProcessEnv({ cwd: input.cwd })),
      includePartialMessages: false,
    },
  });
  try {
    try {
      const response = await handle.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
        skipBehaviors: true,
      });
      return response ?? null;
    } catch (err) {
      if (isUnsupportedSubtypeRejection(err)) {
        throw new CliUnsupportedError(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  } finally {
    controller.abort();
    try {
      handle.close();
    } catch (_err) {
      // Already closed or in shutdown — ignore.
    }
  }
}
