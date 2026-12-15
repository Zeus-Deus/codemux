import { useEffect } from "react";
import { getWorkspaceStatus } from "@/lib/pane-status";
import { useAppStore } from "@/stores/app-store";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";

export function useWorkspaceStatusTracking(): void {
  useEffect(() => {
    let seenWorkspaces: unknown = null;
    let seenStatuses: unknown = null;
    const sync = (state: ReturnType<typeof useAppStore.getState>) => {
      const app = state.appState;
      if (!app) return;
      if (app.workspaces === seenWorkspaces && app.pane_statuses === seenStatuses) return;
      seenWorkspaces = app.workspaces;
      seenStatuses = app.pane_statuses;
      const { observeStatus } = useSidebarDensityStore.getState();
      for (const ws of app.workspaces) {
        observeStatus(ws.workspace_id, getWorkspaceStatus(ws.surfaces, app.pane_statuses));
      }
    };
    sync(useAppStore.getState());
    return useAppStore.subscribe(sync);
  }, []);
}
