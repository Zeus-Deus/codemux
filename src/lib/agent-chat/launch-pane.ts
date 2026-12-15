import { useAppStore } from "@/stores/app-store";
import { useProviderRuntimeIntent } from "@/stores/provider-runtime-intent-store";
import { agentChatCreatePane } from "@/tauri/commands";
import { resolveNewChatModelDefaults } from "./new-chat-defaults";

export function launchAgentChatPane(
  ...args: Parameters<typeof agentChatCreatePane>
): Promise<string> {
  const [workspaceId, provider, , , threadId] = args;
  if (provider == null && threadId == null) {
    const preferred = resolveNewChatModelDefaults().provider;
    const localOnly = preferred === "opencode" && useAppStore.getState().appState
      ?.workspaces.some((ws) => ws.workspace_id === workspaceId && ws.host_id != null);
    args[1] = localOnly ? "claude" : preferred;
  }
  useProviderRuntimeIntent.getState().observe(args[1] ?? "claude");
  return agentChatCreatePane(...args);
}
