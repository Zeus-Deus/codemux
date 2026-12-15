import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { MobilePaneContainer } from "./mobile-pane-container";
import { memo, useEffect } from "react";
import { PaneNode } from "./PaneNode";
import { EmptyWorkspaceState } from "./empty-workspace-state";
import { usePaneZoomStore } from "@/stores/pane-zoom-store";
import { MenuKeycap } from "@/components/ui/menu-chrome";
import { cn } from "@/lib/utils";
import { Minimize2 } from "lucide-react";
import type { WorkspaceSnapshot } from "@/tauri/types";

interface Props {
  workspace: WorkspaceSnapshot;
}

export const PaneContainer = memo(function PaneContainer({ workspace }: Props) {
  const mobile = useMobileLayout();
  const activeSurface = workspace.surfaces.find(
    (s) => s.surface_id === workspace.active_surface_id,
  );
  const surfaceId = activeSurface?.surface_id ?? "";
  const zoomRequest = usePaneZoomStore((s) => s.zoomedPaneBySurface[surfaceId]);
  const zoomedPaneId =
    zoomRequest &&
    activeSurface?.root.kind === "split" &&
    activeSurface.active_pane_id === zoomRequest
      ? zoomRequest
      : undefined;
  useEffect(() => {
    if (zoomRequest && !zoomedPaneId) usePaneZoomStore.getState().clear(surfaceId);
  }, [zoomRequest, zoomedPaneId, surfaceId]);

  if (!activeSurface) {
    return <EmptyWorkspaceState />;
  }

  if (mobile) return <MobilePaneContainer workspace={workspace} />;

  return (
    <div className="relative h-full w-full overflow-hidden p-px">
      <PaneNode
        node={activeSurface.root}
        activePaneId={activeSurface.active_pane_id}
        visible
        workspaceId={workspace.workspace_id}
        isSurfaceRoot
        zoomedPaneId={zoomedPaneId}
      />
      {zoomedPaneId && (
        <button
          type="button"
          onClick={() => usePaneZoomStore.getState().clear(surfaceId)}
          className={cn(
            "absolute left-1/2 top-1 z-30 flex h-6 -translate-x-1/2 items-center gap-1.5 rounded-sm px-2",
            "bg-popover text-caption text-muted-foreground shadow-float",
            "transition-colors duration-100 hover:text-foreground",
          )}
          aria-label="Restore split panes"
          data-pane-zoom-chip
        >
          <Minimize2 className="size-3" aria-hidden />
          Zoomed
          <MenuKeycap actionId="togglePaneZoom" className="ml-0" />
        </button>
      )}
    </div>
  );
});
