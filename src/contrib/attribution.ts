import { usePluginsStore } from "./plugins-store";

export function pluginIdOf(contributionId: string): string {
  const i = contributionId.indexOf(":");
  return i < 0 ? contributionId : contributionId.slice(0, i);
}

export function pluginLabel(pluginId: string): string {
  return usePluginsStore.getState().records[pluginId]?.name ?? pluginId;
}
