export type UtilityPage = "automations" | "devices" | "pull-requests" | "usage" | `plugin:${string}`;

interface UtilityPageFlags {
  showAutomations: boolean;
  showDevices: boolean;
  showPullRequests: boolean;
  showUsage: boolean;
  showPluginPage?: string | null;
}

export function selectUtilityPage(state: UtilityPageFlags): UtilityPage | null {
  if (state.showAutomations) return "automations";
  if (state.showDevices) return "devices";
  if (state.showPullRequests) return "pull-requests";
  if (state.showUsage) return "usage";
  if (state.showPluginPage) return `plugin:${state.showPluginPage}`;
  return null;
}
