import { useEffect } from "react";
import { useHosts } from "@/stores/hosts-store";
import { useWorkspacesSyncStore } from "@/stores/workspaces-sync-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import type { HostView, WorkspaceSyncView } from "@/tauri/commands";

export function hasDevicesToShow(
  hosts: readonly HostView[],
  rows: readonly WorkspaceSyncView[],
): boolean {
  return hosts.length > 0 || rows.some((row) => row.workspace_id === null);
}

export function useFooterAvailability() {
  const agentChatEnabled = useFeatureFlags((s) => s.enableAgentChat);
  const hosts = useHosts();
  const hasDevices = useWorkspacesSyncStore((s) =>
    hasDevicesToShow(hosts, s.rows),
  );
  const init = useWorkspacesSyncStore((s) => s.init);
  useEffect(() => {
    void init();
  }, [init]);
  return { agentChatEnabled, hasDevices };
}

export const FOOTER_COUNT_BADGE =
  "right-0 top-px h-3.5 min-w-3.5 px-1 leading-3.5 bg-foreground text-background ring-sidebar";
