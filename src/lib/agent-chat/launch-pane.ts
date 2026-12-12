import { useAppStore } from "@/stores/app-store";
import { useProviderRuntimeIntent } from "@/stores/provider-runtime-intent-store";
import { agentChatCreatePane } from "@/tauri/commands";
import { resolveNewChatModelDefaults } from "./new-chat-defaults";

/**
 * Create an agent-chat pane the user explicitly asked for.
 *
 * Provider runtimes only start behind user intent (see
 * `provider-runtime-intent-store`): a pane restored from the persisted layout
 * at boot must not spawn a CLI. A launcher click, a `+` on the title bar, a
 * preset tile or an empty project workspace the user just opened IS that
 * intent, so record it before the pane exists. Otherwise the freshly mounted
 * pane sits on "Starting session…" with disabled pickers until the user
 * touches it a second time.
 *
 * A new, unpinned chat follows the same defaults as a Home draft. Keep an
 * explicit provider or pre-existing thread binding intact. The optional
 * pre-minted `threadId` publishes the pane
 * already bound so a second client cannot mount it unbound and start a
 * rival session on it.
 */
export function launchAgentChatPane(
  ...args: Parameters<typeof agentChatCreatePane>
): Promise<string> {
  const [workspaceId, provider, , , threadId] = args;
  if (provider == null && threadId == null) {
    const preferred = resolveNewChatModelDefaults().provider;
    // OpenCode's shared server only runs in local workspaces.
    const localOnly = preferred === "opencode" && useAppStore.getState().appState
      ?.workspaces.some((ws) => ws.workspace_id === workspaceId && ws.host_id != null);
    args[1] = localOnly ? "claude" : preferred;
  }
  useProviderRuntimeIntent.getState().observe(args[1] ?? "claude");
  return agentChatCreatePane(...args);
}
