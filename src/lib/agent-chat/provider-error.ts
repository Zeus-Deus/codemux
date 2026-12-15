import type { AgentChatProviderKind } from "@/tauri/types";
import { describeError } from "@/lib/describe-error";

const PROVIDER_LABEL: Record<AgentChatProviderKind, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  hermes: "Hermes",
  acp: "Custom agent",
  opencode: "OpenCode",
};

const GROK_MODEL_RESTART_PREFIX = "grok_model_restart_required:";

interface WireProviderError {
  kind?: unknown;
  provider?: unknown;
  hint?: unknown;
  message?: unknown;
  source?: unknown;
  operation?: unknown;
  elapsed_ms?: unknown;
  pane_id?: unknown;
  thread_id?: unknown;
}

export interface PaneAlreadyBound {
  paneId: string;
  threadId: string;
  provider: AgentChatProviderKind | null;
}

function labelOf(provider: unknown): string {
  if (typeof provider === "string" && provider in PROVIDER_LABEL) {
    return PROVIDER_LABEL[provider as AgentChatProviderKind];
  }
  return "Provider";
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function parsePaneAlreadyBound(raw: unknown): PaneAlreadyBound | null {
  let wire: WireProviderError;
  try {
    const parsed: unknown = JSON.parse(describeError(raw));
    if (!parsed || typeof parsed !== "object") return null;
    wire = parsed as WireProviderError;
  } catch {
    return null;
  }
  if (wire.kind !== "pane_already_bound") return null;
  const paneId = str(wire.pane_id);
  const threadId = str(wire.thread_id);
  if (!paneId || !threadId) return null;
  const provider = str(wire.provider);
  return {
    paneId,
    threadId,
    provider:
      provider !== null && provider in PROVIDER_LABEL
        ? (provider as AgentChatProviderKind)
        : null,
  };
}

const PANE_NOT_FOUND_PREFIX = "pane_not_found:";

export function grokModelChangeRequiresRestart(raw: unknown): boolean {
  const text = describeError(raw);
  if (text.includes(GROK_MODEL_RESTART_PREFIX)) return true;
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      !!parsed &&
      typeof parsed === "object" &&
      str((parsed as WireProviderError).message)?.includes(
        GROK_MODEL_RESTART_PREFIX,
      ) === true
    );
  } catch {
    return false;
  }
}

export function formatProviderError(raw: unknown): string {
  const text = describeError(raw);
  if (text.startsWith(PANE_NOT_FOUND_PREFIX)) {
    return "This chat pane was closed before the session could start.";
  }
  let wire: WireProviderError;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return text;
    wire = parsed as WireProviderError;
  } catch {
    return text;
  }
  switch (wire.kind) {
    case "not_installed":
      return `${labelOf(wire.provider)} CLI is not installed. ${str(wire.hint) ?? ""}`.trim();
    case "not_authenticated":
      return `${labelOf(wire.provider)} CLI is not authenticated. ${str(wire.hint) ?? ""}`.trim();
    case "pane_already_bound":
      return "This chat pane is already running a session started elsewhere.";
    case "session_not_found":
      return "The chat session is no longer live. Try sending again to restart it.";
    case "session_closed":
      return "The chat session has been closed. Try sending again to restart it.";
    case "validation_error": {
      const message = str(wire.message) ?? text;
      return message.startsWith(GROK_MODEL_RESTART_PREFIX)
        ? message.slice(GROK_MODEL_RESTART_PREFIX.length).trim()
        : message;
    }
    case "process_error": {
      const message = str(wire.message) ?? "The provider process failed.";
      const source = str(wire.source);
      return source ? `${message} (${source})` : message;
    }
    case "rpc_error":
      return str(wire.message) ?? text;
    case "timeout": {
      const operation = str(wire.operation) ?? "The provider operation";
      const elapsed =
        typeof wire.elapsed_ms === "number"
          ? ` after ${Math.round(wire.elapsed_ms / 1000)}s`
          : "";
      return `${operation} timed out${elapsed}.`;
    }
    default:
      return text;
  }
}
