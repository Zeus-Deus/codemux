import { activateTab, getAppState } from "@/tauri/commands";

export interface ConfirmedPresetTabState {
  tabId: string | null;
  openTabCount: number | null;
}

export async function focusConfirmedPresetTab(
  workspaceId: string,
  confirmedTabIds: readonly string[],
): Promise<ConfirmedPresetTabState> {
  let liveTabs: string[];
  try {
    const snapshot = await getAppState().catch(() => getAppState());
    const workspace = snapshot.workspaces.find((item) => item.workspace_id === workspaceId);
    const terminalTabIds = new Set(
      workspace?.tabs.filter((tab) => tab.kind === "terminal").map((tab) => tab.tab_id) ?? [],
    );
    liveTabs = confirmedTabIds.filter((tabId) => terminalTabIds.has(tabId));
  } catch {
    return { tabId: null, openTabCount: null };
  }

  let openTabCount = liveTabs.length;
  for (const tabId of liveTabs) {
    try {
      await activateTab(workspaceId, tabId);
      return { tabId, openTabCount };
    } catch {
      openTabCount -= 1;
    }
  }
  return { tabId: null, openTabCount: 0 };
}

export function partialPresetStatusMessage(
  presetName: string,
  partial: { confirmedCommands: number; totalCommands: number },
  tab: ConfirmedPresetTabState,
): string {
  if (tab.tabId) {
    return `${presetName} opened ${tab.openTabCount ?? partial.confirmedCommands} of ${partial.totalCommands} tabs; another tab failed or closed.`;
  }
  if (tab.openTabCount === null) {
    return `${partial.confirmedCommands} of ${partial.totalCommands} preset commands reached terminals; open tabs could not be confirmed.`;
  }
  return `${partial.confirmedCommands} of ${partial.totalCommands} preset commands reached terminals; no terminal tab remains open.`;
}
