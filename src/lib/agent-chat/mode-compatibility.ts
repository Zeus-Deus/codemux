import type { ChatMode } from "@/stores/agent-chat-store";
import type { AgentChatProviderKind } from "@/tauri/types";

export function isChatModeSupported(
  provider: AgentChatProviderKind,
  mode: ChatMode,
): boolean {
  if (provider === "acp") return mode === "default" || mode === "ask";
  return provider !== "grok" || mode !== "plan";
}

export function normalizeChatModeForProvider(
  provider: AgentChatProviderKind,
  mode: ChatMode,
): ChatMode {
  return isChatModeSupported(provider, mode) ? mode : "default";
}

export function turnPermissionOverride(
  provider: AgentChatProviderKind,
  mode: ChatMode,
  permissionMode: string | null,
): string | null {
  if (mode === "ask") return "ask";
  if (provider !== "codex") return null;
  return turnPermissionMode(mode, permissionMode);
}

export function turnPermissionMode(
  mode: ChatMode,
  permissionMode: string | null,
): string | null {
  return mode === "plan" || mode === "ask" ? mode : permissionMode;
}

export const DEBUG_MODE_DESCRIPTION = "Prompt guidance for diagnostics. Edits are allowed.";

export function askModeDescription(provider: AgentChatProviderKind, label: string): string {
  switch (provider) {
    case "claude":
      return "Read-only turn. Shell commands and editing tools are blocked.";
    case "codex":
      return "Read-only sandbox for local tools. Provider-configured integrations can have their own permissions.";
    case "opencode":
      return "Read-only turn. The provider blocks shell commands and editing tools.";
    default:
      return `Read-only guidance. Codemux denies write and command approvals, but ${label} can run some tools without asking.`;
  }
}
